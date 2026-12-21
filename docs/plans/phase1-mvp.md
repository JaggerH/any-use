# omni-use Delivery Plan — M1 → M4 (TDD)

> License: **MITNC-1.0 (MIT + NO CLAUDE License, LicenseRef-MITNC-1.0)** — see [`LICENSE`](../../LICENSE).
> Design baseline: [`docs/design/architecture.md`](../design/architecture.md).

## Working Rules (every milestone)

1. **TDD first**: write the failing contract test (target URI, verb behavior, error envelope), implement the smallest change, refactor. New driver behavior must pass a shared **driver contract suite** before platform-specific tests.
2. **Protocol stability**: the six verbs (`targets`, `snapshot`, `act`, `wait`, `screenshot`, `session`), Target URI grammar, `OmniEnvelope`, error codes and `@eN` ref semantics are frozen within M1; additions are optional fields and new error hints, never renames.
3. **One green gate**: `pnpm install --frozen-lockfile` → `pnpm typecheck` → `pnpm test` → `pnpm build` must stay green in Linux CI on Node 22. Platform-specific tests are skipped unless the platform tool exists, while fakes/shims keep logic covered in CI.
4. **Offline parity**: every new driver has a deterministic fake used by unit tests; the `MockDriver` remains the no-dependency demo.
5. **No regression in safety**: `challenge_detected`/`needs_login` stay non-bypassable; leases keep defaulting to loopback/local; destructive actions stay user-confirmed in `SKILL.md`.

---

## M1 — Foundation: Protocol Kernel + CLI + 6-Tool MCP + MockDriver (this branch)

Goal: a complete, testable, publishable skeleton with zero native platform code.

### Deliverables

- [x] Monorepo scaffold: pnpm workspace, TypeScript strict ESM, Vitest, root `build` / `test` / `typecheck` / `lint` scripts.
- [x] CI (`.github/workflows/ci.yml`): Ubuntu + Node 22 + pnpm → frozen install → typecheck → test → build.
- [x] Docs: `docs/design/architecture.md`, this plan, `README.md`, `README.zh-CN.md`, root `SKILL.md`, MITNC-1.0 `LICENSE` and package metadata.
- [x] `@omni-use/core`:
  - [x] `target.ts` — URI parse/format/canonicalize including `remote:<host>/<inner>`.
  - [x] `errors.ts` — `OmniError`, 16 codes, defaults, `normalizeError`, `toErrorEnvelope`.
  - [x] `envelope.ts` — `OmniEnvelope<T>`, `SnapshotView`, helpers.
  - [x] `tree.ts` — `buildSnapshot` with deterministic `@eN`, interactive/query filters, `maxNodes`/`maxDepth` truncation, incremental `treeDiff` (`~`, `-`, no-change, full fallback on add/move/reparent).
  - [x] `driver.ts` + `router.ts` — `OmniDriver`, `OmniRouter`, capability checks, `SessionLeaseManager` (`acquire`/`release`/`list`/`status`/`checkAccess`), memory + file lease stores, snapshot cache stores.
  - [x] `mock-driver.ts` — Browser + Desktop simulation: clicks, write-back typing, covered modal, disabled, needs_login, challenge, async wait states, screenshots, persistent world state.
- [x] `@omni-use/mcp`: exactly 6 tools (`omni_targets`, `omni_snapshot`, `omni_act`, `omni_wait`, `omni_screenshot`, `omni_session`); stdio + Streamable HTTP with `keepAliveTimeout = 120_000` / `headersTimeout = 125_000`; `InMemoryTransport` + HTTP integration tests.
- [x] `omni-use` CLI: `targets`, `snapshot`, `act`, `wait`, `screenshot`, `session`, `skills print|install`, `mcp`; `--json` envelopes and exit codes; bundled `SKILL.md` in `dist`; end-to-end tests.
- [x] 85 tests across core/mcp/cli; manual verification of built `dist/bin.js`.

### Exit criteria

- `pnpm typecheck`, `pnpm test`, `pnpm build` green; CI green on GitHub.
- `node packages/cli/dist/bin.js --help`, `targets --mock --json`, `snapshot browser:chrome:1 --mock -i --json`, `skills print` verified.
- MCP `listTools` returns exactly 6 tools; all 6 callable over in-memory and HTTP transports; failure envelopes serialize with the same codes as CLI.
- No native platform code, no Chrome extension, no LLM brain, no website recipes.

### TDD test map (M1)

| Area | Tests |
| --- | --- |
| Target grammar | `packages/core/test/target.test.ts` — valid forms, remote prefix, malformed matrix |
| Errors/envelopes | `packages/core/test/errors.test.ts` — 16 codes, defaults, overrides, normalization |
| Tree/refs/diff | `packages/core/test/tree.test.ts` — deterministic refs, filters, limits, ~ / - / no-change / fallback |
| Leases | `packages/core/test/session.test.ts` — acquire/conflict/TTL/expiry/checkAccess/file store |
| Router + mock | `packages/core/test/router-mock.test.ts` — all verbs, errors, desktop, screenshots, sessions |
| MCP protocol | `packages/mcp/test/mcp.test.ts` — 6 tools, all calls, envelopes, HTTP timeouts/auth-less errors |
| CLI | `packages/cli/test/cli.test.ts` — help/version, mock loop, filters, type/wait, screenshots, sessions, skills, mcp validation |

---

## M2 — Browser Native Driver (Chrome 144+ / Edge `DevToolsActivePort` + `--autoConnect`)

Goal: replace the browser mock with a real CDP driver — no extension, no bundled browser.

### Workstreams

1. **Discovery & attach (`packages/core/src/browser` or `packages/browser` extracted into core)**
   - Implement endpoint resolver: explicit env override → read `DevToolsActivePort` from the user data dir → connect to browser WebSocket → `Target.getTargets`/`attachToTarget(flatten: true)`.
   - Auto-connect mode (`--autoConnect` on Chrome 144+/Edge): attach to the user's running browser/profile.
   - Managed launch fallback: spawn Chrome/Edge with `--remote-debugging-port=0`, `--user-data-dir=<managed>`, wait for `DevToolsActivePort`, connect.
   - `capabilities().permissions/meta` exposes mode (`attached`, `launched`), browser version, and available actions; `target_offline` when not running and launch disallowed.
2. **Targets**
   - `targets()` lists page targets as `browser:chrome:<tabId>` / `browser:edge:<tabId>` (plus active tab alias).
   - Tab lifecycle events/refresh; closed tab → `not_found` / `target_offline`.
3. **Snapshot**
   - `Accessibility.enable` + `Accessibility.getFullAXTree` (or `getPartialAXTree`) → normalize roles/names/values/states (`disabled`, `focused`, checked) into `A11yNode`.
   - Attach `backendDOMNodeId`/object ids and `key` (stable per CDP node) so `@eN` refs map back to live nodes; compute `rect` via `DOM.getBoxModel`/`DOMSnapshot` for viewport checks.
   - Interactive inference from roles + focusable/clickable flags.
   - Keep `buildSnapshot` filters/limits/diff unchanged; contract tests use recorded AX trees.
4. **Act**
   - Ref resolution from latest snapshot state → CDP node; stale node → `stale_ref`.
   - `click`: hit-test via `DOM.getBoxModel` + elementFromPoint check; overlays/dialogs → `covered`/`outside_viewport`; scroll into view when needed; `Input.dispatchMouseEvent` at coordinates.
   - `type`/`fill`: focus node, `Input.insertText` or `Input.dispatchKeyEvent`; `press` keys via key definitions (Enter, Tab, Escape, arrows); `scroll`: `Input.dispatchMouseWheel`; `navigate`: `Page.navigate`; `focus`/`hover` via `DOM.focus`/mouseMove.
   - Verify write-back (re-read AX value) → `verification_failed` when divergent.
   - Detect login walls and CAPTCHA/challenge DOM markers → `needs_login` / `challenge_detected` (never auto-solve).
5. **Screenshot**
   - `Page.captureScreenshot` (`captureBeyondViewport` for `fullPage`), formats png/jpeg/webp.
6. **Tests (TDD)**
   - Unit: endpoint discovery parser, AX-tree → `A11yNode` golden fixtures, hit-test/covered/outside-viewport mapping, key/action mapping, error translation table.
   - Integration: local static fixture server with HTML pages (modal, disabled, delayed status, captcha page) driven by real Chrome/Edge when present; skipped in CI if no browser binary, with a CDP fake transport running in CI.
   - Contract: same suite as `MockDriver` for shared semantics (snapshot/refs/diff/errors/session).
7. **Docs**: update `capabilities`, browser mode notes in README/SKILL, troubleshooting (`chrome://inspect`, remote debugging setting).

### Exit criteria

- `omni-use targets --json` lists real Chrome/Edge tabs with no extension installed.
- Full loop against local fixture pages passes with real CDP; covered/disabled/stale/challenge/needs_login errors match code table.
- Mock remains default only under `--mock`.

---

## M3 — Desktop Driver (Native A11y) + Remote Relay (`remote:<host>/...`)

Goal: control native apps/windows on macOS/Windows/Linux and route remote targets via a relay.

### Workstreams

1. **Desktop A11y adapters**
   - Platform modules behind one interface: macOS AXUIElement, Windows UIAutomation, Linux AT-SPI (each dynamically loaded/optional; unsupported platform → `unsupported_capability`).
   - `targets()`: enumerate apps (`desktop:app/<name>`) and windows (`desktop:window/<id>`) with pid/title/active metadata.
   - `snapshot()`: map AX tree (roles, titles, values, enabled, focused, bounds) to `A11yNode`; stable keys from AX identifiers where available.
   - `act()`: press/click, set value (`type`/`fill`), key press, scroll, focus; background-first via AX actions; if impossible → `background_unavailable` (agent retries with `foreground: true`, which raises the window).
   - Permissions self-check: macOS Accessibility & Screen Recording; report `permission_denied` with actionable hint; `capabilities().permissions`.
   - `screenshot()`: window capture (CGWindowListCreateImage / Windows Graphics Capture / XDG portal) with permission gating.
2. **Relay transport**
   - Define a thin WebSocket/HTTP relay protocol carrying the same verb requests/responses (`OmniEnvelope`) with Target URI `remote:<host>/<inner>`.
   - Router routes remote-prefixed targets to a `RelayDriver` per surface or unwraps to host connector; host registry/config, health checks → `target_offline`.
   - Auth: bearer token from env/keychain; TLS/wss; loopback by default; explicit opt-in for LAN.
   - `session` leases keyed by canonical remote target; relay must reject conflicting leases consistently.
3. **Tests (TDD)**
   - Fake AX tree adapters on all platforms; golden snapshot/diff tests.
   - Foreground/background matrix tests with fake window manager.
   - Relay protocol tests: in-process relay pair, auth failures (`permission_denied`), offline (`target_offline`), lease conflicts across hosts, large screenshot chunking.
   - Platform-gated integration tests on macOS/Windows/Linux runners (labels/skip guards).
4. **CLI/MCP/HTTP**: no schema changes; add examples in docs (`desktop:app/Notes`, `remote:cortana/desktop:window/101`).

### Exit criteria

- At least macOS and Windows reference implementations pass contract suite against real apps (e.g. TextEdit/Notepad) in platform CI/nightly.
- Relay echo of all six verbs with lease enforcement; remote target listed/acted through the same envelope.
- Permission failures are explicit (`permission_denied`) with hints; `SKILL.md` updated.

---

## M4 — Mobile Drivers: Android (ADB) + iOS (`simctl` / WDA)

Goal: complete the four-surface promise for simulators/emulators and physical devices.

### Android (ADB)

1. `targets()`: `adb devices -l` → `android:<serial>` (emulator + USB + tcpip), state filtering (`device` vs offline → `target_offline`).
2. `snapshot()`: `uiautomator dump` / `adb exec-out uiautomator dump /dev/tty` → XML → `A11yNode` (text/content-desc/resource-id/class/enabled/focused/clickable/bounds); stable keys from resource-id + index.
3. `act()`: tap/swipe via `input tap/swipe` or `uiautomator` coordinates; `type` via focused element + `input text` (escape spaces) or ADBKeyboard; `press` keys (KEYCODE_ENTER/BACK/HOME/TAB); `navigate` deep links via `am start -a android.intent.action.VIEW -d <url>`; `scroll` swipe.
4. `screenshot()`: `adb exec-out screencap -p` base64.
5. Session leases account for device exclusivity; `foreground` semantics (bring app to front via `monkey`/`am start`).
6. Tests: fake `adb` executable on PATH in CI (scripted outputs for devices/dump/screencap), contract suite, optional real-emulator job.

### iOS (simctl + WDA)

1. `targets()`: `xcrun simctl list devices booted --json` → `ios:sim/<udid>`; physical devices via `xcrun devicectl`/`idevice_id` → `ios:device/<udid>`.
2. Simulator driver: `snapshot()` via WDA/XCUITest or `idb` accessibility tree (adapter interface), fallback informative `unsupported_capability` if neither available; `act()` via WDA tap/type/keys/swipe or `simctl io` where supported; `screenshot()` via `xcrun simctl io <udid> screenshot --type=png -`.
3. Physical device driver: WDA session lifecycle over HTTP (`/session`, `/source`, `/element`, `/actions`), signing/provisioning checks surfaced as `permission_denied`/`target_offline`.
4. Tests: fake `xcrun`/WDA HTTP server fixtures, golden accessibility XML/JSON fixtures, contract suite; macOS-only live simulator job gated by runner labels.

### Exit criteria

- `targets` lists booted simulators/emulators and physical devices when present; all six verbs work against at least one Android emulator and one iOS simulator in gated CI/nightly.
- Error codes consistent (`target_offline`, `challenge_detected`, `permission_denied`, `stale_ref`); screenshots valid PNG bytes; `SKILL.md`/README updated with mobile examples.

---

## Cross-Cutting Backlog

- **Driver contract suite**: extract shared vitest suite parametrized by driver factory (mock, browser, desktop, android, ios) covering verbs, filters, refs, diff, errors, leases, limits.
- **Release**: publish `@omni-use/core`, `@omni-use/mcp`, `omni-use` with `SKILL.md` bundled; `npx -y omni-use` smoke test in CI; license metadata `LicenseRef-MITNC-1.0` in all packages.
- **Observability**: opt-in debug logging to stderr (never stdout for stdio MCP); never log hidden text values or credentials.
- **Compatibility**: verify `SKILL.md` against Orca, Claude Code, Codex, OpenCode, Antigravity; MCP config snippets for Claude Desktop and StreamLine Streamable HTTP.

## Risks and Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Browser remote debugging disabled by policy | Browser targets unavailable | `targets`/`capabilities` report state; hint to enable; managed launch fallback |
| CDP APIs drift between Chrome/Edge versions | Snapshot/act breakage | Capability probing; contract fixtures; integration matrix in CI |
| OS accessibility permission denied | Desktop driver cannot observe | Explicit `permission_denied` + checks in `capabilities().permissions`; fake tests |
| Background input blocked by OS | Actions fail silently | Prefer AX actions; detect and return `background_unavailable`; require explicit `foreground: true` |
| Go/HTTP client idle disconnects | Flaky MCP HTTP | Keep-alive 120 s + headers 125 s; tested in M1; JSON response mode |
| Screenshot payload size | Large envelopes | Base64 with dimensions; CLI saves to file; M3 relay chunking |
| License/contributor confusion | Adoption friction | Clear MITNC-1.0 badge, `LICENSE` link, SPDX `LicenseRef-MITNC-1.0` in every package |
