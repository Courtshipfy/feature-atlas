# Authoring Feature Atlas Guides

Feature Atlas turns plain C++ header/source pairs into per-feature reading guides for
Rider. A guide is **declarative data**: one JSON file per class tells the plugin which
functions to show, how to group them, and what each one does. The plugin always reads the
real C++ source, so the guide never stores copies of code or line numbers.

The Feature Atlas plugin and Node CLI run locally with no account, upload, or network
access. If you use an AI agent with this guide, that agent's model provider and data
policy are configured by you.

## Before you start

- Node.js **22.16 or newer** (the CLI uses only built-in modules; nothing to install).
- A C++ project with same-name header/source pairs, for example `src/Cart.h` and
  `src/Cart.cpp` at any depth under the project root.
- The plugin repository containing `module.mjs` (this repository, or a checkout of it).

The worked example lives in `examples/checkout`, which pairs `src/Cart.h` / `src/Cart.cpp`
with `.feature-atlas/modules/cart.json`.

## Where files live

| Item | Location |
| --- | --- |
| Module JSON | `<project>/.feature-atlas/modules/<id>.json` |
| Target C++ pair | `<project>/<component>.h` and `<project>/<component>.cpp` |
| `component` field | Path relative to the project root, no extension, forward slashes, e.g. `src/Cart` |

- **One JSON per class.** The JSON `id` must equal the file name (without `.json`) and
  match `^[a-z0-9]+(?:-[a-z0-9]+)*$`.
- `component` may contain subdirectories, for example `src/cart/Cart`.
- `--root` is the target project root. It defaults to the current working directory.
- `--modules` is the module directory. It defaults to `<root>/.feature-atlas/modules`.
- When no module is selected, the plugin opens the first available module; there is no
  reserved example module id.

## Commands

Run the commands from the plugin repository unless noted. `--root` and `--modules` work
with every command.

### 1. Scaffold a draft

```sh
node module.mjs scaffold src/Cart Cart --id cart --title Cart --root examples/checkout
```

Run against any other project:

```sh
node module.mjs scaffold src/Cart Cart --id cart --title Cart --root ../my-project
```

- `<component>` is required; `[className]` is optional when the class can be inferred
  from the header, so pass it when unsure.
- `--id` and `--title` are optional; `--id` defaults to a kebab-case form of the file
  name.
- `--modules <dir>` writes somewhere other than `<root>/.feature-atlas/modules`.
- `--dry-run` prints the draft without writing. Existing files are never overwritten
  without `--force`.
- The draft lists the class's functions and leaves every description empty. It is not a
  finished guide.

### 2. Fill in the reading route

Read the actual header and source, then replace the scaffold's placeholders. Write the
guide around how a reader should move through the feature:

1. **Question** - what problem the class solves and when it runs.
2. **Entry** - the public function or callback where reading starts.
3. **State changes** - which members are written, by which function, and what later reads
   depend on them.
4. **Boundaries** - guards, early returns, ownership, lifetime, and failure paths.
5. **Wrap-up** - the outcome a caller observes after the route completes.
6. **Changes** - what a future editor must re-check when touching the class.

Titles and notes are user-facing; write them in clear English. Explain purpose and
consequences ("why"), not a line-by-line translation of the code.

### 3. Validate

```sh
node module.mjs validate cart --root examples/checkout
```

From the target project root, with the plugin repository elsewhere:

```sh
node ../feature-atlas/module.mjs validate cart
node ../feature-atlas/module.mjs validate cart --modules .feature-atlas/modules
```

Validation checks the JSON contract and cross-checks it with the real code:

- **Errors** (exit code 1) block delivery: malformed fields, invalid ids, duplicate group
  ids, route or section names missing from `descriptions`, anchors that do not match, or
  a component/class that cannot be read.
- **Warnings** (exit code 0) ask for review: function not found, undocumented functions,
  missing or stale baseline fingerprints, duplicate function notes.

Resolve errors and review every warning before considering the guide done.

### 4. Review and accept fingerprints

```sh
node module.mjs baseline cart --root examples/checkout
```

This is read-only and lists functions whose fingerprint is stale, added, removed, or
unresolved. After reading each changed function and updating its notes and anchors, accept
the new fingerprints:

```sh
node module.mjs baseline cart --accept --root examples/checkout
```

- `--accept` refuses to write while validation errors exist or a function cannot be
  resolved.
- A fingerprint covers a function's declaration and body with whitespace and blank lines
  normalized. It detects change, not correctness.
- **Never accept blindly.** A human must review the changed code and the guide text first.
  A matching baseline is not proof that the description is still accurate.

Finish with `validate` again; a clean result has `OK` or warnings you have consciously
reviewed.

## JSON schema

```json
{
  "id": "cart",
  "title": "Cart",
  "className": "Cart",
  "component": "src/Cart",
  "groups": [
    ["overview", "Overview", "What does Cart own?", "Summary of the class.", "Cart Add"],
    ["state", "State changes", "Where does the total change?", "Writes to members.", "Add Remove"]
  ],
  "descriptions": {
    "overview": {"Cart": "Constructs an empty cart.", "Add": "Adds a line item."},
    "state": {"Add": "Appends an item and updates the item count.", "Remove": "Drops an item and recomputes."}
  },
  "sections": {
    "Add": [["state", "Record the item", "items_.push_back("]]
  },
  "baseline": {
    "Add": "<64 lowercase hex characters>"
  },
  "inherited": [],
  "receivers": ["cart"]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | Module id; must equal the file name and follow the id pattern above. |
| `title` | yes | Non-empty display name shown in the module list. |
| `className` | yes | C++ class declared in the header; a valid identifier. |
| `component` | yes | Header/source path relative to the project root, without `.h`/`.cpp`. |
| `groups` | yes | Non-empty array of `[id, title, question, note, route]` tuples. |
| `descriptions` | yes | Object keyed by group id, then by function name, with a non-empty note. |
| `sections` | yes | Object keyed by function name, each an array of `[group, title, anchor]` tuples. May be `{}`. |
| `baseline` | yes | Object keyed by function name, each a 64-character lowercase SHA-256 hex string. May be `{}` until accepted. |
| `inherited` | yes | Array of inherited member names to list; may be `[]`. |
| `receivers` | yes | Array of lowercase receiver suffixes used to find external call sites; may be `[]`. |

Field rules in detail:

- **groups** - `id` matches `^[a-z][a-z0-9-]*$` and is unique; `title`, `question`, `note`,
  and `route` are non-empty. `route` is a space-separated list of function names in
  reading order; every name must appear in `descriptions`.
- **descriptions** - every group id must be declared in `groups`. List every class member
  a reader should understand; functions absent from `descriptions` are reported as
  undocumented. The same function may appear in several groups, but that raises a
  warning.
- **sections** - keys must be functions already in `descriptions`; each tuple's group must
  exist in `groups`. Use sections to break a long function into labelled steps.
- **baseline** - keys are function names from `descriptions`; values are generated by
  `baseline --accept`, not written by hand.
- **inherited** - add names of base-class members you want visible in the field list. The
  plugin still only shows direct references inside this component.
- **receivers** - the plugin scans other source files for calls such as `cart.Add(...)`.
  A receiver entry is matched as a case-insensitive suffix of the expression before the
  call, so `"cart"` matches `cart` and `this->cart`. Leave empty to skip external call
  scanning.

### Declarative data rules

- Store names, questions, notes, anchors, and fingerprints only. Never paste C++ code,
  line numbers, or file contents into the JSON; the plugin reads the source live and line
  numbers move.
- The guide describes one class and its same-name header/source pair. Put separate
  classes in separate JSON files.
- Keep notes aligned with behaviour: if you change a note, change the anchor or baseline
  only when the code itself changed.

### Section anchors

An anchor locates a statement inside a function body when the plugin renders that
function's sections:

- An anchor is matched against **comment-stripped code**, so use code tokens only; a
  comment or string literal will not match.
- Matching is by line prefix. Leading whitespace is ignored unless the anchor itself
  starts with a tab, in which case indentation must match exactly.
- Anchors are matched **in order** within the function, each search starting after the
  previous hit. Anchors must follow the order statements appear in the source.
- Pick a short, distinctive prefix of the statement that starts the step (for example
  `if (items_.empty())` or `return total_`), not a whole block. If the statement moves,
  `validate` reports the anchor that no longer matches.
- The section's rendered content runs from its statement to the next section's statement
  (or the end of the function).

## Maintaining a guide after code changes

1. Run `validate` for the module.
2. Read every reported change: undocumented functions, stale or missing fingerprints,
   broken anchors, and functions the plugin flags as affected.
3. Update `groups`, `descriptions`, `sections`, `inherited`, and `receivers` to match the
   new behaviour.
4. Run `baseline` without `--accept` and review the diff with a human.
5. Only then run `baseline --accept` and `validate` again.

## Ground rules

- Do not modify business code to fit the guide. If the C++ is wrong or hard to follow,
  report it; the guide describes the code as it is.
- Do not commit or push on the user's behalf. `module.mjs` only reads source and writes
  module JSON files; version control stays with the user.
- Do not upload project data, source, or notes anywhere, regardless of your model
  provider's data policy. The plugin and CLI store all analysis locally;
  `.feature-atlas/modules` belongs in the project, so ignore only private build and editor
  files in `.gitignore`.
- Scaffold output is a starting point. Every description, group, and section should be
  written by someone who has read the actual code.

## Worked example: `examples/checkout`

From the plugin repository:

```sh
node module.mjs validate cart --root examples/checkout
node module.mjs baseline cart --root examples/checkout
```

The example module is stored at `examples/checkout/.feature-atlas/modules/cart.json` and
points at `examples/checkout/src/Cart.h` and `examples/checkout/src/Cart.cpp`. Use it as
a format reference, then scaffold and author guides for the user's own project.
