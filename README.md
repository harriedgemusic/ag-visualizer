# Antigravity Work Map (`ag-visualizer`)

A calm, passive, privacy-first live visual map of **Antigravity IDE** agent activity — built as a native Antigravity IDE extension + standalone browser demo.

> **Origin & Inspiration / Источник идеи**
>
> This project is directly inspired by [**`lot-map`**](https://github.com/alexeyw/lot-map) for Claude Code by **Alexey Volodin (`@alexeyw`)** and his Habr article:
> [«Как мод для Claude Code собрал 1000 звёзд за десять дней»](https://habr.com/ru/articles/1110470/) ([live demo](https://alexeyw.github.io/lot-map/)).
>
> `ag-visualizer` adapts the same calm visual language, 10-station orbital layout, context ring, route trail, token cost attribution, Unicode Braille canvas, and 6 core principles specifically to **Antigravity IDE** (`transcript.jsonl` + `conversation_summaries.db`, read-only out-of-process architecture).

---

## Features (v0.6.0)

- **Dedicated `Thinking` Tab (Full Reasoning Output & Live Progress)**:
  - Top-level **`Map` | `Thinking`** tab switcher (independent per Sidebar / Editor panel, with step counter & live pulsing indicator).
  - Lazily tails `transcript_full.jsonl` read-only (with automatic fallback to `transcript.jsonl`, including child subagent transcripts) only while the **Thinking** tab is open, immediately releasing memory when switching back to **Map**.
  - **Live Thinking Progress Card**: shows current phase (`Thinking…`, `Running tools → next thought`, `Completed`, `Idle`), live elapsed timer, calm animated progress bar (respecting `motion: "reduced"`), clickable segmented timeline bar across reasoning steps, turn/step/character/word/output-token/duration totals, and source badge (`full log` / `compact log`).
  - **Full Multi-Line Stream**: displays complete untruncated `thinking` blocks with turn/step badges, model & subagent tags, triggered tool trails, `All` / `Current turn` scope filter, live search, `Expand / Collapse all`, `Follow` auto-scroll, time-travel replay slicing, and one-click copy per thought — while keeping `Board` and Markdown/SVG exports completely clean.

- **Live Antigravity Model Quota Pools (5h & Weekly), Current Models & 24h / 7d Token Usage**:
  - **Collapsible IDE Quota & Tokens Card** directly above the breakdown bar showing three complementary levels of remaining capacity:
    1. **Active Session Context Budget**: used vs. model context limit (`% remaining` + remaining tokens, auto-calibrated by model or `agVisualizer.contextWindowTokens`).
    2. **Real Antigravity Model Quota Groups (`5h` & `Weekly`)**: dynamically queries the official read-only `agy usage --json` CLI (non-blocking, throttled, no shell, with local `state.vscdb` fallback and plan/credits metadata merge) to display every currently available model group (e.g. **Gemini Models**: `Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`, `Orchestrator (Neon/Carbon/Argon)`; **Claude and GPT models**: `Claude Opus 5.5`, `Claude Sonnet 5.5`), highlighting the active model chip and rendering live `5h` and `Weekly` remaining % bars with reset countdowns and a manual `↻` refresh button.
    3. **Aggregate 24h & 7d IDE Token Usage**: total/input/output tokens, cache hit %, and session count across recent local conversations, plus an optional personal 24h budget meter (`agVisualizer.dailyTokenBudget`).
  - **Status Bar Quota Indicator**: shows active context %, tightest remaining quota for the active model family (`Q <pct>%`), and a detailed hover tooltip breakdown with reset countdowns (toggleable via `agVisualizer.showQuota`).
- **Selectable Detail Levels (`Compact` | `Verbose` | `Debug`)**:
  - Dedicated 3-way segmented bar directly in the panel, interactive switcher in the browser demo, **Select Detail Level** command/view-title icon, and `agVisualizer.detailLevel` setting (default `compact`).
  - **Compact**: calm, folded 16-row activity feed with zero raw content retained.
  - **Verbose**: unfolded scrollable feed (up to 80 recent entries) with `HH:MM:SS` timestamps, `#stepIdx`, `toolName` badges, clickable **Step Metadata Cards**, **Model Token & Cache Hit % Telemetry + Context Growth Sparkline**, clickable **Textual Breakdown Legend** pills, and collapsible **Turn-by-Turn Breakdown** (`Turns`).
  - **Debug (opt-in, session-ephemeral in Trusted Workspaces)**: displays a red `DEBUG` warning banner and adds truncated (`<= 240` chars) `lines`, `args`, `error`, `result`, and `thinking` previews inside clicked Step Cards — immediately purged from memory when switched back to `Verbose`/`Compact`, never persisted by the toolbar, and never included in Markdown snapshots.
- **10 Stations around the Core (`AGY`)**: `You`, `Model`, `Memory`, `Files`, `Shell`, `Network`, `Browser`, `Agents`, `Skills`, `Hooks` — with `you-top` or `you-bottom` orientation.
- **Context Window Ring & Model Status**: Displays live context fill (`input_tokens + cache_read_tokens`) around the central core (`<70%` ash, `70–89%` accent, `>=90%` red), active shortened model name (e.g., `neon-high`, `argon-high`, `hydrogen-xhigh`), model-switch concentric ripples, and answer-ready expanding ring.
- **Live Pulses, Worn Spokes & Route Trail**:
  - Spokes thicken and warm up logarithmically with station usage.
  - 3-dot comet pulses, landing ripples, spoke beams, return pulses, and parallel lanes.
  - Curved Bézier route trail connecting the last 7 visited stations (40s hold + 20s fade).
  - Active calls show radar pulses, dual clock hands (1 min / 10 min), `×N` concurrency badges, and red error fault counters.
  - Orbiting satellites around `Agents` for active subagents, plus pulses from `Agents` for subagent steps.
- **Turn Time & Context Token Breakdown Bar**: Segmented horizontal bar below the status line showing per-station share of tool execution time and context token growth (switchable `Time` / `Tokens`), plus turn/call totals.
- **Interactive Station Inspector & Feed Filter**: Click any station on the map or segment in the breakdown bar to inspect its call share, average/max latency, tokens, faults, top 4 frequent labels, and filter the activity feed to that station.
- **Session Time-Travel Replay & Turn Scrubber**: Scrub backward/forward through historical steps (`0..N`) or jump between user turns (`⏮` / `⏭` / `● Live`) to watch any past moment animate on the map.
- **Braille Orbital Mini-Map & Privacy-Safe Markdown Snapshot**: Toggle between SVG and Unicode Braille (`⠿` / `◇`) views right in the IDE, or copy a redacted Markdown summary (`📋`) with Braille map, station table, and recent activity.
- **Per-Step Context Cost (`contextCost`)**: Estimates how many tokens each step added to the context (`+42k`, `~+14k` when shared across 2–3 calls) and totals per station.
- **Strictly Passive, Read-Only & Privacy-First**:
  - Zero `PreToolUse` hooks (so permission decisions are never intercepted or altered).
  - Zero network calls, zero file writes, and strictly allowlisted read-only `agy usage --json` (non-shell `execFile`) — verified by a TypeScript AST capability guard (`scripts/check-surface.mjs`).
  - Only names are kept (last 2 path segments, URL hostnames, binary names / short labels); file contents, commands, queries, URL credentials, and prompts are discarded immediately.
- **7 Languages + `auto`**: English (`en`), Russian (`ru`), Spanish (`es`), French (`fr`), German (`de`), Italian (`it`), Portuguese (`pt`).
- **Sidebar + Editor Panel + Status Bar + Browser Demo**:
  - Dockable **Work Map** view in the Activity Bar (can be dragged next to chat).
  - Command `Antigravity Work Map: Open Beside Chat` (`agVisualizer.openPanel`).
  - Commands `Antigravity Work Map: Select Conversation` and `Antigravity Work Map: Toggle Demo Mode`.
  - Status Bar indicator (`AGY · 24%`).

---

## Installation in Antigravity IDE

### Install from Open VSX Marketplace (Easiest)

Search for **`Antigravity Work Map`** (`ag-visualizer.ag-visualizer`) directly inside **Antigravity IDE** → **Extensions** (`Cmd+Shift+X` / `Ctrl+Shift+X`), open [Open VSX Registry](https://open-vsx.org/extension/ag-visualizer/ag-visualizer), or install via CLI:

```bash
"/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide" --install-extension ag-visualizer.ag-visualizer
```

### Manual Installation from VSIX

1. Download **`ag-visualizer-0.6.0.vsix`** from [GitHub Releases](https://github.com/harriedgemusic/ag-visualizer/releases/latest).
2. In **Antigravity IDE**, open the **Extensions** panel (`Cmd+Shift+X` / `Ctrl+Shift+X`), click the **`⋯`** menu at the top-right, choose **Install from VSIX...**, and select `ag-visualizer-0.6.0.vsix`.
   - Or install via CLI:
     ```bash
     "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide" --install-extension ag-visualizer-0.6.0.vsix --force
     ```
3. Reload Antigravity IDE (`Developer: Reload Window`), then click the **Work Map** icon in the Activity Bar or run **Antigravity Work Map: Open Beside Chat** from the Command Palette.

### Build from Source

```bash
git clone https://github.com/harriedgemusic/ag-visualizer.git
cd ag-visualizer
npm install
npm run check
npm run package
"/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide" --install-extension ag-visualizer-0.6.0.vsix --force
```

## Standalone Browser Demo

Run the exact same core engine offline in your browser with interactive station inspection, time-travel scrubber, Braille toggle, Markdown export, and a side-by-side **"What Antigravity wrote → What the map kept"** privacy inspector:

```bash
npm run build
open demo/index.html
```

---

## Configuration (`agVisualizer.*`)

| Setting | Default | Description |
| --- | --- | --- |
| `agVisualizer.language` | `"auto"` | `auto`, `en`, `ru`, `es`, `fr`, `de`, `it`, `pt` |
| `agVisualizer.theme` | `"auto"` | `auto` (follows IDE theme), `dark`, `light` |
| `agVisualizer.background` | `"solid"` | `solid` or `transparent` |
| `agVisualizer.layout` | `"you-top"` | `you-top` or `you-bottom` |
| `agVisualizer.motion` | `"full"` | `full` or `reduced` |
| `agVisualizer.coreName` | `"AGY"` | Short label inside the central core (up to 12 chars) |
| `agVisualizer.contextCost` | `true` | Show estimated context token delta per call and per station |
| `agVisualizer.contextWindowTokens` | `0` | Context denominator override (`0` = auto by model, e.g. `1,000,000` for Gemini) |
| `agVisualizer.showQuota` | `true` | Show Antigravity IDE quota pools, active context remaining %, and 24h/7d token usage |
| `agVisualizer.dailyTokenBudget` | `0` | Optional personal 24h token budget (`0` = hidden; `> 0` renders a daily remaining % meter) |
| `agVisualizer.textSize` | `"footnote"` | Feed font size: `caption`, `footnote`, `body` |
| `agVisualizer.detailLevel` | `"compact"` | Detail level: `compact`, `verbose`, or opt-in `debug` (application-scoped; `debug` restricted to Trusted Workspaces) |
| `agVisualizer.subagentNames` | `true` | Prefix subagent steps with their short role name |
| `agVisualizer.colors` | `{}` | Override palette colors by role (`background`, `node`, `line`, `spoke`, `text`, `label`, `faint`, `accent`, `active`, `error`, `memory`, `memoryActive`, `route`) |
| `agVisualizer.memoryPaths` | `[]` | Extra path fragments routed to `Memory` |
| `agVisualizer.memoryServers` | `[]` | MCP server names routed to `Memory` |
| `agVisualizer.memoryCommands` | `[]` | Shell commands routed to `Memory` |
| `agVisualizer.serverStations` | `{}` | Map MCP server names to custom station IDs |
| `agVisualizer.commandStations` | `{}` | Map shell command names to custom station IDs |
| `agVisualizer.antigravityDataDir` | `""` | Application-scoped override for Antigravity data directory (defaults to `~/.gemini/antigravity`) |

---

## Architecture

```text
src/
├── core/        # Pure, zero-I/O engine (types, palette, 7-lang text, setup, classify, cost, feed, draw, reducer, breakdown, inspector, replay, braille, telemetry, quota, demo)
├── watcher/     # Strictly read-only transcript tailer (64 KB chunked), SQLite/FS session discovery, local quota & 24h/7d token usage readers
├── extension/   # Antigravity IDE (VS Code) extension host, settings, strict-CSP webview shell
└── webview/     # Webview client & standalone browser demo entrypoint
scripts/
└── check-surface.mjs  # TypeScript AST capability guard (zero net, zero fs writes, strict read-only CLI allowlist)
test/                  # Unit, privacy canary, performance budget, and reducer regression tests
```

## Verification

```bash
npm run check
```

Runs:
1. `tsc --noEmit` — strict TypeScript typecheck
2. `node scripts/check-surface.mjs` — AST capability guard verifying read-only & network-free surface
3. `node --import tsx --test test/*.test.ts` — classification, privacy canary (`CANARY_SECRET_999`), CPU budgets, SVG/XML/Markdown escaping, breakdown/inspector/replay/braille, and background task lifecycle tests
4. `node esbuild.mjs` — bundles `dist/extension.js`, `dist/webview.js`, and `demo/bundle.js`

## Documentation & Policies

- [PRINCIPLES.md](https://github.com/harriedgemusic/ag-visualizer/blob/main/PRINCIPLES.md) — The 6 core principles and how automated tests enforce them
- [PRIVACY.md](https://github.com/harriedgemusic/ag-visualizer/blob/main/PRIVACY.md) — Exact data handling, redaction rules, and storage scope
- [SECURITY.md](https://github.com/harriedgemusic/ag-visualizer/blob/main/SECURITY.md) — Threat model, security controls, and AppSec audit summaries

## License

MIT
