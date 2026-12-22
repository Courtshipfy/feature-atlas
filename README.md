# Feature Atlas

English | [简体中文](README.zh-CN.md)

Feature Atlas is a Rider plugin that turns plain C++ code into a **feature map**. You start
from a feature question, see the functions involved in reading order, and see how state and
callers connect across the project. Everything opens in one tool window next to the editor:
read the guide, then double-click to jump into the real source.

![Feature Atlas tool window showing the shopping cart guide](docs/preview.png)

For example, ask: *"Why did removing an item drop the cart discount?"* Open the `cart`
module and the guide answers on one screen: `ApplyDiscount` stores the percent and minimum
subtotal, `RefreshDiscount` keeps the discount active only while the subtotal qualifies,
and `Remove` calls `RefreshDiscount` after shrinking the cart. Double-click a function to
open its line in `Cart.cpp` or `Cart.h`.

## The four views

| View | What it shows |
| --- | --- |
| **Features** | Reading groups built around questions, with an ordered route through the functions. |
| **Files** | The implementation split from the header: `.cpp` functions and `.h` declarations, fields, and types. |
| **State** | Member fields with their direct writers and readers. |
| **Changes** | What changed in the latest scan: changed functions, affected callers and shared-state links, line-shift-only edits, removals, and functions whose fingerprint no longer matches the guide baseline. |

Selecting a function opens a context pane with its note, definition, header declaration,
sections, called-by and calls lists, state writes and reads, and external call sites.
Selecting a field lists direct writes and other references.

## Reading and navigation

- **Follow** (on by default) keeps the panel on the function and section under the caret.
  Unsaved edits pause following and ask you to save.
- **Double-click** or **Enter** jumps to the definition, declaration, or call site;
  **Alt+Enter** traces a function, field, or call site in the context pane without leaving
  the current selection, and **Locate** jumps to the selected target.
- **Search** matches features, sections, functions, state, and `.cpp` line numbers (a number
  or `L12`). **Refresh** re-runs analysis; saving triggers an incremental update shown in
  `Changes`. The module selector opens the first available module by default.

## What each guide covers

- **One class per module.** Each `<project>/.feature-atlas/modules/<id>.json` describes one
  class in a same-name `.h`/`.cpp` pair inside the project. `component` is relative to the
  project root, without extension or leading slash, e.g. `src/Cart` or `src/cart/Cart`.
- **C++ scope.** The engine reads plain C++ header/source pairs; it is not a compiler-grade
  index. Macros, templates, overloads, and indirect cross-file calls may be missed. External
  call sites are matched by receiver name (`receivers` in the module JSON), and inherited
  members are listed only when named in `inherited`.
- **Incremental scans and the guide baseline.** Source is re-read on save, but guide text is
  never rewritten automatically. Function fingerprints live in each module's `baseline`;
  when code changes, the function needs review until a person updates the notes and accepts
  the new fingerprint with `module.mjs baseline --accept`. The baseline detects change, not correctness.

## Requirements

- Windows with Rider 263, and Node.js **22.16 or newer** (no npm install; built-in modules
  only). The plugin runs `C:\Program Files\nodejs\node.exe`; set `FEATURE_ATLAS_NODE` to use
  another binary.
- The plugin and CLI run offline: no account, network call, or upload.
- The optional AI Skill under `skills/` uses your AI provider; its data settings apply.

## Build and install

From this repository in PowerShell:

```powershell
.\Build.ps1
# or point at a specific Rider installation
.\Build.ps1 -RiderHome 'C:\Program Files\JetBrains\Rider 263'
```

The script produces `dist/FeatureAtlas.zip` containing `FeatureAtlas/lib/FeatureAtlas.jar`
and `FeatureAtlas/engine/{worker,index}.mjs`. In Rider, open **Settings → Plugins**, use
the gear menu → **Install Plugin from Disk…**, choose the zip, and restart Rider. The
**Feature Atlas** tool window is on the right.

`.\Build.ps1 -Test` also runs the real integration test against Rider's libraries.
`.\Build.ps1 -Test -PreviewPath docs/preview.png` writes the tool window preview image.

## Try the example

In Rider, open `examples/checkout` as the project root. Open the **Feature Atlas** tool
window on the right and select the `cart` module. In the **Features** view, open the
discount group to see why `Remove` can drop the discount, then double-click `Remove` to
jump to `Cart.cpp`.

The same example from the command line:

```sh
node module.mjs validate cart --root examples/checkout
node module.mjs baseline cart --root examples/checkout
```

`examples/checkout` pairs `src/Cart.h` / `src/Cart.cpp` with
`.feature-atlas/modules/cart.json`, and `src/Checkout.cpp` shows how a caller uses the class.

## Guide your own project

`--root` defaults to the current directory. `--modules` defaults to
`<root>/.feature-atlas/modules`.

```sh
# 1. Draft a module for a class (writes JSON, never overwrites without --force)
node module.mjs scaffold src/Cart Cart --id cart --title Cart --root ../my-project

# 2. Read the real code, then replace the placeholder groups, notes, and sections

# 3. Validate the JSON contract against the source
node module.mjs validate cart --root ../my-project

# 4. Review proposed fingerprints, then accept them
node module.mjs baseline cart --root ../my-project
node module.mjs baseline cart --accept --root ../my-project
```

Open the tool window in your project and click **Refresh**. New modules appear in the
selector, and the first one opens automatically. `validate` exits with code 1 on errors;
warnings ask for review. Add `--dry-run` to `scaffold` to preview without writing.

For the JSON schema, anchor rules, and maintenance workflow, see
[AUTHORING.md](AUTHORING.md). If you use Claude Code or another agent that reads skills,
[skills/feature-atlas/SKILL.md](skills/feature-atlas/SKILL.md) packages the same workflow;
its network and data handling follow that provider's settings.

## Tests

```sh
node --test tests/*.test.mjs
```

`tests/Smoke.java` is a headless Java example of loading the plugin's view classes without Rider.

## Contributing

Issues and pull requests are welcome. Keep changes small and focused, run the tests above,
and update [AUTHORING.md](AUTHORING.md) when the module schema or CLI changes. Please do not
include private project source or guide files in reports.

[MIT](LICENSE)
