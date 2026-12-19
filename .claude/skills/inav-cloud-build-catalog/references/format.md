# Release file format

Two shapes carry the same content.

**Release file** - loaded on a release page in the admin ("Load JSON file…"). A part that is missing
leaves that part of the release as it is. Nothing is stored until the release is saved, and the
page lists the warnings of the loaded file. A catalog with exactly one release is accepted here
too; only its groups and targets are used.

```json
{
  "groups": [ ... ],
  "targets": [ ... ]
}
```

**Catalog** - for the Import & export page; creates or replaces whole releases.

```json
{
  "releases": [
    { "name": "10.0.0", "gitRef": "10.0.0", "status": "draft", "groups": [ ... ], "targets": [ ... ] }
  ]
}
```

`name`: letters, digits, `.`, `_`, `-`, starting with a letter or digit, at most 64 characters.
`gitRef`: tag, branch or full commit SHA, at most 200 characters. `status`: `draft`, `ready`
(public; the commit is resolved on import) or `disabled`. An optional `commit` holds the full
40-character SHA in lower case.

What the import does with a release of the file:

- A release that exists (same `name`) is **replaced as a whole**: its groups, tags, targets and
  overrides become what the file says. Unlike on the release page, a missing `groups` or `targets`
  empties that part, so a catalog always carries both.
- `status` and `commit` are the exception: left out, they keep their current value (a new release
  starts as `draft`).
- Releases that are not in the file stay untouched.
- An error rejects the whole file and nothing is saved. Warnings are listed per release after the
  import.

## Groups

```json
{
  "name": "Rangefinder",
  "description": "",
  "selection": "any",
  "tags": [ ... ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Shown as the heading. Unique in the release, at most 100 characters. |
| `description` | no | Shown under the heading. At most 500 characters. |
| `selection` | no | `any` (default, no restriction), `at_least_one`, `only_one` (exactly one; shown as a drop-down). |
| `tags` | no | In the order they are shown. A group without tags is not shown. |

A rule counts only the tags that can be picked at that moment: hidden tags and dependent tags whose
condition is not met do not count, and a group with nothing to offer requires nothing. A tag that is
selected because another tag requires it counts as selected.

## Tags

```json
{
  "key": "USE_RANGEFINDER_VL53L0X",
  "description": "VL53L0X (I2C)",
  "default": true,
  "compileWith": "",
  "visible": "always",
  "dependsOn": [],
  "requires": [],
  "requiresIfAllowed": [],
  "type": "switch"
}
```

| Field | Required | Meaning |
|---|---|---|
| `key` | yes | The C macro passed as `-D<key>` (`-D<key>=<number>` for a number tag): letters, digits, `_`, not starting with a digit, at most 64 characters. Unique in the whole release - a tag belongs to exactly one group. |
| `description` | no | What the user reads. At most 500 characters. Without it the bare key is shown. |
| `default` | no | Selected when the page opens, and used when an API client sends no tags. Default `false`. |
| `compileWith` | no | Text with extra macros separated by commas, e.g. `"USE_A, USE_B"`, at most 2000 characters. Added to the compilation whenever the tag is selected. They need not be tags. |
| `visible` | no | `always` (default), `never`, or `depends`. |
| `dependsOn` | for `depends` | Keys of other tags of the release, from any group. The tag is offered while **at least one** of them is selected. Not itself. Ignored for other values of `visible`. |
| `requires` | no | Keys of other tags of the release, from any group. While this tag is selected, **all** of them are selected too and the user cannot deselect them. Not itself, no circles. |
| `requiresIfAllowed` | no | The same, but only on boards that have the required tag (see below). A key goes into one of the two lists, not both. |

| `type` | no | `switch` (default) or `int`, a tag that carries a whole number (see Number tags). |
| `value` | for `int` | The number the tag starts with, and is compiled with when the user or the API client gives none. |
| `min`, `max` | no | For `int`: the smallest and largest number the user may enter. Left out or `null` = no limit on that side. |
| `code` | no | A whole number from 1 to 65535 that stands for the tag, unique in the release (see Tag codes). Left out or `null` = no code. |

`never`: the user never sees the tag; it is compiled in exactly when `default` is true.

`CLOUD_BUILD` and `CLOUD_HASH` are defined for every build by the service itself, so neither can be a
tag key or a `compileWith` name.

### Tag codes

A tag of either type may carry a `code`, the way Betaflight numbers its build options: a number
the firmware can store and report where the macro name would not fit. It changes nothing about how
the tag is selected or compiled. The firmware build reads the codes of the whole release from
`GET /api/releases/{release}/codes` (`{ "tags": [{ "key": "USE_GPS", "code": 4097 }] }`), or only
those of the tags one board has, hidden ones included, from
`GET /api/releases/{release}/targets/{target}/codes`, and generates its `.h` and `.c` files from them.

Once a release is out, keep the code of a tag as it is: a firmware built earlier still reports the
old number. Do not reuse the code of a removed tag for another one.

### Number tags

A tag with `"type": "int"` is still a tag like any other: it is selected or not, it has `default`,
`visible`, `dependsOn` and `requires`, it counts in the rule of its group and a board can deny it.
On top of that it has a number. While the tag is selected it is compiled as `-D<key>=<number>`;
while it is not, nothing is passed and the firmware uses its own value.

```json
{ "key": "USE_TERRAIN", "description": "Terrain data from the SD card", "requires": ["TERRAIN_CACHE_GRID"] },
{
  "key": "TERRAIN_CACHE_GRID", "description": "Terrain tiles kept in memory",
  "default": true, "visible": "depends", "dependsOn": ["USE_TERRAIN"],
  "type": "int", "value": 5, "min": 1, "max": 20
}
```
Terrain cannot be built without a cache size, so it requires the number tag; the number makes no
sense without terrain, so it depends on it. Selecting `USE_TERRAIN` shows the cache size, selected
and locked, with 5 in its field.

- A link locks only whether the tag is selected. The **number can always be changed** while the tag
  is built, also when another tag requires it.
- `value`, `min` and `max` are whole numbers that fit 32 bits (negative ones included); `value` has
  to lie within `min` and `max`.
- A hidden number tag (`visible: never`, `default: true`) is a fixed `-D<key>=<value>` for every build.
- In the API the number travels with the key: `"tags": ["USE_TERRAIN", "TERRAIN_CACHE_GRID=8"]`.
  Without `=8` the tag takes its `value`. A number outside the limits, or a number for a switch,
  is rejected. The job lists the tag the same way, so its `tags` can be sent again as they are.
- A board can have its own number and limits (see Targets), e.g. a smaller cache where memory is
  short. The page and the API then work with the numbers of that board.
- The firmware must let the macro be set from outside (`#ifndef TERRAIN_CACHE_GRID` around its own
  `#define`), otherwise the compiler reports a redefinition and the build fails.
- Do not make two tags `depends` on each other; neither could ever be picked. One side of such a
  pair is `requires`.

Dependencies chain: if A depends on B and B on C, deselecting C removes B and with it A.

### Links between tags

There are two links, and they point in opposite directions:

| | `dependsOn` on the child | `requires` on the tag that needs something |
|---|---|---|
| Says | "I can be picked only with one of these" | "with me, all of these are compiled" |
| Several keys | any of them (OR) | all of them (AND) |
| The other tag | stays free; the child comes and goes with it | is selected and locked; the screen says by whom |
| After deselecting | the child drops out of the build | the required tag returns to what the user had set |

Use `dependsOn` for an optional child, `requires` for a mandatory companion that is also useful on
its own:

```json
{ "key": "USE_TELEMETRY_CRSF", "visible": "depends", "dependsOn": ["USE_SERIALRX_CRSF"] }
```
CRSF telemetry can be compiled only with the CRSF receiver, and the user may leave it out.

```json
{ "key": "USE_TELEMETRY_SRXL", "visible": "depends", "dependsOn": ["USE_SERIALRX_SPEKTRUM", "USE_SERIALRX_SRXL2"] }
```
Two parents: offered while either receiver is selected.

```json
{ "key": "USE_SERIALRX_MAVLINK", "requires": ["USE_TELEMETRY_MAVLINK"] }
```
MAVLink RC cannot work without MAVLink telemetry, which the user can also pick alone.

```json
{ "key": "USE_SERIALRX_FPORT",  "requires": ["USE_TELEMETRY_SMARTPORT"] },
{ "key": "USE_SERIALRX_FPORT2", "requires": ["USE_TELEMETRY_SMARTPORT"] }
```
A shared companion stays locked until the last tag that requires it is deselected.

```json
{ "key": "USE_TELEMETRY_CRSF", "visible": "depends", "dependsOn": ["USE_SERIALRX_CRSF"] },
{ "key": "USE_MSP_OVER_TELEMETRY", "visible": "depends", "dependsOn": ["USE_TELEMETRY_CRSF", "USE_TELEMETRY_SMARTPORT"] }
```
A chain: deselecting the CRSF receiver removes its telemetry and, unless SmartPort is selected, MSP
over telemetry. Requirements chain too: if A requires B and B requires C, A selects both.

The links hold in any combination and across groups. Rules that follow:

- A required tag is selected whatever its own `default` is, but a tag that is on by default must not
  require one that is off by default (the default selection would contradict the file).
- A required tag must not be `never` with `default: false`; it could never be met.
- If a required tag is itself `depends`, the tags it depends on have to be selected as well,
  otherwise the build is refused with a message naming them.
- A request through the API is completed by the same rules: required tags are added, a dependent tag
  whose parents are missing is dropped, a hidden tag follows its default. A request that still
  breaks a group rule is rejected, and so is one that names a tag the board does not have. The job
  lists the tags it was really built with.

### The default selection

The defaults of all tags, completed by the rules above, are what the page opens with and what an API
request without tags is built with. They should satisfy every group rule (`only_one`: exactly one
offered tag on, `at_least_one`: one or more). If they do not, the file is still accepted with the
warning "The default selection breaks a rule: …": the client corrects the selection on screen (an
`only_one` group takes its default tag, otherwise the first one), but an API request without tags
is rejected. Treat the warning as something to fix.

### Links and boards

A board can deny a tag (`"allowed": false`, see Targets). What that does to the links:

- **`dependsOn`**: a child is not offered on a board that has none of its parents. A parent is
  offered as usual on a board that denies the child (SBUS without S.BUS2 telemetry on F4).
- **`requires`**: a tag is not offered on a board that denies a tag it requires - without its
  companion it could not work there. The import warns and names the boards.
- **`requiresIfAllowed`**: the tag is offered on such a board anyway, just without the companion; on
  every other board it behaves like `requires`. Use it when the companion is wanted but not vital.
- **`compileWith`**: a macro that is a tag the board does not have is left out of the compilation.

Omit a field to get its default; the examples above spell them out only to show them. Writing a
default out explicitly is accepted too.

## Targets

A target is its name, or an object when it has a CPU, is disabled or has overrides:

```json
"targets": [
  "MATEKF405",
  { "name": "MATEKF722", "cpu": "STM32F722XE" },
  { "name": "KAKUTEH7", "enabled": false },
  { "name": "SPEEDYBEEF405V3", "tags": [
      { "key": "USE_RANGEFINDER_VL53L0X", "allowed": false },
      { "key": "USE_PITOT_MS4525", "default": false }
  ] }
]
```

Names: letters, digits and `_`, at most 64 characters, each once.

`cpu` is the processor of the board (at most 32 characters, empty or left out = not known). It is
only shown and filtered by in the administration. `catalog.py build` fills it in for every target
from the `target_*()` call of the board, e.g. `target_stm32f405xg(...)` gives `STM32F405XG`.

A target offers every tag of the release. `tags` lists only the exceptions:

- `{ "key": K, "allowed": false }` - the tag does not exist for this board.
- `{ "key": K, "default": true }` or `false` - offered, with the board's own default.

An allowed override must state `default`; there is no "allowed, default as in the release" entry -
that is simply the absence of an override. `K` must be a tag of the release.

An allowed override of a number tag may also carry `value`, `min` and `max`, the board's own number
and limits:

```json
{ "key": "TERRAIN_CACHE_GRID", "default": true, "value": 3, "max": 8 }
```

Each of the three is taken from the release when left out (or `null`), so an override can move a
limit but not remove one. The result has to make sense on that board: `value` within `min` and
`max`, `min` not above `max`. Lowering `max` below the release's `value` therefore needs a new
`value` too. On a switch the three fields are an error; on a denied tag they are ignored.

## The groups file for `catalog.py build`

The same `groups`, plus the overrides keyed by target name; `build` turns it into the release file
by adding every target of the source tree. An override has the shape described under Targets,
numbers of a number tag included.

```json
{
  "groups": [ ... ],
  "targetOverrides": {
    "SPEEDYBEEF405V3": [
      { "key": "USE_RANGEFINDER_VL53L0X", "allowed": false },
      { "key": "TERRAIN_CACHE_GRID", "default": true, "value": 3, "max": 8 }
    ]
  }
}
```

## What `catalog.py` checks against the source

| Tag | Has to hold in the checkout |
|---|---|
| switch | Its `#define` sits inside an `#ifndef CLOUD_BUILD` block of `common.h`. |
| number (`type: int`) | The macro is used under `src/`, its `#define` sits inside `#ifndef <key>` (anywhere under `src/`), and it is not also a switch of `common.h`. |

Both are errors, or warnings with `--allow-unswitchable`. Further warnings: a number tag whose
`value` differs from the one in `common.h`, and a board whose `target.h` defines a number macro
without the guard while the tag is allowed there.
