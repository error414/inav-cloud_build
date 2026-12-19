# Release file format

Two shapes carry the same content.

**Release file** - loaded on a release page in the admin ("Load JSON file…"). A part that is missing
leaves that part of the release as it is.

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

`name`: letters, digits, `.`, `_`, `-`, at most 64 characters. `gitRef`: tag, branch or full commit
SHA. `status`: `draft` (default), `ready` (public; the commit is resolved on import) or `disabled`.
An optional `commit` holds the full 40-character SHA.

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

A rule counts only the tags on screen at that moment: hidden tags and dependent tags whose condition
is not met do not count, and a group with nothing to show requires nothing.

## Tags

```json
{
  "key": "USE_RANGEFINDER_VL53L0X",
  "description": "VL53L0X (I2C)",
  "default": true,
  "compileWith": "",
  "visible": "always",
  "dependsOn": []
}
```

| Field | Required | Meaning |
|---|---|---|
| `key` | yes | The C macro passed as `-D<key>`: letters, digits, `_`, not starting with a digit, at most 64 characters. Unique in the whole release - a tag belongs to exactly one group. |
| `description` | no | What the user reads. At most 500 characters. Without it the bare key is shown. |
| `default` | no | Selected when the page opens, and used when an API client sends no tags. Default `false`. |
| `compileWith` | no | Text with extra macros separated by commas, e.g. `"USE_A, USE_B"`. Added to the compilation whenever the tag is selected. They need not be tags. |
| `visible` | no | `always` (default), `never`, or `depends`. |
| `dependsOn` | for `depends` | Keys of other tags of the release, from any group. The tag is offered while **at least one** of them is selected. Not itself. Ignored for other values of `visible`. |

`never`: the user never sees the tag; it is compiled in exactly when `default` is true.

Dependencies chain: if A depends on B and B on C, deselecting C removes B and with it A.

Omit a field to get its default; the examples above spell them out only to show them. Writing a
default out explicitly is accepted too.

## Targets

A target is its name, or an object when it is disabled or has overrides:

```json
"targets": [
  "MATEKF405",
  { "name": "KAKUTEH7", "enabled": false },
  { "name": "SPEEDYBEEF405V3", "tags": [
      { "key": "USE_RANGEFINDER_VL53L0X", "allowed": false },
      { "key": "USE_PITOT_MS4525", "default": false }
  ] }
]
```

Names: letters, digits and `_`, at most 64 characters, each once.

A target offers every tag of the release. `tags` lists only the exceptions:

- `{ "key": K, "allowed": false }` - the tag does not exist for this board.
- `{ "key": K, "default": true }` or `false` - offered, with the board's own default.

An allowed override must state `default`; there is no "allowed, default as in the release" entry -
that is simply the absence of an override. `K` must be a tag of the release.

## The groups file for `catalog.py build`

The same `groups`, plus the overrides keyed by target name; `build` turns it into the release file
by adding every target of the source tree.

```json
{
  "groups": [ ... ],
  "targetOverrides": {
    "SPEEDYBEEF405V3": [{ "key": "USE_RANGEFINDER_VL53L0X", "allowed": false }]
  }
}
```
