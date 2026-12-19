#!/usr/bin/env python3
"""Facts, assembly and checks for an INAV Cloud Build release file.

Run it from anywhere inside an INAV firmware checkout (or pass --root).

    catalog.py scan                      what the source tree offers, as JSON
    catalog.py build -g groups.json -o release.json
                                         groups (written by hand) + targets (read from the tree)
    catalog.py validate release.json     check a finished file against the format and the tree

The script never decides how tags are grouped or described; that is the author's job.
It only supplies the facts and refuses a file the cloud build service would refuse.
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    # Group names and descriptions may hold any character; a Windows console defaults to cp1252.
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

# target_*() families the service can build with its ARM toolchain. Anything else
# (SITL, RP2350, ...) is listed in the file but disabled.
BUILDABLE_PREFIXES = ("target_stm32", "target_at32")

KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
TARGET_NAME_RE = re.compile(r"^[A-Za-z0-9_]{1,64}$")
RELEASE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
DIRECTIVE_RE = re.compile(r"^\s*#\s*(\w+)\s*(.*?)\s*$")
TARGET_CALL_RE = re.compile(r"\b(target_\w+)\s*\(\s*([A-Za-z0-9_]+)([^)]*)\)")

SELECTIONS = ("any", "at_least_one", "only_one")
VISIBILITIES = ("always", "never", "depends")
TYPES = ("switch", "int")
INT_MIN, INT_MAX = -(2**31), 2**31 - 1
CODE_MIN, CODE_MAX = 1, 65535  # a tag code fits 16 bits; 0 is kept for "no tag"
# Defined for every build by the build image; a tag must not define them again.
RESERVED_DEFINES = {"CLOUD_BUILD", "CLOUD_HASH"}


def fail(message):
    sys.exit(f"error: {message}")


# --- Reading the source tree ---------------------------------------------------


def find_root(start):
    for directory in [start, *start.parents]:
        if (directory / "src" / "main" / "target" / "common.h").is_file():
            return directory
    fail(f"{start} is not inside an INAV checkout (src/main/target/common.h not found); pass --root")


def strip_c_comments(text):
    # Keep the line count, so reported line numbers match the file.
    text = re.sub(r"/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.S)
    return re.sub(r"//[^\n]*", "", text)


NUMBER_RE = re.compile(r"^\(?\s*(-?(?:0[xX][0-9a-fA-F]+|[0-9]+))[uUlL]*\s*\)?$")


def parse_cloud_tags(path):
    """What common.h lets a cloud build set: (switches, numbers), each in file order.

    switches: macros defined inside '#ifndef CLOUD_BUILD' blocks, [{key, line}]. A cloud build
    compiles with -DCLOUD_BUILD, so these stay undefined until the service passes -D<KEY> for
    the tags the user selected.

    numbers: macros with a whole number as value inside their own '#ifndef <KEY>' guard,
    [{key, line, value}]. The service can pass -D<KEY>=<number> for those (a tag of type int);
    without it the firmware keeps the value written here.
    """
    source = path.read_text(encoding="utf-8", errors="replace")
    tags = {}
    numbers = {}
    stack = []  # True for frames opened by '#ifndef CLOUD_BUILD'
    guards = []  # per frame: the macro of an '#ifndef <MACRO>', else None
    for number, line in enumerate(strip_c_comments(source).splitlines(), start=1):
        m = DIRECTIVE_RE.match(line)
        if not m:
            continue
        directive, rest = m.groups()
        if directive in ("if", "ifdef", "ifndef"):
            stack.append(directive == "ifndef" and rest == "CLOUD_BUILD")
            guards.append(rest if directive == "ifndef" else None)
        elif directive in ("else", "elif"):
            if stack and stack[-1]:
                fail(f"{path}:{number}: #{directive} on an '#ifndef CLOUD_BUILD' block is not supported")
        elif directive == "endif":
            if not stack:
                fail(f"{path}:{number}: unbalanced #endif")
            stack.pop()
            guards.pop()
        elif directive == "define" and not any(stack):
            parts = rest.split(None, 1)
            value = NUMBER_RE.match(parts[1]) if len(parts) > 1 else None
            if value and guards and guards[-1] == parts[0] and KEY_RE.match(parts[0]) and parts[0] not in numbers:
                numbers[parts[0]] = {"key": parts[0], "line": number, "value": int(value.group(1), 0)}
        elif directive == "define":
            parts = rest.split(None, 1)
            name = parts[0]
            if len(parts) > 1:
                # A switch is passed as a bare -D<KEY>. A macro with a number belongs outside the
                # block, in its own '#ifndef <KEY>' guard, where it is a number tag.
                fail(f"{path}:{number}: {name} has a value, so it cannot be a switch tag; "
                     f"move it out of the '#ifndef CLOUD_BUILD' block into '#ifndef {name}'")
            if "(" in name or not KEY_RE.match(name):
                fail(f"{path}:{number}: {name} is not usable as a tag key")
            if name not in tags:
                tags[name] = {"key": name, "line": number}
    if stack:
        fail(f"{path}: unterminated #if block")
    return list(tags.values()), list(numbers.values())


def parse_targets(root, tag_keys):
    """Every target_*() call in src/main/target/*/CMakeLists.txt, sorted by name."""
    target_dir = root / "src" / "main" / "target"
    targets = {}
    for cmake_file in sorted(target_dir.glob("*/CMakeLists.txt")):
        text = re.sub(r"#[^\n]*", "", cmake_file.read_text(encoding="utf-8", errors="replace"))
        header = cmake_file.parent / "target.h"
        header_text = strip_c_comments(header.read_text(encoding="utf-8", errors="replace")) if header.exists() else ""
        defined = set(re.findall(r"^\s*#\s*define\s+(\w+)", header_text, flags=re.M))
        undefined = set(re.findall(r"^\s*#\s*undef\s+(\w+)", header_text, flags=re.M))
        for function, name, arguments in TARGET_CALL_RE.findall(text):
            if not TARGET_NAME_RE.match(name):
                fail(f"{cmake_file}: target name {name!r} does not fit the catalog format")
            if name in targets:
                fail(f"{cmake_file}: target {name} is declared twice")
            skip = "SKIP_RELEASES" in arguments.split()
            buildable = function.startswith(BUILDABLE_PREFIXES)
            targets[name] = {
                "name": name,
                "directory": cmake_file.parent.name,
                "function": function,
                "mcu": function.removeprefix("target_"),
                "buildable": buildable,
                "skipReleases": skip,
                "enabled": buildable and not skip,
                # Why `build` writes the target as disabled; null for an enabled one.
                "disabledReason": None if buildable and not skip else ("SKIP_RELEASES" if buildable else "not buildable by the service"),
                # Facts from target.h (shared by all targets of the directory):
                "forcedTags": sorted(k for k in tag_keys if k in defined),
                "undefinedTags": sorted(k for k in tag_keys if k in undefined),
                # An I2C driver needs a bus (common_post.h falls back to DEFAULT_I2C_BUS for the
                # pitot and rangefinder buses); the analog airspeed sensor needs the ADC.
                "hasI2C": "USE_I2C" in defined and any(d.startswith("USE_I2C_DEVICE_") for d in defined),
                "hasADC": "USE_ADC" in defined,
                "flashKb": flash_kb(function),
            }
    return [targets[name] for name in sorted(targets)]


def flash_kb(function):
    """Flash size from the STM32 part suffix (…xe = 512 kB, …xg = 1 MB, …xi = 2 MB), if known."""
    m = re.search(r"x([a-z])$", function)
    return {"c": 256, "e": 512, "g": 1024, "i": 2048}.get(m.group(1)) if m else None


def project_version(root):
    m = re.search(r"project\(\s*INAV\s+VERSION\s+([0-9.]+)", (root / "CMakeLists.txt").read_text(encoding="utf-8"))
    return m.group(1) if m else None


def head_commit(root):
    try:
        return subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def source_uses(root, name):
    """Does anything under src/ mention the macro? None when git cannot tell."""
    try:
        result = subprocess.run(
            ["git", "-C", str(root), "grep", "-q", "-w", "-e", name, "--", "src"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except OSError:
        return None
    return {0: True, 1: False}.get(result.returncode)


def source_guard(root, name):
    """Is the macro defined inside '#ifndef <name>' somewhere under src/, so that -D<name>=<number>
    replaces its value instead of clashing with it? None when git cannot tell."""
    try:
        result = subprocess.run(
            ["git", "-C", str(root), "grep", "-q", "-E", "-e", rf"^\s*#\s*ifndef\s+{name}\s*$", "--", "src"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except OSError:
        return None
    return {0: True, 1: False}.get(result.returncode)


def target_header_defines(root, directory, name):
    """How target.h of a target directory defines the macro: "guarded" (inside '#ifndef <name>'),
    "plain", or None when it does not."""
    header = root / "src" / "main" / "target" / directory / "target.h"
    if not header.exists():
        return None
    guards, found = [], None
    for line in strip_c_comments(header.read_text(encoding="utf-8", errors="replace")).splitlines():
        m = DIRECTIVE_RE.match(line)
        if not m:
            continue
        directive, rest = m.groups()
        if directive in ("if", "ifdef", "ifndef"):
            guards.append(rest if directive == "ifndef" else None)
        elif directive == "endif" and guards:
            guards.pop()
        elif directive == "define" and rest.split(None, 1)[0] == name:
            if name not in guards:
                return "plain"
            found = "guarded"
    return found


def scan(root):
    tags, numbers = parse_cloud_tags(root / "src" / "main" / "target" / "common.h")
    targets = parse_targets(root, [t["key"] for t in tags])
    return {
        "version": project_version(root),
        "commit": head_commit(root),
        "tags": tags,
        # Macros of common.h that can be number tags ("type": "int"), with the firmware's own value.
        "numberTags": numbers,
        "targets": targets,
    }


# --- The release file ------------------------------------------------------------


def compile_with_parts(text):
    return [part.strip() for part in text.split(",") if part.strip()]


def key_list(tag, field):
    """A list of tag keys of a tag; empty when the field is missing or malformed (reported elsewhere)."""
    value = tag.get(field, [])
    return value if isinstance(value, list) and all(isinstance(k, str) for k in value) else []


def check_number(tag, errors, warnings):
    """The number part of a tag: "type": "int" with "value" and optional "min" and "max"."""
    key = tag["key"]
    kind = tag.get("type", "switch")
    if kind not in TYPES:
        errors.append(f"tag {key}: type must be one of {', '.join(TYPES)}")
        return
    if kind != "int":
        used = [f for f in ("value", "min", "max") if tag.get(f) is not None]
        if used:
            warnings.append(f'tag {key}: {", ".join(used)} is ignored unless type is "int"')
        return
    numbers = {}
    for field in ("value", "min", "max"):
        number = tag.get(field)
        if number is None:
            continue
        if isinstance(number, bool) or not isinstance(number, int) or not INT_MIN <= number <= INT_MAX:
            errors.append(f"tag {key}: {field} must be a whole number that fits 32 bits")
            return
        numbers[field] = number
    if "value" not in numbers:
        errors.append(f'tag {key}: type "int" needs a "value" to start with')
        return
    low, high = numbers.get("min"), numbers.get("max")
    if low is not None and high is not None and low > high:
        errors.append(f"tag {key}: min is greater than max")
    elif (low is not None and numbers["value"] < low) or (high is not None and numbers["value"] > high):
        errors.append(f"tag {key}: value {numbers['value']} is outside min and max")


def check_override_number(target, override, tag, errors):
    """A target's own "value", "min" and "max" of a number tag; left out = as in the release."""
    own = {f: override[f] for f in ("value", "min", "max") if override.get(f) is not None}
    if not own or tag is None or not override.get("allowed", True):
        return
    if tag.get("type", "switch") != "int":
        errors.append(f"target {target}: tag {tag['key']} is a switch, so its override cannot carry a number")
        return
    problems = []
    check_number({**tag, **own}, problems, [])
    errors.extend(f"target {target}: {problem}" for problem in problems)


def check_text(value, limit, where, errors):
    if not isinstance(value, str):
        errors.append(f"{where} must be text")
    elif len(value) > limit:
        errors.append(f"{where} is longer than {limit} characters")


def is_offered(tag, selected):
    """Can the user pick the tag, given what is selected?"""
    visible = tag.get("visible", "always")
    if visible == "depends":
        return any(k in selected for k in key_list(tag, "dependsOn"))
    return visible != "never"


def resolve_selection(tags, edges, picked):
    """What is really compiled from what was picked, as the service works it out:
    a hidden tag follows its default, a selected tag selects everything it requires, and a
    dependent tag falls out with the tags it depends on unless something requires it."""
    base = {key for key, tag in tags.items() if (bool(tag.get("default")) if tag.get("visible") == "never" else key in picked)}
    while True:
        selected, required, queue = set(base), set(), list(base)
        while queue:
            for other in edges[queue.pop()]:
                required.add(other)
                if other not in selected:
                    selected.add(other)
                    queue.append(other)
        fallen = {
            key for key in base
            if tags[key].get("visible") == "depends" and key not in required and not is_offered(tags[key], selected)
        }
        if not fallen:
            return selected
        base -= fallen


def rule_violations(groups, tags, edges, selected):
    """What a selection breaks. A group rule counts only the tags offered right now (a required
    tag counts as selected); a group with nothing to offer asks for nothing."""
    problems = []
    for key in tags:
        if key not in selected:
            continue
        for other in edges[key]:
            if tags[other].get("visible") == "depends" and not is_offered(tags[other], selected):
                parents = " or ".join(f'"{k}"' for k in key_list(tags[other], "dependsOn"))
                problems.append(f'"{key}" requires "{other}", which is available only with {parents}.')
    for name, selection, group_tags in groups:
        offered = [tag for tag in group_tags if is_offered(tag, selected)]
        if selection == "any" or not offered:
            continue
        count = sum(1 for tag in offered if tag["key"] in selected)
        if selection == "at_least_one" and count == 0:
            problems.append(f'Select at least one option in "{name}".')
        elif selection == "only_one" and count != 1:
            problems.append(f'Select exactly one option in "{name}" ({count} are on).')
    return problems


def unavailable_tags(tags, denied):
    """Tags a target does not have: the denied ones, tags that require a missing tag, and
    dependent tags left without any of the tags they depend on (as the service works it out)."""
    gone = set(denied)
    changed = True
    while changed:
        changed = False
        for key, tag in tags.items():
            if key in gone:
                continue
            depends_on = key_list(tag, "dependsOn")
            if any(k in gone for k in key_list(tag, "requires")) or (
                tag.get("visible") == "depends" and all(k in gone or k not in tags for k in depends_on)
            ):
                gone.add(key)
                changed = True
    return gone


def check_links(all_tags, targets, errors, warnings):
    """The links between the tags, the default selection and what the targets do to them:
    the same checks the service runs on import (validateLinks in packages/selection)."""
    tags = {tag["key"]: tag for _, tag in all_tags}
    before = len(errors)
    for key, tag in tags.items():
        for field in ("requires", "requiresIfAllowed"):
            value = tag.get(field, [])
            if not isinstance(value, list) or any(not isinstance(k, str) for k in value):
                errors.append(f"tag {key}: {field} must be a list of tag keys")
        hard, soft = key_list(tag, "requires"), key_list(tag, "requiresIfAllowed")
        if key in hard + soft:
            errors.append(f"tag {key} cannot require itself")
        for missing in sorted(set(hard + soft) - set(tags)):
            errors.append(f"tag {key} requires {missing}, which is not a tag of the release")
        for both in sorted(set(hard) & set(soft)):
            errors.append(f'tag {key} lists {both} in both "requires" and "requiresIfAllowed"')
        for other in hard + soft:
            if other != key and other in tags and tags[other].get("visible") == "never" and not tags[other].get("default"):
                errors.append(f"tag {key} requires {other}, which is hidden and off, so it could never be met")
    if len(errors) > before:
        return

    edges = {key: key_list(tag, "requires") + key_list(tag, "requiresIfAllowed") for key, tag in tags.items()}
    done, path = set(), []

    def visit(key):
        if key in path:
            return path[path.index(key):] + [key]
        if key in done:
            return None
        path.append(key)
        for other in edges[key]:
            cycle = visit(other)
            if cycle:
                return cycle
        path.pop()
        done.add(key)
        return None

    for key in tags:
        cycle = visit(key)
        if cycle:
            errors.append(f"tags require each other in a circle: {' -> '.join(cycle)}")
            return

    # The default selection, as a request without tags gets it.
    selected = resolve_selection(tags, edges, {key for key, tag in tags.items() if tag.get("default")})
    for key in sorted(selected):
        off = [other for other in edges[key] if not tags[other].get("default")]
        if tags[key].get("default") and off:
            errors.append(f"tag {key} is on by default and requires {', '.join(off)}, which is off by default")
    groups = {}
    for group, tag in all_tags:
        groups.setdefault(id(group), (group["name"].strip(), group.get("selection", "any"), []))[2].append(tag)
    for problem in rule_violations(groups.values(), tags, edges, selected):
        warnings.append(
            f"the default selection breaks a rule: {problem} "
            "The client corrects it on screen, but an API request without tags is rejected."
        )

    # A requirement that a target override makes impossible: the requiring tag is lost there too.
    lost = {}
    for target in targets:
        if not isinstance(target, dict) or not isinstance(target.get("tags"), list):
            continue
        denied = {o.get("key") for o in target["tags"] if isinstance(o, dict) and o.get("allowed", True) is False}
        if not denied:
            continue
        gone = unavailable_tags(tags, denied)
        for key in gone - denied:
            missing = next((k for k in key_list(tags[key], "requires") if k in gone), None)
            if missing:
                lost.setdefault((key, missing), []).append(target.get("name"))
    for (key, missing), names in sorted(lost.items()):
        shown = ", ".join(names[:8]) + (f" and {len(names) - 8} more" if len(names) > 8 else "")
        warnings.append(
            f"tag {key} requires {missing}, which {len(names)} target(s) deny, so {key} is not offered there: {shown}. "
            'Use "requiresIfAllowed" to offer it anyway.'
        )


def check_document(doc, facts):
    """Returns (errors, warnings). Errors are what the service's import rejects or what cannot work."""
    errors, warnings = [], []

    if not isinstance(doc, dict):
        return ["the file must hold a JSON object"], warnings
    if "releases" in doc:
        releases = doc["releases"]
        if not isinstance(releases, list) or not releases:
            return ['"releases" must be a non-empty list'], warnings
        for release in releases:
            if not isinstance(release, dict):
                errors.append("a release must be an object")
                continue
            name = release.get("name")
            if not isinstance(name, str) or not RELEASE_NAME_RE.match(name):
                errors.append(f"release name {name!r} is invalid")
            if not isinstance(release.get("gitRef"), str) or not release["gitRef"]:
                errors.append(f"release {name}: gitRef is missing")
            elif len(release["gitRef"]) > 200:
                errors.append(f"release {name}: gitRef is longer than 200 characters")
            if release.get("status", "draft") not in ("draft", "ready", "disabled"):
                errors.append(f"release {name}: status must be draft, ready or disabled")
            commit = release.get("commit")
            if commit is not None and not (isinstance(commit, str) and COMMIT_RE.match(commit)):
                errors.append(f"release {name}: commit must be a full 40-character lowercase SHA")
            check_release(release, facts, errors, warnings)
    elif "groups" in doc or "targets" in doc:
        check_release(doc, facts, errors, warnings)
    else:
        errors.append('the file has neither "releases" nor "groups"/"targets"')
    return errors, warnings


def check_release(release, facts, errors, warnings):
    groups = release.get("groups", [])
    targets = release.get("targets", [])
    if not isinstance(groups, list) or not isinstance(targets, list):
        errors.append('"groups" and "targets" must be lists')
        return

    all_tags = []
    seen_groups = set()
    for index, group in enumerate(groups):
        if not isinstance(group, dict) or not isinstance(group.get("name"), str) or not group["name"].strip():
            errors.append(f"groups[{index}] needs a name")
            continue
        name = group["name"].strip()
        if name in seen_groups:
            errors.append(f'group "{name}" is listed more than once')
        seen_groups.add(name)
        if len(name) > 100:
            errors.append(f'group "{name}": the name is longer than 100 characters')
        if group.get("selection", "any") not in SELECTIONS:
            errors.append(f'group "{name}": selection must be one of {", ".join(SELECTIONS)}')
        check_text(group.get("description", ""), 500, f'group "{name}": the description', errors)
        tags = group.get("tags", [])
        if not isinstance(tags, list):
            errors.append(f'group "{name}": "tags" must be a list')
            continue
        if not tags:
            warnings.append(f'group "{name}" has no tags; the client will not show it')
        for tag in tags:
            if not isinstance(tag, dict) or not isinstance(tag.get("key"), str) or not KEY_RE.match(tag["key"]):
                errors.append(f'group "{name}": invalid tag key {tag.get("key") if isinstance(tag, dict) else tag!r}')
                continue
            all_tags.append((group, tag))

    keys = [tag["key"] for _, tag in all_tags]
    for key in sorted({k for k in keys if keys.count(k) > 1}):
        errors.append(f"tag {key} is listed more than once (a tag belongs to exactly one group)")
    key_set = set(keys)
    tags_by_key = {tag["key"]: tag for _, tag in all_tags}

    seen_codes = {}
    for group, tag in all_tags:
        key = tag["key"]
        visible = tag.get("visible", "always")
        if visible not in VISIBILITIES:
            errors.append(f"tag {key}: visible must be one of {', '.join(VISIBILITIES)}")
        depends_on = tag.get("dependsOn", [])
        if not isinstance(depends_on, list) or any(not isinstance(k, str) for k in depends_on):
            errors.append(f"tag {key}: dependsOn must be a list of tag keys")
            depends_on = []
        if visible == "depends":
            if not depends_on:
                errors.append(f'tag {key}: visible "depends" needs a non-empty dependsOn')
            if key in depends_on:
                errors.append(f"tag {key} cannot depend on itself")
            for missing in sorted(set(depends_on) - key_set):
                errors.append(f"tag {key} depends on {missing}, which is not a tag of the release")
        elif depends_on:
            warnings.append(f'tag {key}: dependsOn is ignored unless visible is "depends"')
        if not isinstance(tag.get("default", False), bool):
            errors.append(f"tag {key}: default must be true or false")
        check_text(tag.get("description", ""), 500, f"tag {key}: the description", errors)
        compile_with = tag.get("compileWith", "")
        if not isinstance(compile_with, str):
            errors.append(f'tag {key}: compileWith must be text such as "USE_A, USE_B"')
            compile_with = ""
        elif len(compile_with) > 2000:
            errors.append(f"tag {key}: compileWith is longer than 2000 characters")
        for part in compile_with_parts(compile_with):
            if not KEY_RE.match(part):
                errors.append(f"tag {key}: compileWith has an invalid name: {part!r}")
        for name in sorted({key, *compile_with_parts(compile_with)} & RESERVED_DEFINES):
            errors.append(f"tag {key}: {name} is defined for every build and cannot be used here")
        check_number(tag, errors, warnings)
        code = tag.get("code")
        if code is not None:
            if isinstance(code, bool) or not isinstance(code, int) or not CODE_MIN <= code <= CODE_MAX:
                errors.append(f"tag {key}: code must be a whole number from {CODE_MIN} to {CODE_MAX}")
            elif code in seen_codes:
                errors.append(f"tags {seen_codes[code]} and {key} have the same code {code}")
            else:
                seen_codes[code] = key
        if not tag.get("description"):
            warnings.append(f"tag {key} has no description; users will see the bare macro name")

    if all(tag["key"] in key_set and keys.count(tag["key"]) == 1 for _, tag in all_tags):
        check_links(all_tags, targets, errors, warnings)

    seen_targets = set()
    for target in targets:
        item = {"name": target} if isinstance(target, str) else target
        if not isinstance(item, dict) or not isinstance(item.get("name"), str) or not TARGET_NAME_RE.match(item["name"]):
            errors.append(f"invalid target {target!r}")
            continue
        name = item["name"]
        if name in seen_targets:
            errors.append(f"target {name} is listed more than once")
        seen_targets.add(name)
        if not isinstance(item.get("enabled", True), bool):
            errors.append(f'target {name}: "enabled" must be true or false')
        if not isinstance(item.get("cpu", ""), str) or len(item.get("cpu", "")) > 32:
            errors.append(f'target {name}: "cpu" must be text of at most 32 characters')
        if not isinstance(item.get("tags", []), list):
            errors.append(f'target {name}: "tags" must be a list')
            continue
        seen_overrides = set()
        for override in item.get("tags", []):
            if not isinstance(override, dict) or override.get("key") not in key_set:
                errors.append(f"target {name}: override of {override.get('key') if isinstance(override, dict) else override!r}, which is not a tag of the release")
                continue
            if override["key"] in seen_overrides:
                errors.append(f"target {name}: tag {override['key']} is overridden twice")
            seen_overrides.add(override["key"])
            if not isinstance(override.get("allowed", True), bool):
                errors.append(f'target {name}: "allowed" of {override["key"]} must be true or false')
            if override.get("allowed", True) and not isinstance(override.get("default"), bool):
                errors.append(f'target {name}: override of {override["key"]} needs "default": true or false (or "allowed": false)')
            check_override_number(name, override, tags_by_key.get(override["key"]), errors)

    if facts is None:
        return

    # Against the source tree.
    gated = {t["key"] for t in facts["tags"]}
    number_keys = {tag["key"] for _, tag in all_tags if tag.get("type") == "int"}
    stock = {t["key"]: t["value"] for t in facts.get("numberTags", [])}
    unswitchable = warnings if facts.get("allowUnswitchable") else errors
    for key in sorted(number_keys):
        tag = tags_by_key[key]
        if key in gated:
            errors.append(
                f"tag {key} is a number tag, but common.h defines it as a switch inside '#ifndef CLOUD_BUILD'"
            )
        elif facts["root"] is not None and source_uses(facts["root"], key) is False:
            unswitchable.append(f"number tag {key}: nothing under src/ uses the macro, so its number would change nothing")
        elif facts["root"] is not None and source_guard(facts["root"], key) is False:
            unswitchable.append(
                f"number tag {key}: no '#ifndef {key}' guards its #define under src/, so -D{key}=<number> "
                "would redefine the macro and the build fails (warnings are errors)"
            )
        if key in stock and isinstance(tag.get("value"), int) and tag["value"] != stock[key]:
            warnings.append(
                f"number tag {key}: value {tag['value']} differs from the {stock[key]} of common.h, "
                "so a cloud build with the tag selected starts with another number than a stock build"
            )
    for key in sorted(key_set - gated - number_keys):
        (warnings if facts.get("allowUnswitchable") else errors).append(
            f"tag {key} is not defined inside an '#ifndef CLOUD_BUILD' block of common.h; "
            "selecting it would change nothing (or the stock build already has it on)"
        )
    for key in sorted(gated - key_set):
        warnings.append(f"{key} is switchable in common.h but in no group: cloud builds will never have it")
    extras = sorted({p for _, tag in all_tags for p in compile_with_parts(tag.get("compileWith", "") or "") if KEY_RE.match(p)})
    for name in extras:
        if facts["root"] is not None and source_uses(facts["root"], name) is False:
            errors.append(f"compileWith names {name}, which nothing under src/ uses")

    known = {t["name"]: t for t in facts["targets"]}
    for name in sorted(seen_targets - set(known)):
        errors.append(f"target {name} does not exist in src/main/target/*/CMakeLists.txt")
    for name in sorted(set(known) - seen_targets):
        warnings.append(f"target {name} exists in the tree but is missing from the file")
    for target in targets:
        item = {"name": target} if isinstance(target, str) else target
        fact = known.get(item.get("name")) if isinstance(item, dict) else None
        if not fact:
            continue
        if item.get("enabled", True) and not fact["buildable"]:
            warnings.append(f"target {fact['name']} is enabled, but {fact['function']}() is not built by the service")
        overrides = {o["key"]: o for o in item.get("tags", []) if isinstance(o, dict) and "key" in o}
        if facts["root"] is not None and item.get("enabled", True):
            for key in sorted(number_keys):
                if overrides.get(key, {}).get("allowed", True) is False:
                    continue
                if target_header_defines(facts["root"], fact["directory"], key) == "plain":
                    warnings.append(
                        f"target {fact['name']}: target.h defines {key} without an '#ifndef {key}' guard, so a "
                        f"build with the tag fails there on a redefinition; guard the define or give the target "
                        f'the override {{"key": "{key}", "allowed": false}}'
                    )
        for key in fact["forcedTags"]:
            override = overrides.get(key)
            if override is None or not override.get("allowed", True) or override.get("default") is not True:
                warnings.append(
                    f"target {fact['name']}: target.h defines {key} itself, so it is always compiled in; "
                    f'give the target the override {{"key": "{key}", "default": true}}'
                )


# --- Commands ---------------------------------------------------------------------


def load_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except OSError as err:
        fail(str(err))
    except json.JSONDecodeError as err:
        fail(f"{path} is not valid JSON: {err}")


def report(errors, warnings):
    for message in warnings:
        print(f"warning: {message}", file=sys.stderr)
    for message in errors:
        print(f"error: {message}", file=sys.stderr)
    print(f"{len(errors)} errors, {len(warnings)} warnings", file=sys.stderr)
    return 1 if errors else 0


def cmd_scan(args, root):
    facts = scan(root)
    if args.summary:
        targets = facts["targets"]
        print(f"INAV {facts['version']} at {facts['commit']}")
        print(f"{len(facts['tags'])} switchable tags in common.h:")
        for tag in facts["tags"]:
            print(f"  {tag['key']} (line {tag['line']})")
        print(f"{len(facts['numberTags'])} number macros in common.h that can be number tags (own '#ifndef' guard):")
        for tag in facts["numberTags"]:
            print(f"  {tag['key']} = {tag['value']} (line {tag['line']})")
        enabled = [t for t in targets if t["enabled"]]
        print(f"{len(targets)} targets, {len(enabled)} enabled, "
              f"{sum(1 for t in targets if t['skipReleases'])} SKIP_RELEASES, "
              f"{sum(1 for t in targets if not t['buildable'])} not buildable")
        for label, pick in (("force a tag in target.h", "forcedTags"), ("#undef a tag in target.h", "undefinedTags")):
            hits = [t for t in targets if t[pick]]
            print(f"targets that {label}: {len(hits)}")
            for t in hits:
                print(f"  {t['name']}: {', '.join(t[pick])}")
        for label, pick in (("an I2C bus", "hasI2C"), ("USE_ADC", "hasADC")):
            missing = [t["name"] for t in enabled if not t[pick]]
            print(f"enabled targets without {label} in target.h: {', '.join(missing) or 'none'}")
        return 0
    json.dump(facts, sys.stdout, indent=2)
    sys.stdout.write("\n")
    return 0


def cmd_build(args, root):
    facts = scan(root)
    spec = load_json(args.groups)
    if isinstance(spec, list):
        spec = {"groups": spec}
    if not isinstance(spec, dict) or not isinstance(spec.get("groups"), list):
        fail(f'{args.groups} must hold {{"groups": [...]}} (optionally with "targetOverrides")')
    overrides = spec.get("targetOverrides", {})
    if not isinstance(overrides, dict):
        fail('"targetOverrides" must be an object: target name -> list of tag overrides')
    known = {t["name"] for t in facts["targets"]}
    for name in sorted(set(overrides) - known):
        fail(f"targetOverrides names {name}, which is not a target of this tree")

    targets = []
    for target in facts["targets"]:
        enabled = target["enabled"] or (args.include_skipped and target["buildable"])
        own = overrides.get(target["name"], [])
        # The processor as the target_*() call of the board names it, e.g. STM32F405XG.
        item = {"name": target["name"], "cpu": target["mcu"].upper()}
        if not enabled:
            item["enabled"] = False
        if own:
            item["tags"] = own
        targets.append(item)

    release = {"groups": spec["groups"], "targets": targets}
    if args.catalog:
        git_ref = args.git_ref or facts["commit"]
        name = args.name or facts["version"]
        if not git_ref or not name:
            fail("cannot read the version or HEAD; pass --name and --git-ref")
        doc = {"releases": [{"name": name, "gitRef": git_ref, "status": args.status, **release}]}
    else:
        doc = release

    facts["root"] = root
    facts["allowUnswitchable"] = args.allow_unswitchable
    errors, warnings = check_document(doc, facts)
    status = report(errors, warnings)
    if status:
        print("nothing written", file=sys.stderr)
        return status
    text = json.dumps(doc, indent=2, ensure_ascii=False) + "\n"
    if args.output:
        Path(args.output).write_text(text, encoding="utf-8")
        tag_count = sum(len(g.get("tags", [])) for g in spec["groups"])
        written_off = {t["name"] for t in targets if isinstance(t, dict) and t.get("enabled") is False}
        reasons = {}
        for target in facts["targets"]:
            if target["name"] in written_off:
                reasons[target["disabledReason"]] = reasons.get(target["disabledReason"], 0) + 1
        why = ", ".join(f"{count} {reason}" for reason, count in sorted(reasons.items())) or "none"
        print(f"wrote {args.output}: {len(spec['groups'])} groups, {tag_count} tags, {len(targets)} targets "
              f"({len(targets) - len(written_off)} enabled; disabled: {why}; "
              f"{sum(1 for t in targets if isinstance(t, dict) and t.get('tags'))} with overrides)", file=sys.stderr)
    else:
        sys.stdout.write(text)
    return 0


def cmd_validate(args, root):
    doc = load_json(args.file)
    facts = None
    if root is not None:
        facts = scan(root)
        facts["root"] = root
    errors, warnings = check_document(doc, facts)
    return report(errors, warnings)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", help="INAV checkout (default: found from the current directory)")
    commands = parser.add_subparsers(dest="command", required=True)

    p = commands.add_parser("scan", help="print what the source tree offers")
    p.add_argument("--summary", action="store_true", help="short text instead of JSON")

    p = commands.add_parser("build", help="groups file + targets from the tree -> release file")
    p.add_argument("-g", "--groups", required=True, help='JSON with "groups" and optional "targetOverrides"')
    p.add_argument("-o", "--output", help="output file (default: stdout)")
    p.add_argument("--catalog", action="store_true",
                   help='wrap the release in {"releases": [...]} for the Import & export page')
    p.add_argument("--name", help="release name for --catalog (default: version from CMakeLists.txt)")
    p.add_argument("--git-ref", help="tag, branch or full SHA for --catalog (default: SHA of HEAD)")
    p.add_argument("--status", choices=("draft", "ready", "disabled"), default="draft")
    p.add_argument("--include-skipped", action="store_true",
                   help="enable targets marked SKIP_RELEASES instead of listing them disabled")
    p.add_argument("--allow-unswitchable", action="store_true",
                   help="accept tags common.h does not switch yet (a file for trying the GUI only)")

    p = commands.add_parser("validate", help="check a finished file")
    p.add_argument("file")
    p.add_argument("--no-source", action="store_true", help="check the format only, without an INAV checkout")

    args = parser.parse_args()
    if args.command == "validate" and args.no_source:
        root = None
    else:
        root = find_root(Path(args.root).resolve() if args.root else Path.cwd().resolve())
    sys.exit({"scan": cmd_scan, "build": cmd_build, "validate": cmd_validate}[args.command](args, root))


if __name__ == "__main__":
    main()
