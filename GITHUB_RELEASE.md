# Antigrative Dashboard v0.12.9

> [!NOTE]
> **Independent Fork (`v0.12.9`):**
> This release is published by the independent fork [`ShZbz/antigravity-dashboard`](https://github.com/ShZbz/antigravity-dashboard), maintained from `v0.8.7` of the MIT-licensed open-source project [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard) (`Copyright (c) 2026 AG Pulse contributors`). Releases from `v0.8.8` onward are independently developed and maintained without affiliation with or endorsement from the original upstream authors.

> [!IMPORTANT]
> **Prebuilt Rust Native Binaries Included (`pulse-accel` & `ag-pulse-statusline`):**
> Both `antigrative-dashboard-0.12.9.zip` and `antigrative-dashboard-ide-0.12.9.vsix` bundle the prebuilt `pulse-accel.<platform>-<arch>.node` addons for all 5 platforms (`win32-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), and the ZIP also ships the standalone `ag-pulse-statusline` CLI binaries under `cli/bin/`. You can disable native acceleration at runtime with `PULSE_DISABLE_NATIVE_ACCEL=1` (falling back seamlessly to pure TypeScript) or roll back to **`v0.11.0`** if needed.

## What's New in v0.12.9

- **Interactive Context Composition & Native Antigravity Visual Styling (`native/pulse-accel`, `src/telemetry/context.ts`, `src/ui/panel-webview/context-card.ts`, `src/ui/theme/*`):**
  - Added read-only WAL Rust N-API `readSqliteContextBreakdownJson` to decode live `ContextWindowMetadata` overhead and conversation segments using strictly whitelisted numeric counts and canonical category keys (zero prompt, path, or tool-name storage).
  - Redesigned the sidebar Context Window card with a two-segment occupancy bar, interactive hover/click SVG composition donut & legend, `Compacted` status badge, and collapsible Instructions & tools / Conversation details; aligned typography (`--font-sans` / `--vscode-font-family`), neutral graphite WCAG AA palettes, and flush embedded sidebar styling with Antigravity; added `Gemini 4 Neon (XHigh)` (`M535`), `Gemini 4 Hydrogen (High)` (`M530`), and `Gemini 4 Carbon (Medium)` (`M437`) model mappings.
- **Main-Window Top-Right Header Quota Rings & Official Palette (`src/ui/shared/quota-rings.ts`, `src/ui/inline-widget/header-quota.*`):**
  - Mirrored Gemini / Claude concentric quota rings and detail popover into the main window's top-right toolbar (with aux-button fallback), decoupled from bottom-bar polling, toggleable via `inlineShowHeaderQuota`, and auto-hiding with smooth reduced-motion-aware transitions only while `antigravity-pulse/panel` is visibly open.
  - Replaced `G`/`C` letters with CSP/Trusted-Types-safe inline SVG brand icons locked inside the `28×28` ring SVG coordinate space (fixing narrow-sidebar `≤ 285px` drift); aligned dark/light quota colors (`#4e7c3d` / `#d08700` / `#b34d48` dark, `#3f7030` / `#a65f00` / `#a83c38` light) and raised the yellow warning threshold from `< 20%` to `< 25%`; fixed `Escape` popover re-open bounce.
- **Independent Bottom-Bar Card Visibility Toggles (`src/contracts/preferences.ts`, `src/ui/panel-webview/settings-popover.ts`, `src/ui/inline-widget/*`, `src/ui/runtime-ui/*`):**
  - Added independent switches (`inlineShowSpeed`, `inlineShowCache`, `inlineShowContext`) in the sidebar settings popover with instant `RuntimeUi.pushPreferences()` CDP sync across Pro and `.antigravity-vertex` windows, collapsing to zero width/gap when all three are turned off without blocking sidebar stats or the Usage modal.
- **Bug Fixes & Installer Hardening (`native/pulse-accel/src/ledger_index.rs`, `src/ui/usage-modal/*`, `src/ui/panel-webview/*`, `manage.py`):**
  - Fixed 24-hour trend chart tooltips always reporting `0 requests` across today, single-day, and multi-day views by tracking `hourRequests` / `todayHourRequests` in both TS and Rust ledger aggregation.
  - Fixed horizontal overflow in the sidebar settings popover with long recording-account options (ellipsis + `title` tooltip, `minmax(0, 1fr)` tracks, contained thin scrollbar) and bounded popover height on short viewports (`640px`).
  - Added Windows locked-`.node` rename-swap replacement and `.node.old.<pid>` cleanup to Python `manage.py` matching `manage.mjs`.

## Downloads

- **App / CLI:** `antigrative-dashboard-0.12.9.zip` and `antigrative-dashboard-0.12.9.zip.sha256`
- **Standalone Antigravity IDE:** `antigrative-dashboard-ide-0.12.9.vsix` and `antigrative-dashboard-ide-0.12.9.vsix.sha256`

> [!IMPORTANT]
> **Standalone IDE Extension ID:** The IDE extension identifier is `shzbz.antigrative-dashboard-ide` (global storage path: `User/globalStorage/shzbz.antigrative-dashboard-ide/`). If migrating from upstream `you-should-know-me.antigrative-dashboard-ide`, quit the IDE, copy `history-v1/`, `usage-v1/`, and `preferences.json` to the new storage folder, and uninstall the old extension before relaunching. See [ide/README.md](ide/README.md).

Details: [full changelog](CHANGELOG.md) · [English README](README.md) · [IDE guide](ide/README.md) · [usage accounting](docs/USAGE.md) · [update verification](docs/UPDATES.md).

---

## 中文发布说明（v0.12.9）

> [!NOTE]
> **独立分支发布（`v0.12.9`）：**
> 本版本由基于原 MIT 协议开源项目 [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard)（`Copyright (c) 2026 AG Pulse contributors`）`v0.8.7` 独立衍生开发与维护的仓库 [`ShZbz/antigravity-dashboard`](https://github.com/ShZbz/antigravity-dashboard) 发布。自 `v0.8.8` 起的所有更新均由当前仓库独立开发与维护，与原上游作者不存在从属或背书关系。

> [!IMPORTANT]
> **已内置 5 平台预编译 Rust 原生引擎：**
> `antigrative-dashboard-0.12.9.zip` 与 `antigrative-dashboard-ide-0.12.9.vsix` 均已直接内置全部 5 个平台（`win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`）的预编译 `pulse-accel.<platform>-<arch>.node` 原生模块，ZIP 内 `cli/bin/` 同步附带独立原生状态栏可执行文件 `ag-pulse-statusline.*`。如需临时关闭原生加速，仍可通过环境变量 `PULSE_DISABLE_NATIVE_ACCEL=1` 无缝切回纯 TypeScript 模式。

### v0.12.9 新增与改进

- **真实上下文窗口构成可视化与原生 AGY 视觉对齐：**
  - Rust 原生引擎新增只读 WAL 上下文分段解码（`readSqliteContextBreakdownJson`），实时区分「指令与工具」与「对话内容」各分类占比（仅保留白名单数值与分类键，绝不落盘任何提示词、路径或工具名）。
  - 重构侧边栏上下文窗口卡片：新增双段占比进度条、可悬停/点击联动环心读数的 SVG 占比环形图及图例、`已压缩` 标签以及默认折叠的明细展开区；自动继承宿主 `--font-sans` / `--vscode-font-family` 字体、统一中性石墨哑光色板与贴边侧边栏样式，移除旧版主控入口与规划额度提示并简化采样模型栏；补全 `Gemini 4 Neon (XHigh)`（`M535`）、`Gemini 4 Hydrogen (High)`（`M530`）与 `Gemini 4 Carbon (Medium)`（`M437`）映射。
- **主窗口右上角额度显示、品牌矢量图标与官方配色对齐：**
  - 在主窗口右上角工具栏镜像展示 Gemini / Claude 双环额度胶囊与悬浮详情（无工具栏页面自动回退挂载至右侧栏按钮旁），与底栏轮询解耦、支持设置弹窗独立开关（`inlineShowHeaderQuota`），仅在右侧辅助栏展开且当前为本插件面板时平滑自动隐藏。
  - 将 `G` / `C` 字母替换为纯 DOM 离线品牌矢量图标（Gemini 四色星芒、Claude 12 芒星）并内嵌于 `28×28` 外环 SVG 坐标系内，消除窄侧栏（`≤ 285px`）半像素偏移；额度绿/黄/红配色对齐官方视觉（暗色 `#4e7c3d` / `#d08700` / `#b34d48`，浅色 `#3f7030` / `#a65f00` / `#a83c38`），黄灯阈值由 `< 20%` 调整为 `< 25%`；修复 `Escape` 关闭额度弹窗回弹与浅色兜底变量。
- **输入框底栏三卡片独立开关与即时推送：**
  - 侧边栏设置弹窗新增底部状态栏「速度 / 缓存 / 上下文」独立开关（`inlineShowSpeed` / `inlineShowCache` / `inlineShowContext`），通过 `RuntimeUi.pushPreferences()` 经 CDP 即时推送至 Pro / Vertex 窗口；全关时零宽度零间距折叠且不影响侧边栏与用量统计弹窗。
- **问题修复与安装器加固：**
  - 在 TS 账本聚合与 Rust 原生索引中补齐小时级请求计数（`hourRequests` / `todayHourRequests`），修复「24 小时用量趋势」悬停提示始终显示 `0 次请求` 的问题。
  - 修复长账号选项导致侧边栏设置弹窗横向溢出及 `+ 添加账号` 按钮被挤出的问题（改为省略号截断 + `title` 悬停完整展示 + 细滚动条），同时约束矮视口下弹窗最大高度避免遮挡设置按钮。
  - 为 Python `manage.py` 补齐 Windows 运行中 `.node` 文件被占用时的 rename-swap 安全替换与旧文件自动清理逻辑。

### 下载产物与迁移说明

- **App / CLI：** `antigrative-dashboard-0.12.9.zip`、`antigrative-dashboard-0.12.9.zip.sha256`
- **独立 Antigravity IDE：** `antigrative-dashboard-ide-0.12.9.vsix`、`antigrative-dashboard-ide-0.12.9.vsix.sha256`

更多说明请参阅 [CHANGELOG.md](CHANGELOG.md)、[中文 README](README.zh-CN.md) 与 [ide/README.md](ide/README.md)。
