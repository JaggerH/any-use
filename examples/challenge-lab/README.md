# Cloudflare challenge lab

Local fixtures and public pages for testing `any-use` challenge detection,
evidence capture, and the opt-in solver chain.

## Local Turnstile fixture

`turnstile.html` loads the official Cloudflare Turnstile script and uses
Cloudflare's documented dummy sitekeys:

| Sitekey | Behavior |
| --- | --- |
| `1x00000000000000000000AA` | always passes (visible) |
| `2x00000000000000000000AB` | always fails (visible) |
| `3x00000000000000000000FF` | forces an interactive challenge (visible) |

The dummy keys work on `localhost` and `127.0.0.1`.

```bash
python3 -m http.server 8790 --bind 127.0.0.1 --directory examples/challenge-lab
```

Then drive it with any-use:

```bash
any-use act browser:chrome:1 navigate --url http://127.0.0.1:8790/turnstile.html --json
any-use snapshot browser:chrome:1 -i --json
```

Append `?sitekey=1x00000000000000000000AA` or `?sitekey=2x00000000000000000000AB`
for deterministic pass/fail widget behavior.

## Capture evidence

Set a capture directory and enable capture. Capture works in the default
`escalate` policy as well as in `auto` policy:

```bash
export ANY_USE_CHALLENGE_CAPTURE=1
export ANY_USE_CHALLENGE_ARTIFACT_DIR="$PWD/.any-use/challenge-captures"
any-use snapshot browser:chrome:1 -i --json
```

Each observed `challenge_detected` writes a directory named
`challenge-evidence-<timestamp>-<hash>/` containing:

- `context.json`: detection details, target, operation, redacted request;
- `meta.json`: URL, title, viewport, user agent, language;
- `probe.json`: visible images/canvas candidates, inputs, buttons, sliders,
  widgets, page text;
- `page.html`: captured document DOM (truncated at 400k characters);
- `screenshot.png`: viewport screenshot for manual review.

The path is also added to `error.details.evidenceDir` on the returned
`challenge_detected` error.

To record solver attempts as well:

```bash
export ANY_USE_CHALLENGE_POLICY=auto
export ANY_USE_DDDDOCR_URL=http://127.0.0.1:8767
export ANY_USE_CHALLENGE_ARTIFACT_DIR="$PWD/.any-use/challenge-captures"
any-use snapshot browser:chrome:1 -i --json
```

The resolver writes `challenge-<timestamp>-<hash>.json` with every solver
attempt (`solver`, `attempt`, `solved`, `reason`, `durationMs`, `data`) and the
final outcome.

## Full-page Cloudflare challenge targets

Public pages useful for quick checks:

- `https://nopecha.com/demo/cloudflare` — returned `cf-mitigated: challenge`
  from our probe, useful as a managed-challenge fixture.
- `https://2captcha.com/demo/cloudflare-turnstile` — Turnstile widget demo.
- `https://demo.turnstile.workers.dev/` — Turnstile demo page.
- `https://www.nowsecure.nl/` — commonly used challenge page, but availability
  varies (it timed out from our probe).

For deterministic **full-page** Cloudflare Managed Challenge tests, use a
Cloudflare-proxied zone you control:

1. Create a proxied test hostname (for example `challenge.example.com`).
2. Temporarily set Security Level to **I'm Under Attack**, or add a WAF Custom
   Rule whose action is **Managed Challenge** for a dedicated path.
3. Open it with any-use from the browser profile/egress you want to test.
4. Revert the rule after collecting the artifact.

That is the closest local equivalent to the full-page challenge X can show.
The Turnstile dummy-key fixture is the deterministic local equivalent for the
widget flow.

## X notes

X does not expose a deterministic challenge trigger. It tends to appear more
often on fresh profiles, missing/cleared Cloudflare cookies, lower-reputation
egress, and login/signup/search flows. Keep a dedicated test profile and capture
with `ANY_USE_CHALLENGE_CAPTURE=1`; do not mix it with a production account
session.

## Replay boundary

Screenshots and `page.html` reproduce the **evidence** locally, not Cloudflare's
server-side risk decision. A saved page still loads scripts from Cloudflare and
needs the original hostname/cookies/session to render the same challenge. Use
the local Turnstile fixture for deterministic UI tests, and the saved URLs plus
the same browser profile/egress for online replay.
