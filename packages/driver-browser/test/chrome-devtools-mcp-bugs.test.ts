import { existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OmniRouter, parseTarget } from "@omni-use/core";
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
    const tmpShot = join(os.tmpdir(), `omni-use-test-shot-${Date.now()}-${Math.random().toString(16).slice(2)}.png`);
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

    // Screenshot MUST still call select_page with bringToFront: true so headful
    // Chrome activates the tab's compositor surface instead of hanging forever.
    const shot1 = await driver.screenshot(target, {});
    expect(shot1).toMatchObject({ data: TINY_PNG_BASE64, format: "png", width: 1, height: 1 });
    const selectBeforeShot = calls.filter((c) => c.name === "select_page").at(-1);
    expect(selectBeforeShot?.args).toEqual({ pageId: 14, bringToFront: true });
    // Bounded strictly below the 30s HTTP relay timeout.
    const shotCall = calls.filter((c) => c.name === "take_screenshot")[0];
    expect(shotCall?.timeoutMs).toBeLessThanOrEqual(15_000);

    // >= 2MB temp file response from chrome-devtools-mcp is read to base64 and cleaned up.
    const shot2 = await driver.screenshot(target, {});
    expect(shot2).toMatchObject({ data: TINY_PNG_BASE64, format: "png", width: 1, height: 1 });
    expect(existsSync(tmpShot)).toBe(false);
    await driver.close();
  });

  it("times out a hung take_screenshot cleanly, resets the owned stdio client without retrying, and recovers on the next call", async () => {
    let factoryCalls = 0;
    let screenshotAttempts = 0;
    const closedFlags: boolean[] = [];

    const makeCaller = (hangScreenshot: boolean) => {
      const idx = closedFlags.length;
      closedFlags.push(false);
      const call: McpToolCaller = async (name) => {
        if (name === "list_pages") {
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
        return makeCaller(factoryCalls === 1);
      }
    });

    const target = { surface: "browser" as const, browser: "chrome" as const, tabId: "14" };
    await expect(upstream.screenshot(target, {})).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true,
      sideEffectDelivered: "no"
    });
    // Hung call must NOT be retried in place (which would double the hang),
    // and the poisoned owned stdio client must have been closed immediately.
    expect(screenshotAttempts).toBe(1);
    expect(factoryCalls).toBe(1);
    expect(closedFlags[0]).toBe(true);

    // Concurrent calls after reset coalesce into a single fresh client rebuild.
    const [snap, shot] = await Promise.all([
      upstream.snapshot(target, {}),
      upstream.screenshot(target, {})
    ]);
    expect(factoryCalls).toBe(2);
    expect(snap.result.text).toContain("Recovered body text");
    expect(shot.data).toBe(TINY_PNG_BASE64);
    await upstream.close();
    expect(closedFlags[1]).toBe(true);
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
    const router = new OmniRouter({ now: () => now });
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
