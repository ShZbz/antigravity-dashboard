# Antigrative Dashboard v0.12.10

> [!NOTE]
> **Independent Fork (`v0.12.10`):**
> This release is published by the independent fork [`ShZbz/antigravity-dashboard`](https://github.com/ShZbz/antigravity-dashboard), maintained from `v0.8.7` of the MIT-licensed open-source project [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard) (`Copyright (c) 2026 AG Pulse contributors`). Releases from `v0.8.8` onward are independently developed and maintained without affiliation with or endorsement from the original upstream authors.

> [!IMPORTANT]
> **Prebuilt Rust Native Binaries Included (`pulse-accel` & `ag-pulse-statusline`):**
> Both `antigrative-dashboard-0.12.10.zip` and `antigrative-dashboard-ide-0.12.10.vsix` bundle the prebuilt `pulse-accel.<platform>-<arch>.node` addons for all 5 platforms (`win32-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), and the ZIP also ships the standalone `ag-pulse-statusline` CLI binaries under `cli/bin/`. You can disable native acceleration at runtime with `PULSE_DISABLE_NATIVE_ACCEL=1` (falling back seamlessly to pure TypeScript) or roll back to **`v0.11.0`** if needed.

## What's New in v0.12.10

- **Spectrum 4-Color / Native Dual Theme Styles & Redesigned Activity Overview (`src/ui/theme/*`, `src/ui/usage-modal/*`, `src/ui/panel-webview/*`):**
  - Added persisted `themeStyle` (`spectrum` default vs `native` host-matched) toggleable from both the Usage dashboard tab bar and the sidebar settings popover (keeping dark/light polarity synced to the host and the composer strip strictly native), with WCAG AA neutral Zinc dark (`#09090B`/`#141414`/`#1E1E20`) and Alabaster-Slate light palettes synced across Activity, Details, and Sidebar.
  - Upgraded the 4 top KPIs into Bento cards with data-driven SVG trend sparklines (4-color gradient in Spectrum, monochrome accent in Native), fair elapsed-period comparison deltas, and an All-Time origin date stamp (`Since YYYY-MM-DD`).
  - Added a high-density 3-card insight section above the upgraded multi-stop heatmap card: a `30d / Month / All` Cost Estimation bar chart (highlighting the peak-spend day/bucket with a 4-color glow + inset last-24h card), Top Models (`Cost / Tokens` sort, color-synced with Details), Cache Efficiency & Activity (4-color hit-rate bar, `Saved XX.X%` pill, uncached vs actual spend, active/peak day stats), and an enriched selected-day/week breakdown card with direct drilldown CTA.
- **API Cost Estimation Engine & Full-Dimension Cost Attribution (`src/shared/pricing.ts`, `src/ui/usage-modal/pricing-modal.ts`, `src/telemetry/ledger/*`, `native/pulse-accel`):**
  - Added a four-part API pricing calculator (`uncached input`, `cache read`, `cache write`, `output` per 1M tokens) with built-in 2026-12 official standard-tier rates (Gemini 4 / 3.8 / 3.5 / 2.5, Orchestrator, Claude 5.5 / 4.6 / 4.5, GPT-OSS 120B), net cache savings, and honest `—` display for unpriced models.
  - Added a Trusted-Types-safe native `<dialog id="pricing-modal">` (`$ USD` / `¥ CNY` currency & FX rate persistence, quick-add unpriced models, custom model CRUD, reset-to-defaults), single-button `Simple / Detailed` and Y-axis `Tokens ⇄ Cost` toggles, centered `Time` X-axis title, and TS + Rust (`project-ledger-v1.bin` v3) per-model bucket attribution enabling full stacked cost charts and sortable `Est. cost` tables across **By Model**, **By User**, and **Project Stats**.
- **Telemetry Accuracy, Model Aliases & Antigravity `2.39.0` / CLI `1.5.20` Readiness (`src/telemetry/*`, `native/pulse-accel`, `plugin.json`, `docs/PLUGIN_README.md`):**
  - Upgraded Project Stats (L1/L2) in TS and Rust to global cross-file `record.id` deduplication so forked conversations (`/swarm fork`) never double-count inherited prefixes; isolated undated records (`at === null`) out of `1970-01-01` into `unknownTokens`/`unknownRequests`; hardened `ingestRows` monotonic merge, manual usage validation, and safe-integer cache accumulation.
  - Tightened TPS guards (`RATE_VERSION` `3 → 4`): quarantined `< 10ms` non-tool single-chunk flushes (`short-outlier`), stopped empty 429/503 pre-retry entries from discarding valid final turns, and restored missing `context.sampledAt` from step timestamps.
  - Completed 8 verified model placeholder aliases (`m198`, `m299`, `m322`, `m427`, `m461`, `m463`, `m533`, `m537`) plus Gemini 4 host suffixes; added `agy` CLI `1.5.20` cache-rate allowlist parity (TS + Rust); hardened `plugin.json` with native v1 `$schema` and metadata plus auto-synced self-contained `README.md` (`agy plugin validate --strict .` clean on Antigravity `2.39.0`).
- **Major Footprint, Memory & Performance Overhaul + Reliability Fixes (`src/mcp/*`, `src/telemetry/runtime/pulse-ipc-server.ts`, `native/pulse-accel/crates/*`, `tools/build/*`, `compat/update-worker.py`):**
  - Replaced `@modelcontextprotocol/ext-apps` with a zero-dependency SEP-1865 client — shrinking `mcp/apps/usage.html` by **~73%** (`918.5 → ~248 KB`) with 7× faster V8 compile — and added an authenticated loopback `PulseIpcServer` so `pulse-mcp` proxies to the live same-instance sidecar without double-loading the ledger or native addon.
  - Lazy-injected `compat/usage-ui.cjs` over CDP (**-70%** initial Desktop/IDE payload), cut compiled runtime JS/HTML/CSS by **~43%** via safe minification and deployed plugin size by **-59.6%**, reorganized Rust into a 3-crate workspace (`pulse-accel.node` **-28.6%**, `ag-pulse-statusline.exe` **-34.3%**), eliminated sidecar idle I/O churn & UI polling thrash, and fixed 8 latent bugs (including `update-worker.py` MCP sync, preference preservation, POSIX lock race, and strict Trusted-Types CSP cleanup).

## Downloads

- **App / CLI:** `antigrative-dashboard-0.12.10.zip` and `antigrative-dashboard-0.12.10.zip.sha256`
- **Standalone Antigravity IDE:** `antigrative-dashboard-ide-0.12.10.vsix` and `antigrative-dashboard-ide-0.12.10.vsix.sha256`

> [!IMPORTANT]
> **Standalone IDE Extension ID:** The IDE extension identifier is `shzbz.antigrative-dashboard-ide` (global storage path: `User/globalStorage/shzbz.antigrative-dashboard-ide/`). If migrating from upstream `you-should-know-me.antigrative-dashboard-ide`, quit the IDE, copy `history-v1/`, `usage-v1/`, and `preferences.json` to the new storage folder, and uninstall the old extension before relaunching. See [ide/README.md](ide/README.md).

Details: [full changelog](CHANGELOG.md) · [English README](README.md) · [IDE guide](ide/README.md) · [usage accounting](docs/USAGE.md) · [update verification](docs/UPDATES.md).

---

## 中文发布说明（v0.12.10）

> [!NOTE]
> **独立分支发布（`v0.12.10`）：**
> 本版本由基于原 MIT 协议开源项目 [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard)（`Copyright (c) 2026 AG Pulse contributors`）`v0.8.7` 独立衍生开发与维护的仓库 [`ShZbz/antigravity-dashboard`](https://github.com/ShZbz/antigravity-dashboard) 发布。自 `v0.8.8` 起的所有更新均由当前仓库独立开发与维护，与原上游作者不存在从属或背书关系。

> [!IMPORTANT]
> **已内置 5 平台预编译 Rust 原生引擎：**
> `antigrative-dashboard-0.12.10.zip` 与 `antigrative-dashboard-ide-0.12.10.vsix` 均已直接内置全部 5 个平台（`win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`）的预编译 `pulse-accel.<platform>-<arch>.node` 原生模块，ZIP 内 `cli/bin/` 同步附带独立原生状态栏可执行文件 `ag-pulse-statusline.*`。如需临时关闭原生加速，仍可通过环境变量 `PULSE_DISABLE_NATIVE_ACCEL=1` 无缝切回纯 TypeScript 模式。

### v0.12.10 新增与改进

- **四色流光 / 极简原生双主题风格与活动概览全面改版：**
  - 新增持久化 `themeStyle`（默认「四色流光 Spectrum」与「极简原生 Native」），在用量页标签栏与侧边栏设置弹窗均可一键切换（深浅色极性继续跟随宿主，输入框底部内联条严格保持原生融合）；全新中性炭黑深色（`#09090B`/`#141414`/`#1E1E20`）与 Alabaster-Slate 浅色表面全线满足 WCAG AA，并同步覆盖活动概览、用量详情与侧边栏。
  - 顶部 4 项 KPI 升级为独立 Bento 卡片，为今日/本周/本月新增真实数据驱动 SVG 趋势曲线（流光四色 / 原生单色）与公平已过时段环比，累计卡片补充起始记录日期（`始于 YYYY-MM-DD`）。
  - 活动概览中部新增高密度三卡洞察区：**成本估算趋势卡**（`近 30 天 / 本月 / 累计` 切换，四色流光自动高亮花销峰值柱 + 独立近 1 天卡片）、**主力模型占比**（`按成本 / 按 Token` 排序、Google 四色优先色板与详情页严格同步）、**缓存效率与活跃**（四色进度条、`节省 XX.X%` 徽章、无缓存原价对比与活跃/峰值统计）；热力图升级多色梯度与单日/单周明细下钻卡。
- **四段 API 成本估算引擎、自定义价格弹窗与全维度成本联动：**
  - 新增 `src/shared/pricing.ts` 四段计费引擎（未缓存输入 / 缓存读取 / 缓存写入 / 输出），内置 2026-12 官方标准层价目表（Gemini 4/3.8/3.5/2.5、Orchestrator、Claude 5.5/4.6/4.5、GPT-OSS 120B），支持缓存净省估算且未定价模型诚实显示 `—`。
  - 新增原生 `<dialog>` 价格设置弹窗（`USD` / `CNY` 币种与汇率持久化、未定价模型快捷补录、自定义模型增删与一键恢复默认）；取消下拉菜单改为单按钮直切 `简易 / 详细` 与纵轴 `Token ⇄ 成本` 并补充横轴「时间」标签；TS 与 Rust（`project-ledger-v1.bin` v3）双端补齐多用户与项目日桶分模型四段计数，使「按模型」「按用户」「项目统计」全面支持堆叠成本柱状图与可排序 `估算成本` 列。
- **计量准确度加固、模型别名补齐与 Antigravity `2.39.0` / CLI `1.5.20` 适配：**
  - 项目统计 L1/L2 在 TS 与 Rust 双端升级为全局跨文件 `record.id` 去重，彻底修复 `/swarm fork` 等分叉会话重复计费问题；无时间戳记录不再伪造 `1970-01-01` 日桶（独立计入 `unknownTokens` / `unknownRequests`）；加固 `ingestRows` 单调合并、手动录入非负整数校验与缓存溢出保护。
  - 收紧 TPS 质量过滤（`RATE_VERSION` `3 → 4`）：隔离 `< 10ms` 极短非工具单包刷新（`short-outlier`），过滤全空失败重试避免误杀正常尾轮，并恢复缺失的 `context.sampledAt` 采样时间。
  - 补齐 8 个实盘核验模型占位别名（`m198`、`m299`、`m322`、`m427`、`m461`、`m463`、`m533`、`m537`）与 Gemini 4 宿主后缀；TS + Rust 双端新增 `agy` CLI `1.5.20` 缓存白名单；为 `plugin.json` 接入原生 v1 `$schema` 与完整元数据并在双实例安装时自动同步无坏链 `README.md`（通过 `agy plugin validate --strict .` 与 AGY `2.39.0` 实机校验）。
- **全链路体积、内存与性能深度优化及 8 处隐蔽缺陷修复：**
  - 以零依赖 SEP-1865 客户端替换 `@modelcontextprotocol/ext-apps`（`mcp/apps/usage.html` 瘦身 **~73%**，`918.5 → ~248 KB`，V8 编译提速 7×），并新增同实例环回鉴权 `PulseIpcServer` 代理避免 `pulse-mcp` 重复加载账本与原生模块。
  - CDP 改为按需懒注入 `usage-ui.cjs`（桌面/IDE 初始注入体积 **-70%**）、启用安全构建压缩（5 目录运行时产物 **-43%**、Pro 插件部署目录 **-59.6%**）；Rust 拆分为 3-Crate Workspace（`pulse-accel.node` **-28.6%**、`ag-pulse-statusline.exe` **-34.3%**），消除 Sidecar 闲置 I/O 风暴与宿主 DOM 轮询开销，全面清理 `.innerHTML =` 满足严格 Trusted Types CSP。
  - 同步修复 `compat/update-worker.py` 漏更 `mcp/`、`manage-cli.ts` 覆写成本偏好、POSIX `flock` 删锁竞态、Vertex 状态栏路径双重嵌套、`ide/main.ts` 忽略 `includeUsage: false` 等 8 处隐蔽问题，并将 6 个重复 Python CLI 收敛为薄转发脚本。

### 下载产物与迁移说明

- **App / CLI：** `antigrative-dashboard-0.12.10.zip`、`antigrative-dashboard-0.12.10.zip.sha256`
- **独立 Antigravity IDE：** `antigrative-dashboard-ide-0.12.10.vsix`、`antigrative-dashboard-ide-0.12.10.vsix.sha256`

更多说明请参阅 [CHANGELOG.md](CHANGELOG.md)、[中文 README](README.zh-CN.md) 与 [ide/README.md](ide/README.md)。
