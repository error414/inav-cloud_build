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
DIRECTIVE_RE = re.compile(r"^\s*#\s*(\w+)\s*(.*?)\s*$")
TARGET_CALL_RE = re.compile(r"\b(target_\w+)\s*\(\s*([A-Za-z0-9_]+)([^)]*)\)")

SELECTIONS = ("any", "at_least_one", "only_one")
VISIBILITIES = ("always", "never", "depends")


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


def parse_cloud_tags(path):
    """Macros defined inside '#ifndef CLOUD_BUILD' blocks: [{key, line}] in file order.

    A cloud build compiles with -DCLOUD_BUILD, so these stay undefined until the
    service passes -D<KEY> for the tags the user selected.
    """
    source = path.read_text(encoding="utf-8", errors="replace")
    tags = {}
    stack = []  # True for frames opened by '#ifndef CLOUD_BUILD'
    for number, line in enumerate(strip_c_comments(source).splitlines(), start=1):
        m = DIRECTIVE_RE.match(line)
        if not m:
            continue
        directive, rest = m.groups()
        if directive in ("if", "ifdef", "ifndef"):
            stack.append(directive == "ifndef" and rest == "CLOUD_BUILD")
        elif directive in ("else", "elif"):
            if stack and stack[-1]:
                fail(f"{path}:{number}: #{directive} on an '#ifndef CLOUD_BUILD' block is not supported")
        elif directive == "endif":
            if not stack:
                fail(f"{path}:{number}: unbalanced #endif")
            stack.pop()
        elif directive == "define" and any(stack):
            parts = rest.split(None, 1)
            name = parts[0]
            if len(parts) > 1:
                # The service passes -D<KEY> only; a tag cannot carry a value.
                fail(f"{path}:{number}: {name} has a value, it cannot be a cloud build tag")
            if "(" in name or not KEY_RE.match(name):
                fail(f"{path}:{number}: {name} is not usable as a tag key")
            if name not in tags:
                tags[name] = {"key": name, "line": number}
    if stack:
        fail(f"{path}: unterminated #if block")
    return list(tags.values())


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


def scan(root):
    tags = parse_cloud_tags(root / "src" / "main" / "target" / "common.h")
    targets = parse_targets(root, [t["key"] for t in tags])
    return {
        "version": project_version(root),
        "commit": head_commit(root),
        "tags": tags,
        "targets": targets,
    }


# --- The release file ------------------------------------------------------------


def compile_with_parts(text):
    return [part.strip() for part in text.split(",") if part.strip()]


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
            if release.get("status", "draft") not in ("draft", "ready", "disabled"):
                errors.append(f"release {name}: status must be draft, ready or disabled")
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
        if len(group.get("description", "")) > 500:
            errors.append(f'group "{name}": the description is longer than 500 characters')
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
        if len(tag.get("description", "")) > 500:
            errors.append(f"tag {key}: the description is longer than 500 characters")
        compile_with = tag.get("compileWith", "")
        if not isinstance(compile_with, str):
            errors.append(f'tag {key}: compileWith must be text such as "USE_A, USE_B"')
            compile_with = ""
        for part in compile_with_parts(compile_with):
            if not KEY_RE.match(part):
                errors.append(f"tag {key}: compileWith has an invalid name: {part!r}")
        if not tag.get("description"):
            warnings.append(f"tag {key} has no description; users will see the bare macro name")

    # Rules of the groups against the defaults: a request without tags uses the defaults,
    # and the API rejects it when they break a rule.
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get("tags"), list):
            continue
        always = [t for t in group["tags"] if isinstance(t, dict) and t.get("visible", "always") == "always"]
        on = [t["key"] for t in always if t.get("default")]
        selection = group.get("selection", "any")
        if selection == "only_one" and always and len(on) != 1:
            warnings.append(
                f'group "{group.get("name")}" (only_one) has {len(on)} always-visible tags on by default; make it exactly one'
            )
        if selection == "at_least_one" and always and not on:
            warnings.append(f'group "{group.get("name")}" (at_least_one) has no tag on by default')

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
        seen_overrides = set()
        for override in item.get("tags", []):
            if not isinstance(override, dict) or override.get("key") not in key_set:
                errors.append(f"target {name}: override of {override.get('key') if isinstance(override, dict) else override!r}, which is not a tag of the release")
                continue
            if override["key"] in seen_overrides:
                errors.append(f"target {name}: tag {override['key']} is overridden twice")
            seen_overrides.add(override["key"])
            if override.get("allowed", True) and not isinstance(override.get("default"), bool):
                errors.append(f'target {name}: override of {override["key"]} needs "default": true or false (or "allowed": false)')

    if facts is None:
        return

    # Against the source tree.
    gated = {t["key"] for t in facts["tags"]}
    for key in sorted(key_set - gated):
        errors.append(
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
        if enabled and not own:
            targets.append(target["name"])
            continue
        item = {"name": target["name"]}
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
