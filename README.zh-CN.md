# Feature Atlas（功能地图）

[English](README.md) | 简体中文

Feature Atlas 是一个 Rider 插件，把普通的 C++ 代码整理成**功能地图**：从功能问题出发，
按阅读顺序查看相关函数，同时看到状态和调用方如何在整个项目里关联。所有内容都在编辑器旁的
工具窗口里：先读导读，再双击跳到真实源码。

![Feature Atlas 工具窗口中的购物车导读](docs/preview.png)

比如你问：*“为什么删掉一件商品后购物车折扣没了？”* 打开 `cart` 模块，一屏就能看到答案：
`ApplyDiscount` 保存折扣比例和最低金额，`RefreshDiscount` 只在金额达标时保持折扣生效，
而 `Remove` 在删减商品后会调用 `RefreshDiscount`。双击函数即可跳到 `Cart.cpp` 或 `Cart.h`
的对应行。

## 四个视图

| 视图 | 内容 |
| --- | --- |
| **Features（功能）** | 围绕问题组织的阅读分组，以及按顺序排列的函数阅读路线。 |
| **Files（文件）** | 实现与声明分开看：`.cpp` 函数，以及 `.h` 中的声明、字段和类型。 |
| **State（状态）** | 成员字段及其直接写入者和读取者。 |
| **Changes（改动）** | 最近一次扫描的变化：改动过的函数、受影响的调用方和共享状态关联、仅行号偏移的修改、删除项，以及指纹与导读基线不一致的函数。 |

选中函数后，下方会显示说明、定义、头文件声明、分段、被谁调用、调用了谁、状态写入与读取，
以及外部调用点；选中字段则列出直接写入和其他引用。

## 阅读与导航

- **Follow（跟随）** 默认开启：编辑器光标移动时，面板跟随到当前函数和分段。有未保存修改时
  会暂停跟随并提示保存。
- **双击** 或 **Enter** 跳转到定义、声明或调用点。
- **Alt+Enter** 在当前选中项不变的情况下，于下方追踪该函数、字段或调用点；**Locate** 跳转到
  当前目标。
- **搜索** 匹配功能、分段、函数、状态，以及 `.cpp` 行号（直接输入数字或 `L12`）。
- **Refresh** 按需重新分析。保存文件会触发增量更新，结果显示在 **Changes** 视图。

通过顶部的模块选择器切换模块。未选择时自动打开第一个可用模块；没有内置示例模块。

## 模块与 C++ 范围

- **一个类一个模块。** 每个 JSON 文件位于 `<project>/.feature-atlas/modules/<id>.json`，
  描述项目内一对同名 `.h`/`.cpp` 文件中的一个类。
- **`component` 相对于项目根目录**，不带扩展名和前导斜杠，例如 `src/Cart` 或
  `src/cart/Cart`，可以包含子目录。
- **C++ 范围。** 引擎读取普通 C++ 头文件/源文件对，不是编译器级索引；宏、模板、重载和间接的
  跨文件调用可能识别不到。外部调用点按接收者名称匹配（模块 JSON 中的 `receivers`），继承成员
  只有在 `inherited` 中列出时才显示。
- **增量扫描与导读基线。** 保存后会重新读取源码，但不会自动改写导读文字。函数指纹保存在模块的
  `baseline` 中；代码变化后该函数会被标记为待复核，直到有人更新说明并用
  `module.mjs baseline --accept` 接受新指纹。基线只能发现变化，不能证明说明仍然正确。

## 环境要求

- Windows，Rider 263。
- Node.js **22.16 或更新版本**（无需 npm install，只用内置模块）。插件默认运行
  `C:\Program Files\nodejs\node.exe`，可用环境变量 `FEATURE_ATLAS_NODE` 指定其他路径。
- 插件和 CLI 本身离线运行：不需要账号，不联网，不上传代码。
- `skills/` 下的 AI Skill 为可选功能，由你使用的 AI 提供商执行，遵循其数据设置。

## 构建与安装

在本仓库根目录打开 PowerShell：

```powershell
.\Build.ps1
# 或指定 Rider 安装目录
.\Build.ps1 -RiderHome 'C:\Program Files\JetBrains\Rider 263'
```

脚本生成 `dist/FeatureAtlas.zip`，内含 `FeatureAtlas/lib/FeatureAtlas.jar` 和
`FeatureAtlas/engine/{worker,index}.mjs`。在 Rider 中打开 **Settings → Plugins**，点击齿轮
菜单 → **Install Plugin from Disk…**，选择该 zip 并重启 Rider。**Feature Atlas** 工具窗口位于右侧。

`.\Build.ps1 -Test` 会另外运行基于 Rider 库的真实集成测试；
`.\Build.ps1 -Test -PreviewPath docs/preview.png` 可输出工具窗口预览图。

## 试一试示例

用 Rider 打开 `examples/checkout` 作为项目根，在右侧打开 **Feature Atlas** 工具窗口并选择
`cart` 模块。在 **Features** 视图中打开折扣分组，看看 `Remove` 为什么会取消折扣，然后双击
`Remove` 跳到 `Cart.cpp`。

同一示例的命令行用法：

```sh
node module.mjs validate cart --root examples/checkout
node module.mjs baseline cart --root examples/checkout
```

`examples/checkout` 包含 `src/Cart.h` / `src/Cart.cpp` 和
`.feature-atlas/modules/cart.json`，`src/Checkout.cpp` 演示调用方如何使用这个类。

## 为自己的项目编写导读

`--root` 默认为当前目录，`--modules` 默认为 `<root>/.feature-atlas/modules`。

```sh
# 1. 为类生成草稿（写入 JSON，不带 --force 不会覆盖已有文件）
node module.mjs scaffold src/Cart Cart --id cart --title Cart --root ../my-project

# 2. 阅读真实代码，替换占位的分组、说明和分段

# 3. 对照源码校验 JSON 契约
node module.mjs validate cart --root ../my-project

# 4. 复核待接受的指纹，再接受
node module.mjs baseline cart --root ../my-project
node module.mjs baseline cart --accept --root ../my-project
```

然后在你的项目中打开工具窗口并点击 **Refresh**。新模块会出现在选择器中，第一个自动打开。
`validate` 遇到错误时退出码为 1，警告需要人工复核；`scaffold` 加 `--dry-run` 可只预览不写入。

JSON schema、锚点规则和维护流程见 [AUTHORING.md](AUTHORING.md)。如果你使用会读取 skill 的
代理工具，[skills/feature-atlas/SKILL.md](skills/feature-atlas/SKILL.md) 打包了同一套工作流；
其联网与数据处理遵循该 AI 提供商的设置。

## 测试

```sh
node --test tests/*.test.mjs
```

`tests/Smoke.java` 是一个无头 Java 示例，演示不启动 Rider 加载插件视图类。

## 贡献

欢迎提交 issue 和 pull request。改动尽量小而聚焦，提交前运行上面的测试命令；模块 schema 或
CLI 有变化时请同步更新 [AUTHORING.md](AUTHORING.md)。反馈中请勿附带私有项目源码或导读文件。

[MIT](LICENSE)
