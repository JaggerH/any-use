# any-use

[![CI](https://github.com/JaggerH/any-use/actions/workflows/ci.yml/badge.svg)](https://github.com/JaggerH/any-use/actions/workflows/ci.yml)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0%20(MIT%20%2B%20NO%20CLAUDE)-black.svg)](./LICENSE)

**One minimal execution surface for AI agents across Browser, Desktop, Android and iOS — six atomic verbs, one Target URI, one JSON envelope, one-page `SKILL.md`, and a strict 6-tool MCP server.**

No brain. No inbox. No website recipes. No custom Chrome extension. No hand-rolled driver engines.

```bash
any-use targets --json
any-use snapshot browser:chrome:1 -i --json
any-use act browser:chrome:1 click --ref @e1 --json
any-use wait browser:chrome:1 --text "Order placed" --timeout 5000 --json
```

---

## Why any-use?

- **Thin official upstream wrappers — zero hand-rolled engines.** Browser → Google `chrome-devtools-mcp` (default hot channel) or Vercel `agent-browser` CLI (fallback / explicit); Desktop → `agent-desktop` / `open-computer-use` / `orca computer`; Android + iOS → `@mobilenext/mobile-mcp`. We never re-implement CDP/AX, uiautomator XML, simctl or WDA; drivers only map official tool I/O into the six-verb contract and pass through `challenge_detected` untouched.
- **CLI-first + one-page skill.** Agents learn the whole loop — `targets → snapshot → act → wait` — from a single `SKILL.md`. Works with Orca, Claude Code, Codex, OpenCode, Antigravity and any shell-capable agent.
- **Strictly 6 MCP tools.** `any_targets`, `any_snapshot`, `any_act`, `any_wait`, `any_screenshot`, `any_session`. Nothing else bloating tool schemas. stdio and Streamable HTTP.
- **Deterministic `@eN` refs + incremental `treeDiff`.** Compact accessibility trees, interactive/query filters, `maxNodes`/`maxDepth` limit placeholders, and `~` / `-` deltas instead of re-reading the whole page.
- **Machine-readable errors with `sideEffectDelivered`.** Every failure says whether retrying is safe (`no` / `maybe` / `yes`) and gives a hint — no guessing after a timeout.
- **Declarative `wait`.** `--text`, `--gone`, `--enabled` with timeouts. `SKILL.md` forbids `sleep` loops.
- **Concurrent-agent safety.** TTL session leases (`acquire` / `release` / `list` / `status`) prevent two agents from driving the same target at once.
- **Offline MockDriver.** `--mock` gives a complete Browser + Desktop sandbox for tests, demos and CI — zero dependencies.

### How it compares

| | **any-use** | Browser-extension agent bridges | Single-surface MCP servers | Ad-hoc Playwright scripts |
| --- | --- | --- | --- | --- |
| Surfaces | Browser · Desktop · Android · iOS | Browser only | Usually one | Browser only |
| Unified Target URI + envelope | ✅ | Varies | Rarely | ❌ |
| Thin official upstream drivers | ✅ agent-browser · chrome-devtools-mcp · mobile-mcp | ❌ requires install | Sometimes | ✅ but script-local |
| CLI + one-page `SKILL.md` | ✅ | ❌ / docs | Usually MCP-only | ❌ |
| MCP | Exactly 6 tools, stdio + Streamable HTTP | Usually many tools | Varies | ❌ |
| `@eN` refs + incremental `treeDiff` | ✅ | Rarely | Varies | ❌ |
| Session leases across agents | ✅ | ❌ | ❌ | ❌ |
| Machine-readable error + `sideEffectDelivered` | ✅ 16 codes | ❌ | Varies | ❌ |
| Remote relay prefix | ✅ `remote:<host>/<target>` (relay in M3) | ❌ | ❌ | ❌ |
| Offline mock driver | ✅ | ❌ | Rarely | ❌ |

---

## Thin Official Upstream Wrappers

**Philosophy: wrap and bundle official/mainstream upstream engines, never hand-roll a partial engine.**

**Official upstream engines are bundled inside `any-use`** — install ONLY `any-use`; no separate global `agent-browser`, `agent-desktop`, `chrome-devtools-mcp` or `mobile-mcp` install is required. Each driver resolves its bundled JS entrypoint from `node_modules` via `createRequire` and launches it with `process.execPath` (`node <entry> ...`), which works identically on Windows, Linux and macOS without PATH shims or `npx -y` cold starts. Explicit `options.bin` / `command` / env overrides and system PATH / `npx` remain as fallbacks.

| Surface | Bundled official upstream(s) | any-use driver | Enable / optional fallback |
| --- | --- | --- | --- |
| Browser | Google `chrome-devtools-mcp` (`--autoConnect`, default hot channel) · Vercel `agent-browser` CLI (`--auto-connect` / `--cdp <url>`, `--session <id>`, fallback / explicit) | `@any-use/driver-browser` | Enable remote debugging in Chrome/Edge at `chrome://inspect/#remote-debugging` (or pass `--cdp-url` / `--cdp <url>`); no global install needed (optional fallback: `npm i -g agent-browser` / `npx -y chrome-devtools-mcp@latest --autoConnect`) |
| Desktop | `agent-desktop` · `open-computer-use` (`ocu`) · `orca computer` | `@any-use/driver-desktop` | Bundled `agent-desktop` is used automatically; grant Accessibility + Screen Recording. Optional alternates: `npm i -g open-computer-use` (stdio MCP via `open-computer-use mcp` / `ocu mcp`) or Orca with `orca computer --help` |
| Android | `@mobilenext/mobile-mcp` | `@any-use/driver-android` | Bundled; install Android platform-tools (`adb`) and boot an emulator/USB device with USB debugging |
| iOS | `@mobilenext/mobile-mcp` | `@any-use/driver-ios` | Bundled; install Xcode and boot an iOS Simulator or connect a paired device |

- Drivers are thin adapters: they invoke the official CLI/MCP tools, then normalize targets, accessibility trees (`@eN` + `treeDiff` via core `buildSnapshot`), actions, waits, screenshots and errors.
- `capabilities()` reports `installed: true/false`, the resolved upstream and bundled/PATH state; for Chrome/Edge enable remote debugging at `chrome://inspect/#remote-debugging` or pass a CDP URL.
- Missing upstreams fail clearly with `unsupported_capability` and copy-paste setup guidance instead of silently degrading to a toy engine.
- All tests are offline: injectable `ExecCommandFn` / `McpToolCaller`, fake local subprocesses and MCP `InMemoryTransport` — no real browser, phone or network required.

---

## 30-Second Quickstart

Requires Node.js 20+ (CI uses Node 22) and pnpm.

```bash
git clone https://github.com/JaggerH/any-use.git
cd any-use
pnpm install
pnpm build

# 1. Discover targets (offline demo driver)
node packages/cli/dist/bin.js targets --mock --json

# 2. Observe: accessibility tree with @eN refs
node packages/cli/dist/bin.js snapshot browser:chrome:1 --mock -i --json

# 3. Act: dismiss the cookie banner (ref from your snapshot, e.g. @e1)
node packages/cli/dist/bin.js act browser:chrome:1 click --ref @e1 --mock --json

# 4. Re-observe, act, wait declaratively
node packages/cli/dist/bin.js snapshot browser:chrome:1 --mock --json
node packages/cli/dist/bin.js act browser:chrome:1 click --ref @e7 --mock --json
node packages/cli/dist/bin.js wait browser:chrome:1 --text "Order placed" --timeout 5000 --mock --json
```

> Published package layout: `npx -y any-use ...` exposes the same `any-use` binary. The MockDriver stores state in `~/.any-use/` so multi-command demo loops behave like a real target.

---

## CLI

```bash
any-use targets [--surface browser|desktop|android|ios] [--capabilities] [--json] [--mock]
any-use snapshot <target> [-i|--interactive] [--query <text>] [--max-nodes <n>] [--full-tree] [--json] [--mock]
any-use act <target> <kind> [--ref @e1] [--text "..."] [--url "..."] [--key Enter] [--direction down] [--amount 300] [--expression <js>] [--file <path>]... [--selector <css>] [--foreground] [--json] [--mock]
any-use wait <target> [--text "..."] [--gone "..."] [--enabled @e1|"Button"] [--timeout <ms>] [--json] [--mock]
any-use screenshot <target> [--out <file>] [--full-page] [--format png|jpeg|webp] [--json] [--mock]
any-use session acquire|release|list|status [target] [--owner <name>] [--session <id>] [--ttl <ms>] [--json]
any-use doctor [--json]
any-use relay serve [--host 127.0.0.1] [--port 8766] [--token <secret>] [--allow-insecure-localhost] [--allow-eval] [--upload-dir <dir>]... [--mock]
any-use skills print
any-use skills install [--agent claude|codex|orca|generic] [--dir <path>]
any-use mcp [--transport stdio|http] [--host 127.0.0.1] [--port 8765] [--allow-eval] [--upload-dir <dir>]... [--mock]
```

- `--json` prints one `AnyEnvelope` to stdout; exit code `0` for `ok: true`, `1` for errors.
- `targets` without `--surface` tolerates partial failures: ready surfaces are returned and failing ones appear under `data.unavailable` (explicit `--surface <name>` still fails clearly).
- Relay/MCP are default-safe: `eval` is denied unless started with `--allow-eval` or `ANY_USE_ALLOW_EVAL=1`; `upload` is denied unless `--upload-dir <dir>` (repeatable) or `ANY_USE_UPLOAD_DIRS` (`:`/`;`-separated) is configured. Paths are canonicalized (symlinks/`..`) and must stay inside allowed directories. CLI `act` accepts the same `--allow-eval` / `--upload-dir` flags.
- Action kinds: `click`, `right-click`, `type` (append), `fill` (replace), `press`/`key`, `scroll`, `navigate`/`goto`/`open`, `focus`, `hover`, `tab-open` (`--url`), `tab-close`, `eval` (`--expression <js>`), `upload` (`--ref`/`--selector` + repeatable `--file <path>`).
- Add `--session <id>` to target commands when a lease is held by your session.
- Target commands accept `--cdp-url <url>` (or `ANY_USE_CDP_URL`) and `ANY_USE_BROWSER_ENGINE=chrome-devtools-mcp|agent-browser` for the browser driver (default prefers the persistent `chrome-devtools-mcp` stdio MCP; `agent-browser` is the fallback / explicit override).
- Remote targets `remote:<host>/<innerTarget>` are routed with repeatable `--relay <host>=<url>[,token=<secret>]` or `ANY_USE_RELAYS` (JSON host map, e.g. `{"cortana":{"url":"http://cortana:8766","token":"..."}}`).
- Human verification still returns `challenge_detected` by default; set `ANY_USE_CHALLENGE_POLICY=auto` to enable the pluggable solver chain. The browser driver ships a ddddocr plugin (text captchas and slider gaps) via `ANY_USE_DDDDOCR_URL` pointing at `python -m ddddocr api`, or `ANY_USE_DDDDOCR_AUTOSTART=1` to start the sidecar on demand. Use `ANY_USE_CHALLENGE_ARTIFACT_DIR` for JSON evidence bundles and `ANY_USE_CHALLENGE_MAX_ATTEMPTS` to bound attempts. When a side-effectful action is not replayed after resolution, the driver returns `challenge_resolved`.

### Target URIs

| Surface | Target URIs |
| --- | --- |
| Browser | `browser:chrome`, `browser:chrome:<tabId>`, `browser:edge`, `browser:edge:<tabId>` |
| Desktop | `desktop:app/<name>`, `desktop:window/<id>` |
| Android | `android:<serial>` |
| iOS | `ios:sim/<udid>`, `ios:device/<udid>` |
| Remote | `remote:<host>/<innerTarget>` e.g. `remote:cortana/browser:chrome:123` |

### `any-use doctor`

```bash
any-use doctor          # readable table: Node version + 4 surfaces (Ready / Not Installed, engine, install command) + relays
any-use doctor --json   # standard AnyEnvelope with node, surfaces, relays and allReady
```

`doctor` probes all four official upstream wrappers in parallel (`capabilities()`), reports the detected engine, and prints one-line official install/enable commands for every missing surface. It also checks `GET /health` for each host configured through `ANY_USE_RELAYS`.

### `any-use relay serve`

```bash
any-use relay serve --host 127.0.0.1 --port 8766 --token $ANY_USE_RELAY_TOKEN
any-use relay serve --host 127.0.0.1 --port 8766 --token secret --mock
any-use relay serve --host 127.0.0.1 --port 8766 --allow-insecure-localhost --mock
```

Starts `@any-use/relay` (120s keep-alive, Bearer auth via `--token` or `ANY_USE_RELAY_TOKEN`, `POST /v1/{targets,snapshot,act,wait,screenshot,session}` and public `GET /health`, graceful `SIGINT`/`SIGTERM`). Clients then route with `--relay cortana=http://<host>:8766,token=...` or `ANY_USE_RELAYS`:

```bash
node packages/cli/dist/bin.js snapshot remote:cortana/browser:chrome:1 --json
node packages/cli/dist/bin.js act remote:cortana/desktop:app/Notes right-click --ref @e1 --json
```

`--allow-insecure-localhost` permits tokenless binds only on `127.0.0.1`/`::1` for local testing.

### SKILL.md for agents

```bash
any-use skills print
any-use skills install --agent claude   # ~/.claude/skills/any-use/SKILL.md
any-use skills install --agent codex    # ~/.codex/skills/any-use/SKILL.md
any-use skills install --agent orca     # ~/.orca/skills/any-use/SKILL.md
any-use skills install --dir ./skills   # ./skills/SKILL.md
```

`SKILL.md` teaches the core loop, snapshot/diff semantics, error codes, session leases, and the hard rules: **no `sleep` (use `wait`), never bypass login or CAPTCHA, confirm destructive actions, check `sideEffectDelivered` before retrying.**

---

## MCP Server (exactly 6 tools)

| Tool | Purpose |
| --- | --- |
| `any_targets` | List targets + capability/permission self-check (`surface?`, `includeCapabilities?`) |
| `any_snapshot` | Accessibility tree with `@eN` refs, filters, limits and `treeDiff` (`target`, `interactive?`, `query?`, `maxNodes?`, `fullTree?`, `sessionId?`) |
| `any_act` | One atomic action (`target`, `kind`, `ref?`, `text?`, `url?`, `key?`, `direction?`, `amount?`, `foreground?`, `sessionId?`) |
| `any_wait` | Declarative wait (`target`, `text?`, `gone?`, `enabled?`, `timeoutMs?`, `sessionId?`) |
| `any_screenshot` | Base64 image + MIME + dimensions (`target`, `fullPage?`, `format?`, `sessionId?`) |
| `any_session` | Leases (`op: acquire|release|list|status`, `target?`, `sessionId?`, `owner?`, `ttlMs?`) |

Every tool returns the same JSON envelope as CLI `--json` (as a text content block, `isError: true` on failure).

### Claude Code / Claude Desktop

```bash
claude mcp add any-use -- npx -y any-use mcp
```

`claude_desktop_config.json` (or `.mcp.json`):

```json
{
  "mcpServers": {
    "any-use": {
      "command": "npx",
      "args": ["-y", "any-use", "mcp", "--mock"]
    }
  }
}
```

Drop `--mock` once native drivers are installed. To use the Streamable HTTP server instead, start `any-use mcp --transport http --host 127.0.0.1 --port 8765` and point the client at `http://127.0.0.1:8765/mcp`.

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.any-use]
command = "npx"
args = ["-y", "any-use", "mcp"]
```

### Orca

```bash
# stdio: register the command with Orca's tool/MCP registry
any-use mcp --mock
# or run Streamable HTTP and register the URL
any-use mcp --transport http --host 127.0.0.1 --port 8765 --mock
# URL: http://127.0.0.1:8765/mcp   (pass this to `orca bot tools add` for your Orca version)
```

The HTTP server sets `keepAliveTimeout = 120_000` and `headersTimeout = 125_000` to avoid idle-connection EOFs from Go `net/http` clients.

### StreamLine / any Streamable HTTP client

- Endpoint: `POST http://127.0.0.1:8765/mcp`
- Stateful MCP sessions via `mcp-session-id`; JSON responses enabled; loopback bind by default.

---

## Architecture

```
 Hosts / agents: Orca · Claude Code · Codex · OpenCode · Antigravity · StreamLine
        │  CLI + SKILL.md                      │  MCP stdio / Streamable HTTP
        ▼                                      ▼
 ┌─────────────────────────────────────────────────────────────────┐
 │ Entrypoints: any-use CLI  ·  @any-use/mcp (strictly 6 tools)  │
 └───────────────────────────────┬─────────────────────────────────┘
                                 ▼
 ┌─────────────────────────────────────────────────────────────────┐
 │ @any-use/core — protocol kernel                                │
 │ Target URI · AnyEnvelope · AnyError · Tree + treeDiff + @eN   │
 │ Router · SessionLeaseManager · Snapshot cache                   │
 └───────────────────────────────┬─────────────────────────────────┘
                                 ▼
 ┌─────────────────────────────────────────────────────────────────┐
 │ AnyDriver per surface                                          │
 │ MockDriver · Thin official-upstream wrappers                    │
 │ Browser: agent-browser / chrome-devtools-mcp · Desktop: agent-  │
 │ desktop / open-computer-use / orca computer · Mobile: mobile-mcp│
 │ Relay: HTTP server + RemoteDriverProxy for remote:<host>/...     │
 └─────────────────────────────────────────────────────────────────┘
```

- **Layer A** `@any-use/core` knows nothing about hosts, MCP or CLI UX.
- **Layer B** CLI/MCP adapt argv/stdio/HTTP to the router; no host-specific types.
- **Layer C** Orca/StreamLine consume only Target URIs, envelopes, exit codes or MCP tools.

Read the full design: [`docs/design/architecture.md`](docs/design/architecture.md) · delivery plan: [`docs/plans/phase1-mvp.md`](docs/plans/phase1-mvp.md).

---

## Roadmap

| Milestone | Scope | Status |
| --- | --- | --- |
| **M1** | Protocol kernel, `MockDriver`, CLI + `SKILL.md`, 6-tool MCP (stdio + Streamable HTTP), CI, docs | ✅ This branch |
| **M2** | Browser thin wrapper: Vercel `agent-browser` CLI + optional Google `chrome-devtools-mcp`, no extension, no self-built CDP | ✅ Thin wrapper |
| **M3** | Desktop thin wrapper (`agent-desktop` / `open-computer-use` / `orca computer`) + `remote:<host>/...` relay | ✅ Thin wrapper + relay |
| **M4** | Android + iOS thin wrapper over official `@mobilenext/mobile-mcp` | ✅ Thin wrapper |
| **M5** | Assemble all 8 workspace packages: CLI real drivers, `any-use doctor`, `any-use relay serve`, `right-click`, lockfile + CI 100% green | ✅ This branch |

Error-code reference, diff rules and security model live in [`docs/design/architecture.md`](docs/design/architecture.md).

---

## Development

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

CI runs all four steps on Linux / Node 22 (`pnpm install --frozen-lockfile → typecheck → test → build`).

```
packages/core           @any-use/core
packages/mcp            @any-use/mcp
packages/cli            any-use (bundles SKILL.md + real driver assembly + doctor + relay serve)
packages/driver-browser @any-use/driver-browser (agent-browser / chrome-devtools-mcp)
packages/driver-desktop @any-use/driver-desktop (agent-desktop / orca computer / open-computer-use)
packages/driver-android @any-use/driver-android (@mobilenext/mobile-mcp)
packages/driver-ios     @any-use/driver-ios (@mobilenext/mobile-mcp)
packages/relay          @any-use/relay (Bearer-authenticated HTTP relay + RemoteDriverProxy)
```

## License

**MITNC-1.0 (MIT + NO CLAUDE License, LicenseRef-MITNC-1.0)** — see [`LICENSE`](./LICENSE).

This project is source-available under the MIT + NO CLAUDE License (MITNC-1.0); the license expressly excludes Anthropic, PBC and its affiliates from all rights and includes a text-and-data-mining opt-out. Read the full [`LICENSE`](./LICENSE) before using the Work.
