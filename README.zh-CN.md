<div align="center">

<img src="docs/assets/hero-zh.png" width="100%" alt="Antigrative Dashboard 输入框旁监控条：速率、缓存命中率、Token 总量与上下文占用">

# Antigrative Dashboard

面向 Google Antigravity 的非官方插件与 sidecar，在输入框旁、右侧边栏、全页 Token 用量看板、独立 IDE 及 CLI 状态栏中显示生成速率、缓存命中率、上下文占用以及 5 小时 / 周额度。

[![Version 0.13.1](https://img.shields.io/badge/version-0.13.1-91adff?style=flat-square&labelColor=252936)](CHANGELOG.md)
[![Platforms](https://img.shields.io/badge/host-Windows%20%7C%20Linux%20%7C%20macOS-83d8b9?style=flat-square&labelColor=252936)](COMPATIBILITY.md)
[![Antigravity 2.21.1 - 2.40.0](https://img.shields.io/badge/Antigravity-2.21.1%20--%202.40.0-c5a0ff?style=flat-square&labelColor=252936)](COMPATIBILITY.md)
[![MIT](https://img.shields.io/badge/license-MIT-d4d9e6?style=flat-square&labelColor=252936)](LICENSE)

[界面预览](#界面预览) · [主要功能](#主要功能) · [安装与管理](#安装与管理) · [指标口径](#指标口径) · [存储与限制](#存储与限制) · [开发](#开发) · [English](README.md)

</div>

> [!NOTE]
> 本仓库基于原 MIT 协议开源项目 [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard)（`Copyright (c) 2026 AG Pulse contributors`）的 `v0.8.7` 版本独立衍生开发。`v0.8.8` 及之后版本由本仓库（`ShZbz/antigravity-dashboard`）独立维护，与原作者无从属或背书关系。变更历史见 [CHANGELOG.md](CHANGELOG.md)。

## 界面预览

<sub>下方 UI 截图均由当前构建产物配合示例数据渲染（深色 Ambient 主题，`Asia/Shanghai`）。顶部额度圆环使用模拟的宿主标题栏外壳；CLI 预览由 `cli/statusline.mjs` 实际 ANSI 输出配合示例 CLI `1.5.20` 载荷渲染，真实 Linux CLI `1.3.3` 会话截图见 [docs/CLI.md](docs/CLI.md)。</sub>

### 内嵌输入框条与浮层卡片

<img src="docs/assets/responsive-zh.png" width="100%" alt="主对话窄窗口三图标模式以及子代理输入框旁的独立统计">

<table>
<tr><th width="50%">会话统计浮层</th><th width="50%">Token 用量浮层</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/speed-zh.png" width="100%" alt="会话统计浮层：TPS、TTFT、用时构成、输出构成与打开侧边栏入口"></td>
<td width="50%" valign="top"><img src="docs/assets/widget-zh.png" width="100%" alt="Token 用量浮层：Token 构成条、子代理汇总、预估成本与多模型环形图"></td>
</tr>
<tr><th width="50%">上下文与额度浮层</th><th width="50%">顶栏额度圆环（模拟标题栏）</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/context-zh.png" width="100%" alt="上下文窗口占用、5 小时与周额度倒计时及语言切换入口"></td>
<td width="50%" valign="top"><img src="docs/assets/header-quota-zh.png" width="100%" alt="模拟宿主标题栏中的 Gemini 与 Claude/GPT 同心额度圆环及弹层"></td>
</tr>
</table>

### 右侧边栏面板

<table>
<tr><th width="50%">总览与上下文构成</th><th width="50%">多模型分布</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/sidebar-panel-zh.png" width="100%" alt="侧边栏总览：顶部额度圆环、速率/缓存/上下文切换栏与上下文构成明细"></td>
<td width="50%" valign="top"><img src="docs/assets/sidebar-model-mix-zh.png" width="100%" alt="侧边栏多模型环形占比与子代理开关"></td>
</tr>
<tr><th width="50%">子代理与 Swarm 状态树</th><th width="50%">可选模型调用时间线</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/sidebar-subagents-zh.png" width="100%" alt="侧边栏子代理状态树：状态圆点、TPS、Token 总量与上下文圆环"></td>
<td width="50%" valign="top"><img src="docs/assets/sidebar-timeline-zh.png" width="100%" alt="侧边栏可选模型调用时间线：Plan / Worker / Tools·Agents 泳道"></td>
</tr>
</table>

### Token 用量看板（全页 MCP App / 弹窗）

<table>
<tr><th width="50%">活动概览</th><th width="50%">用量详情（按模型 / 按用户）</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/usage-overview-zh.png" width="100%" alt="活动概览：焦点 KPI、近 30 天趋势、主力模型与 16 周热力图"></td>
<td width="50%" valign="top"><img src="docs/assets/usage-details-zh.png" width="100%" alt="用量详情堆叠柱状图、账号切换与可展开模型变体明细"></td>
</tr>
<tr><th width="50%">24 小时趋势与模型变体</th><th width="50%">项目统计下钻</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/usage-hourly-breakdown-zh.png" width="100%" alt="展开的 24 小时趋势曲线、分模型成本悬停提示与变体明细表"></td>
<td width="50%" valign="top"><img src="docs/assets/usage-projects-zh.png" width="100%" alt="项目统计会话与子代理下钻视图及联动环形图"></td>
</tr>
</table>

### CLI 状态栏（ANSI 预览）

<img src="docs/assets/cli-statusline-zh.png" width="100%" alt="由 cli/statusline.mjs 实际 ANSI 输出渲染的 CLI 状态栏中文预览">

<sub>由 `cli/statusline.mjs --language zh-CN --width 100 --details` 实际 ANSI 输出配合示例 CLI `1.5.20` 载荷渲染（非真实会话截图）。真实 Linux CLI `1.3.3` 会话截图见 [docs/CLI.md](docs/CLI.md)。</sub>

## 主要功能

- **内嵌输入框条与浮层：** 在模型选择旁以分段胶囊显示加权会话 TPS、总 Token、缓存命中率与上下文占比；空间不足时自动收敛为三个可交互图标。支持分别开关速度、缓存和上下文卡片（`inlineShowSpeed`、`inlineShowCache`、`inlineShowContext`）。浮层提供用时/输出拆分、Token 构成条、子代理单行汇总、多模型环形图、5h/周额度倒计时及语言切换。
- **顶栏额度圆环：** 在主窗口右上角工具栏镜像 Gemini 与 Claude/GPT 的 5h 与周额度圆环（`inlineShowHeaderQuota`），打开插件侧边栏时自动隐藏。
- **右侧边栏面板：** 可通过 **打开侧边栏 →** 或辅助栏（**+ → Extensions → Antigrative Dashboard**）打开。包含速率/缓存/上下文汇总、SQLite WAL 上下文构成明细、同心额度圆环、可交互多模型环形图（`总计 / 输出 / 调用`、`仅当前会话 / 包含子代理`）、多层子代理/Swarm 状态树，以及默认关闭的可选结构化调用时间线（`modelTimelineEnabled`，关闭时不写入磁盘，开启时也不记录提示词、回复、路径或命令参数）。
- **Token 用量看板（MCP App / 弹窗）：** 在 Antigravity `2.34.0+` 中可从 **Plugins → Token Usage** 直接打开全页看板（无需 CDP 调试参数），也可从侧边栏或内嵌浮层打开。涵盖活动概览（焦点 KPI、趋势曲线、主力模型、16 周/365 天热力图）、用量详情（**按模型 / 按用户 / 项目统计**、**简易 / 详细** 分组、**天 / 周 / 月 / 自定义** 周期、可折叠 24 小时趋势、手动远程用量）、**微光蓝紫 / 素雅单色**（Ambient / Native）双主题、多账号隔离（`全部账号`、主账号、普通账号、`Vertex · <实例>`），以及支持自定义单价的 `USD / CNY` API 成本估算。
- **宿主隐私模式同步：** 单向同步 Antigravity 的 **Hide name and email**（`hideAccountInfo`）设置，在看板、侧边栏与内嵌视图中将账号、项目、会话与子代理脱敏为确定性编号（`账号 N`、`项目 N`、`会话 N`、`子代理 N`、`已隐藏`）。
- **只读 MCP 工具：** 通过 `mcp/server.mjs` 提供只读工具 `query_usage_stats` 与 `get_quota_and_session`，供 Agent 查询统计与额度信息。
- **中英文与运行时：** 支持英文与简体中文，偏好保存在 `AntigravityPulse/preferences.json`。可选 Rust 原生加速引擎（`pulse-accel`）用于 SQLite 读取与账本索引；设置 `PULSE_DISABLE_NATIVE_ACCEL=1` 可回退至纯 TypeScript 运行时。
- **IDE 与 CLI 适配：** 提供独立 Antigravity IDE VSIX（[ide/README.md](ide/README.md)）与 CLI `statusLine` 脚本（[docs/CLI.md](docs/CLI.md)）。CLI 剩余额度着色规则：`>=70%` 绿色、`30%–<70%` 黄色、`<30%` 红色。

## 安装与管理

要求 **Node.js 20+**（零运行时 npm / pip 依赖；`install.ps1` / `install.sh` 也可复用宿主自带 Electron Node 运行时，并保留 Python 3.10+ 兼容入口）。支持 **Windows、Linux 与 macOS** 上的 **Antigravity 桌面 App 2.21.1 – 2.40.0**。

从 [最新 Release](https://github.com/ShZbz/antigravity-dashboard/releases/latest) 下载 ZIP 并解压到固定目录，或克隆仓库：

```sh
git clone https://github.com/ShZbz/antigravity-dashboard.git
cd antigravity-dashboard
node manage.mjs install
```

也可使用 `./install.ps1` / `./uninstall.ps1`（Windows）、`sh install.sh` / `sh uninstall.sh`（Linux/macOS），或 `python manage.py <action>`（Linux/macOS 使用 `python3`）。请勿使用 `sudo`。

| 操作 | 命令 | 说明 |
| --- | --- | --- |
| 安装 / 更新 | `node manage.mjs install` | 复制运行时适配器，保留其他设置与历史统计 |
| 仅侧边栏 | `node manage.mjs install --panel-only` | 仅安装 sidecar 面板，不挂载内嵌底栏 |
| 停用 / 启用 | `node manage.mjs disable` / `enable` | 无需重装或重启即可切换状态 |
| 查看状态 | `node manage.mjs status` | 检查安装、启用状态与挂载健康情况 |
| 卸载 | `node manage.mjs uninstall` | 移除插件，保留已保存统计数据 |

可通过 `--instance (all|pro|vertex)` 指定目标实例。首次安装、更新代码与卸载后需完全重启 Antigravity。默认安装不会修改 `resources/app.asar`；内嵌栏通过宿主本地回环调试端口挂载（属非官方方式，宿主 DOM 变更可能需要更新适配器，侧边栏面板可作为备用）。请保留解压后的目录用于后续管理命令。

**独立 Antigravity IDE：** 从 [最新 Release](https://github.com/ShZbz/antigravity-dashboard/releases/latest) 下载 IDE VSIX，通过 **Install from VSIX…** 或 `node ide/manage.mjs install --exe <IDE 可执行文件> --vsix <VSIX 文件>` 安装。启动 IDE 时需附带 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`。详见 [ide/README.md](ide/README.md)。

**Antigravity CLI（`agy`）：**

```sh
node cli/statusline.mjs --preview --language zh-CN
node manage.mjs install-cli
node manage.mjs status-cli
```

在 `agy` 中使用 `/statusline off` 或 `/statusline on` 开关；卸载执行 `node manage.mjs uninstall-cli`。`--language`、`--node`、`--details`、`--width` 及缓存口径说明见 [docs/CLI.md](docs/CLI.md)。

## 指标口径

| 指标 | 定义 |
| --- | --- |
| 上下文窗口 | 最近一次请求开始时的 `estimatedTokensUsed / maxContextTokens`；容量未知时显示不可用 |
| 缓存命中率 | `cacheRead / (uncachedInput + cacheRead + cacheWrite)`，按请求 Token 加权；缓存写入不算命中 |
| Token 总量 | 归一化输入加输出 Token（含思考输出）；任务总量包含委派子代理 |
| 会话 TPS | 有效请求输出 Token 总数 ÷ 对应流式耗时总和 |
| 最近请求 TPS | 最近一次已完成有效请求输出 Token ÷ 流式耗时（生成中显示「计算中…」） |
| TTFT | 首 token 平均耗时，不计入流式 TPS |
| 模型 / 工具耗时 | TTFT + 流式耗时；工具执行区间合并去重时长（重叠只计一次） |
| 5h / 周额度 | 账号返回的 `remainingFraction` 与 `resetTime - now`（非金额余额） |

指标约每 `2.2s` 轮询一次，额度每 `60s` 刷新，倒计时每秒更新。日/月按 `Asia/Shanghai`（UTC+8）划分，周一为每周起始。

对于 Token 口径异常/冲突、空样本、缓冲式工具刷出（`short-tool-window`：流式 `< 5s`、`TTFT >= 1s` 且 `TTFT / duration >= 12`）、极短非工具单包（`< 10ms`、`TTFT >= 1s` 且 `TTFT / duration >= 100`），以及同模型至少 2 个 `>= 1s` 基准样本下超过 `max(2.5 × 中位数, 中位数 + 6 × MAD)` 的 `< 1s` 短样本，均直接从会话 TPS 中排除而非人为限速。详见 [docs/TPS.md](docs/TPS.md)、[docs/CONTEXT_LIMITS.md](docs/CONTEXT_LIMITS.md)、[docs/LONG_CONVERSATIONS.md](docs/LONG_CONVERSATIONS.md) 与 [docs/USAGE.md](docs/USAGE.md)。

## 存储与限制

所有采集仅使用本地回环接口与本地文件，不持久化或上传提示词、回复、思考文本或凭据。

- **桌面数据：** `~/.gemini/antigravity/sidecar_data/antigravity-pulse/panel/data/`（`history-v1/`、`usage-v1/`、可选 `timeline-v1/`、`integration-state.json`）
- **日志：** `~/.gemini/antigravity/sidecar_data/antigravity-pulse/panel/logs/sidecar.log`
- **偏好设置：** `AntigravityPulse/preferences.json`（Windows `%LOCALAPPDATA%`、macOS `~/Library/Application Support`、Linux `${XDG_DATA_HOME:-~/.local/share}`）
- **IDE 数据：** `User/globalStorage/shzbz.antigrative-dashboard-ide/`
- **CLI 运行时 / 配置 / 备份：** `~/.gemini/antigravity-cli/antigrative-dashboard/`、`~/.gemini/antigravity-cli/settings.json`、`~/.gemini/antigravity-cli/.antigrative-dashboard-install.json`

**限制说明：** 本项目为非官方适配器，宿主更新可能导致 DOM 挂载或内部接口失效。桌面端已在 Windows 11（`2.21.1 – 2.40.0`）实机验证；Linux 与 macOS 具备 CI 覆盖，但登录后的 GUI 实机验收尚未完成。独立 IDE 仅在 Windows IDE `2.5.5` 完成实机验证。上下文百分比为宿主估算值（非累计输入 Token），费用为基于内置价格表的估算值而非账单。CLI 状态栏不显示 `tok/s`，因官方载荷不含流式耗时。详见 [COMPATIBILITY.md](COMPATIBILITY.md) 与 [docs/ROBUSTNESS.md](docs/ROBUSTNESS.md)。

## 开发

```sh
npm run typecheck
npm run build
npm test
npm run test:lifecycle
node tools/sync-pricing.mjs --check
npm run package
```

[开发说明](docs/DEVELOPMENT.md) · [兼容性](COMPATIBILITY.md) · [鲁棒性](docs/ROBUSTNESS.md) · [App 手动更新](docs/UPDATES.md) · [变更记录](CHANGELOG.md) · [MIT 协议](LICENSE)
