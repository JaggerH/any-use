# Chrome remote-debugging approval dialog

## Background

Chrome 144+ `--autoConnect` uses Chrome's approval-mode remote debugging
server. Each incoming DevTools connection is held until the user approves a
native Chrome dialog ("Allow remote debugging?"). The dialog is browser UI,
not page DOM, and the CDP connection does not exist until it is approved.

## Implementation

`packages/cli/src/chrome-remote-debug-approval.ts` uses any-use's **desktop**
driver to watch for that Chrome window/dialog **only after a Browser MCP
connect/reconnect is announced**:

- `ChromeDevtoolsMcpUpstream.ensureCaller()` calls the
  `ANY_USE_CHROME_AUTO_ALLOW_REMOTE_DEBUG` hook right before spawning a new
  `--autoConnect` MCP connection;
- the hook triggers a bounded approval window (default 30 s, polled every 600 ms
  only while that window is active);
- first match windows whose title contains `远程调试` / `remote debugging`;
- also inspect the active Chrome window on a slower cadence, for platforms
  where the dialog is part of the main browser window;
- snapshot the candidate with `interactive: true`;
- require prompt context (`远程调试` / `remote debugging`) in the window title
  or snapshot text;
- find a button whose localized role is `button` / `按钮` and whose label is
  `允许` / `Allow`, and is not disabled;
- click it through `desktop.act(..., { kind: "click", ref })`.

Chrome permission dialogs are scanned with `skipChallengeCheck: true` on the
desktop snapshot. The underlying Chrome page may itself contain challenge-like
text (for example this project's own debugging page); without that opt-out the
desktop challenge detector would reject the tree before the native Allow button
can be found. Normal page snapshots never pass this option.

Enable it with:

```bash
export ANY_USE_CHROME_AUTO_ALLOW_REMOTE_DEBUG=1
```

The approver is wired into `createDefaultDrivers()` so it covers the CLI, MCP
and relay server on the machine that displays Chrome. It does no background
scanning while no MCP connect/reconnect is happening. The desktop driver still
needs the normal OS accessibility permission (Windows accessibility, macOS
Accessibility, Linux AT-SPI/X11). The timer is unref'd, so one-shot CLI
commands still exit normally.

## Alternative without a dialog

Start Chrome with a dedicated profile and a fixed debugging port:

```bash
chrome --remote-debugging-port=9222 --user-data-dir=<dedicated-profile>
ANY_USE_CDP_URL=http://127.0.0.1:9222 any-use snapshot browser:chrome:1 -i --json
```

Chrome requires a non-default user-data directory for this mode; it avoids the
approval dialog entirely and preserves cookies/login state in the dedicated
profile.
