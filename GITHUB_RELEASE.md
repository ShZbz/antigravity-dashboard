# Antigrative Dashboard v0.13.0

> [!NOTE]
> **Independent Fork (`v0.13.0`):**
> This release is published by the independent fork [`ShZbz/antigravity-dashboard`](https://github.com/ShZbz/antigravity-dashboard), maintained from `v0.8.7` of the MIT-licensed open-source project [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard) (`Copyright (c) 2026 AG Pulse contributors`). Releases from `v0.8.8` onward are independently developed and maintained without affiliation with or endorsement from the original upstream authors.

> [!IMPORTANT]
> **Prebuilt Rust Native Binaries Included (`pulse-accel` & `ag-pulse-statusline`):**
> Both `antigrative-dashboard-0.13.0.zip` and `antigrative-dashboard-ide-0.13.0.vsix` bundle the prebuilt `pulse-accel.<platform>-<arch>.node` addons for all 5 platforms (`win32-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), and the ZIP also ships the standalone `ag-pulse-statusline` CLI binaries under `cli/bin/`. You can disable native acceleration at runtime with `PULSE_DISABLE_NATIVE_ACCEL=1` (falling back seamlessly to pure TypeScript) or roll back to **`v0.11.0`** if needed.

## What's New in v0.13.0

- **Linear-Precision Inline Pill Capsule & Redesigned Popovers (`src/ui/inline-widget/*`, `src/ui/shared/{model-donut,session-view-model}.ts`, `src/telemetry/ledger/backfill.ts`, `src/contracts/metrics.ts`):**
  - Replaced separate composer chips with a single right-aligned segmented `28px` pill capsule separated by `1px` vertical hairlines (zero dangling dividers under any `inlineShowSpeed` / `inlineShowCache` / `inlineShowContext` combination, removing redundant `Cache hit` text while preserving narrow three-icon mode and collision fallback).
  - Redesigned the Session statistics and Token usage popovers with crisp sans `tabular-nums`, `1px` hairline dividers, grammatical rounds·steps, `Latest request` / `TTFT`, `Time split` and `Output split` bars, restrained session/task/period estimated cost (`—` for unpriced models), a 3/4-segment `Token mix` bar, single-row subagent rollups, a compact multi-model donut, and lightweight cached `todayModels` / `monthModels` rollups with live currency/pricing preference sync.
- **2026-12-21 Gemini / Claude Model Catalog & API Pricing Sync, Pricing Checker & KPI Delta UX (`src/shared/pricing.ts`, `src/telemetry/context.ts`, `src/ui/usage-modal/{pricing-modal,kpi-sparkline,overview-spotlight}.ts`, `tools/sync-pricing.mjs`, `native/pulse-accel/crates/pulse-statusline`):**
  - Updated built-in standard-tier API pricing (`DEFAULT_MODEL_PRICES_UPDATED_AT = '2026-12-21'`): removed the legacy `Gemini 4` prefix (`Gemini Neon`, `Gemini Carbon`, `Gemini Hydrogen`, `Gemini Argon`), added **Gemini Helium** and **Claude Haiku 5.5**, normalized historical `Gemini 4 *` ledgers and custom overrides seamlessly, added 1M provider context references, and updated TS/Rust CLI `1.5.20` cache allowlists.
  - Added the zero-dependency `tools/sync-pricing.mjs` official pricing verifier and upgraded Overview Spotlight period-over-period deltas with clean `>= 10×` multipliers (`16.3×`, `125×`), muted zero-baseline labels, and exact token-volume baseline tooltips.
- **B-v3 Open-Canvas UI Redesign, WCAG AA `Ambient` / `Native` Themes & Modernized Header Navigation (`src/ui/theme/*`, `src/ui/usage-modal/*`, `src/ui/panel-webview/*`, `src/ui/inline-widget/inline.css`, `src/ui/shared/anchored-popover.ts`):**
  - Unified all four theme combinations (`dark/light × spectrum/native`) into a low-saturation cool-blue / indigo-violet / slate open-canvas palette passing WCAG AA (`>= 4.5:1` across all 88 text×surface pairs), renamed style presets to **Ambient / Native** (`微光蓝紫 / 素雅单色`), and aligned Details, Sidebar (keeping header concentric quota rings verbatim, adding large context percentage with `325px` narrow wrap, GPU FLIP bottom pinning, and smooth box-model subagent expansion), and inline composer micro-pills.
  - Centered `.header-tabs` (`Activity / Usage details`) via a symmetric 3-column CSS Grid (0px shift across varying account label lengths, `<= 820px` two-row flex fallback) with a spring-gliding active pill indicator (`::before` + `ResizeObserver`), consolidated preferences/currency/font-scale/manual-usage controls into an anchored `⚙` popover, and upgraded the account selector to a top-layer glassmorphic `popover="manual"` listbox with `Vertex · <instance>` formatting and spring open/close transitions (`@starting-style` + `data-placement` + `data-closing`).
  - Redesigned **Activity Overview** into a 3-row open canvas: **Row 1 Master-Detail Spotlight** (`Today / This week / This month / All time / Cache` WAAPI swap choreography, high-contrast `.focus-tag`, uniform `230px` desktop height, and trend-linked Cache Efficiency); **Row 2 Token-first Usage Trend** (`Tokens / Cost`, `30d / Month / All` with adaptive 2–4 day bucketing, 3-point moving average, peak pill, single-click model filter vs double-click Details drilldown); **Row 3 frameless 50/50 Top Models + Activity Heatmap** (cross-year 16-week timeline, leftward 365-day full-year expansion, 4-quarter × 13-week weekly matrix compatible with 53-week years, and pinned amber-dot footer warning popover).
- **24-Hour Hourly Trend Cost Estimation, Model Breakdown Tooltips & Cost-Mode Spline (`src/contracts/usage.ts`, `src/telemetry/ledger/aggregator.ts`, `native/pulse-accel`, `src/ui/usage-modal/{hourly-spline,tooltip,aggregator}.ts`):**
  - Emitted sparse per-hour per-model 4-part token breakdowns (`hourModels` / `todayHourModels`) across TS and Rust with 100% parity (no `ledger-compact-v1.bin` schema change) and wired them into `usageSnapshotSignature()`.
  - Turned the 24-hour trend into a smooth CSS Grid `0fr → 1fr` collapsible band with real per-hour model breakdowns and estimated costs in hover tooltips, total cost in `#hourly-subtitle`, automatic hourly Cost Y-axis switching in Cost mode, proper handling under `By User`, and honest `—` rendering on legacy snapshots lacking `hourModels`; also reserved `10px` top plot headroom in Details (`234px` chart) so `Tokens ⇄ Cost` never clips the top Y-axis tick across `80%–150%` font scales.
- **One-Way Host Privacy Mode Sync (`Hide name and email`) & Canonical Ordering (`src/ui/theme/host-theme.ts`, `src/ui/shared/privacy.ts`, `src/shared/account-order.ts`, `src/telemetry/runtime/*`, `src/mcp/*`, `tools/check-privacy-ui.mjs`):**
  - Added read-only `stat()`-cached `readHostPrivacy()` reading only whitelisted `hideAccountInfo` from `<profile>/app_storage.json` independently per Pro and isolated `.antigravity-vertex` instance, propagating live via `/api/metrics`, loopback IPC (`/api/host-state`), and app-only `pulse_usage_action(get_host_state)` to deterministically mask accounts (`Account N`), projects (`Project N`), sessions (`Session N`), subagents (`Subagent N`), and manual notes (`Hidden`) while keeping `query_usage_stats` unredacted for AI chat.
  - Enforced canonical ordering across backend and UI: accounts as `All Accounts` → primary → regular A–Z (`0–9` before `A–Z`) → Vertex → `legacy`, and Project Stats legends/pickers as real projects (`Project 1..n` in privacy mode) → `cli` → `conversations`.
- **Instant Account Switching, Preserved Time Windows, Rust Engine Acceleration & Reliability Fixes (`native/pulse-accel/crates/pulse-accel/src/ledger/*`, `src/ui/host-adapter/redux-sidebar.ts`, `src/ui/usage-modal/*`, `src/mcp/sidecar-proxy.ts`, `src/ui/mcp-usage-app/*`):**
  - Preserved active Details and Overview time windows across account switches (clamping only the heatmap upper bound `<= latestMonday`) and cut end-to-end account switch latency from **1–2 s to ~15–50 ms** via opt-in single-round-trip `includeSnapshot` + `buildLightweightUsageSnapshot` and monotonic `switchSeq` / `usageSwitchSeq` race guards.
  - Accelerated Rust native ledger reads with `DirEntry::metadata()`, `u64` scope-bitmask cross-account dedup (`<= 64` scopes), memoized `pick_primary_scope`, zero-copy `&str` attribution, and serialized background incremental `ledger-compact-v1.bin` persistence — speeding up a 931-file ledger cold `summary('all')` **2.5×** (`188.7 → 76.7 ms`), warm hits **9.8×** (`68.4 → 6.96 ms`), and post-`soft`-release hits **11.5×** (`5.91 ms`) with zero steady-state memory increase; sped up MCP first-open with a resettable Keep-Alive loopback `http.Agent`, concurrent skeleton pre-mount, batched theme updates, and lazy `#manual-modal` / `#pricing-modal` DOM mounting.
  - Fixed cold-start inline **Open sidebar** failures (DI `this` binding + Antigravity `2.40.0` `draftCascadeIds` / `ensureDraftCascadeId` draft scope + IDE mode button hiding), Overview heatmap blank cells / `$0.00` / `0 requests` after visiting Details `Project Stats` (`OVERVIEW_MODEL_QUERY` isolation + live `showSelection()`), cross-year 2025→2026 heatmap snap-back, and pre-open deferred scroll dismissal races in `anchored-popover.ts`.

## Downloads

- **App / CLI:** `antigrative-dashboard-0.13.0.zip` and `antigrative-dashboard-0.13.0.zip.sha256`
- **Standalone Antigravity IDE:** `antigrative-dashboard-ide-0.13.0.vsix` and `antigrative-dashboard-ide-0.13.0.vsix.sha256`

> [!IMPORTANT]
> **Standalone IDE Extension ID:** The IDE extension identifier is `shzbz.antigrative-dashboard-ide` (global storage path: `User/globalStorage/shzbz.antigrative-dashboard-ide/`). If migrating from upstream `you-should-know-me.antigrative-dashboard-ide`, quit the IDE, copy `history-v1/`, `usage-v1/`, and `preferences.json` to the new storage folder, and uninstall the old extension before relaunching. See [ide/README.md](ide/README.md).

Details: [full changelog](CHANGELOG.md) · [English README](README.md) · [IDE guide](ide/README.md) · [usage accounting](docs/USAGE.md) · [update verification](docs/UPDATES.md).

---

## 中文发布说明（v0.13.0）

> [!NOTE]
> **独立分支发布（`v0.13.0`）：**
> 本版本由基于原 MIT 协议开源项目 [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard)（`Copyright (c) 2026 AG Pulse contributors`）`v0.8.7` 独立衍生开发与维护的仓库 [`ShZbz/antigravity-dashboard`](https://github.com/ShZbz/antigravity-dashboard) 发布。自 `v0.8.8` 起的所有更新均由当前仓库独立开发与维护，与原上游作者不存在从属或背书关系。

> [!IMPORTANT]
> **已内置 5 平台预编译 Rust 原生引擎：**
> `antigrative-dashboard-0.13.0.zip` 与 `antigrative-dashboard-ide-0.13.0.vsix` 均已直接内置全部 5 个平台（`win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`）的预编译 `pulse-accel.<platform>-<arch>.node` 原生模块，ZIP 内 `cli/bin/` 同步附带独立原生状态栏可执行文件 `ag-pulse-statusline.*`。如需临时关闭原生加速，仍可通过环境变量 `PULSE_DISABLE_NATIVE_ACCEL=1` 无缝切回纯 TypeScript 模式。

### v0.13.0 新增与改进

- **内嵌输入框条统一分段胶囊与 Linear 精密浮层重构：**
  - 将底部独立徽章整合为单一右对齐 `28px` 分段胶囊（`1px` 竖向细分隔线，任意开关组合均无悬空分隔线，移除冗余「缓存命中」文字并完整保留窄宽三图标与防碰撞降级）。
  - 重构会话统计与 Token 用量浮层：采用干净无斜杠等宽数字与 `1px` 分隔线，新增轮次·步骤、`最近一次请求` / `TTFT`、`用时构成` 与 `输出构成` 比例条、克制的当前会话/任务/今日/本月估算成本（未定价诚实显示 `—`）、3/4 段 `Token 构成` 条、单行子代理汇总、多模型环形图，并新增轻量缓存的 `todayModels` / `monthModels` 汇总与币种/单价偏好实时同步。
- **2026-12-21 Gemini / Claude 官方模型与 API 单价同步、校验脚本与 KPI 环比体验升级：**
  - 同步内置标准层单价表（`2026-12-21`）：去除旧版 `Gemini 4` 显示前缀（`Gemini Neon / Carbon / Hydrogen / Argon`），新增 **Gemini Helium** 与 **Claude Haiku 5.5**，自动平滑归并历史 `Gemini 4 *` 账本与自定义单价，补齐 1M 上下文参考上限并同步 TS/Rust CLI `1.5.20` 缓存白名单。
  - 新增零依赖官方单价核对工具 `tools/sync-pricing.mjs`；升级活动概览焦点卡环比展示，`>= 10×` 改用清爽倍数（如 `16.3×`），零基线显示柔和提示并附带精确 Token 对比悬浮提示。
- **B-v3 开放画布视觉重构、WCAG AA 微光蓝紫 / 素雅单色主题与顶栏交互升级：**
  - 全站切换至低饱和冷蓝/靛紫/青灰开放画布四主题色板（深浅色 88 组文本×表面对比度全过 WCAG AA），风格预设更名为 **微光蓝紫（Ambient）/ 素雅单色（Native）**；同步统一用量详情、侧边栏（原样保留顶栏同心圆环额度胶囊、3 栏微光切换条补齐大号上下文占比与 `325px` 响应式阈值、新增 GPU FLIP 吸底动画与盒模型平滑子代理展开）及底部内联微胶囊视觉。
  - 顶栏升级为对称三列 CSS Grid，切换不同长度账号时中间「活动概览 / 用量详情」选项卡 **0px 偏移**并配有弹簧滑动胶囊指示条；将风格、语言、`USD | CNY` + 编辑单价、3 行 `Aa` 字体缩放与 `+ 录入远程用量` 收纳至 `⚙` 锚定弹层；账号选择器升级为顶层玻璃拟态 `popover="manual"` 下钻菜单（支持 `Vertex · <实例名>` 缩略格式化与弹簧展开/收起动画）。
  - **活动概览**全面重构为 3 行开放画布：Row 1 主从聚光灯（`今日 / 本周 / 本月 / 累计 / 缓存` WAAPI 置换动画、高对比 `.focus-tag`、桌面端 `230px` 严丝合缝等高、周期联动缓存效率）；Row 2 Token 优先趋势主卡（`累计` 自适应 2–4 天分桶、3 点均线、峰值胶囊、单击筛选下方模型与双击直达详情）；Row 3 无外框 50/50 主力模型 + 活动热力图（跨年连续 16 周、向左展开 365 天全景、4 季度 × 13 周矩阵兼容 53 周跨年，页脚告警收敛为琥珀圆点固定弹层）。
- **24 小时趋势图分模型成本估算、Tooltip 明细与成本纵轴联动：**
  - TS 与 Rust（`summary_query.rs`）双端在日桶与快照中补齐稀疏 `hourModels` / `todayHourModels`（不改 `ledger-compact-v1.bin` 格式）并纳入 FNV-1a 快照签名。
  - 24 小时趋势升级为平滑折叠带（周/月默认收起，天视图/点柱/概览跳入自动展开），悬停 Tooltip 准确展示每小时估算成本与分模型拆解、副标题汇总估算成本、切至「成本」纵轴自动切换每小时成本曲线，并兼容「按用户统计」维度与无 `hourModels` 旧快照（诚实显示 `—`）；详情柱状图预留 `10px` 顶部安全余量（`234px` 高），`80%–150%` 缩放下彻底消除 `Token ⇄ 成本` 与顶刻度重叠裁切。
- **Antigravity 宿主「Hide name and email」隐私模式单向同步与规范排序：**
  - 新增只读带 `stat` 缓存的 `readHostPrivacy()`，按白名单读取 Pro 与 `.antigravity-vertex` 各自 `<profile>/app_storage.json` 的 `hideAccountInfo`，经 `/api/metrics`、环回 `/api/host-state` 与 MCP `get_host_state` 实时脱敏全界面账号（`账号 N`）、项目（`项目 N`）、会话（`会话 N`）、子代理（`子代理 N`）与备注（`已隐藏`），同时保持 `query_usage_stats` 对 AI 对话不脱敏。
  - 统一全链路账号顺序（`全部账号` → 主账号 → 普通账号 A–Z → Vertex → `legacy`）与项目图例/选择器顺序（真实项目 `项目 1..n` → `cli` → `conversations`，明细表保持按用量/成本降序）。
- **瞬时切账号、时间窗口保留、Rust 引擎提速与多端稳定性修复：**
  - 切换账号完整保留详情页与概览页当前时间窗口（热力图仅钳制上界不超过最新周，切过新账号不丢历史位置），并通过可选单次直出 `includeSnapshot` + `buildLightweightUsageSnapshot` 与 `switchSeq` / `usageSwitchSeq` 防乱序保护将切账号延迟从 **1–2 秒降至 ~15–50 ms**。
  - Rust 原生账本改用 `DirEntry::metadata()`、`u64` 位图跨账号去重（`<= 64` 账号）、`&str` 零拷贝归因与 `ledger-compact-v1.bin` 后台串行增量落盘，931 文件真实账本冷读提速 **2.5×**（`188.7 → 76.7 ms`）、热命中 **9.8×**（`68.4 → 6.96 ms`）、`soft` 释放后 **11.5×**（`5.91 ms`）且零常驻内存增长；MCP 全页首开新增 Keep-Alive 回环代理、并发骨架预挂载与模态框 DOM 懒挂载（WorkingSet 维持 `55.4 MB`）。
  - 修复底部内联栏「打开侧边栏」冷启动失效（保留 DI `this` 绑定并适配 Antigravity `2.40.0` `draftCascadeIds` / `ensureDraftCascadeId` 草稿作用域，IDE 模式自动隐藏）、查看「项目统计」后切回活动概览导致热力图空白 / `$0.00` / `0 次请求`（`OVERVIEW_MODEL_QUERY` 隔离与 `showSelection()` 实时重算）、16 周热力图跨年切回 2026 及顶部锚定菜单延迟滚动误关等缺陷。

### 下载产物与迁移说明

- **App / CLI：** `antigrative-dashboard-0.13.0.zip`、`antigrative-dashboard-0.13.0.zip.sha256`
- **独立 Antigravity IDE：** `antigrative-dashboard-ide-0.13.0.vsix`、`antigrative-dashboard-ide-0.13.0.vsix.sha256`

更多说明请参阅 [CHANGELOG.md](CHANGELOG.md)、[中文 README](README.zh-CN.md) 与 [ide/README.md](ide/README.md)。
