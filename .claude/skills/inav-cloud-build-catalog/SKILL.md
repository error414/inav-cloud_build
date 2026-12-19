---
name: inav-cloud-build-catalog
description: Generates and updates the INAV Cloud Build release file from an INAV firmware checkout - the JSON with "groups" (compile tags organised in groups, with selection rules, visibility and dependencies; a tag is a switch or a number the user can tune) and "targets" (boards and their per-board tag overrides) that the cloud build admin loads for a release. Use it whenever the user asks to generate, regenerate, update or check the cloud build catalog, release file, groups, compile tags or target list for INAV Cloud Build, wants to make firmware features (drivers, protocols, USE_* macros) switchable or offer them as selectable options in the cloud build, wants a numeric macro (a cache size, a buffer length) to be settable there, or asks which features and boards a cloud build can offer - even if they only say "make the json for the new release" or "add this driver to the cloud build".
---

# INAV Cloud Build catalog

INAV Cloud Build is a service that compiles INAV for one board with the features the user ticks.
It needs to know, per release, **which features can be ticked** and **which boards exist**. That is one
JSON file with two parts, `groups` and `targets`, loaded on the release page of the service's admin
("Load JSON file…") or wrapped in a catalog for its Import & export page.

You produce that file from the firmware source. A script supplies the facts and checks the result;
the part that needs judgement, and is the reason this is a skill and not just a script, is turning a
flat list of C macros into groups a pilot can understand.

## How a tag works, and why it limits what you may list

A cloud build is compiled with `-DCLOUD_BUILD`. In `src/main/target/common.h`, optional features are
wrapped like this:

```c
#ifndef CLOUD_BUILD
#ifndef USE_RANGEFINDER_VL53L0X
#define USE_RANGEFINDER_VL53L0X
#endif
#endif // CLOUD_BUILD
```

So in a cloud build the macro is off until the service passes `-DUSE_RANGEFINDER_VL53L0X`, which it
does for every tag the user selected. Two consequences:

- **Only macros inside such a block can be tags.** A macro defined unconditionally is always on, so
  offering it would be a check box that does nothing. A macro that is not in `common.h` at all is
  simply ignored by the code. `catalog.py validate` treats both as errors.
- **A switchable macro you leave out is gone.** No user can turn it on, so cloud builds silently
  lose that feature. The script warns about each one; either put it in a group or tell the user
  you left it out and why.

### Number tags

A tag can also carry a whole number (`"type": "int"`); the service then passes
`-DTERRAIN_CACHE_GRID=8` instead of a bare `-D`. Such a macro is wrapped differently, and not inside
the `CLOUD_BUILD` block:

```c
#ifndef TERRAIN_CACHE_GRID
#define TERRAIN_CACHE_GRID 5
#endif
```

The macro always has a value: the one from the command line while the tag is selected, the
firmware's own otherwise. Consequences:

- **The guard is mandatory.** Without `#ifndef` around the `#define`, the `-D` redefines the macro
  and the build fails. `catalog.py` refuses a number tag whose macro has no such guard anywhere under
  `src/`, and warns about every board whose `target.h` defines the macro unguarded.
- **Leaving a number macro out loses nothing.** Builds simply use the firmware's value, so there is
  no warning for it. Offer a number only when a user has a real reason to change it.
- **The number is not checked by anyone but you.** Read how the macro is used before choosing `min`
  and `max`: an array size, a divisor, a value that must be a power of two or fit a `uint8_t`. A
  number the code cannot live with compiles and then misbehaves in the air.

Every build also gets `CLOUD_BUILD` and `CLOUD_HASH` (an identifier of the build) from the service
itself; neither can be a tag key or a `compileWith` name.

Warnings are compiler errors in the cloud build (`-Werror`), so a combination of tags that leaves an
unused variable or a missing symbol fails for the user instead of producing a hex. That is what
`compileWith` and `dependsOn` are for (below).

## Workflow

Run the script from inside the INAV checkout (it finds the root itself), or from anywhere with
`catalog.py --root <checkout> <command> …`. `<skill>` is the directory this file is in. The output
files can live wherever the user wants them; nothing has to be written into the checkout.

1. **Collect the facts.**
   ```
   python <skill>/scripts/catalog.py scan --summary
   ```
   It lists the switchable macros with their line in `common.h`, the number macros of `common.h` that
   already have their own `#ifndef` guard (with the firmware's value), and what stands out among the targets
   (boards that force or `#undef` a tag in their `target.h`, boards without an I2C bus or ADC).
   `scan` without `--summary` prints everything as JSON - per target the MCU, flash size where the
   part name tells it, and why it is disabled - for when you need to reason about single boards.

2. **Look at what already exists.** If the user has a previous release file (or you find one in the
   repository), start from it. Group names, descriptions and the order are things somebody already
   decided; keep them, and only add the new macros, drop the ones that left `common.h`, and report
   both. Regenerating from scratch throws that work away and changes what users see for no reason.
   With no previous file, look for wording somebody already chose elsewhere: an older generator
   such as `src/utils/gen_cloud_build_catalog.py` may carry group names and descriptions in its
   tables (its output format is obsolete - take the texts, not the file).

3. **Read the code around each macro you are unsure about.** The name is rarely enough to write a
   good description or to know what a feature needs. `git grep -n -w USE_X -- src` shows where it is
   used: the driver file usually names the hardware and the bus, and the `#if` around it shows which
   other macros must be on. For I2C and SPI sensors also look at
   `src/main/target/common_hardware.c`: there the macro often gates only the registration of the
   device on a bus while the driver itself is compiled regardless. Such a tag still works (the
   sensor is not detected without it) but saves almost no flash - worth a line in your report,
   not a reason to drop it.

4. **Write the groups file** (see "Designing the groups"). Save it next to where the output goes,
   e.g. `cloud-build-groups.json`:
   ```json
   {
     "groups": [ ... ],
     "targetOverrides": { "SOMEBOARD": [{ "key": "USE_X", "allowed": false }] }
   }
   ```
   `targetOverrides` is optional and usually small or empty.

5. **Build the release file.** The target list comes from the tree, so it never has to be typed:
   ```
   python <skill>/scripts/catalog.py build -g cloud-build-groups.json -o cloud-build-release.json
   ```
   Add `--catalog --status draft` (and `--name`, `--git-ref` if the defaults - the version from
   `CMakeLists.txt` and the SHA of HEAD - are not wanted) when the user wants a file for the
   Import & export page instead of the release page. Ask which one they need only if it is not
   clear; the plain release file is the common case.

   The build refuses to write a file with errors. Fix them rather than working around them: they are
   the same checks the service runs on import. Read the warnings too; each is either something to
   fix or something to mention to the user. The ones about links and defaults come back in the
   admin when the file is loaded, so a warning you leave in is one the user will see there.

6. **Leave things as you found them.** Do not commit or create branches unless asked, and keep a
   copy before overwriting a file you did not create (an existing release or groups file is
   somebody's work).

7. **Say what was not verified.** The script checks the file, not the firmware. Whether every
   combination of tags compiles cleanly under `-Werror` is only known after compiling. With an ARM
   toolchain available, the cheap matrix is: all tags off, all on, and each tag alone, for one
   F4 and one H7 board. Without one, say plainly that combinations were judged from the code only.

8. **Report** what you produced: the groups with their rule and tag count, tags added and removed
   compared to the previous file, macros you deliberately left out, what you verified in the code
   and what is only an estimate, target counts (enabled,
   disabled and why), and every override with its reason. The user decides whether the grouping is
   right, so show it compactly instead of making them open the JSON.

`catalog.py validate <file>` runs the same checks on any existing file, for example one the user
edited by hand. Without an INAV checkout, `--no-source` checks the format alone.

## Designing the groups

The exact fields and limits are in `references/format.md`; read it before writing the file. What
follows is how to choose.

**Group by what the pilot is deciding, not by macro prefix.** A group is one question: "which
rangefinder do you have?", "which airspeed sensor?". Macro prefixes are a good first cut
(`USE_PITOT_*`), but check them: a virtual airspeed estimator and a physical sensor driver share a
prefix and may still read better apart. Order groups from the most commonly needed to the most
exotic, and tags inside a group the same way; the file order is the order on screen.

**Write names and descriptions in English**, whatever language the conversation is in: the client
is English and its users are international. **Descriptions name the hardware or the function.** "VL53L0X (I2C)", "Benewake TFmini / TF-Luna
(serial)", not "RANGEFINDER VL53L0X". The key is shown next to the description anyway. Mention the
bus when it helps someone tell whether their board can use it. Keep the group description for
something a user needs to know to choose ("Pick the protocol your GPS module speaks"); leave it
empty when the name says it all.

**Selection rule.** `any` is right for almost every group of drivers, because a board can carry
several and none is also valid. Use `only_one` only when the code really supports exactly one
choice (alternatives that conflict when compiled together, or a mandatory either/or) - the client
then shows a drop-down and the user cannot pick none. Use `at_least_one` only when a build with none
of them cannot work. When in doubt use `any`; a too-strict rule blocks legitimate builds, a
too-loose one costs nothing.

**Defaults.** By default mirror the stock firmware: a macro that a normal build defines is `default:
true`, so someone who changes nothing gets what they would get from a release hex. If the user asks
for a minimal default (smaller firmware, features opt-in), turn them off instead - but keep the
group rules satisfiable: an `only_one` group needs exactly one default, an `at_least_one` group at
least one, otherwise an API request without explicit tags is rejected. The count is taken after the
links are applied (a tag required by a default tag is on, a dependent tag whose parents are off is
not), and the script reports a miss as "the default selection breaks a rule".

**`visible`.**
- `always` - the normal case.
- `depends` with `dependsOn` - a tag that only makes sense with another one, e.g. a tuning option of
  a driver. It appears while at least one listed tag is selected (any group) and is dropped from
  the build when they are all deselected. Use it when the code would not compile, or the option
  would be meaningless, without the parent.
- `never` - not shown; compiled in exactly when `default` is true. Use it for a switchable macro
  that every cloud build should have (or should not have yet) without bothering the user. It keeps
  the decision visible in the file instead of losing the macro silently.

**`requires`** is the opposite direction of `dependsOn`: a tag that cannot work without another tag
which is also useful on its own (MAVLink RC needs MAVLink telemetry; F.Port needs SmartPort
telemetry). Selecting it selects the required tags and locks them, and the screen says which tag
holds them. Do not use it for an optional child - telemetry the user may leave out is `depends` on
its receiver. A board that denies the required tag loses the requiring tag as well; when the tag is
still worth offering there, list the key in `requiresIfAllowed` instead. `references/format.md` has
one example per kind of link.

**Number tags** (`type: int` with `value`, optional `min` and `max`). A number tag is still a tag:
selected or not, with `default`, `visible` and links like any other. Almost always it belongs to a
feature, and then the pair is linked both ways: the feature `requires` the number tag, and the
number tag is `visible: depends` with `dependsOn` the feature and `default: true`. Selecting the
feature then shows the number, selected and locked, with `value` in its field - the lock is on the
check box only, the number stays editable. Never make two tags `depends` on each other; neither
could be picked. Put the number tag right after its feature in the same group, and write the
description as the thing being counted, with its unit ("Terrain tiles kept in memory"), not the
macro name. Set `value` to what the firmware defines, so a build nobody touched equals a stock
build (the script warns when they differ), and take `min` and `max` from the code, not from a
guess; say in your report where each limit comes from. A number that stands alone, with no feature
to switch, is `visible: always`; leave `default` off unless the cloud build should really pass it
every time. A number every cloud build must have fixed is `visible: never` with `default: true`.

**Tag codes** (`code`, optional, 1 to 65535, unique in the release). A code is a number that stands
for the tag, the way Betaflight numbers its build options: the firmware build reads the codes from
the service (`GET /api/releases/{release}/codes`) and generates its `.h` and `.c` files from them.
It has no effect on selection or compilation. A code is a contract with firmware that is already
flying, so when you update an existing file **keep every code exactly as it is**, never give the
code of a removed tag to another one, and give a new tag the next free number above the highest one
in use. Do not invent codes for a file that has none unless the user asks for them; then number the
tags in file order from the start the user names and list the assignments in your report. The
script rejects a code out of range or used twice.

**`compileWith`** is a comma-separated list of extra macros passed to the compiler whenever the tag
is selected. Use it when a tag needs a helper macro that is not itself worth showing. Do not use it
to pull in another tag the user can see - model that with `requires`, or with `dependsOn` on the
other side, so the screen matches what is compiled. Every name must be used somewhere under `src/`; the script checks.

## Targets and overrides

`build` lists every `target_*()` from `src/main/target/*/CMakeLists.txt`. Boards marked
`SKIP_RELEASES` and families the service cannot build (SITL, RP2350) are written as
`"enabled": false` so they stay visible in the admin without being offered; `--include-skipped`
enables the former when the user wants them. Every target is written as an object with its `cpu`,
taken from the `target_*()` call of the board (`target_stm32f405xg(...)` → `STM32F405XG`); the
admin shows it and filters by it, nothing else uses it.

Every target inherits all tags. An override is an exception for one board and belongs in
`targetOverrides` of the groups file. Add one only on evidence from that board's files, and say
which evidence in your report:

- `target.h` defines a tag itself → the driver is always compiled in on that board, whatever the
  user ticks. Give it `{"key": "...", "default": true}` so the screen starts out truthful. The
  script warns until you do.
- The board cannot use a feature (no I2C bus for an I2C-only driver, no ADC for an analog sensor,
  the pin or peripheral is missing) → `{"key": "...", "allowed": false}`. `scan` reports `hasI2C`
  and `hasADC` per target; for anything else read the board's `target.h`. A board that does not
  define `PITOT_I2C_BUS` or `RANGEFINDER_I2C_BUS` is not a board without the feature:
  `common_post.h` falls back to `DEFAULT_I2C_BUS`, so any I2C bus is enough.
- A board with a small flash (see `flashKb`) where the full default set does not fit →
  `{"key": "...", "default": false}` for the expensive ones. Only do this when the user asks or
  when you know the build overflows; do not guess sizes.

- A board needs another number or tighter limits for a number tag (less RAM, a smaller buffer) →
  `{"key": "...", "default": true, "value": 3, "max": 8}`. An override always states `default`
  (repeat the one of the release); `value`, `min` and `max` are each taken from the release when
  left out, and the result has to hold together on that board (`value` within the limits). Base it
  on what the board's memory or its `target.h` says, and name that in the report.
- `target.h` defines a number macro itself without an `#ifndef` guard → a build with the tag fails
  there on a redefinition. The script warns per board: either guard the define in `target.h`
  (a firmware change, see below) and give the board that number as its `value`, or deny the tag
  with `"allowed": false`.

Several targets can share one directory and one `target.h`; the facts apply to all of them, so
repeat the override for each name.

## Making a feature switchable

When the user wants features in the cloud build that `scan` does not list ("add all the
`USE_SERIALRX_*` receivers as options"), the firmware has to change first: the `#define` in
`common.h` gets wrapped in `#ifndef CLOUD_BUILD … #endif`, and whatever depends on it has to keep
compiling when it is off. Read `references/adding-features.md` before you start - it covers how to
find the real dependencies between macros, where each kind of firmware change goes, how the
dependencies turn into `dependsOn`, how a numeric macro becomes a number tag, and what to hand back. It also covers the case where the user
only wants a file with extra tags to try the GUI before the firmware supports them.

This is a firmware change with its own review, so do it only when asked, and keep it apart from a
plain regeneration of the file.
