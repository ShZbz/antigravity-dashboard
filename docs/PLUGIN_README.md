# Antigrative Dashboard

Real-time token throughput (TPS), prompt cache hit rate, context window breakdown, multi-model quota rings, and a full-page **Token Usage** analytics dashboard for the Antigravity Desktop App (Windows, Linux, and macOS), with live light/dark host theme adaptation and English / 简体中文 switching.

## What's Included

| Component | Entrypoint / Name | Purpose |
| :--- | :--- | :--- |
| **Side Panel (UI Sidecar)** | `antigravity-pulse/panel` | Live Speed, Cache, Context Window breakdown donut, 5h/weekly quota rings with countdowns, multi-model mix, hierarchical Subagent / Swarm status tree, and opt-in structural call timeline (`modelTimelineEnabled`, off by default). |
| **Full-Page MCP App** | **Plugins → Token Usage** (`open_usage_dashboard`) | Native full-width Token Usage dashboard in the collapsible **Plugins** section of the left sidebar (Antigravity `2.34.0+`, no CDP debug flags required). Supports Spectrum 4-color / Native theme styles, KPI sparklines & cost/cache insights, daily/weekly Tokens & Cost heatmaps, customizable `$ USD` / `¥ CNY` API cost estimation, stacked bar drilldowns (`Tokens ⇄ Cost`), 24-hour spline trends, multi-account isolation, **By Model** / **By User** / **Project Stats**, and remote manual entries. |
| **Read-Only MCP Tools** | `query_usage_stats`, `get_quota_and_session` | Let the agent query recorded token usage totals (by `today` / `week` / `month` / `custom` and `model` / `user` / `project`) or inspect live 5h/weekly quotas and active session speed, cache hit rate, and context occupancy. |
| **Optional Inline Widget** | Composer strip & top-right header quota rings | When loopback debug launch is opted in via the sidebar gear popover or `manage.mjs debug-launch on`, mirrors compact Speed / Cache / Context cards beside the composer and Gemini / Claude quota rings in the title bar. |

## Quick Usage

- **Open the side panel:** Click **Antigrative Dashboard** in the right side panel's **`+`** menu (or open via `sidecar://antigravity-pulse/panel/`).
- **Open the full-page dashboard:** Expand **Plugins** in the left sidebar (`2.39.0+` redesigned sidebar) and select **Token Usage**, or use the **Usage stats** button inside the side panel.
- **Ask the agent directly:**
  - *"Open the Token Usage dashboard"*
  - *"Show my token usage breakdown by model and project this month"*
  - *"Check my remaining Antigravity quotas and current session speed"*
- **Settings & themes:** Click the gear icon in the side panel header to switch between **English** and **简体中文**, toggle **Spectrum** vs **Native** theme styles, adjust independent font scales, toggle inline cards / header quota rings, or manage the optional debug-launch flag. Customize API pricing (`USD` / `CNY` & per-model rates) from the pricing button inside the Token Usage dashboard.

## Local Storage & Privacy

All telemetry is collected strictly from local loopback endpoints and local read-only SQLite snapshots — prompts, replies, thinking text, credentials, file paths, and command arguments are never persisted or uploaded.

- **History & usage ledger:** `~/.gemini/antigravity/sidecar_data/antigravity-pulse/panel/data/` (`history-v1/`, `usage-v1/`, and opt-in `timeline-v1/`). Retained across updates and uninstalls.
- **User preferences:** `%LOCALAPPDATA%/AntigravityPulse/preferences.json` (Windows), `~/Library/Application Support/AntigravityPulse/preferences.json` (macOS), or `${XDG_DATA_HOME:-~/.local/share}/AntigravityPulse/preferences.json` (Linux).

## Repository & License

- **Source & documentation:** [ShZbz/antigravity-dashboard](https://github.com/ShZbz/antigravity-dashboard) (independent MIT fork based on `v0.8.7` of `ATtacK030130/antigrative-dashboard`).
- **License:** MIT
