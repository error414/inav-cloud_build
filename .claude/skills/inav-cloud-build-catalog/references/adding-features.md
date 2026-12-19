# Making firmware features switchable

Read this when the task is to offer features in the cloud build that `catalog.py scan` does not list
yet. It means changing the firmware first, then the groups. The order below matters: the
dependencies you find in step 1 decide both the firmware change and the shape of the groups.

## 1. Find what each macro depends on - from the code, not the name

For every macro the user named (or every macro of the area, e.g. all `USE_SERIALRX_*`):

- `git grep -n -w USE_X -- src` - where it is used and which `#if` wraps each use.
- **Look for calls into another module that have no guard.** Which symbols does the file use, and
  under which macro are those symbols defined? That is a dependency, and it is the kind that
  compiles fine today (both are always on) and ends in a link error the first time a user switches
  one of them off.
- **Check both directions**: A without B, and B without A. Write down which combination cannot
  build; you need the list for `dependsOn` / `requires` and for the hand-compile matrix at the end.
- Check whether `common.h` already switches the macro off for some MCU or flash size, and whether
  any `target.h` defines or `#undef`s it. Those become target overrides.

Skip macros that are not real options: ones the core cannot run without, and ones whose removal
would need changes all over the code. Say which ones you skipped and why.

## 2. Change the firmware, as little as possible

- In `src/main/target/common.h`, wrap the `#define` in `#ifndef CLOUD_BUILD … #endif // CLOUD_BUILD`.
  A normal build is unchanged; a cloud build gets the macro only when the tag is selected.
- A derived dependency ("B makes no sense without A") goes into `src/main/target/common_post.h`:

  ```c
  #if !defined(USE_A)
  #undef USE_B
  #endif
  ```

  That file is included after `target.h`, so it sees the final state. It makes a wrong combination
  harmless instead of a compile error, which protects API clients that do not use the web form.
- When one module serves several parents, do not sprinkle `#if` over every call site. Put
  `static inline` stubs into the parent's header for the case that it is off; the callers stay as
  they are.
- A macro that holds a number the user should be able to set is **not** put into the
  `CLOUD_BUILD` block. Wrap its `#define`, wherever it lives, in a guard of its own name:

  ```c
  #ifndef TERRAIN_CACHE_GRID
  #define TERRAIN_CACHE_GRID 5
  #endif
  ```

  Then look at everything that uses it. If the code only works for some numbers, say so in the
  source with a `_Static_assert` (or `#error`) next to the define; a wrong number then fails the
  build with a clear message instead of producing a hex. Those conditions are your `min` and `max`.
  Check every `target.h` that sets the macro: an unguarded `#define` there has to get the same
  guard, or that board must deny the tag.
- Mind `-Werror`: a `static` function or variable that loses its only user breaks the build. Guard
  it with the same macro as its user.

Leave the changes in the working tree: no commit, no branch, unless the user asks. Do not overwrite
a file you did not create without keeping a copy.

## 3. Put the tags into groups

Follow "Designing the groups" in SKILL.md. For dependencies specifically:

- A tag that only makes sense with another, and that the user may leave out, gets
  `visible: depends` and `dependsOn: [parents]`. Several parents mean "any of them".
- A tag that cannot be built without another tag that is also useful alone gets
  `requires: [that tag]`: the other one is selected and locked for as long as it is needed.
  Check the boards: where the required tag is denied, the requiring tag is not offered either
  (`requiresIfAllowed` keeps it offered).
- `compileWith` is only for a helper macro the user does not see as a tag of its own. Using it to
  pull in a tag that is on screen would make that tag's check box unable to switch it off.
- A macro every cloud build should have, and that no user cares about, is `visible: never` with
  `default: true`.
- A macro that holds a number the user should be able to tune (a cache size, a buffer length) is a
  tag with `type: int`, `value` (the firmware's own number) and, where the code has limits, `min`
  and `max`. The feature it belongs to `requires` it, and the number tag is `visible: depends` on
  the feature with `default: true`. A board that needs another number gets an override with its own
  `value` and limits.
- Keep existing groups, descriptions, order and tag codes (`code`); only add, and list what you
  added or removed. A new tag in a file whose tags have codes gets the next free code above the
  highest one; a code is never changed or reused, because firmware already built reports it.

## 4. Build, check, and say what is left

- Edit the groups file and generate the release file with `catalog.py build`; it must end with
  0 errors. Do not work around an error.
- **Do not compile the firmware** unless asked (it takes long and needs the toolchain). Instead list
  the tag combinations somebody has to compile by hand. Always include "everything off", "everything
  on", for each dependency "parent off, dependent on", for each requirement the requiring tag
  alone (the service adds the required one), and for each number tag its `min` and its `max`
  (also the ones of boards that override them).

## Only testing the admin or the client

Sometimes the user wants a release file with more tags just to try the screens, before the firmware
supports them. Then `build --allow-unswitchable` turns the "not switchable in common.h" errors into
warnings (and `validate --no-source` checks the format alone). Say explicitly that this file is for
the GUI only, and list the tags that do not switch anything yet (number tags whose macro has no
`#ifndef` guard included; those would even fail the build) - loading it for a public release
would offer check boxes that do nothing.

## What to report at the end

- a table of the groups: tag, description, default, `dependsOn` / `requires` / `compileWith`, and
  for a number tag its value and limits with where in the code each limit comes from,
- the firmware changes, file by file,
- target overrides, each with the evidence for it,
- what you verified by reading the code and what is only an estimate,
- macros you left out on purpose, and why,
- the combinations to compile by hand.
