import { existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AnyRouter, parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  ChromeDevtoolsMcpUpstream,
  parseSnapshotText,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function textResult(text: string, structuredContent?: unknown): McpToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent !== undefined ? { structuredContent } : {})
  };
}

describe("Bug 1: chrome-devtools-mcp screenshot fast path, timeout recovery, and batch->snapshot fast path", () => {
  it("brings the target tab to front before take_screenshot and reads >=2MB temp-file screenshots", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown>; timeoutMs?: number }> = [];
    const tmpShot = join(os.tmpdir(), `any-use-test-shot-${Date.now()}-${Math.random().toString(16).slice(2)}.png`);
    writeFileSync(tmpShot, Buffer.from(TINY_PNG_BASE64, "base64"));

    let shotCount = 0;
    const caller: McpToolCaller = async (name, args = {}, opts) => {
      calls.push({ name, args, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
      if (name === "list_pages") {
        return textResult("1: Home (https://example.com) [selected]\n14: Updates (https://hackerone.com/anthropic/updates)", {
          pages: [
            { id: 1, title: "Home", url: "https://example.com", selected: true },
            { id: 14, title: "Updates", url: "https://hackerone.com/anthropic/updates", selected: false }
          ]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") return textResult('uid=1_0 RootWebArea "Updates"\n  uid=1_1 button "Follow"');
      if (name === "take_screenshot") {
        shotCount += 1;
        if (shotCount === 1) {
          return { content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] };
        }
        return textResult(
          `Took a screenshot of the current page's viewport.\nSaved screenshot to ${tmpShot}.`
        );
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller, timeoutMs: 30_000 });
    const target = parseTarget("browser:chrome:14");

    // Snapshot selects tab 14 without bringToFront.
    await driver.snapshot(target, { interactive: true });
    expect(calls.filter((c) => c.name === "select_page").at(-1)?.args).toEqual({ pageId: 14 });

    // Default background screenshot MUST NOT pass bringToFront: true; it uses a 4s probe budget.
    const shot1 = await driver.screenshot(target, {});
    expect(shot1).toMatchObject({ data: TINY_PNG_BASE64, format: "png", width: 1, height: 1 });
    expect(calls.filter((c) => c.name === "select_page").some((c) => c.args.bringToFront === true)).toBe(false);
    const bgShotCall = calls.filter((c) => c.name === "take_screenshot")[0];
    expect(bgShotCall?.timeoutMs).toBe(4_000);

    // Explicit foreground: true screenshot brings tab 14 to front with bounded 15s capture timeout.
    const shot2 = await driver.screenshot(target, { foreground: true });
    expect(shot2).toMatchObject({ data: TINY_PNG_BASE64, format: "png", width: 1, height: 1 });
    const selectBeforeFgShot = calls.filter((c) => c.name === "select_page").at(-1);
    expect(selectBeforeFgShot?.args).toEqual({ pageId: 14, bringToFront: true });
    expect(selectBeforeFgShot?.timeoutMs).toBe(5_000);
    const fgShotCall = calls.filter((c) => c.name === "take_screenshot")[1];
    expect(fgShotCall?.timeoutMs).toBe(15_000);
    expect(existsSync(tmpShot)).toBe(false);
    await driver.close();
  });

  it("never resets or closes the owned --autoConnect caller on per-tool timeouts (take_screenshot, list_pages, new_page)", async () => {
    let factoryCalls = 0;
    let screenshotAttempts = 0;
    let listAttempts = 0;
    let hangScreenshot = true;
    let hangList = false;
    const closedFlags: boolean[] = [];

    const makeCaller = () => {
      const idx = closedFlags.length;
      closedFlags.push(false);
      const call: McpToolCaller = async (name) => {
        if (name === "list_pages") {
          listAttempts += 1;
          if (hangList) {
            return new Promise<McpToolResult>(() => {
              /* intentionally never settles */
            });
          }
          return textResult("14: Page (https://example.com) [selected]", {
            pages: [{ id: 14, title: "Page", url: "https://example.com", selected: true }]
          });
        }
        if (name === "select_page") return textResult("{}");
        if (name === "take_screenshot") {
          screenshotAttempts += 1;
          if (hangScreenshot) {
            return new Promise<McpToolResult>(() => {
              /* intentionally never settles to simulate hung Page.captureScreenshot */
            });
          }
          return { content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] };
        }
        if (name === "new_page") {
          return new Promise<McpToolResult>(() => {
            /* intentionally never settles */
          });
        }
        if (name === "take_snapshot") {
          return textResult('uid=1_0 RootWebArea "Page"\n  uid=1_1 "Recovered body text"');
        }
        return textResult("{}");
      };
      return Object.assign(call, {
        close: async () => {
          closedFlags[idx] = true;
        }
      });
    };

    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: [],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 80,
      callerFactory: async () => {
        factoryCalls += 1;
        return makeCaller();
      }
    });

    const target = { surface: "browser" as const, browser: "chrome" as const, tabId: "14" };
    await expect(upstream.screenshot(target, {})).rejects.toMatchObject({
      code: "background_unavailable",
      retryable: true,
      sideEffectDelivered: "no",
      hint: expect.stringContaining("--foreground")
    });
    // Explicit foreground screenshot timeout still reports wait_timeout and keeps the session alive.
    await expect(upstream.screenshot(target, { foreground: true })).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true,
      sideEffectDelivered: "no",
      hint: expect.stringContaining("keeping the approved chrome-devtools-mcp session alive")
    });
    // Hung calls must NOT be retried in place, and the approved --autoConnect
    // caller must NEVER be closed or dropped on timeout.
    expect(screenshotAttempts).toBe(2);
    expect(factoryCalls).toBe(1);
    expect(closedFlags[0]).toBe(false);

    // A follow-up list_pages timeout also keeps the same owned caller alive.
    hangList = true;
    await expect(upstream.targets()).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true,
      sideEffectDelivered: "no",
      hint: expect.stringContaining("approval popup")
    });
    expect(factoryCalls).toBe(1);
    expect(closedFlags[0]).toBe(false);

    // A follow-up new_page timeout (when no tab opened) keeps the caller alive too.
    hangList = false;
    await expect(
      upstream.act(target, { kind: "tab-open", url: "https://mail.google.com/mail/u/0/#inbox" }, undefined)
    ).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true,
      sideEffectDelivered: "maybe",
      hint: expect.stringContaining("keeping the approved chrome-devtools-mcp session alive")
    });
    expect(factoryCalls).toBe(1);
    expect(closedFlags[0]).toBe(false);
    expect(listAttempts).toBeGreaterThanOrEqual(3);

    // Subsequent calls proceed cleanly on the exact same caller without respawning.
    hangScreenshot = false;
    const [pages, snap, shot] = await Promise.all([
      upstream.targets(),
      upstream.snapshot(target, {}),
      upstream.screenshot(target, {})
    ]);
    expect(factoryCalls).toBe(1);
    expect(closedFlags[0]).toBe(false);
    expect(pages).toHaveLength(1);
    expect(snap.result.text).toContain("Recovered body text");
    expect(shot.data).toBe(TINY_PNG_BASE64);
    await upstream.close();
    expect(closedFlags[0]).toBe(true);
  });

  it("resets and rebuilds the owned caller on actual transport death (EPIPE / closed transport) but not on semantic errors", async () => {
    for (const transportError of [
      Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
      Object.assign(new Error("MCP error -32000: Connection closed"), { code: -32000 })
    ]) {
      let factoryCalls = 0;
      const closedFlags: boolean[] = [];

      const upstream = new ChromeDevtoolsMcpUpstream({
        browser: "chrome",
        command: "node",
        args: [],
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
        timeoutMs: 5_000,
        callerFactory: async () => {
          const idx = closedFlags.length;
          closedFlags.push(false);
          factoryCalls += 1;
          const isFirst = factoryCalls === 1;
          const call: McpToolCaller = async (name) => {
            if (isFirst && name === "list_pages") {
              throw transportError;
            }
            if (name === "list_pages") {
              return textResult("5: Recovered (https://example.com) [selected]", {
                pages: [{ id: 5, title: "Recovered", url: "https://example.com", selected: true }]
              });
            }
            if (name === "select_page") return textResult("{}");
            if (name === "take_snapshot") {
              return { content: [{ type: "text", text: "Error: element not found" }], isError: true };
            }
            return textResult("{}");
          };
          return Object.assign(call, {
            close: async () => {
              closedFlags[idx] = true;
            }
          });
        }
      });

      const targets = await upstream.targets();
      expect(factoryCalls).toBe(2);
      expect(closedFlags[0]).toBe(true);
      expect(closedFlags[1]).toBe(false);
      expect(targets[0]?.target).toBe("browser:chrome:5");

      // A semantic MCP tool error does NOT reset the rebuilt caller.
      await expect(
        upstream.snapshot({ surface: "browser", browser: "chrome", tabId: "5" }, {})
      ).rejects.toMatchObject({ code: "not_found" });
      expect(factoryCalls).toBe(2);
      expect(closedFlags[1]).toBe(false);

      await upstream.close();
      expect(closedFlags[1]).toBe(true);
    }
  });

  it("passes bounded upstream timeout to new_page and recovers opened tab via list_pages on navigation timeout without resetting the session", async () => {
    const gmailUrl = "https://mail.google.com/mail/u/0/#search/Anthropic+Holiday+Reminder";
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let factoryCalls = 0;
    let tabCreated = false;
    const closedFlags: boolean[] = [];

    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: [],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 30_000,
      callerFactory: async () => {
        const idx = closedFlags.length;
        closedFlags.push(false);
        factoryCalls += 1;
        const call: McpToolCaller = async (name, args = {}) => {
          calls.push({ name, args });
          if (name === "list_pages") {
            const pages = [
              { id: 5, title: "Existing", url: "https://example.com", selected: !tabCreated },
              ...(tabCreated
                ? [{ id: 19, title: "Gmail", url: gmailUrl, selected: false }]
                : [])
            ];
            return textResult(
              pages.map((p) => `${p.id}: ${p.title} (${p.url})${p.selected ? " [selected]" : ""}`).join("\n"),
              { pages }
            );
          }
          if (name === "new_page") {
            tabCreated = true;
            return {
              isError: true,
              content: [{ type: "text", text: "Navigation timeout of 15000 ms exceeded" }]
            };
          }
          return textResult("{}");
        };
        return Object.assign(call, {
          close: async () => {
            closedFlags[idx] = true;
          }
        });
      }
    });

    // Seed known tabs via targets() first (matches live prod repro).
    const before = await upstream.targets();
    expect(before.map((t) => t.target)).toEqual(["browser:chrome:5"]);

    const opened = await upstream.act(
      { surface: "browser", browser: "chrome", tabId: "5" },
      { kind: "tab-open", url: gmailUrl },
      undefined
    );
    expect(calls.find((c) => c.name === "new_page")?.args).toEqual({
      url: gmailUrl,
      background: true,
      timeout: 15_000
    });
    expect(opened).toMatchObject({
      kind: "tab-open",
      sideEffectDelivered: "yes",
      message: expect.stringContaining("settling"),
      data: {
        upstream: "chrome-devtools-mcp",
        tool: "new_page",
        tabId: "19",
        pageId: 19,
        target: "browser:chrome:19",
        url: gmailUrl,
        settling: true
      }
    });
    // Session stayed alive throughout — callerFactory invoked ONLY ONCE!
    expect(factoryCalls).toBe(1);
    expect(closedFlags[0]).toBe(false);

    // Smaller configured timeoutMs bounds upstream new_page timeout to toolTimeoutMs - 3_000.
    const smallCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const smaller = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: [],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 10_000,
      caller: async (name, args = {}) => {
        smallCalls.push({ name, args });
        if (name === "new_page") {
          return textResult("1: Small (https://example.com/small)", {
            pages: [{ id: 1, title: "Small", url: "https://example.com/small", selected: false }]
          });
        }
        return textResult("{}");
      }
    });
    await smaller.act(
      { surface: "browser", browser: "chrome", tabId: "1" },
      { kind: "tab-open", url: "https://example.com/small" },
      undefined
    );
    expect(smallCalls.find((c) => c.name === "new_page")?.args).toEqual({
      url: "https://example.com/small",
      background: true,
      timeout: 7_000
    });
    await upstream.close();
  });

  it("serves an interactive snapshot immediately after batch(click+type) from postSnapshot without another take_snapshot round-trip", async () => {
    let now = 10_000;
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return textResult("14: Search (https://mail.google.com) [selected]", {
          pages: [{ id: 14, title: "Search", url: "https://mail.google.com", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult(
          [
            "## Latest page snapshot",
            'uid=1_0 RootWebArea "Gmail"',
            '  uid=1_1 button "Search options"',
            '  uid=1_2 textbox "Search mail"',
            '  uid=1_3 "Inbox body text"'
          ].join("\n")
        );
      }
      if (name === "click") {
        return textResult(
          [
            "Successfully clicked on the element",
            "## Latest page snapshot",
            'uid=1_0 RootWebArea "Gmail"',
            '  uid=1_1 button "Search options"',
            '  uid=1_2 textbox "Search mail" focused',
            "## Console errors during this call",
            "msgid=1 [error] ignored noise"
          ].join("\n")
        );
      }
      if (name === "fill") {
        return textResult(
          [
            "Successfully filled out the element",
            "## Latest page snapshot",
            'uid=1_0 RootWebArea "Gmail"',
            '  uid=1_1 button "Search options"',
            '  uid=1_2 textbox "Search mail" value="anthropic"',
            '  uid=1_4 button "Search"',
            '  uid=1_5 "Matching email prose"',
            "## Console errors during this call",
            "msgid=2 [error] should not leak into snapshot"
          ].join("\n")
        );
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller, now: () => now });
    const router = new AnyRouter({ now: () => now });
    router.registerDriver(driver);

    try {
      const target = "browser:chrome:14";
      const initial = await router.snapshot(target, { interactive: true, maxNodes: 30 });
      expect(initial.ok).toBe(true);
      expect(calls.filter((c) => c.name === "take_snapshot")).toHaveLength(1);

      const batch = await router.batch(target, {
        steps: [
          { op: "act", request: { kind: "click", ref: "@e1" } },
          { op: "act", request: { kind: "type", ref: "@e2", text: "anthropic" } }
        ]
      });
      expect(batch.ok).toBe(true);
      if (batch.ok) expect(batch.data?.completed).toBe(2);

      // Follow-up `snapshot -i --max-nodes 30` right after batch MUST reuse the
      // fresh postSnapshotNodes locally without calling upstream take_snapshot.
      now += 150;
      const followUp = await router.snapshot(target, { interactive: true, maxNodes: 30 });
      expect(followUp.ok).toBe(true);
      if (followUp.ok) {
        expect(followUp.snapshot?.text).toContain('textbox "Search mail" value="anthropic"');
        expect(followUp.snapshot?.text).toContain('button "Search"');
        expect(followUp.snapshot?.text).not.toContain("should not leak");
        expect(followUp.snapshot?.text).not.toContain("Matching email prose");
      }
      expect(calls.filter((c) => c.name === "take_snapshot")).toHaveLength(1);

      // Explicit --full-tree still calls upstream take_snapshot with verbose: true.
      const full = await router.snapshot(target, { fullTree: true });
      expect(full.ok).toBe(true);
      const snapshotCalls = calls.filter((c) => c.name === "take_snapshot");
      expect(snapshotCalls).toHaveLength(2);
      expect(snapshotCalls[1]?.args).toEqual({ pageId: 14, verbose: true });
    } finally {
      await router.close();
    }
  });
});

describe("Bug 2: chrome-devtools-mcp snapshot preserves body StaticText prose while keeping -i compact", () => {
  const HACKERONE_VERBOSE_SNAPSHOT = [
    "## Latest page snapshot",
    'uid=1_0 RootWebArea "Anthropic - Updates | HackerOne" url="https://hackerone.com/anthropic/updates"',
    "  uid=1_1 banner",
    '    uid=1_2 link "HackerOne" url="https://hackerone.com/"',
    "  uid=1_3 main",
    '    uid=1_4 heading "Program Updates" level="1"',
    "    uid=1_5 paragraph",
    '      uid=1_6 "We are expanding our Claude bug bounty scope to cover new API endpoints."',
    "    uid=1_7 blockquote",
    '      uid=1_8 "Quote: "critical vulnerabilities" qualify for up to $15,000."',
    "    uid=1_9 list",
    "      uid=1_10 listitem",
    '        uid=1_11 "In-scope: api.anthropic.com and console.anthropic.com"',
    '    uid=1_12 button "Submit Report" disableable',
    "## Console errors during this call",
    "msgid=99 [error] unrelated console error"
  ].join("\n");

  const HACKERONE_COMPACT_SNAPSHOT = [
    "## Latest page snapshot",
    'uid=1_0 RootWebArea "Anthropic - Updates | HackerOne" url="https://hackerone.com/anthropic/updates"',
    '  uid=1_2 link "HackerOne" url="https://hackerone.com/"',
    '  uid=1_4 heading "Program Updates" level="1"',
    '  uid=1_6 "We are expanding our Claude bug bounty scope to cover new API endpoints."',
    '  uid=1_12 button "Submit Report" disableable'
  ].join("\n");

  it("parses roleless chrome-devtools-mcp StaticText lines including inner quotes and boolean flags", () => {
    const nodes = parseSnapshotText(
      [
        'uid=1_0 RootWebArea "Email"',
        "  uid=1_1 paragraph",
        '    uid=1_2 "Hello team, please review the "urgent" disclosure timeline."',
        '  uid=1_3 textbox value="draft@example.com" focusable focused',
        '  uid=1_4 button "Archive" disableable disabled'
      ].join("\n")
    );
    expect(nodes[0]?.children?.[0]?.children?.[0]).toMatchObject({
      role: "StaticText",
      name: 'Hello team, please review the "urgent" disclosure timeline.',
      key: "1_2"
    });
    expect(nodes[0]?.children?.[1]).toMatchObject({
      role: "textbox",
      value: "draft@example.com",
      focusable: true,
      focused: true,
      key: "1_3"
    });
    expect(nodes[0]?.children?.[1]?.name).toBeUndefined();
    expect(nodes[0]?.children?.[2]).toMatchObject({
      role: "button",
      name: "Archive",
      disabled: true,
      key: "1_4"
    });
  });

  it("passes verbose: true for default and --full-tree snapshots to preserve prose while keeping -i compact", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return textResult("14: Anthropic - Updates (https://hackerone.com/anthropic/updates) [selected]", {
          pages: [{ id: 14, title: "Anthropic - Updates", url: "https://hackerone.com/anthropic/updates", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult(args.verbose === true ? HACKERONE_VERBOSE_SNAPSHOT : HACKERONE_COMPACT_SNAPSHOT);
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:14");

    // Default snapshot (without -i) requests verbose: true and preserves all body prose.
    const defaultSnap = await driver.snapshot(target, {});
    expect(calls.filter((c) => c.name === "take_snapshot").at(-1)?.args).toEqual({ pageId: 14, verbose: true });
    expect(defaultSnap.text).toContain('StaticText "We are expanding our Claude bug bounty scope to cover new API endpoints."');
    expect(defaultSnap.text).toContain('StaticText "Quote: \\"critical vulnerabilities\\" qualify for up to $15,000."');
    expect(defaultSnap.text).toContain('StaticText "In-scope: api.anthropic.com and console.anthropic.com"');
    expect(defaultSnap.text).not.toContain("unrelated console error");

    // --full-tree requests verbose: true and preserves all body prose.
    const fullTree = await driver.snapshot(target, { fullTree: true });
    expect(calls.filter((c) => c.name === "take_snapshot").at(-1)?.args).toEqual({ pageId: 14, verbose: true });
    expect(fullTree.text).toContain("We are expanding our Claude bug bounty scope");
    expect(fullTree.text).toContain("In-scope: api.anthropic.com");

    // -i (interactive) omits verbose to stay compact and filters out non-interactive StaticText.
    const interactive = await driver.snapshot(target, { interactive: true });
    expect(calls.filter((c) => c.name === "take_snapshot").at(-1)?.args).toEqual({ pageId: 14 });
    expect(interactive.text).toContain('link "HackerOne" [ref=@e1]');
    expect(interactive.text).toContain('button "Submit Report" [ref=@e2]');
    expect(interactive.text).not.toContain("We are expanding our Claude bug bounty scope");
    expect(interactive.nodeCount).toBeLessThan(defaultSnap.nodeCount);
    await driver.close();
  });
});

describe("Bug 3: Gmail ARIA grid rows and gridcells get @eN refs and click end-to-end", () => {
  const GMAIL_SNAPSHOT = [
    "## Latest page snapshot",
    'uid=1_0 RootWebArea "Search results - Gmail"',
    "  uid=1_1 navigation",
    '    uid=1_2 treeitem "Inbox" focusable selectable selected',
    '    uid=1_3 tab "Primary" focusable selected',
    "  uid=1_4 main",
    "    uid=1_5 grid",
    "      uid=1_6 row",
    '        uid=1_7 columnheader "From"',
    '        uid=1_8 columnheader "Subject"',
    "      uid=1_9 row",
    "        uid=1_10 gridcell",
    '      uid=1_11 row "unread, Anthropic Security, Re: Bug Bounty, 10:42 AM" focusable selectable',
    "        uid=1_12 gridcell",
    '          uid=1_13 checkbox "Select" focusable',
    "        uid=1_14 gridcell",
    '        uid=1_15 gridcell "Anthropic Security"',
    "        uid=1_16 gridcell",
    '          uid=1_17 "Re: Bug Bounty - We updated our scope"',
    "      uid=1_18 row",
    "        uid=1_19 gridcell",
    '          uid=1_20 "HackerOne Support"',
    "        uid=1_21 gridcell",
    '          uid=1_22 "Report #98765 triaged"'
  ].join("\n");

  it("assigns clickable @eN refs to Gmail rows/gridcells and resolves click @eN to the exact chrome-devtools-mcp uid", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return textResult("14: Gmail (https://mail.google.com/mail/u/0/#search/anthropic) [selected]", {
          pages: [{ id: 14, title: "Gmail", url: "https://mail.google.com/mail/u/0/#search/anthropic", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") return textResult(GMAIL_SNAPSHOT);
      if (name === "click") return textResult("Successfully clicked on the element");
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:14");

    const snap = await driver.snapshot(target, { interactive: true });
    const refEntries = Object.entries(snap.refs);
    const refByKey = (key: string): string | undefined =>
      refEntries.find(([, info]) => info.key === key)?.[0];

    // Standard ARIA roles + Gmail email rows & meaningful gridcells get refs.
    expect(refByKey("1_2")).toBeDefined(); // treeitem "Inbox"
    expect(refByKey("1_3")).toBeDefined(); // tab "Primary"
    expect(refByKey("1_11")).toBeDefined(); // focusable Gmail email row
    expect(refByKey("1_13")).toBeDefined(); // checkbox "Select"
    expect(refByKey("1_15")).toBeDefined(); // named gridcell "Anthropic Security"
    expect(refByKey("1_16")).toBeDefined(); // text-bearing subject gridcell
    expect(refByKey("1_18")).toBeDefined(); // non-focusable email row inside grid
    expect(refByKey("1_21")).toBeDefined(); // subject gridcell "Report #98765 triaged"

    // Header rows and empty layout spacer cells/rows are NOT assigned refs.
    expect(refByKey("1_6")).toBeUndefined();
    expect(refByKey("1_9")).toBeUndefined();
    expect(refByKey("1_10")).toBeUndefined();
    expect(refByKey("1_12")).toBeUndefined();
    expect(refByKey("1_14")).toBeUndefined();

    // Clicking the Gmail row @eN ref sends the exact upstream uid to chrome-devtools-mcp click.
    const rowRef = refByKey("1_11") as string;
    const clickedRow = await driver.act(target, { kind: "click", ref: rowRef });
    expect(clickedRow.sideEffectDelivered).toBe("yes");
    expect(calls.filter((c) => c.name === "click").at(-1)?.args).toEqual({
      pageId: 14,
      uid: "1_11",
      includeSnapshot: true
    });

    // Clicking a subject gridcell @eN ref also resolves end-to-end.
    const cellRef = refByKey("1_21") as string;
    const clickedCell = await driver.act(target, { kind: "click", ref: cellRef });
    expect(clickedCell.sideEffectDelivered).toBe("yes");
    expect(calls.filter((c) => c.name === "click").at(-1)?.args).toEqual({
      pageId: 14,
      uid: "1_21",
      includeSnapshot: true
    });
    await driver.close();
  });
});
