---
name: any-use
description: Drive Browser, Desktop, Android and iOS through one minimal CLI or 6-tool MCP server. Use whenever a task needs to inspect or interact with a GUI: targets → snapshot → act → wait, with @eN refs and structured JSON envelopes.
---

# any-use — Agent Playbook

One execution surface for **Browser**, **Desktop**, **Android** and **iOS**. No recipes, no inbox, no brain: discover a target, snapshot its accessibility tree, act via `@eN` refs, and wait declaratively.

## Core loop

```
targets  →  snapshot  →  act  →  wait  →  snapshot
```

1. **Discover**: `any-use targets --json` (or MCP `any_targets`) lists targets and capabilities.
2. **Observe**: `any-use snapshot <target> --json` (MCP `any_snapshot`). Interactive elements get deterministic short refs `@e1`, `@e2`, …
3. **Act**: `any-use act <target> click --ref @e2 --json` (MCP `any_act`). One atomic action per call.
4. **Wait**: `any-use wait <target> --text "Order placed" --timeout 5000 --json` (MCP `any_wait`). Never poll with `sleep`.
5. **Re-observe**: take a fresh `snapshot`. Refs can change after navigation or tree changes; a stale ref returns `stale_ref` — snapshot again instead of guessing.

## Target URIs

| Surface | Examples |
| --- | --- |
| Browser | `browser:chrome`, `browser:chrome:<tabId>`, `browser:edge`, `browser:edge:<tabId>` |
| Desktop | `desktop:app/Notes`, `desktop:window/101` |
| Android | `android:<serial>` |
| iOS | `ios:sim/<udid>`, `ios:device/<udid>` |
| Remote relay | `remote:<host>/<innerTarget>` (e.g. `remote:relayA/browser:chrome:123`) |

## Bundled official upstream engines (all four surfaces)

Official upstream engines ship **inside any-use** — install only `any-use`; no separate global `agent-browser`, `agent-desktop`, `chrome-devtools-mcp` or `mobile-mcp` install is required. Drivers resolve the bundled JS entrypoints from `node_modules` and run them with `node`, identically on Windows/Linux/macOS.

| Surface | Bundled official upstream engine(s) | Enable / optional fallback |
| --- | --- | --- |
| Browser | Google `chrome-devtools-mcp` (default hot channel) · Vercel `agent-browser` CLI (fallback / explicit) | Enable remote debugging in Chrome/Edge at `chrome://inspect/#remote-debugging` (or pass `--cdp-url`); no global install needed. The bundled stdio MCP keeps one persistent child + autoConnect connection. Set `ANY_USE_BROWSER_ENGINE=agent-browser` to force the CLI upstream, or `chrome-devtools-mcp` to require the MCP channel. |
| Desktop | `agent-desktop` (bundled) · `open-computer-use` (`ocu`) · `orca computer` | Bundled `agent-desktop` is used automatically; grant Accessibility + Screen Recording. Optional alternates: `npm i -g open-computer-use` (stdio MCP via `open-computer-use mcp` / `ocu mcp`) or Orca with `orca computer --help` |
| Android | `@mobilenext/mobile-mcp` (bundled) | Install Android platform-tools (`adb`) and boot an emulator/USB device with USB debugging |
| iOS | `@mobilenext/mobile-mcp` (bundled) | Install Xcode and boot an iOS Simulator or connect a paired device |

## CLI cheat sheet

```bash
any-use targets [--surface browser|desktop|android|ios] [--capabilities] [--json]
any-use snapshot <target> [-i|--interactive] [--compact] [--query <text>] [--max-nodes <n>] [--max-depth <n>] [--root @eN] [--full-tree] [--json]
any-use act <target> <kind> [--ref @e1] [--x <n>] [--y <n>] [--text "..."] [--text-file <path|->] [--value "..."] [--value-file <path|->] [--html "<h2>...</h2>"] [--html-file <path|->] [--append] [--match-text "..."] [--label "..."] [--placeholder "..."] [--near "..."] [--role <role>] [--nth <n>] [--url "..."] [--key Enter] [--direction down] [--expression <js>] [--file <path>]... [--selector <css>] [--expect-download] [--download-dir <dir>] [--download-timeout <ms>] [--foreground] [--json]
any-use batch <target> (--steps '<json>' | --steps-file <path|->) [--post-snapshot final|none|each] [--session <id>] [--foreground] [--continue-on-error] [--allow-eval] [--upload-dir <dir>]... [--json] [--mock]
any-use wait <target> [--text "..."] [--gone "..."] [--enabled @e1|"Button name"] [--selector <css>] [--timeout <ms>] [--json]
any-use screenshot <target> [--out <file>] [--full-page] [--format png|jpeg|webp] [--annotate] [--foreground] [--json]
any-use session acquire|release|list|status [target] [--foreground] [--owner <name>] [--session <id>] [--ttl <ms>] [--json]
any-use doctor [--json]
any-use relay serve [--host 127.0.0.1] [--port 8766] [--token <secret>] [--allow-insecure-localhost] [--allow-eval] [--upload-dir <dir>]... [--challenge-webhook <url>] [--mock]
any-use mcp [--transport stdio|http] [--host 127.0.0.1] [--port 8765] [--allow-eval] [--upload-dir <dir>]... [--challenge-webhook <url>] [--mock]
any-use skills print
any-use skills install [--agent claude|codex|orca|generic] [--dir <path>]
```

Target commands also accept `--cdp-url <url>` (or `ANY_USE_CDP_URL`) and repeatable `--relay <host>=<url>[,token=<secret>]` (or `ANY_USE_RELAYS` JSON host map) to route `remote:<host>/<innerTarget>` through an HTTP relay.

Add `--mock` to any target command for the offline demo driver (no browser or desktop needed).

**Deterministic batches (`batch` / `POST /v1/batch`, max 20 steps):** send multi-field form fills (`act`, `wait`, `snapshot`) for one target in a single call. Pass `--steps '<json>'` or `--steps-file <path>` (`--steps-file -` reads stdin to avoid shell quoting). `postSnapshot` defaults to `"final"` (intermediate `act` steps skip post-action snapshots/DOM-settle waits and one clean snapshot is captured at the end; pass `--post-snapshot none|each` to override). Supports `wait --selector <css>` (cheap DOM polling without full AXTree dumps) and lightweight `{ "op": "wait", "delayMs": 200 }` settle steps (`<= 10000ms`). Steps execute in order and inherit the batch `sessionId` / `foreground`; the first error stops execution by default (`stopOnError: true`; CLI `--continue-on-error` to keep going). For `remote:<host>/<target>`, the whole batch is forwarded in **one** relay HTTP request with dynamic timeout scaling (`clamp(30s, 120s, steps * 6s)`). The 6-tool MCP surface stays unchanged; `eval`/`upload` security gates apply to every batch step. Example: `any-use batch browser:chrome:1 --steps-file form.json --json`.

Relay/MCP are default-safe for high-risk browser primitives: `eval` is denied unless started with `--allow-eval` or `ANY_USE_ALLOW_EVAL=1`; `upload` is denied unless `--upload-dir <dir>` (repeatable) or `ANY_USE_UPLOAD_DIRS` is set. Paths are canonicalized (symlinks/`..`) and must remain inside allowed directories; violations return `permission_denied`. CLI `act` accepts the same `--allow-eval` / `--upload-dir` flags. `targets` without `--surface` tolerates unavailable surfaces, returning ready targets plus `data.unavailable`.

Action kinds: `click`, `dblclick`, `right-click`, `type` (appends), `fill` (replaces — on `[contenteditable="true"]` editors like WangEditor / Slate.js / ProseMirror / Draft.js / Quill, selects all + clears via cross-OS CDP `Backspace` and dispatches synthetic `ClipboardEvent('paste')` with real `DataTransfer` to sync internal JS AST & Vue/React `v-model` without touching the OS clipboard; pass `--html <htmlString>` or `--html-file <path|->` / MCP `html` to populate **both** `text/html` and `text/plain` on the paste `DataTransfer` — deriving clean single-`\n` plain text automatically when `--text` is omitted — and add `--append` / MCP `append: true` to collapse the caret to the end and paste without clearing existing content, e.g. when interleaving rich text segments with inline images; `--text-file` / `--value-file` also read long UTF-8 plain text from local files or `-` stdin), `select`, `check`, `uncheck`, `press`/`key` (accepts modifier/key aliases such as `Ctrl+a`, `Control+A`, `Cmd+Shift+Z`, `Opt+Backspace`, `Esc`, `Del`, `Return`, `Space`, automatically normalizing uppercase non-Shift letter combos), `scroll` (`--direction`, `--amount`), `navigate`/`goto`/`open` (`--url`), `focus`, `hover`, `tab-open` (`--url`), `tab-close`, `eval` (`--expression <js>`), `upload` (`--ref`, `--selector`, or semantic locator; repeatable `--file <path>`). Browser `click` automatically surfaces newly revealed interactive refs (e.g. custom Vue dropdown options) in `data.addedRefs` and tags them with `*` in the returned snapshot text with zero extra `snapshot` round-trips. Browser `screenshot --annotate` (MCP `annotate: true`) temporarily renders opt-in Set-of-Mark `@eN` boxes during capture and always removes the overlay in `finally` (off by default). Browser actions accept `--ref @eN`, `--selector <css>`, or deterministic semantic + geometry locators (`--label`, `--placeholder`, `--near`, `--role`, `--nth <0-based>`, `--match-text`, and `--text` on `click`/`dblclick`/`hover`/`focus`/`check`/`uncheck`/`upload`; on `fill`/`type`/`select`, `--text` is the input value or use `--text <locator> --value <input>`). All locator matching filters out hidden and occluded DOM clones (such as ElementUI `.el-table__body-wrapper` cells covered by `.el-table__fixed-right`) via topmost `elementFromPoint` hit-testing before applying `--nth`, and dispatches trusted background CDP mouse clicks (`click_at` with `isTrusted: true`, zero foreground steal; reported in `data.clickMethod`: `"cdp_click_at" | "ax_click" | "synthetic_dom_click"`).
- **Table/fixed-column action targeting:** Hybrid DOM scans discover clickable `<span>`/`<div>` action cells inside ElementUI/AntD tables (including `.el-table__fixed-right` / `.ant-table-cell-fix-*`) without being deduplicated away by parent AX `row`/`gridcell` nodes, and automatically disambiguate duplicate row buttons with concise row context (e.g. `"下载日志 [row 1: OPPO Find X7 已通过]"`). Target by row-scoped `--ref @eN`, `--text "下载日志" --near "OPPO Find X7"`, or `--text "下载日志" --nth 1` (0-based over visible non-occluded matches).
- **Verified background downloads (`--expect-download` / MCP `expectDownload: true`):** Pass `--expect-download [--download-timeout <ms>] [--download-dir <dir>]` on browser `click` (default `downloadDir` is `~/Downloads` on the execution host — e.g. `C:\Users\<user>\Downloads` automatically on a remote Windows relay; default timeout `15000ms`, max `60000ms`). `any-use` snapshots `downloadDir` before clicking, waits for `.crdownload`/`.tmp`/`.part` completion and file-size stabilization, and returns `data.downloads: [{ filename, path, sizeBytes, state: "completed" | "in_progress" }]`. If 0 files land within the timeout, it returns `ok: false` with `error.code: "download_not_triggered"` (`retryable: true`, `sideEffectDelivered: "maybe"`) plus `clickMethod`, hit element, popup/navigation, and network diagnostics instead of a silent false success. On Relay/MCP, explicit `--download-dir` must stay inside `~/Downloads` or configured allowed directories. Desktop `click`/`right-click`/`scroll` can target window-relative logical coordinates with `--x <n> --y <n>` instead of `--ref`; coordinate actions require `foreground: true` (or a foreground session lease) and otherwise fail with `background_unavailable`.

## MCP tools (exactly six)

`any_targets`, `any_snapshot`, `any_act`, `any_wait`, `any_screenshot`, `any_session`.

Every tool accepts the same parameters as its CLI counterpart and returns a JSON text envelope:

```json
{ "ok": true, "target": "browser:chrome:1", "data": { "...": "..." }, "snapshot": { "text": "...", "treeDiff": false, "refs": { "@e1": { "role": "button", "name": "Submit order" } }, "nodeCount": 14, "truncated": false } }
{ "ok": false, "target": "browser:chrome:1", "error": { "code": "covered", "message": "...", "retryable": false, "sideEffectDelivered": "no", "hint": "..." } }
```

## Reading snapshots

- Lines are `- role "name" [value=...] [focused] [disabled] [ref=@eN]`, indented by depth.
- After the first snapshot, unchanged trees return `"No change in accessibility tree"` with `treeDiff: true`. Changed lines are prefixed `~`, removed ranges `-`. Added/reparented nodes fall back to the full tree (`treeDiff: false`) — always check `treeDiff` before assuming the text is the whole tree.
- Use `--query <text>` (case-insensitive, keeps ancestors) or `-i/--interactive` to keep context small. Use `--compact` to collapse single-child unnamed containers on `agent-desktop` (maps to its native `--compact` / MCP `compact` flag). Use `--root @eN` to snapshot only that element and its descendants (on Orca this maps to `get-app-state --element-index <n>`, much faster on heavy web pages). Use `--full-tree` to force a full snapshot.
- Truncation shows `... N more not shown (snapshot limit)`; narrow with `--query` instead of raising limits blindly.
- **Fast path — reuse the action snapshot:** when an upstream action returns a post-action tree (Orca `result.snapshot.treeText`, agent-desktop snapshots, `agent-browser --observe`, or `chrome-devtools-mcp` `includeSnapshot`), `any_act` refreshes the `@eN` ref table and returns it as `data.snapshot` (`text`, `refs`, `treeDiff`, `nodeCount`, `truncated`, plus `data.timingsMs`). Act on the new `refs` straight from that reply instead of issuing an extra `snapshot`; if the reply carries no tree or says `"No change in the accessibility tree"`, the previous `@eN` refs stay valid.
- **Prune deep trees on big desktop windows:** use `--root @eN` to scope a `snapshot` to one subtree, or `--max-depth <n>` (CLI/MCP `maxDepth`) to cut deep subtrees before they reach the agent; desktop UIA trees can otherwise drag thousands of web-page DOM nodes into view. On agent-browser, `maxDepth` is forwarded to the native `--depth` flag.
- **Hybrid cursor-interactive DOM refs on SPAs:** `snapshot` / `snapshot -i` on `chrome-devtools-mcp` pairs the CDP accessibility tree with a fast, read-only DOM scan that discovers non-ARIA Vue/React clickable widgets (`cursor: pointer`, `tabindex >= 0`, `onclick`), `[contenteditable="true"]` editors, and hidden `<input type="file">` controls (deduplicated against AXTree and 99%-contained wrappers). Use their `@eN` refs directly with `act --ref @eN` (including `upload`).

## Hard rules

- **Never use `sleep` or fixed delays.** Use `wait --text`, `wait --gone`, or `wait --enabled`; if it times out (`wait_timeout`), take a fresh snapshot and reassess.
- **Handle login walls and human verification according to `ANY_USE_CHALLENGE_POLICY` (default: escalate):**
  - `any-use` automatically detects visible DOM/iframe challenges (Cloudflare Turnstile, reCAPTCHA, hCaptcha, GeeTest, Tencent TCaptcha, Aliyun slider/baxia, Yidun/slider modals) and bilingual English/Chinese human-verification pages with zero extra round-trips, and returns `challenge_detected` with structured `error.details` (`provider`, `signal`, `url`, `title`, `target`, `detectedAt`). In `batch`, encountering `challenge_detected` immediately aborts all remaining steps and returns `challenge_detected` with full `error.details`.
  - On `needs_login`, stop and ask the user to sign in.
  - **In default `escalate` mode, immediate escalation is mandatory:** the moment `challenge_detected` is returned (or human verification / CAPTCHA is observed in a snapshot), the calling AI MUST **immediately abort** the current browser/automation flow and escalate to a human right away:
    - **In Orca bots:** immediately mark the corresponding item **`Needs you`** with the page `title`, `url`, challenge `provider`, and explicit human-action options (e.g., **"已完成验证，继续 / 跳过"**), then wait for human completion.
    - **In regular chat:** immediately alert the user with the page `title`, `url`, and challenge `provider`.
  - **Default (`escalate`) is terminal:** NEVER silently retry, loop, hang/sleep waiting for a challenge to vanish, or attempt to script around a CAPTCHA or bot check.
  - **Opt-in `auto`:** when `ANY_USE_CHALLENGE_POLICY=auto`, any-use runs the configured solver chain (local ddddocr for text/slider when `ANY_USE_DDDDOCR_URL` or `ANY_USE_DDDDOCR_AUTOSTART=1` is configured), optionally records JSON evidence in `ANY_USE_CHALLENGE_ARTIFACT_DIR`, retries read-only operations transparently, and returns `challenge_resolved` (`retryable: true`, `sideEffectDelivered: "no"`) for side-effectful actions instead of replaying them. Failed attempts still return `challenge_detected` with `details.challengeResolution`.
- **Two-policy focus model (background-only by default across Browser and Desktop):**
  - **Browser (`browser:*`)**: always default to pure background. Use `snapshot` for routine observation — **never** use `screenshot` as a substitute for `snapshot`. Default `screenshot` never calls `bringToFront` and never switches/raises Chrome tabs; if a hidden headful Chrome tab suspends compositor frames, `screenshot` fails closed with `background_unavailable` (`sideEffectDelivered: "no"`). `act <tab> open --url ...` navigates in place in the background, and `tab-open` / bare `open` opens new tabs in the background (`background: true`).
  - **Desktop (`desktop:*`)**: default to **background** (`foreground` is off): snapshots, waits, screenshots, `fill`, ref-based `type`, and ref-based `click`/`scroll` never raise or switch windows; `act` reports `delivery: "background"` (or `"foreground"` only when a foreground path was actually used). `open`, `focus`, `right-click`, ref-less `press`/`key`, and coordinate `click`/`right-click`/`scroll` actions are foreground-only and reject with `background_unavailable` when `foreground` is off, without side effects.
  - **Explicit user approval required before foreground:** when any browser or desktop operation returns `background_unavailable`, **NEVER** automatically call `session acquire --foreground` or pass `--foreground` without explicit user approval. Stop and ask the user for approval first; once approved, acquire a short foreground lease (default 60s TTL via `session acquire <target> --foreground` / MCP `any_session` with `foreground: true`), run only the necessary foreground steps with that `sessionId`, and immediately call `session release` when done.
  - With `foreground: true` on Windows desktop targets, if upstream reports `window_not_focused` (Windows foreground lock), `any-use` itself brings the target window to the foreground via the Windows user32 focus helper and retries the action **once** — the user does not need to click the taskbar. If it still reports `window_not_focused` after that single retry (e.g. an elevated/UAC window with UIPI isolation, or another virtual desktop), stop and surface the error (`retryable: false`, `sideEffectDelivered: "no"`); never retry in a loop. `focus` on Windows similarly ensures the launched/reported window is actually raised.
  - `press`/`key` with `foreground: true` first sends the key **without** `--restore-window`, so an already-open context/popup menu (e.g. after `right-click`) is not dismissed by reactivating the main window; only if upstream returns `background_unavailable` or `window_not_focused` with `sideEffectDelivered: "no"` does it fall back once to `--restore-window` (and the Windows focus helper when needed).
  - Web pages always use `browser:*` targets and stay in pure background (`chrome-devtools-mcp` / `agent-browser`); never move a tab into `desktop:*` or request foreground for routine DOM work.
- **Check `sideEffectDelivered` before retrying any failed act.** `yes` = the effect definitely landed; `maybe` = re-snapshot to verify before retrying; `no` = safe to retry after fixing the cause.
- **Handle error codes, don't guess:** `invalid_argument`, `not_found`, `stale_ref`, `covered`, `disabled`, `outside_viewport`, `background_unavailable`, `window_not_focused`, `permission_denied`, `needs_login`, `challenge_detected`, `challenge_resolved`, `unsupported_capability`, `wait_timeout`, `download_not_triggered`, `verification_failed`, `target_offline`, `session_conflict`, `internal_error`.
- **One agent per target.** When several agents share targets, `session acquire` a lease (or MCP `any_session`) and pass its `sessionId` to `snapshot`/`act`/`wait`/`screenshot`. Only add `--foreground` after explicit user approval (foreground leases default to a 60s TTL; release immediately after the foreground steps finish). A `session_conflict` means another session owns the target.
- **Destructive actions** (buy, delete, send, publish, transfer) require explicit confirmation from the user unless they already asked for that exact action.
- Prefer `--json` in scripts and parse the envelope; CLI exit code is `0` for `ok: true`, `1` for errors.

## Offline demo

```bash
any-use targets --mock --json
any-use snapshot browser:chrome:1 --mock -i --json   # cookie banner covers Submit order
any-use act browser:chrome:1 click --ref @e1 --mock --json   # dismiss "Accept cookies"
any-use snapshot browser:chrome:1 --mock --json
```

## Configure

- **CLI + Skill**: `any-use skills install --agent claude|codex|orca|generic` (or `--dir <path>`).
- **MCP (stdio)**: command `npx -y any-use mcp` (or `any-use mcp --mock` for offline demos).
- **MCP (Streamable HTTP)**: `any-use mcp --transport http --host 127.0.0.1 --port 8765`, endpoint `http://127.0.0.1:8765/mcp`.
- **Diagnose**: `any-use doctor` (or `--json`) checks Node version, all four official upstream drivers, and configured relays.
- **Browser engine**: default hot channel prefers the bundled persistent `chrome-devtools-mcp` stdio MCP connection; `agent-browser` is used when the MCP is unavailable or explicitly selected. Force either with `ANY_USE_BROWSER_ENGINE=chrome-devtools-mcp|agent-browser`; optional `ANY_USE_CDP_URL` / `--cdp-url`.
- **Relay server**: `any-use relay serve --host 127.0.0.1 --port 8766 --token $ANY_USE_RELAY_TOKEN [--challenge-webhook https://...]` (use `--allow-insecure-localhost` only for tokenless loopback tests); health check `GET http://127.0.0.1:8766/health`. Set `ANY_USE_CHALLENGE_WEBHOOK` (or `--challenge-webhook <url>` on `relay serve` / `mcp`) to fire a non-blocking JSON POST (3s timeout, 30s per-target+url dedupe) whenever `challenge_detected` triggers.
- **Challenge resolution**: set `ANY_USE_CHALLENGE_POLICY=auto` to enable the solver chain. Use `ANY_USE_DDDDOCR_URL=http://127.0.0.1:8767` with `python -m ddddocr api --host 127.0.0.1 --port 8767 --show-ad false`, or set `ANY_USE_DDDDOCR_AUTOSTART=1` to spawn the sidecar on demand. Add `ANY_USE_CHALLENGE_ARTIFACT_DIR=<dir>` for JSON evidence bundles and `ANY_USE_CHALLENGE_MAX_ATTEMPTS=2` to bound retries.
- **Chrome remote-debugging approval**: Chrome 144+ `--autoConnect` shows a native "Allow remote debugging?" dialog. Set `ANY_USE_CHROME_AUTO_ALLOW_REMOTE_DEBUG=1` to let any-use's desktop driver detect that dialog and click Allow; the desktop driver needs OS accessibility permission. Alternatively start a dedicated Chrome with `--remote-debugging-port=9222 --user-data-dir=<dedicated profile>` and connect with `ANY_USE_CDP_URL`.
- **Relay client routing**: `--relay relayA=http://relayA:8766,token=<secret>` (repeatable) or `ANY_USE_RELAYS='{"relayA":{"url":"http://relayA:8766","token":"<secret>"}}'`; then use `remote:relayA/browser:chrome:1`.

## Challenge + remote-debugging troubleshooting playbook

These are the diagnostic rules that actually resolved a looping Cloudflare /
NopeCHA challenge and a Chrome remote-debugging approval dialog. Use them only
in the opt-in `ANY_USE_CHALLENGE_POLICY=auto` / auto-approve setups described
above; default `escalate` remains terminal.

### Cloudflare / Turnstile

- **Do not trust one snapshot taken during navigation.** A challenge pass may
  briefly produce an empty DOM or an interstitial "stuck looping" alert before
  the real page appears. Confirm final `title`, `url`, and page body before
  claiming success.
- A Chinese Cloudflare interstitial may be reported as `text_challenge`
  (`title: 请稍候…`, text `正在进行安全验证` / `验证您是真人`) rather than
  `cloudflare_turnstile`. The solver must accept both when the
  clues point to Cloudflare/Turnstile.
- **Closed shadow root:** `document.querySelectorAll("iframe")` cannot see the
  Turnstile iframe. Use the accessibility snapshot (`take_snapshot`) to find
  `Iframe "Widget containing a Cloudflare security challenge"` and, when
  present, the inner checkbox (`checkbox "请验证您是真人"` / `"Verify you are
  human"` / `"verify you are human"`).
- **Click the checkbox, not the iframe center.** Clicking the iframe center can
  start a verification cycle that reloads the challenge. Prefer the checkbox
  uid; otherwise derive the widget box from the visible ancestor of the hidden
  `input[name="cf-turnstile-response"]` and click its left/checkbox area
  (about 30 px in, vertically centered).
- For a hidden `cf-turnstile-response` input, detect the challenge even when
  the title is only `请稍候…`; verify the page has really cleared by checking
  the final URL/title, not only `waitForClear`.
- Turn on `ANY_USE_CHALLENGE_CAPTURE=1` and
  `ANY_USE_CHALLENGE_ARTIFACT_DIR=<dir>` to retain the evidence bundle and
  `challengeResolution.attempts` for comparison.
- If the challenge clears on a real Chrome profile but loops in headless/Xvfb,
  treat that as an environment difference; retest on the real browser before
  changing the solver logic.

### Chrome remote-debugging approval

- The "Allow remote debugging?" dialog is native browser UI, outside CDP and
  page JavaScript; the browser driver cannot see or click it before it gets a
  connection. Use the **desktop** driver on the machine that displays Chrome.
- Set `ANY_USE_CHROME_AUTO_ALLOW_REMOTE_DEBUG=1` in the process that owns the
  Chrome window (relay/CLI), not only in a client shell. The watcher is
  event-driven: it starts on MCP connect/reconnect for a bounded window and
  does not poll forever.
- Desktop accessibility roles and labels are localized: match `button|按钮` and
  `允许|Allow` (not just English `button`). The desktop snapshot of a browser
  window may itself contain challenge-like page text, so the permission-dialog
  scan uses the internal `skipChallengeCheck` opt-out; normal snapshots never
  do.
- Creating a new MCP process can show the prompt again. Keep a persistent
  `relay serve` / MCP connection when possible. `ANY_USE_CDP_URL=ws://...` can
  still hit approval mode; the desktop watcher covers that too.
- Page IDs can change between separate one-shot MCP processes. Prefer a
  persistent relay or re-list `targets` immediately before acting; never assume
  a pageId captured in another process is still valid.
- If you cannot use the desktop approval path, start a dedicated Chrome with
  `--remote-debugging-port=9222 --user-data-dir=<dedicated-profile>` (Chrome
  rejects the default data directory) and connect with `ANY_USE_CDP_URL`.
