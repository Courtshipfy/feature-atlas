---
name: feature-atlas
description: Build and maintain Feature Atlas reading guides for C++ projects from the real code, using local module.mjs scaffold, validate, and baseline commands to create per-class module JSON files.
---

# Feature Atlas guide authoring

Use this skill when the user wants a Feature Atlas reading guide created or updated for a
C++ class or feature. Feature Atlas is a Rider plugin that renders declarative JSON guides
for same-name `.h`/`.cpp` pairs. The Feature Atlas plugin and Node CLI run locally with
no network, account, or upload. Any AI agent you choose to run this skill is governed by
its model provider's data policy, which you configure.

## Inputs to establish first

- **Plugin repository**: the directory containing `module.mjs` (this skill's repository,
  or a checkout the user points to). Commands below run from there unless stated.
- **Target project root**: the C++ project to document. Its guides live in
  `<target>/.feature-atlas/modules/<id>.json`.
- **Target class**: one class per JSON file, backed by `<target>/<component>.h` and
  `<target>/<component>.cpp`. `component` is relative to the target root, without an
  extension, using forward slashes, for example `src/Cart` or `src/cart/Cart`.
- Node.js 22.16 or newer. No install step.

If any of these is unclear, inspect the working directory or ask the user. Do not guess
a project path, and do not rely on a fixed example module id; there is no default module.

## Workflow

1. **Read the code before writing.** Open the target header and source, plus direct
   callers or callees needed to explain the feature. Identify the problem the class
   solves, its entry point, the state it writes, its guards and failure paths, and the
   observable outcome.

2. **Scaffold a draft** (from the plugin repository):

   ```sh
   node module.mjs scaffold src/Cart Cart --id cart --title Cart --root ../my-project
   ```

   For the bundled example:

   ```sh
   node module.mjs scaffold src/Cart Cart --id cart --title Cart --root examples/checkout
   ```

   `--root` defaults to the current directory. `--modules` defaults to
   `<root>/.feature-atlas/modules`. Other options: `--force` to overwrite an existing
   module after confirming with the user, `--dry-run` to print without writing. The
   scaffold enumerates functions and leaves descriptions empty.

3. **Write the reading route** by replacing placeholders in the module JSON:
   - **Question**: what the class is responsible for and when it runs.
   - **Entry**: where a reader starts.
   - **State changes**: which members are written, by which function, and what reads them.
   - **Boundaries**: guards, early returns, lifetime, ownership, and error paths.
   - **Wrap-up**: the result the caller sees.
   - **Changes**: what to re-check when this class is edited.

   Write user-facing titles and notes in clear English, explaining intent and
   consequences rather than restating code.

4. **Validate** and fix every error; review every warning:

   ```sh
   node module.mjs validate cart --root ../my-project
   ```

   From the target project root with the plugin repository elsewhere:

   ```sh
   node ../feature-atlas/module.mjs validate cart
   node ../feature-atlas/module.mjs validate cart --modules .feature-atlas/modules
   ```

   Errors (non-zero exit) cover schema violations, unknown group or function names, bad
   ids, unmatched anchors, and unreadable components. Warnings cover undocumented or
   missing functions and missing or stale fingerprints.

5. **Review and accept fingerprints**:
   - Run `node module.mjs baseline cart --root ../my-project` to list stale, added,
     removed, or unresolved functions.
   - Read each changed function and update the affected notes and anchors.
   - Ask the user to confirm the guide still matches the code. Only after that human
     review, run `node module.mjs baseline cart --accept --root ../my-project`.
   - Run `validate` again. `--accept` itself refuses to write while validation errors
     exist or a function cannot be located.

## Module JSON contract

One JSON file per class at `<target>/.feature-atlas/modules/<id>.json`; the `id` must
match the file name and `^[a-z0-9]+(?:-[a-z0-9]+)*$`.

```json
{
  "id": "cart",
  "title": "Cart",
  "className": "Cart",
  "component": "src/Cart",
  "groups": [["overview", "Overview", "What does Cart own?", "Class summary.", "Cart Add"]],
  "descriptions": {"overview": {"Cart": "Constructs an empty cart.", "Add": "Adds a line item."}},
  "sections": {"Add": [["overview", "Record the item", "items_.push_back("]]},
  "baseline": {},
  "inherited": [],
  "receivers": []
}
```

- `groups`: non-empty array of `[id, title, question, note, route]`. Group id matches
  `^[a-z][a-z0-9-]*$` and is unique. `route` is space-separated function names in reading
  order, all present in `descriptions`.
- `descriptions`: object of group id to `{functionName: note}`. Every group id must be
  declared; notes must be non-empty. Functions missing here are reported as undocumented.
- `sections`: object of function name to `[group, title, anchor]` tuples. Keys must be
  functions in `descriptions`; group must be declared in `groups`.
- `baseline`: object of function name to 64-character lowercase SHA-256 fingerprint.
  Generated by `baseline --accept`, not hand-written.
- `inherited`: array of inherited member names to show in the field list.
- `receivers`: array of lowercase receiver suffixes used to find external call sites
  such as `cart.Add(...)`; `"cart"` also matches `this->cart`. May be empty.
- `title`, `className`, `component` are non-empty; `component` names the
  `<component>.h`/`<component>.cpp` pair under the target root.

Keep the JSON declarative: names, notes, anchors, and fingerprints only. Never paste
code, file contents, or line numbers. The plugin reads source live.

### Section anchors

Each anchor is a line prefix inside the function body, matched against comment-stripped
code, so use code tokens only. Leading whitespace is ignored unless the anchor itself
begins with a tab, which requires exact indentation. Anchors are matched in listed order,
each search continuing after the previous match, so they must follow source order. Prefer
a short distinctive statement prefix over a whole block; a moved statement surfaces as a
validation error. A section's rendered range ends at the next section's start or the end
of the function.

## Maintenance loop

After C++ edits, run `validate`, inspect each reported finding and affected function,
update the JSON to match the new behaviour, review the `baseline` diff with a human, accept
with `--accept`, then validate again. Fingerprints detect change, not correctness; a clean
result does not prove notes are accurate.

## Rules

- Do not modify business code to fit a guide.
- Do not commit, push, or change version control state on the user's behalf.
- Do not upload, transmit, or paste project source or notes into external services,
  regardless of your model provider's data policy.
- Do not accept a baseline without human review of the changed functions.
- Do not scaffold into or depend on any fixed example module id; each project defines its
  own modules under `.feature-atlas/modules`.
- See `AUTHORING.md` in the Feature Atlas repository for the full authoring guide and the
  `examples/checkout` reference project.
