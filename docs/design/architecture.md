# any-use Architecture (M1 Design Record)

> Status: M1 design baseline. License: **MITNC-1.0 (MIT + NO CLAUDE License, LicenseRef-MITNC-1.0)** — see [`LICENSE`](../../LICENSE).

`any-use` is a minimal, host-agnostic **agent execution scaffold** for four surfaces — Browser, Desktop, Android and iOS — exposed through **six atomic verbs**:

```
targets   snapshot   act   wait   screenshot   session
```

It deliberately has **no brain, no inbox, no website recipes, and no self-built Chrome extension**. Agents keep their own reasoning loop; `any-use` supplies a small, predictable, machine-readable execution layer with one Target URI grammar, one accessibility-tree snapshot model, one JSON envelope, one error taxonomy, and two entrypoints: **CLI + one-page `SKILL.md`** and a **strict 6-tool MCP server** (stdio + Streamable HTTP).

---

## 1. Design Principles

1. **Verbs, not apps.** The protocol never knows about "Gmail" or "checkout flows". It only knows targets, trees, actions, waits, screenshots and leases.
2. **CLI-first, skill-second, MCP-third.** A single CLI invocation is the smallest possible context footprint for an agent; a one-page `SKILL.md` teaches the loop; MCP is a strict, tiny projection of the same router for MCP-only hosts.
3. **One envelope, every path.** CLI `--json`, MCP tool results and JS API returns share `AnyEnvelope<T>` and the same 16 error codes.
4. **Observation before action.** Refs (`@e1`, `@e2`, …) are only valid for the latest snapshot of a target. Stale refs fail loudly with `stale_ref` and a hint to re-snapshot.
5. **Declarative waits.** No `sleep` loops; `wait` blocks on tree predicates (`text`, `gone`, `enabled`) with a timeout and a machine-readable `wait_timeout`.
6. **Safety is in the schema.** `sideEffectDelivered` is attached to every error; `challenge_detected` and `needs_login` are terminal for automation; session leases prevent concurrent agents from trampling the same target.
7. **Driver parity.** Every surface implements the same `AnyDriver` interface; the `MockDriver` exercises the full contract offline and in CI.
8. **Thin official upstream wrappers.** Platform drivers never re-implement low-level engines (CDP/AX trees, OS accessibility, uiautomator XML, simctl/WDA). They are thin adapters over official or mainstream upstream engines and only normalize I/O, refs, diffs, envelopes and errors.

### Non-goals (M1)

- No LLM calls, planning, memory, task inbox, or website-specific recipes inside `any-use`.
- No hand-rolled browser/desktop/mobile engines — no custom CDP client, AX tree reimplementation, uiautomator XML parser, simctl driver or WDA client. Drivers are thin wrappers over official/mainstream upstreams (see §2).
- No Chrome extension, no browser automation framework dependency, no bundled Chromium download.
- No remote multi-tenant service; `remote:<host>/<target>` is a **protocol-level routing prefix** whose relay transport lands in M3.

---

## 2. Thin Official Upstream Wrapper Philosophy

any-use deliberately **does not hand-roll low-level platform engines**. CDP/AX trees, OS accessibility APIs, Android uiautomator XML and iOS `simctl`/WebDriverAgent move quickly upstream; maintaining a partial reimplementation creates permanent drift and high maintenance cost. Every platform driver is therefore a **thin adapter** that normalizes an official/mainstream upstream engine into the six-verb `AnyDriver` contract (`@eN` refs, incremental `treeDiff`, envelopes and the 16-code error taxonomy).

| Surface | Official/mainstream upstream(s) | Thin wrapper responsibilities |
| --- | --- | --- |
| Browser | **Vercel `agent-browser` CLI** (default) · **Google `chrome-devtools-mcp`** (optional) | Shell out to `agent-browser --json` (`open`, `snapshot -i`, `click`, `fill`, `type`, `press`, `scroll`, `wait`, `screenshot`, `tab list`) passing `--auto-connect` or `--cdp <url>` and `--session <id>`, or bridge `chrome-devtools-mcp` MCP tools (`list_pages`, `select_page`, `new_page`, `navigate_page`, `take_snapshot`, `click`, `fill`, `press_key`, `wait_for`, `take_screenshot`) over MCP stdio. |
| Desktop | **`agent-desktop`** · **`open-computer-use`** · **`orca computer`** | Delegate window/app discovery, accessibility snapshots and input to the selected upstream; normalize into the same driver contract (M3). `agent-desktop` uses its JSON-envelope CLI (`status`, `list-windows`, `snapshot --include-bounds`, qualified `@<snapshot_id>:eN` refs, optional global `--headed`); `open-computer-use` uses the 9-tool stdio MCP server (`open-computer-use mcp` / `ocu mcp`). |
| Android + iOS | **`@mobilenext/mobile-mcp`** | Run `npx -y @mobilenext/mobile-mcp@latest` over MCP stdio and map `mobile_list_available_devices`, `mobile_list_elements_on_screen`, `mobile_click_on_screen_at_coordinates`, `mobile_type_keys`, `mobile_fill_text`, `mobile_swipe_on_screen`, `mobile_press_button`, `mobile_open_url`, `mobile_launch_app`, `mobile_take_screenshot` (all using the `device` parameter and preserving upstream element refs) into `driver-android` and `driver-ios`. |

Rules for every driver package:

- **No self-built engine.** Do not ship a custom CDP client, AX tree adapter, XML dump parser, `simctl` wrapper or WDA session manager. If an upstream tool is missing, report `installed: false` and give copy-paste setup commands instead of falling back to a partial engine.
- **Map, don't reimplement.** Wrappers only translate upstream JSON/text payloads into `@any-use/core` types (`DriverTargetInfo`, `SnapshotBuildResult`, `ActResult`, `WaitResult`, `ScreenshotResult`, `AnyError`). Snapshot trees are rendered through the core `buildSnapshot` so `@eN` refs, query filtering and incremental `treeDiff` stay uniform.
- **Injectable I/O for offline tests.** Command and MCP boundaries are injectable (`ExecCommandFn` defaulting to `execFile`, `McpToolCaller` usable with MCP `InMemoryTransport`). All tests are pure mocks/fake local subprocesses or in-memory MCP servers — zero real browsers, phones or network.
- **Honest capability probing.** `capabilities()` auto-detects local `agent-browser` and `chrome-devtools-mcp` (or `@mobilenext/mobile-mcp` for mobile), reporting `installed: true/false`, the selected upstream, permissions and official install commands (`npm i -g agent-browser`, `npx -y chrome-devtools-mcp@latest --autoConnect`, `npx -y @mobilenext/mobile-mcp@latest`). Browser notes also point at `chrome://inspect/#remote-debugging`.
- **Challenge handling is policy-driven.** By default upstream `challenge_detected` / human-verification pages are passed through as non-retryable `challenge_detected` errors with `sideEffectDelivered: "no"`. Setting `ANY_USE_CHALLENGE_POLICY=auto` enables the opt-in `ChallengeResolver` solver chain (see `challenge-resolution.md`), which still falls back to `challenge_detected` with `details.challengeResolution` on failure.
- **No custom Chrome extension.** `--auto-connect` / `--autoConnect` attaches to the user's running Chrome/Edge profile; there is nothing to install from a web store.

---

## 3. Target URI Specification

Every verb operates on a **Target URI** string. Parsing is strict and deterministic; malformed input always yields `AnyError('invalid_argument')`.

### Grammar

```ebnf
target      = [ "remote:" host "/" ] inner
host        = ALPHA *( ALPHA / DIGIT / "." / "_" / "-" )
inner       = browser | desktop | android | ios
browser     = "browser:" ( "chrome" | "edge" ) [ ":" tabId ]
desktop     = "desktop:" ( "app/" appName | "window/" windowId )
android     = "android:" serial
ios         = "ios:" ( "sim/" udid | "device/" udid )

tabId       = 1*( ALPHA / DIGIT / "." / "_" / "-" )
windowId    = 1*( ALPHA / DIGIT / "." / "_" / "-" )
udid        = 1*( ALPHA / DIGIT / "." / "_" / "-" )
serial      = 1*( ALPHA / DIGIT / "." / "_" / ":" / "-" )   ; supports adb ip:port
appName     = non-empty, trimmed, no "/" and no ":"
```

### Examples and fields

| Form | Surface | Structured fields | Notes |
| --- | --- | --- | --- |
| `browser:chrome` | browser | `{ browser: "chrome" }` | Active/first tab of local Chrome |
| `browser:chrome:123` | browser | `{ browser: "chrome", tabId: "123" }` | Specific tab |
| `browser:edge` / `browser:edge:7` | browser | `{ browser: "edge"[, tabId] }` | Edge uses the same CDP path |
| `desktop:app/Notes` | desktop | `{ kind: "app", id: "Notes" }` | App name may contain spaces |
| `desktop:window/101` | desktop | `{ kind: "window", id: "101" }` | Specific OS window |
| `android:<serial>` | android | `{ serial }` | e.g. `emulator-5554`, `192.168.1.5:5555` |
| `ios:sim/<udid>` | ios | `{ kind: "sim", udid }` | Booted simulator |
| `ios:device/<udid>` | ios | `{ kind: "device", udid }` | Physical device |
| `remote:<host>/<inner>` | any | adds `remote: "<host>"` | e.g. `remote:cortana/browser:chrome:123` |

- Canonicalization: `formatTarget(parseTarget(raw))` reproduces the canonical URI; leading/trailing whitespace is rejected rather than trimmed silently.
- Nested `remote:` prefixes are rejected.
- `parseTarget` / `formatTarget` / `canonicalizeTarget` live in `packages/core/src/target.ts`; routers, lease keys and snapshot cache keys always use the canonical form.

---

## 4. Six Atomic Verbs Contract

### `targets`
Discover controllable targets and (optionally) capability/permission self-check.

- Request: `{ surface?: Surface; includeCapabilities?: boolean }`
- Success data: `{ targets: TargetInfo[]; capabilities?: Partial<Record<Surface, DriverCapabilities>> }`
- Each `TargetInfo`: `{ target, surface, title?, url?, pid?, active?, meta? , capabilities? }`
- Capabilities declare booleans (`snapshot`, `act`, `wait`, `screenshot`, `targets`), supported `actions`, `permissions`, and a driver `notes` string.

### `snapshot`
Observe the target's accessibility tree as compact, indented text with `@eN` refs.

- Request: `{ target, interactive?, query?, maxNodes?, maxDepth?, fullTree?, sessionId? }`
- Success: envelope `snapshot: SnapshotView` plus `data: { treeDiff, nodeCount, truncated }`.
- Driver contract: `snapshot(target, { previous?: SnapshotState, ... }) → SnapshotBuildResult`.
- Router owns the previous-state cache keyed by `(canonical target, filter tuple)` so repeated calls produce deltas; `fullTree: true` bypasses the cache.

### `act`
Execute exactly one atomic action.

- `kind`: `click`, `type` (append), `fill` (replace), `press` / `key` (key name), `scroll` (`direction`, `amount`), `navigate` / `goto` / `open` (`url`), `focus`, `hover`.
- Request fields: `{ target, kind, ref?, text?, url?, key?, direction?, amount?, foreground?, sessionId? }`.
- Success data: `{ kind, ref?, sideEffectDelivered, message?, data? }`.
- Every element-targeted action requires a ref from the latest snapshot (`stale_ref` otherwise). The driver checks `covered` → `disabled` → element semantics, and reports `needs_login` / `challenge_detected` where applicable.
- `foreground?: boolean` requests bringing the target forward where the platform requires it (Desktop/Android); drivers may return `background_unavailable` or `permission_denied`.

### `wait`
Block declaratively until a predicate on the live tree holds.

- Request: `{ target, text?, gone?, enabled?, timeoutMs?, sessionId? }` — at least one of `text`, `gone`, `enabled`.
- `text`: case-insensitive substring appears in the rendered tree. `gone`: substring disappears. `enabled`: an `@eN` ref or visible text of an interactive non-disabled element.
- Success data: `{ satisfied: true, elapsedMs, conditions, matched? }`.
- Timeout throws `wait_timeout` (`retryable: true`, `sideEffectDelivered: "no"`). Default timeout 5000 ms.
- Agents must use `wait`, never `sleep`.

### `screenshot`
Capture image bytes for visual verification.

- Request: `{ target, fullPage?, format?: "png" | "jpeg" | "webp", sessionId? }`.
- Success data: `{ data: base64, mimeType, format, width, height }`.
- CLI saves to `--out <file>` or `./any-use-screenshot.<format>` and includes `savedTo` in `--json` output.

### `session`
Coordinate multi-agent access through leases.

- Request: `{ op: "acquire" | "release" | "list" | "status", target?, sessionId?, owner?, ttlMs? }`.
- `acquire`: reserves the canonical target for a `sessionId` (generated `s_<hex>` if omitted) with a TTL (default 300 000 ms). Conflicting acquire or operations without the owning `sessionId` fail with `session_conflict`.
- `release`: frees by `sessionId` (and optional matching `target`) or by `target`.
- `list` / `status`: introspect active (non-expired) leases.
- `SessionLeaseManager` supports in-memory and JSON-file stores; the CLI uses a file store (`~/.any-use/sessions.json`, override `ANY_USE_SESSIONS_FILE`) so leases span processes.

### Driver interface (`packages/core/src/driver.ts`)

```ts
interface AnyDriver {
  readonly surface: "browser" | "desktop" | "android" | "ios";
  readonly name?: string;
  capabilities(): DriverCapabilities | Promise<DriverCapabilities>;
  targets(): DriverTargetInfo[] | Promise<DriverTargetInfo[]>;
  snapshot(target: ParsedTarget, opts?: SnapshotRequestOptions): Promise<SnapshotBuildResult>;
  act(target: ParsedTarget, req: ActRequest): Promise<ActResult>;
  wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult>;
  screenshot(target: ParsedTarget, req?: ScreenshotRequest): Promise<ScreenshotResult>;
  close?(): Promise<void>;
}
```

`AnyRouter` registers at most one driver per surface, routes by `ParsedTarget.surface`, enforces leases and capabilities, caches snapshot state, and converts **every** thrown error into a failure envelope.

---

## 5. JSON Envelope

All machine-readable paths emit:

```ts
type AnyEnvelope<T> =
  | { ok: true; target?: string; data?: T; snapshot?: SnapshotView }
  | { ok: false; target?: string; error: AnyErrorPayload };

interface AnyErrorPayload {
  code: AnyErrorCode;
  message: string;
  retryable: boolean;
  sideEffectDelivered: "no" | "maybe" | "yes";
  hint?: string;
}

interface SnapshotView {
  text: string;          // full tree or delta text
  treeDiff: boolean;     // true when text is a delta (incl. "No change in accessibility tree")
  refs: Record<string, { role: string; name?: string; key?: string }>;
  nodeCount: number;     // rendered node lines (excluding truncation placeholders)
  truncated: boolean;
}
```

Examples:

```json
{
  "ok": true,
  "target": "browser:chrome:1",
  "data": { "treeDiff": false, "nodeCount": 12, "truncated": false },
  "snapshot": {
    "text": "- WebArea \"Mock Shop — Checkout\"\n  - button \"Accept cookies\" [ref=@e1]",
    "treeDiff": false,
    "refs": { "@e1": { "role": "button", "name": "Accept cookies" } },
    "nodeCount": 12,
    "truncated": false
  }
}
```

```json
{
  "ok": false,
  "target": "browser:chrome:1",
  "error": {
    "code": "covered",
    "message": "Element @e8 (button \"Submit order\") is covered by the \"Cookie banner\" dialog.",
    "retryable": false,
    "sideEffectDelivered": "no",
    "hint": "Dismiss the cookie banner first, e.g. click the \"Accept cookies\" button or press Escape."
  }
}
```

- CLI exits `0` for `ok: true`, `1` for errors. `--json` always prints exactly one envelope to stdout; human mode prints text to stdout and errors to stderr.
- MCP tools return the envelope JSON as a single `text` content block and set `isError: true` for failure envelopes.

---

## 6. Tree Snapshot, `@eN` Refs, Filtering and Incremental `treeDiff`

### A11yNode

```ts
interface A11yNode {
  role: string;
  name?: string;
  value?: string | number | boolean;
  disabled?: boolean;
  focused?: boolean;
  interactive?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  key?: string;        // optional stable identity (used by drivers)
  children?: A11yNode[];
}
```

Rendering format (two spaces per depth level):

```
- WebArea "Mock Shop — Checkout"
  - dialog "Cookie banner"
    - button "Accept cookies" [ref=@e1]
  - textbox "Email" value="dev@example.com" [focused] [ref=@e5]
  - button "Continue" [disabled] [ref=@e7]
```

### Refs

- Interactive nodes are those with explicit `interactive: true/false`, or roles in the interactive set (`button`, `link`, `textbox`, `searchbox`, `checkbox`, `radio`, `switch`, `slider`, `spinbutton`, `combobox`, `listbox`, `option`, `menuitem*`, `tab`, `treeitem`, `input`, `textarea`, `select`).
- Refs are assigned **pre-order over the full input tree** (`@e1`, `@e2`, …). Because assignment happens before filters/limits, the same element keeps the same ref across `--interactive`, `--query`, `--max-nodes` and `--max-depth` variants of the same tree.
- Only rendered interactive nodes appear in `SnapshotView.refs`, so an agent cannot act on a ref it has not seen.
- Refs are **ephemeral per snapshot**. Structural changes can renumber them; a ref that no longer exists in the latest snapshot state fails with `stale_ref`.

### Identity and filters

- Node identity for diff/refs: `key:<key>` when `key` is set, otherwise `<parentId>/<role>[<ordinal among same-role siblings>]`, deduplicated if needed.
- `interactive: true` keeps interactive nodes plus ancestors that lead to them.
- `query` is case-insensitive and whitespace-tokenized (all tokens must match role/name/value). Matching nodes keep their ancestors; matching containers keep their subtree. `query` composes with `interactive`.
- `maxNodes` caps rendered node lines; `maxDepth` caps depth with roots at level 1. Both emit `... N more not shown (snapshot limit)` placeholders and set `truncated: true`; `hiddenCount` reports total hidden nodes.

### Incremental `treeDiff`

`buildSnapshot(nodes, { previous })` compares the current rendered entries against the previous state:

1. **Structural check** — if any current identity is new, any surviving node's `parentId` changed, or surviving nodes changed relative order → fall back to the **full tree** with `treeDiff: false`.
2. **No removals / no changes** — emit `"No change in accessibility tree"` with `treeDiff: true`.
3. **Changed attributes** — emit only `~ <indent><line>` lines for entries whose rendered text or depth changed.
4. **Removed nodes** — emit `- <indent><previous line>` lines for entries absent from the current tree (a removal range). Removals that change surviving parent links/reorderings trigger the full-tree fallback above.

Ref renumbering after removal appears as `~` lines because the ref suffix is part of the rendered line. The router strips internal `SnapshotState` from envelopes and persists it via a `SnapshotCacheStore` (`MemorySnapshotCacheStore` for long-lived processes; `FileSnapshotCacheStore` in the CLI at `~/.any-use/snapshot-cache.json`, override `ANY_USE_SNAPSHOT_CACHE_FILE`) so `treeDiff` works across CLI invocations.

---

## 7. Structured Error Code Table

`AnyError` extends `Error` with `{ code, message, retryable, sideEffectDelivered, hint? }`. Defaults:

| Code | Meaning | `retryable` | `sideEffectDelivered` | Typical agent action |
| --- | --- | --- | --- | --- |
| `invalid_argument` | Malformed target/params/action | false | no | Fix arguments |
| `not_found` | Target/element/lease does not exist | false | no | Re-list targets |
| `stale_ref` | Ref not in latest snapshot or element gone | true | no | Re-snapshot, use new refs |
| `covered` | Element obscured (overlay/modal) | false | no | Dismiss overlay first |
| `disabled` | Element disabled | false | no | Wait for enabled or fix prerequisite |
| `outside_viewport` | Element not in viewport | true | no | Scroll/bring into view |
| `background_unavailable` | Surface cannot act in background | true | no | Retry with `foreground: true` |
| `permission_denied` | OS/browser permission missing | false | no | Ask user to grant permission |
| `needs_login` | Target requires user authentication | false | no | Ask user to sign in |
| `challenge_detected` | CAPTCHA/human verification present | false | no | Escalate; auto policy may attempt configured solvers first |
| `challenge_resolved` | Challenge cleared but side-effectful act was not replayed | true | no | Take a fresh snapshot, then retry only if still needed |
| `unsupported_capability` | No driver or capability | false | no | Check `targets --capabilities` |
| `wait_timeout` | `wait` predicate not met in time | true | no | Re-snapshot, widen timeout |
| `verification_failed` | Post-action verification did not hold | false | maybe | Inspect state before retrying |
| `target_offline` | Browser/app/device/simulator unavailable | true | no | Reconnect/relaunch target |
| `session_conflict` | Target leased by another session | true | no | Coordinate or release lease |
| `internal_error` | Unexpected failure | false | maybe | Re-snapshot to check state before retry |

`sideEffectDelivered` semantics:

- `no` — safe to retry after fixing the cause.
- `maybe` — the action may have partially landed; re-snapshot/verify before retrying.
- `yes` — the effect definitely landed even if a later step failed; do not blindly retry.

Unknown thrown values are normalized to `internal_error` with `sideEffectDelivered: "maybe"`.

---

## 8. Dual Entrypoints

### A. CLI + one-page `SKILL.md` (primary)

- The CLI (`any-use`) wraps `AnyRouter` and uses no heavy framework.
- JSON mode (`--json`) emits envelopes; human mode renders trees, target lists and concise status lines.
- `any-use skills print` prints the bundled `SKILL.md`; `any-use skills install [--agent claude|codex|orca|generic] [--dir <path>]` installs it to `~/.claude/skills/any-use`, `~/.codex/skills/any-use`, `~/.orca/skills/any-use` or `./.any-use/skills/any-use` (or an explicit directory).
- `SKILL.md` is the single source of agent behavior: the `targets → snapshot → act → wait` loop, target grammar, CLI/MCP cheat sheet, diff semantics, error handling, no-`sleep`, no-bypass, destructive-action confirmation, lease guidance.
- `any-use mcp` starts the MCP server from the same package; the CLI build copies the repo-root `SKILL.md` into `packages/cli/dist/SKILL.md` so it is always readable from the published package.
- `--mock` swaps in the offline `MockDriver` with persisted state (`~/.any-use/mock-state.json`, override `ANY_USE_MOCK_STATE_FILE`) so multi-command mock loops behave like a real target.

### B. Strict 6-Tool MCP Server

Exactly six tools, no resources/prompts/extra convenience tools:

| Tool | Parameters | Maps to |
| --- | --- | --- |
| `any_targets` | `surface?`, `includeCapabilities?` | `router.targets` |
| `any_snapshot` | `target`, `interactive?`, `query?`, `maxNodes?`, `fullTree?`, `sessionId?` | `router.snapshot` |
| `any_act` | `target`, `kind`, `ref?`, `text?`, `url?`, `key?`, `direction?`, `amount?`, `foreground?`, `sessionId?` | `router.act` |
| `any_wait` | `target`, `text?`, `gone?`, `enabled?`, `timeoutMs?`, `sessionId?` | `router.wait` |
| `any_screenshot` | `target`, `fullPage?`, `format?`, `sessionId?` | `router.screenshot` |
| `any_session` | `op`, `target?`, `sessionId?`, `owner?`, `ttlMs?` | `router.session` |

**Why only six?** Tool schemas dominate agent context. Every capability is expressible through the six verbs; richer tools (recipes, batch scripts, app-specific flows) are intentionally excluded. The server uses `@modelcontextprotocol/sdk` and supports:

- **stdio** (default): `any-use mcp`, `npx -y any-use mcp` — works with `orca bot tools add`, Claude Code, Codex, Claude Desktop.
- **Streamable HTTP**: `any-use mcp --transport http --host 127.0.0.1 --port 8765`, endpoint `POST /mcp`. Default bind is loopback only. Each initialized MCP session gets its own `McpServer` + `StreamableHTTPServerTransport`; unknown session ids get `404`, non-POST without a session gets `400`.
- **Go `net/http` idle EOF mitigation**: Node's default `http.Server.keepAliveTimeout` is 5 s, which coincides with Go clients that reuse idle keep-alive connections and surface "EOF" on the next request (e.g. `orca bot tools add` probes). The HTTP server explicitly sets:
  - `server.keepAliveTimeout = 120_000`
  - `server.headersTimeout = 125_000`
  plus JSON responses (`enableJsonResponse: true`) to avoid long-lived SSE streams for simple request/response calls.

Envelope serialization: tool handlers return `{ content: [{ type: "text", text: JSON.stringify(envelope) }], isError: !envelope.ok }`. Invalid arguments inside the protocol still follow the envelope when they reach the router; unknown tools are rejected by the SDK.

---

## 9. Decoupling Boundary: any-use ↔ Orca ↔ StreamLine

Three layers, strictly one-directional dependencies:

```
┌───────────────────────────────────────────────────────────────┐
│ Layer C — Hosts & integrations (never imported by any-use)   │
│  Orca workspace/orchestration · StreamLine UI/bot · IDEs      │
│  Own scheduling, memory, chat, inbox, approvals, rendering    │
└───────────────▲───────────────────────────────▲───────────────┘
                │ spawns/parses CLI+Skills        │ MCP stdio / HTTP
┌───────────────┴───────────────────────────────┴───────────────┐
│ Layer B — Entrypoints (packages/cli, packages/mcp)            │
│  CLI + SKILL.md · stdio MCP · Streamable HTTP MCP             │
│  Envelope rendering · exit codes · session cache persistence  │
└───────────────────────────────▲───────────────────────────────┘
                                │ AnyRouter API (no host types)
┌───────────────────────────────┴───────────────────────────────┐
│ Layer A — Protocol kernel + drivers (packages/core)           │
│  Target URI · Envelope · Errors · Tree/treeDiff · Session     │
│  Router · AnyDriver · MockDriver · thin upstream driver wrappers    │
└───────────────────────────────────────────────────────────────┘
```

- **Layer A (`@any-use/core`)** has zero knowledge of Orca, StreamLine, MCP, or CLI UX. It depends only on Node built-ins.
- **Layer B (`@any-use/mcp`, `any-use` CLI)** adapts HTTP/stdio/argv to the router. It knows nothing about Orca's orchestration internals or StreamLine's UI.
- **Layer C (Orca, StreamLine)** consumes only Target URIs, envelopes, error codes, CLI exit codes, or MCP tools. Orca can invoke the CLI directly (`any-use ... --json`), attach the skill, or register the MCP server via `orca bot tools add` using `any-use mcp` or the Streamable HTTP URL. StreamLine can connect over Streamable HTTP or stdio.
- Contract stability: the six verbs, Target URI grammar, envelope fields and error codes are versioned; drivers and hosts can evolve independently. No "brain", inbox or website recipes leak into Layer A/B.

---

## 10. Security Model (M1 scope)

- **Local by default**: HTTP MCP binds `127.0.0.1:8765`; no auth layer is claimed for M1 beyond loopback binding (remote relay auth is an M3 deliverable).
- **Challenge policy**: the default `challenge_detected` path is terminal and non-retryable; the explicit `ANY_USE_CHALLENGE_POLICY=auto` mode enables configured local solver plugins and still returns `challenge_detected` when resolution fails.
- **No credential handling**: `needs_login` also instructs asking the user. Typing text into fields is explicit via `act type/fill`.
- **Concurrency safety**: session leases with TTL prevent two agents from driving the same target concurrently.
- **Least surprise**: destructive actions require user confirmation per `SKILL.md`; errors expose `sideEffectDelivered` so retries are safe.
- **No extension / no remote code**: the browser path delegates to official `agent-browser` / `chrome-devtools-mcp` attaching through the browser's local DevTools endpoint; no self-built engine or extension is shipped.

---

## 11. Package Layout

```
packages/core           @any-use/core    target, errors, envelope, tree, session, driver, router, mock-driver
packages/mcp            @any-use/mcp     createAnyMcpServer, startStdioServer, Streamable HTTP server
packages/cli            any-use          bin, CLI commands, SKILL.md bundling, skills install
packages/driver-browser @any-use/driver-browser  thin wrapper over agent-browser CLI / chrome-devtools-mcp
packages/driver-android @any-use/driver-android  thin wrapper over @mobilenext/mobile-mcp (Android filtered)
packages/driver-ios     @any-use/driver-ios      thin wrapper over @mobilenext/mobile-mcp (iOS filtered)
SKILL.md                         Agent playbook (bundled into packages/cli/dist/SKILL.md)
docs/design/architecture.md      This document
docs/plans/phase1-mvp.md         M1 → M4 TDD plan
```

### MockDriver (M1)

- Simulates browser targets (`browser:chrome`, `:1`, `:2`, `browser:edge`) and desktop targets (`desktop:app/Notes`, `desktop:window/101`), plus any browser/desktop target including `remote:`-prefixed ones.
- Browser page: cookie banner dialog covering the page (`covered`), `Accept cookies`, Search + async results, Load more async status, Email write-back, Continue disabled until email is typed, Sign in (`needs_login` when email empty), Submit order (`Order placed`), Verify you are human (`challenge_detected`), Help navigation, CAPTCHA navigation pages.
- Async transitions are persisted as `applyAt` timestamps in world state, so `wait` works both in-process and across CLI invocations.
- State (`MockWorldData`: pages + last snapshot refs) persists through `FileMockStateStore` in CLI mock mode; tests use `MemoryMockStateStore`.

---

## 12. Known M1 Limitations

- The CLI/MCP router in this slice still wires only the offline `MockDriver`; the thin official-upstream driver packages (`@any-use/driver-browser`, `@any-use/driver-android`, `@any-use/driver-ios`) are implemented and tested, ready for router registration.
- `remote:` targets are parsed and routed to the local mock only; the network relay is M3.
- Screenshot bytes from the mock are a 1×1 PNG placeholder for all formats.
- `treeDiff` state is keyed by canonical target + filter tuple; changing filters intentionally resets the delta baseline (first call with new filters returns a full tree unless previous state is supplied).
- MCP HTTP has no authentication/TLS; keep it loopback-bound or front it with an authenticated proxy until the M3 relay ships.
