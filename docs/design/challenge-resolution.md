# Challenge Resolution Framework

## Goal

Make `challenge_detected` resolvable through a pluggable, opt-in pipeline
without weakening the default escalation behavior.

- Default policy: `escalate` (unchanged).
- Opt-in policy: `ANY_USE_CHALLENGE_POLICY=auto`.
- Transport-agnostic core orchestrator, browser-specific automation and solver
  plugins, JSON evidence capture, and safe resume semantics.

## Pipeline

```text
driver operation throws challenge_detected
  -> BrowserDriver.handleChallengeFailure()
  -> ChallengeResolver
       - ordered ChallengeSolver[] (supports / solve)
       - bounded attempts
       - per-attempt timing/error isolation
       - optional artifact JSON
  -> solved:
       - snapshot / wait / screenshot: retry operation transparently
       - navigate / goto / open: retry once
       - other actuator kinds: return challenge_resolved (do not replay)
  -> failed:
       - rethrow challenge_detected with details.challengeResolution
```

## Core (`packages/core/src/challenge-resolution.ts`)

- `ChallengePolicyMode`: `escalate | auto`.
- `ChallengeSolverContext`: `details`, `target`, `operation`, sanitized
  `request`, `attempt`, optional `caller`.
- `ChallengeSolver`: `id`, `supports(context)`, `solve(context)`.
- `ChallengeSolverResult`: `solved`, `solver`, optional `reason`, `data`,
  `artifacts`.
- `ChallengeResolver`: runs solvers in order for up to `maxAttempts` rounds,
  swallows individual solver errors into attempt records, persists an artifact
  when `artifactDir` is configured, and returns a structured result.
- `challengeDetailsFromError`: normalizes partial details into a complete
  `ChallengeDetails`.
- `withChallengeResolutionDetails`: attaches
  `error.details.challengeResolution` while preserving the terminal
  `challenge_detected` error.

### Failure semantics

- Failed resolution keeps `challenge_detected` (`retryable: false`,
  `sideEffectDelivered: "no"`).
- `challenge_resolved` (`retryable: true`, `sideEffectDelivered: "no"`) means
  the challenge is cleared but the original side-effectful action was not
  replayed. Callers should take a fresh snapshot and re-issue only if needed.

## Browser automation (`packages/driver-browser/src/challenge-automation.ts`)

`BrowserChallengeAutomation` implements page-level primitives on top of the
upstream `eval` and `screenshot` operations:

- `inspect()`: visible images/canvases (with canvas-derived data URLs when
  same-origin), text inputs, buttons, slider handles, widget site keys,
  viewport, UA, language, body text snapshot.
- `fillText(selector, text)`: native setter + `input`/`change` events.
- `submit(inputSelector, submitSelector?)`: clicks a submit control or
  dispatches Enter.
- `drag(handleSelector, distance)`: dispatches synthetic pointer/mouse events
  along `buildHumanizedDragPath()` points. This is best-effort until trusted CDP
  mouse primitives are exposed by the upstream.
- `waitForClear(timeoutMs)`: polls the existing DOM challenge detector until
  markers disappear.
- `challengeState()`: wraps `buildDomChallengeCheckScript()`.

## ddddocr integration (`packages/driver-browser/src/ddddocr*.ts`)

- `DdddOcrClient` maps to the sidecar API:
  - `POST /ocr`
  - `POST /det`
  - `POST /slide_match`
  - `POST /slide_comparison`
  - `POST /set_charset_range`
  - `GET /health`
- `DdddOcrSolver` supports:
  - `text_challenge`: screenshot-derived image -> OCR -> fill -> submit -> verify.
  - `geetest`, `tcaptcha`, `aliyun_slider`, `yidun_or_slider`: two image
    candidates -> gap match (edge match, fallback comparison) -> horizontal
    offset -> drag -> verify.
- It intentionally does not advertise Turnstile, reCAPTCHA, hCaptcha image
  grids, or behavioral risk scoring. Those need token-service adapters or
  profile/egress strategies.
- `DdddOcrSidecar` can start `python -m ddddocr api --host 127.0.0.1 --port N
  --show-ad false` on a free loopback port and stop it on driver close.

## Configuration

| Variable | Meaning |
| --- | --- |
| `ANY_USE_CHALLENGE_POLICY` | `escalate` (default) or `auto` |
| `ANY_USE_CHALLENGE_MAX_ATTEMPTS` | 1-5 solver rounds, default 2 |
| `ANY_USE_CHALLENGE_ARTIFACT_DIR` | JSON evidence bundle directory |
| `ANY_USE_CHALLENGE_CAPTURE` | `1`/`true` to save screenshot, DOM, probe and context on every challenge |
| `ANY_USE_DDDDOCR_URL` | Running ddddocr API base URL |
| `ANY_USE_DDDDOCR_AUTOSTART` | `1`/`true` to lazily start the sidecar |
| `ANY_USE_DDDDOCR_PYTHON` | Python executable, default `python3` |
| `ANY_USE_DDDDOCR_CHARSET` | Optional character range hint |

`BrowserDriverOptions` exposes the same settings for programmatic use:
`challengePolicy`, `challengeMaxAttempts`, `challengeArtifactDir`,
`challengeSolverFactory`, `ddddocrUrl`, `ddddocrAutostart`, `ddddocrPython`,
`ddddocrTimeoutMs`, `ddddocrCharsetRange`.

## Evidence artifact

When `challengeArtifactDir` is set, each resolution writes:

```json
{
  "schemaVersion": 1,
  "recordedAt": "...",
  "context": {
    "details": { "...": "challenge_detected details" },
    "target": "browser:chrome:1",
    "operation": "snapshot",
    "request": { "interactive": true }
  },
  "attempts": [
    { "solver": "ddddocr", "attempt": 1, "solved": false, "reason": "...", "durationMs": 42 }
  ],
  "solved": false
}
```

`text`, `value`, and `expression` request fields are redacted to lengths
before being written.

### Full page evidence capture

With `ANY_USE_CHALLENGE_CAPTURE=1` (or `challengeCapture: true`), the browser
driver captures evidence for every observed `challenge_detected`, including
when the policy is still `escalate`. Each event creates
`challenge-evidence-<timestamp>-<hash>/` under `challengeArtifactDir` with:

- `context.json` — structured details, target, operation, redacted request;
- `meta.json` — URL, title, viewport, user agent, language;
- `probe.json` — probe output (images/canvas candidates, inputs, buttons,
  sliders, widgets, body text);
- `page.html` — DOM snapshot up to 400k characters;
- `screenshot.png` — viewport screenshot.

The directory is also attached as `error.details.evidenceDir`. Resolution
attempts remain in the separate `challenge-<timestamp>-<hash>.json` file.

## Extension points

- Add token-service solvers by implementing `ChallengeSolver` and supplying
  them through `challengeSolverFactory`.
- Add site-specific OCR/slider logic by wrapping `BrowserChallengeAutomation`.
- Add trusted CDP drag and coordinate clicks by extending the upstream bridge
  and switching `DdddOcrSolver` to that primitive.
- Add analysis tooling on top of the JSON evidence files to measure per-provider
  solve rates and detect false positives.

## Cloudflare solver

`packages/driver-browser/src/cloudflare-solver.ts` implements
`ChallengeSolver` for `challenge_detected` with provider
`cloudflare_turnstile`:

- waits for an automatic/invisible `cf-turnstile-response` token;
- recognizes visible `.cf-turnstile` widgets and Cloudflare challenge iframes
  (`challenges.cloudflare.com`, `turnstile`, `cdn-cgi/challenge-platform`,
  `cf-chl`);
- sends trusted coordinate clicks (`click_at` through the CDP upstream) to the
  checkbox area and center of the widget;
- falls back to `ChromeDevtoolsMcpUpstream.clickCloudflareChallengeFrame()` for
  Cloudflare iframes hidden in a closed shadow root (e.g. nopecha.com): it
  first looks for the inner checkbox (`checkbox "请验证您是真人"` /
  `"verify you are human"`) and clicks its uid through the MCP `click` tool;
  if no checkbox is exposed it waits briefly and falls back to the
  `Iframe "Widget containing a Cloudflare security challenge"` uid;
- when the iframe is in a closed shadow root and no frame DOM is reachable, the
  DOM probe also derives the widget box from the hidden
  `input[name="cf-turnstile-response"]` and its visible ancestor, so the normal
  trusted coordinate click can hit the checkbox area;
- clicks matching verify/confirm buttons as a fallback;
- waits for either a Turnstile token or disappearance of the challenge page.

Detection also skips solved Turnstile widgets when a non-empty
`cf-turnstile-response` is already present, preventing a solved widget from
being reported as a new challenge.

Live lab results on 2026-12-30 (headless Chrome, fresh profile):

- local `examples/challenge-lab/turnstile.html` (`3x...` interactive key):
  solved with one trusted widget click (`turnstile_token_ready`);
- `https://2captcha.com/demo/cloudflare-turnstile`: solved with one trusted
  widget click (`turnstile_token_ready`);
- `https://demo.turnstile.workers.dev/`: snapshot completed on first pass;
- `https://nopecha.com/demo/cloudflare`: on a real Chrome profile it
  detected the Chinese challenge (`请稍候…` / `正在进行安全验证`), derived the
  Turnstile widget box from the hidden response input, clicked the checkbox
  area at `(422, 313)`, and cleared the challenge
  (`challenge_cleared_after_click`). A headless/Xvfb-only run still looped; the
  successful run was on the real Chrome profile. Clicking the iframe center
  alone was not sufficient: it must hit the Turnstile checkbox (or use the
  accessibility checkbox uid).
