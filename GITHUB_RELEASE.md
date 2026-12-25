# Antigrative Dashboard v0.13.1

> [!NOTE]
> **Independent Fork (`v0.13.1`):**
> This release is published by the independent fork [`ShZbz/antigravity-dashboard`](https://github.com/ShZbz/antigravity-dashboard), maintained from `v0.8.7` of the MIT-licensed open-source project [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard) (`Copyright (c) 2026 AG Pulse contributors`). Releases from `v0.8.8` onward are independently developed and maintained without affiliation with or endorsement from the original upstream authors.

> [!IMPORTANT]
> **Prebuilt Rust Native Binaries Included (`pulse-accel` & `ag-pulse-statusline`):**
> Both `antigrative-dashboard-0.13.1.zip` and `antigrative-dashboard-ide-0.13.1.vsix` bundle the prebuilt `pulse-accel.<platform>-<arch>.node` addons for all 5 platforms (`win32-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), and the ZIP also ships the standalone `ag-pulse-statusline` CLI binaries under `cli/bin/`. You can disable native acceleration at runtime with `PULSE_DISABLE_NATIVE_ACCEL=1` (falling back seamlessly to pure TypeScript) or roll back to **`v0.11.0`** if needed.

## What's New in v0.13.1

- **Rust Native Engine Acceleration, Dual-Instance Multi-Slot Caching & Smaller `.node` Binary (`native/pulse-accel/**`, `src/telemetry/timeline/{swimlane,swimlane-coalesce}.ts`):**
  - Upgraded `LEDGER_MEM_CACHE` and `PROJECT_MEM_CACHE.single_scope` to 4-slot LRU directory caches with a directory-deduplicated multi-slot async persist worker and pre-serialized JSON hot hits (in-place 24-byte `updatedAt` splice, zero retained `UsageSummarySnapshotOut` AST) — taking alternating Pro + `.antigravity-vertex` cache hit rates from **0% to ~100%**.
  - Switched `buildSwimlanes` to the pure-TS fastpath (eliminating 1.31×–3.35× N-API JSON round-trip overhead while preserving N-API exports) and replaced the $O(M^3)$ Pass-2 coalesce loop in both TS and Rust with doubly-linked indices + flat min-heaps — slashing `N = 1,500` Pass-2 latency from **74.5 ms → 1.34 ms** (**55× faster**).
  - Upgraded Windows `shared-usage-cache-v1.db` to `user_version = 3` (`db_path TEXT PRIMARY KEY COLLATE NOCASE`, replacing 2,000-row full-table `COLLATE NOCASE` miss scans with $O(\log N)$ B-Tree index lookups) while keeping read-only `ag-pulse-statusline --snapshot` backward-compatible with pre-existing v2 caches.
  - Enabled `lto = "fat"` + `libsqlite3-sys opt-level = "s"` (preserving `panic = "unwind"` FFI safety), shrinking `pulse-accel.node` by **-14.2% (`3,682,816 → 3,161,088 B`)** while speeding up 5/6 hot benchmarks by **0.6%–5.2%**.
- **Idle CPU / Memory Reduction & Subtle Correctness Fixes (`src/telemetry/**`, `src/ide/main.ts`, `src/shared/atomic-fs.ts`):**
  - Added `statSqliteDbStamp` short-circuiting to settled `TrajectoryReader` polls (-95%+ idle 10s SQLite re-decoding), single-DB-open `maxStepIdx` projection (2→1), N-API UTF-8 byte-length reuse, and compact `knownRanges` interval encoding (`~45 KB → 12 B`) in `TranscriptReader` (preserving TOCTOU & SHA-256 anchor integrity checks).
  - Fixed cross-bundle `compactor.ts` duplication that caused 0% `compactedTimelineMeta` WeakMap hits (`timeline-store.mjs` **-58.6%**), fixed `buildLightweightUsageSnapshot` dropping `todayModels`/`monthModels` from `usage.totalsCache` (preserving inline cost estimates after MCP queries/account switches), and fixed `/api/vertex/metrics` reusing Vertex's isolated `pluginConfig` instead of rebuilding a closure with Pro's config.
  - Restored 30s TTL static asset eviction + lazy `theme.cjs` in Sidecar (`~0.6–1.0 MB` idle heap freed), eliminated 3× static string retention (`-440 KB`) + added 60s idle housekeeping, `store.dispose()`, and `timeZone` forwarding in standalone IDE, added in-place `ingestRows` diffing + 512-entry `projectDirtyRelPaths` cap, O(1) `summaryMetaFrom` lookups, cached `activeLocalAccount`, no-op `registerAccountHelper` skip, and zero-`ENOENT` `atomic-fs` writes.
- **Host Main-Thread Reflow Elimination, Cold-Path Splitting, Slimmer `i18n` & Tokenized CSS (`src/ui/**`, `src/platform/{host-version,manifest}.ts`, `tools/build/targets.mjs`):**
  - Activated `DensityMotionController.fitSig` short-circuiting on idle 2.2s polls (`fit(false)`), cached `HeaderQuotaController` sidebar targets & filtered `transition` events, narrowed `mount-dom.ts` `MutationObserver` rules (eliminating idle `elementFromPoint()` and 1s global `querySelectorAll` storms), shared per-tick `getComputedStyle` snapshots across `DocumentThemeHub`, and gated `usage-modal`'s `themeObserver` on `themeSignature`.
  - Split cold paths (`compat/debug-launch.mjs`, `sidecars/panel/preview-server.mjs`) out of `sidecars/panel/main.mjs` (**-31.2%**, `87.5 → 60.2 KB`), trimmed 76 dead i18n keys and split Shared vs Panel dictionaries (`compat/i18n.cjs` **-61.5%**, `39.9 → 15.4 KB`; `app.js` **-4.7%**), tokenized 266 CSS font-scale `calc()` declarations (`-12.1 KB` bundle impact, zero visual diff), unified cross-layer SSOT utilities (`pricing.ts`, `preferences.ts`, `identity.ts`, `runtime-utils.ts`), and removed 7 verified dead exports.

## Downloads

- **App / CLI:** `antigrative-dashboard-0.13.1.zip` and `antigrative-dashboard-0.13.1.zip.sha256`
- **Standalone Antigravity IDE:** `antigrative-dashboard-ide-0.13.1.vsix` and `antigrative-dashboard-ide-0.13.1.vsix.sha256`

> [!IMPORTANT]
> **Standalone IDE Extension ID:** The IDE extension identifier is `shzbz.antigrative-dashboard-ide` (global storage path: `User/globalStorage/shzbz.antigrative-dashboard-ide/`). If migrating from upstream `you-should-know-me.antigrative-dashboard-ide`, quit the IDE, copy `history-v1/`, `usage-v1/`, and `preferences.json` to the new storage folder, and uninstall the old extension before relaunching. See [ide/README.md](ide/README.md).

Details: [full changelog](CHANGELOG.md) · [English README](README.md) · [IDE guide](ide/README.md) · [usage accounting](docs/USAGE.md) · [update verification](docs/UPDATES.md).

---

## 中文发布说明（v0.13.1）

> [!NOTE]
> **独立分支发布（`v0.13.1`）：**
> 本版本由基于原 MIT 协议开源项目 [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard)（`Copyright (c) 2026 AG Pulse contributors`）`v0.8.7` 独立衍生开发与维护的仓库 [`ShZbz/antigravity-dashboard`](https://github.com/ShZbz/antigravity-dashboard) 发布。自 `v0.8.8` 起的所有更新均由当前仓库独立开发与维护，与原上游作者不存在从属或背书关系。

> [!IMPORTANT]
> **已内置 5 平台预编译 Rust 原生引擎：**
> `antigrative-dashboard-0.13.1.zip` 与 `antigrative-dashboard-ide-0.13.1.vsix` 均直接内置全部 5 个平台（`win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`）的预编译 `pulse-accel.<platform>-<arch>.node` 原生模块，ZIP 内 `cli/bin/` 同步附带独立原生状态栏可执行文件 `ag-pulse-statusline.*`。如需临时关闭原生加速，仍可通过环境变量 `PULSE_DISABLE_NATIVE_ACCEL=1` 无缝切回纯 TypeScript 模式。

### v0.13.1 新增与优化

- **Rust 原生引擎双实例多槽缓存、泳道算法提速与二进制瘦身：**
  - 将 `LEDGER_MEM_CACHE` 与 `PROJECT_MEM_CACHE.single_scope` 升级为 4 槽 LRU 目录缓存，配套按目录去重的多槽异步持久化队列与预序列化 JSON 热命中（原地覆写 24 字节时间戳、移除常驻 `UsageSummarySnapshotOut` AST），Pro 与 `.antigravity-vertex` 双实例交替热查询命中率从 **0% 升至 ~100%**。
  - `buildSwimlanes` 切回纯 TS 路径消除 1.31×–3.35× JSON/N-API 跨界负优化（完整保留 N-API 导出），并把 TS/Rust 两端 Pass-2 压缩由 $O(M^3)$ 重构为双向链表 + 扁平最小堆，`N = 1,500` 耗时由 **74.5 ms 骤降至 1.34 ms（55×）**。
  - Windows `shared-usage-cache-v1.db` 升至 `user_version = 3`（`PRIMARY KEY COLLATE NOCASE`），每次未命中由 2,000 行全表扫描降至 $O(\log N)$ 索引点查，同时只读 `ag-pulse-statusline --snapshot` 向下兼容存量 v2 缓存；`Cargo.toml` 启用 `lto = "fat"` + `libsqlite3-sys opt-level = "s"`（保留 `panic = "unwind"`），`pulse-accel.node` 瘦身 **-14.2%（`3.68 → 3.16 MB`）** 且 5/6 核心基准反升速 **0.6%–5.2%**。
- **后端空闲 CPU/内存治理与隐蔽缺陷修复：**
  - `TrajectoryReader` 补齐已结束会话 `statSqliteDbStamp` 守卫（每 10s 空闲 SQLite 重算降 **95%+**）、单次开库投影（2→1）、N-API 字节长度复用与 `TranscriptReader` 紧凑 `knownRanges` 区间编码（`~45 KB → 12 B`，保留 TOCTOU 与 SHA-256 锚点校验）。
  - 修复 `timeline-store.mjs` 重复打包 `compactor.ts` 导致的 `compactedTimelineMeta` WeakMap 0% 命中（体积 **-58.6%**）；修复 `buildLightweightUsageSnapshot` 覆写 `usage.totalsCache` 丢失 `todayModels`/`monthModels` 导致底部费用估算静默消失的问题；修复 `/api/vertex/metrics` 每请求重建闭包且错传 Pro `pluginConfig` 的双实例配置隔离缺陷。
  - Sidecar 恢复 30s 静态资源 TTL 回收并懒加载 `theme.cjs`（空闲堆减 ~0.6–1.0 MB）；独立 IDE 消除 3 倍静态字符串常驻（**-440 KB**）并补齐 60s 空闲回收、`store.dispose()` 与 `timeZone` 透传；优化 `ingestRows` 原地比较与 512 条 `projectDirtyRelPaths` 上限、`summaryMetaFrom` $O(1)$ 查找、`metaCache` 缓存活跃账号、`registerAccountHelper` 免无变更写盘与 `atomic-fs` 免必败 `unlink`。
- **宿主主线程去回流、冷路径分包、多语言瘦身与 CSS Token 化：**
  - `onAfterRender` 启用 `fit(false)` 激活 `fitSig` 幂等短路，`HeaderQuotaController` 缓存侧栏锚点并前置过滤 `transition`，`mount-dom.ts` 收窄 `MutationObserver` 分类，使空闲期 `elementFromPoint()` 与每秒 2 次全局 `querySelectorAll` **归零**；`DocumentThemeHub` 4s 轮询共享计算样式快照并由 `usage-modal` `themeObserver` 前置签名短路。
  - 从 `sidecars/panel/main.mjs` 拆出按需懒加载冷路径 `compat/debug-launch.mjs` 与 `sidecars/panel/preview-server.mjs`（**`main.mjs` -31.2%**，`87.5 → 60.2 KB`）；清理 76 个死 i18n 词条并按共享/面板分层拆包（**`compat/i18n.cjs` -61.5%**，`39.9 → 15.4 KB`；**`app.js` -4.7%**）；4 份核心 CSS 完成 266 处字体缩放 `calc()` Token 化与 5 处死选择器清理（合计瘦身 **12.1 KB**，像素零回归）；统一跨层 SSOT 工具并清理 7 个真死导出。

### 下载产物

- **App / CLI：** `antigrative-dashboard-0.13.1.zip`、`antigrative-dashboard-0.13.1.zip.sha256`
- **独立 Antigravity IDE：** `antigrative-dashboard-ide-0.13.1.vsix`、`antigrative-dashboard-ide-0.13.1.vsix.sha256`

更多说明请参阅 [CHANGELOG.md](CHANGELOG.md)、[中文 README](README.zh-CN.md) 与 [ide/README.md](ide/README.md)。
