# Antigrative Dashboard

Real-time token throughput (TPS), prompt cache hit rate, context window breakdown, multi-model quota rings, and a full-page **Token Usage** analytics dashboard for the Antigravity Desktop App (Windows, Linux, and macOS), with live light/dark host theme adaptation, one-way host privacy sync, and English / 简体中文 switching.

## What's Included

| Component | Entrypoint / Name | Purpose |
| :--- | :--- | :--- |
| **Side Panel (UI Sidecar)** | `antigravity-pulse/panel` | Open-canvas live Speed, Cache, Context Window breakdown donut (with large context percentage in the 3-column ambient switcher bar), 5h/weekly header quota rings with countdowns, multi-model mix, smoothly expandable Subagent / Swarm status tree, and opt-in structural call timeline (`modelTimelineEnabled`, off by default). |
| **Full-Page MCP App** | **Plugins → Token Usage** (`open_usage_dashboard`) | Native full-width Token Usage dashboard in the collapsible **Plugins** section of the left sidebar (Antigravity `2.34.0+`, no CDP debug flags required). Features B-v3 open-canvas **Ambient / Native** WCAG AA themes, Master-Detail Spotlight overview, Token-first trend & cross-year 16-week / 365-day heatmaps, customizable `$ USD` / `¥ CNY` API cost estimation, stacked bar drilldowns (`Tokens ⇄ Cost`), collapsible 24-hour spline trends with per-hour model & cost breakdowns, instant single-round-trip multi-account switching that preserves active time windows, **By Model** / **By User** / **Project Stats**, and remote manual entries. |
| **Read-Only MCP Tools** | `query_usage_stats`, `get_quota_and_session` | Let the agent query recorded token usage totals (by `today` / `week` / `month` / `custom` and `model` / `user` / `project`) or inspect live 5h/weekly quotas and active session speed, cache hit rate, and context occupancy. |
| **Optional Inline Widget** | Composer strip & top-right header quota rings | When loopback debug launch is opted in via the sidebar gear popover or `manage.mjs debug-launch on`, renders a right-aligned unified segmented pill capsule (Speed / Token·cache / optional Context) beside the composer with Linear-precision popovers (proportion bars, subagent rollup, and live estimated costs) plus Gemini / Claude quota rings in the title bar. |

## Quick Usage

- **Open the side panel:** Click **Antigrative Dashboard** in the right side panel's **`+`** menu (or open via `sidecar://antigravity-pulse/panel/`).
- **Open the full-page dashboard:** Expand **Plugins** in the left sidebar (`2.39.0+` redesigned sidebar) and select **Token Usage**, or use the **Usage stats** button inside the side panel.
- **Ask the agent directly:**
  - *"Open the Token Usage dashboard"*
  - *"Show my token usage breakdown by model and project this month"*
  - *"Check my remaining Antigravity quotas and current session speed"*
- **Settings & themes:** Click the gear icon (`⚙`) in the side panel or Token Usage dashboard header to switch between **English** and **简体中文**, toggle **Ambient** (`微光蓝紫`) vs **Native** (`素雅单色`) theme styles, adjust independent font scales (`80%`–`150%`), switch `$ USD | ¥ CNY` & edit API pricing, toggle inline cards / header quota rings, or manage the optional debug-launch flag.

## Local Storage & Privacy

All telemetry is collected strictly from local loopback endpoints and local read-only SQLite snapshots — prompts, replies, thinking text, credentials, file paths, and command arguments are never persisted or uploaded. When Antigravity's **Hide name and email** privacy setting is enabled, the dashboard, sidebar, and inline widget automatically mask account labels, Vertex profile paths, projects, sessions, subagents, and manual notes with deterministic placeholders (`Account N`, `Project N`, `Session N`, `Subagent N`, `Hidden`) in real time while leaving read-only AI chat queries (`query_usage_stats`) unredacted.

- **History & usage ledger:** `~/.gemini/antigravity/sidecar_data/antigravity-pulse/panel/data/` (`history-v1/`, `usage-v1/`, and opt-in `timeline-v1/`). Retained across updates and uninstalls.
- **User preferences:** `%LOCALAPPDATA%/AntigravityPulse/preferences.json` (Windows), `~/Library/Application Support/AntigravityPulse/preferences.json` (macOS), or `${XDG_DATA_HOME:-~/.local/share}/AntigravityPulse/preferences.json` (Linux).

## Repository & License

- **Source & documentation:** [ShZbz/antigravity-dashboard](https://github.com/ShZbz/antigravity-dashboard) (independent MIT fork based on `v0.8.7` of `ATtacK030130/antigrative-dashboard`).
- **License:** MIT
