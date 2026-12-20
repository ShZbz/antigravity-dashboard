<div align="center">

<img src="docs/assets/hero.png" width="100%" alt="Antigrative Dashboard composer strip with speed, cache hit, token total, and context usage">

# Antigrative Dashboard

Unofficial plugin and sidecar for Google Antigravity that displays token throughput, cache hit rate, context occupancy, and five-hour / weekly quotas beside the composer, in the side panel, in a full-page Token Usage dashboard, in the standalone IDE, and in the CLI status line.

[![Version 0.13.0](https://img.shields.io/badge/version-0.13.0-91adff?style=flat-square&labelColor=252936)](CHANGELOG.md)
[![Platforms](https://img.shields.io/badge/host-Windows%20%7C%20Linux%20%7C%20macOS-83d8b9?style=flat-square&labelColor=252936)](COMPATIBILITY.md)
[![Antigravity 2.21.1 - 2.40.0](https://img.shields.io/badge/Antigravity-2.21.1%20--%202.40.0-c5a0ff?style=flat-square&labelColor=252936)](COMPATIBILITY.md)
[![MIT](https://img.shields.io/badge/license-MIT-d4d9e6?style=flat-square&labelColor=252936)](LICENSE)

[Preview](#preview) · [Features](#features) · [Install](#install-and-manage) · [Metrics](#how-metrics-work) · [Privacy](#storage-and-limitations) · [Development](#development) · [中文](README.zh-CN.md)

</div>

> [!NOTE]
> This repository is an independent MIT-licensed fork based on `v0.8.7` of [`ATtacK030130/antigrative-dashboard`](https://github.com/ATtacK030130/antigrative-dashboard) (`Copyright (c) 2026 AG Pulse contributors`). Releases from `v0.8.8` onward are maintained here (`ShZbz/antigravity-dashboard`) with no affiliation with or endorsement from the original authors. See [CHANGELOG.md](CHANGELOG.md) for release history.

## Preview

<sub>All UI screenshots below are rendered from the current built production bundles using illustrative sample data (dark Ambient theme, `Asia/Shanghai`). Header quota rings use an illustrative host titlebar mock. The CLI preview renders actual `cli/statusline.mjs` ANSI output from a sample CLI `1.5.20` payload; see [docs/CLI.md](docs/CLI.md) for real Linux CLI `1.3.3` session captures.</sub>

### Inline composer strip & popovers

<img src="docs/assets/responsive.png" width="100%" alt="Narrow three-icon layout in the main composer and independent metrics beside a subagent composer">

<table>
<tr><th width="50%">Session statistics popover</th><th width="50%">Token usage popover</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/speed.png" width="100%" alt="Session statistics popover showing TPS, TTFT, time split, output split, and Open sidebar action"></td>
<td width="50%" valign="top"><img src="docs/assets/widget.png" width="100%" alt="Token usage popover showing token mix bar, subagent rollup, estimated cost, and multi-model donut"></td>
</tr>
<tr><th width="50%">Context & quotas popover</th><th width="50%">Header quota rings (illustrative host titlebar)</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/context.png" width="100%" alt="Context window occupancy, five-hour and weekly quotas with reset countdowns, and language switcher"></td>
<td width="50%" valign="top"><img src="docs/assets/header-quota.png" width="100%" alt="Concentric Gemini and Claude/GPT quota rings popover inside an illustrative host titlebar mock"></td>
</tr>
</table>

### Side panel

<table>
<tr><th width="50%">Overview & context breakdown</th><th width="50%">Multi-model mix</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/sidebar-panel.png" width="100%" alt="Side panel overview with header quota rings, speed/cache/context switcher, and context breakdown"></td>
<td width="50%" valign="top"><img src="docs/assets/sidebar-model-mix.png" width="100%" alt="Side panel multi-model donut breakdown with subagent toggle"></td>
</tr>
<tr><th width="50%">Subagent & Swarm status tree</th><th width="50%">Opt-in model call timeline</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/sidebar-subagents.png" width="100%" alt="Side panel Subagents tree showing status dots, TPS, token totals, and context rings"></td>
<td width="50%" valign="top"><img src="docs/assets/sidebar-timeline.png" width="100%" alt="Side panel opt-in Model timeline with Plan, Worker, and Tools-Agents swimlanes"></td>
</tr>
</table>

### Token Usage dashboard (full-page MCP App / modal)

<table>
<tr><th width="50%">Activity overview</th><th width="50%">Usage details (By Model / By User)</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/usage-overview.png" width="100%" alt="Activity overview with Spotlight KPIs, 30-day trend, top models, and 16-week heatmap"></td>
<td width="50%" valign="top"><img src="docs/assets/usage-details.png" width="100%" alt="Usage details stacked bar chart, account switcher, and expandable model variant rows"></td>
</tr>
<tr><th width="50%">24-hour trend & variant breakdown</th><th width="50%">Project Stats drilldown</th></tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/usage-hourly-breakdown.png" width="100%" alt="Expanded 24-hour spline trend chart with per-model hourly cost tooltip and variant table"></td>
<td width="50%" valign="top"><img src="docs/assets/usage-projects.png" width="100%" alt="Project Stats conversation and subagent drilldown with synced donut chart"></td>
</tr>
</table>

### CLI status line (ANSI preview)

<img src="docs/assets/cli-statusline.png" width="100%" alt="CLI status line rendered from cli/statusline.mjs ANSI stdout with an illustrative CLI 1.5.20 payload">

<sub>Rendered from actual `cli/statusline.mjs --language en --width 100 --details` ANSI output using an illustrative CLI `1.5.20` payload (not a live session capture). Real Linux CLI `1.3.3` session captures are in [docs/CLI.md](docs/CLI.md).</sub>

## Features

- **Inline composer strip & popovers:** Displays weighted session TPS, total tokens, cache hit rate, and context percentage in a segmented pill beside the model selector; compacts to three interactive icons when space is tight. Independent toggles control speed, cache, and context cards (`inlineShowSpeed`, `inlineShowCache`, `inlineShowContext`). Popovers show time/output splits, token mix bars, single-row subagent totals, multi-model donut rings, five-hour/weekly quotas with countdowns, and a language switch.
- **Top-bar quota rings:** Mirrors Gemini and Claude/GPT five-hour and weekly quota rings into the main window's top-right toolbar (`inlineShowHeaderQuota`), hiding automatically while the plugin side panel is open.
- **Side panel:** Opens from **Open sidebar →** or the auxiliary pane (**+ → Extensions → Antigrative Dashboard**). Shows Speed/Cache/Context summary, SQLite WAL context breakdown, concentric quota rings, interactive multi-model donut (`Total` / `Output` / `Calls`, `Session only` / `Include subagents`), hierarchical subagent/Swarm status tree, and an opt-in structural call timeline (`modelTimelineEnabled`, off by default, zero disk writes when disabled; records no prompts, replies, paths, or command arguments).
- **Token Usage dashboard (MCP App / modal):** Available via **Plugins → Token Usage** on Antigravity `2.34.0+` (no CDP flags required), from the side panel, or from the inline popover. Includes Activity Overview (Spotlight, trend spline, top models, 16-week/365-day heatmap), Usage Details (**By Model**, **By User**, **Project Stats**; **Simple / Detailed** grouping; **Day / Week / Month / Custom** windows; collapsible 24-hour trend; manual remote usage entries), **Ambient / Native** themes, multi-account isolation (`All Accounts`, primary, regular, `Vertex · <instance>`), and API cost estimates in `USD` or `CNY` with editable pricing.
- **Host privacy sync:** Follows Antigravity's **Hide name and email** (`hideAccountInfo`) toggle one-way across dashboard, sidebar, and inline views, deterministically masking account labels, projects, sessions, and subagents (`Account N`, `Project N`, `Session N`, `Subagent N`, `Hidden`).
- **Read-only MCP tools:** Exposes `query_usage_stats` and `get_quota_and_session` via `mcp/server.mjs` for agent queries without modifying local records.
- **Localization & runtime:** English and Simplified Chinese (`简体中文`) shared via `AntigravityPulse/preferences.json`. Optional Rust native engine (`pulse-accel`) for SQLite reads and ledger indexing; set `PULSE_DISABLE_NATIVE_ACCEL=1` to force the pure TypeScript runtime.
- **IDE & CLI adapters:** Standalone VSIX for Antigravity IDE (`ide/README.md`) and `statusLine` script for Antigravity CLI (`docs/CLI.md`). Remaining CLI quota colors are green `>=70%`, yellow `30%–<70%`, red `<30%`.

## Install and manage

Requires **Node.js 20+** (zero runtime npm or pip dependencies; `install.ps1` / `install.sh` can also reuse the host's bundled Electron Node runtime, and Python 3.10+ wrapper shims remain available). Supported on **Windows, Linux, and macOS** for **Antigravity desktop App 2.21.1 – 2.40.0**.

Download the ZIP from the [latest release](https://github.com/ShZbz/antigravity-dashboard/releases/latest) and extract it to a permanent folder, or clone the repo:

```sh
git clone https://github.com/ShZbz/antigravity-dashboard.git
cd antigravity-dashboard
node manage.mjs install
```

Platform wrappers: `./install.ps1` / `./uninstall.ps1` (Windows), `sh install.sh` / `sh uninstall.sh` (Linux/macOS), or `python manage.py <action>` (`python3` on Linux/macOS). Do not run with `sudo`.

| Action | Command | Effect |
| --- | --- | --- |
| Install / update | `node manage.mjs install` | Copies runtime adapter; keeps settings and saved statistics |
| Panel only | `node manage.mjs install --panel-only` | Installs the sidecar panel without inline attachment |
| Disable / enable | `node manage.mjs disable` / `enable` | Toggles plugin without reinstalling (no restart required) |
| Status | `node manage.mjs status` | Checks installation, enabled state, and attachment health |
| Uninstall | `node manage.mjs uninstall` | Removes the plugin while keeping saved statistics |

Add `--instance (all|pro|vertex)` to target a specific local instance. First installation, code updates, and uninstall require a full Antigravity restart. Default installation never modifies `resources/app.asar`; the inline strip attaches via the host's local loopback renderer debug endpoint (unofficial; host DOM changes may require an adapter update, while the side panel remains the fallback). Keep the extracted folder for management commands.

**Standalone Antigravity IDE:** Download the IDE VSIX from the [latest release](https://github.com/ShZbz/antigravity-dashboard/releases/latest) and use **Install from VSIX…**, or run `node ide/manage.mjs install --exe <IDE exe> --vsix <file>`. Launch the IDE with `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`. See [ide/README.md](ide/README.md).

**Antigravity CLI (`agy`):**

```sh
node cli/statusline.mjs --preview
node manage.mjs install-cli
node manage.mjs status-cli
```

Inside `agy`, toggle with `/statusline off` or `/statusline on`. Remove with `node manage.mjs uninstall-cli`. See [docs/CLI.md](docs/CLI.md) for `--language`, `--node`, `--details`, `--width`, and cache-rate scope.

## How metrics work

| Metric | Definition |
| --- | --- |
| Context window | Latest request-start `estimatedTokensUsed / maxContextTokens`; unknown capacity stays unavailable |
| Cache hit | `cacheRead / (uncachedInput + cacheRead + cacheWrite)`, token-weighted across requests; cache writes are not hits |
| Token total | Normalized input plus output tokens (including thinking); task total includes delegated subagents |
| Session TPS | Eligible output tokens divided by total streaming duration across valid requests |
| Last-request TPS | Latest settled request output tokens divided by streaming duration (`Generating…` while active) |
| TTFT | Average time to first token; excluded from streaming TPS |
| Model / tool time | TTFT + streaming duration; union of tool execution intervals (overlaps counted once) |
| 5h / weekly quota | Account-reported `remainingFraction` and `resetTime - now` (not a currency balance) |

Metrics poll roughly every `2.2s`, quotas refresh every `60s`, and countdowns tick every second. Days and months use `Asia/Shanghai` (UTC+8); weeks start Monday.

Samples with invalid/conflicting token scopes, empty payloads, buffered tool-call flushes (`short-tool-window`: stream `< 5s`, `TTFT >= 1s`, `TTFT / duration >= 12`), ultra-short non-tool flushes (`< 10ms`, `TTFT >= 1s`, `TTFT / duration >= 100`), or same-model short-sample outliers (`< 1s` above `max(2.5 × median, median + 6 × MAD)` with `>= 2` baseline samples `>= 1s`) are excluded from session TPS rather than capped. See [docs/TPS.md](docs/TPS.md), [docs/CONTEXT_LIMITS.md](docs/CONTEXT_LIMITS.md), [docs/LONG_CONVERSATIONS.md](docs/LONG_CONVERSATIONS.md), and [docs/USAGE.md](docs/USAGE.md).

## Storage and limitations

All telemetry uses loopback endpoints and local files only; prompts, replies, thinking text, and credentials are not persisted or uploaded.

- **Desktop data:** `~/.gemini/antigravity/sidecar_data/antigravity-pulse/panel/data/` (`history-v1/`, `usage-v1/`, opt-in `timeline-v1/`, `integration-state.json`)
- **Logs:** `~/.gemini/antigravity/sidecar_data/antigravity-pulse/panel/logs/sidecar.log`
- **Preferences:** `AntigravityPulse/preferences.json` (Windows `%LOCALAPPDATA%`, macOS `~/Library/Application Support`, Linux `${XDG_DATA_HOME:-~/.local/share}`)
- **IDE data:** `User/globalStorage/shzbz.antigrative-dashboard-ide/`
- **CLI runtime / settings / backup:** `~/.gemini/antigravity-cli/antigrative-dashboard/`, `~/.gemini/antigravity-cli/settings.json`, `~/.gemini/antigravity-cli/.antigrative-dashboard-install.json`

**Limitations:** This is an unofficial adapter and host updates may break DOM attachment or internal endpoints. Desktop App is verified on Windows 11 (`2.21.1 – 2.40.0`); Linux and macOS have CI coverage, but signed-in GUI verification remains open. Standalone IDE is verified on Windows IDE `2.5.5` only. Context percentage is a host estimate (not cumulative input tokens), and displayed API costs are estimates from the built-in pricing table rather than billing. CLI status line does not display `tok/s` because the documented payload omits streaming duration. See [COMPATIBILITY.md](COMPATIBILITY.md) and [docs/ROBUSTNESS.md](docs/ROBUSTNESS.md).

## Development

```sh
npm run typecheck
npm run build
npm test
npm run test:lifecycle
node tools/sync-pricing.mjs --check
npm run package
```

[Development guide](docs/DEVELOPMENT.md) · [Compatibility](COMPATIBILITY.md) · [Robustness](docs/ROBUSTNESS.md) · [Manual App updates](docs/UPDATES.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
