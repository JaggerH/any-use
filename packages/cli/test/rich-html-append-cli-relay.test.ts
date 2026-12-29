import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyRouter,
  createMockRouter,
  type ActRequest,
  type ActResult,
  type AnyDriver,
  type ParsedTarget
} from "@any-use/core";
import { startRelayServer, type RunningRelayServer } from "@any-use/relay";
import { runCli, type CliIO } from "../src/index.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function makeContext(overrides: Partial<CliIO> = {}) {
  const dir = mkdtempSync(join(os.tmpdir(), "any-use-cli-html-"));
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    cwd: dir,
    env: {
      ...process.env,
      ANY_USE_SESSIONS_FILE: join(dir, "sessions.json"),
      ANY_USE_MOCK_STATE_FILE: join(dir, "mock-state.json"),
      ANY_USE_SNAPSHOT_CACHE_FILE: join(dir, "snapshot-cache.json")
    },
    homeDir: dir,
    ...overrides
  };
  delete io.env.ANY_USE_RELAYS;
  delete io.env.ANY_USE_CDP_URL;
  delete io.env.ANY_USE_BROWSER_ENGINE;
  delete io.env.OMNI_USE_RELAYS;
  delete io.env.OMNI_USE_CDP_URL;
  delete io.env.OMNI_USE_BROWSER_ENGINE;
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    io,
    stdout: () => out.join(""),
    stderr: () => err.join(""),
    run: (argv: string[]) => {
      out.length = 0;
      err.length = 0;
      return runCli(argv, io);
    }
  };
}

function parseJson<T = Record<string, unknown>>(text: string): {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string };
} {
  return JSON.parse(text) as { ok: boolean; data?: T; error?: { code: string; message: string } };
}

function makeCapturingBrowserRouter(): { router: AnyRouter; received: ActRequest[] } {
  const received: ActRequest[] = [];
  const router = new AnyRouter();
  const driver: AnyDriver = {
    surface: "browser",
    capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
    targets: () => [{ target: "browser:chrome:1", surface: "browser", title: "X Article Editor" }],
    snapshot: async () => ({
      text: '- textbox "Article" [ref=@e1]',
      treeDiff: false,
      refs: { "@e1": { role: "textbox", name: "Article" } },
      nodeCount: 1,
      truncated: false,
      hiddenCount: 0,
      state: { version: 1, entries: [] }
    }),
    act: async (_target: ParsedTarget, req: ActRequest): Promise<ActResult> => {
      received.push(req);
      return {
        kind: req.kind,
        sideEffectDelivered: "yes",
        message: "captured",
        data: {
          ...(req.text !== undefined ? { text: req.text } : {}),
          ...(req.html !== undefined ? { html: req.html } : {}),
          ...(req.append !== undefined ? { append: req.append } : {}),
          ...(req.selector !== undefined ? { selector: req.selector } : {})
        }
      };
    },
    wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
    screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 })
  };
  router.registerDriver(driver);
  return { router, received };
}

describe("CLI --html / --html-file / --text-file / --value-file / --append & Relay wiring", () => {
  it("reads local UTF-8 --html-file on the CLI client and forwards html + append across Relay", async () => {
    const { router, received } = makeCapturingBrowserRouter();
    const token = "rich-html-relay-token";
    const running: RunningRelayServer = await startRelayServer(router, {
      token,
      host: "127.0.0.1",
      port: 0,
      env: {}
    });
    cleanups.push(() => running.close());

    const ctx = makeContext();
    const htmlPath = join(ctx.dir, "segment.html");
    const richHtml = "<h2>核心发现</h2><p>这是一段包含 <strong>加粗</strong> 的长文段落。</p><ul><li>条目 1</li><li>条目 2</li></ul>";
    writeFileSync(htmlPath, richHtml, "utf8");

    const code = await ctx.run([
      "act",
      "remote:cortana/browser:chrome:1",
      "fill",
      "--selector",
      '[contenteditable="true"]',
      "--html-file",
      htmlPath,
      "--append",
      "--relay",
      `cortana=${running.url},token=${token}`,
      "--json"
    ]);

    expect(code).toBe(0);
    const parsed = parseJson<{ data?: { html?: string; append?: boolean; selector?: string } }>(ctx.stdout());
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.data).toMatchObject({
      selector: '[contenteditable="true"]',
      html: richHtml,
      append: true
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      kind: "fill",
      selector: '[contenteditable="true"]',
      html: richHtml,
      append: true
    });
    expect(received[0]?.text).toBeUndefined();
  });

  it("supports inline --html, stdin --html-file -, --text-file, and --value-file", async () => {
    const ctx = makeContext({
      readStdin: () => "<h2>From Stdin</h2><p>Body</p>"
    });

    // Inline --html without --text on mock driver
    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "fill",
        "--selector",
        '[contenteditable="true"]',
        "--html",
        "<p>Inline <b>HTML</b></p>",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    expect(parseJson<{ data?: { html?: string } }>(ctx.stdout()).data?.data).toMatchObject({
      html: "<p>Inline <b>HTML</b></p>"
    });

    // Stdin --html-file -
    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "fill",
        "--selector",
        '[contenteditable="true"]',
        "--html-file",
        "-",
        "--append",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    expect(parseJson<{ data?: { html?: string; append?: boolean } }>(ctx.stdout()).data?.data).toMatchObject({
      html: "<h2>From Stdin</h2><p>Body</p>",
      append: true
    });

    // --text-file and --value-file
    const textFile = join(ctx.dir, "plain.txt");
    writeFileSync(textFile, "Line 1\nLine 2", "utf8");
    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "fill",
        "--selector",
        '[contenteditable="true"]',
        "--text-file",
        textFile,
        "--append",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    expect(parseJson<{ data?: { text?: string; append?: boolean } }>(ctx.stdout()).data?.data).toMatchObject({
      text: "Line 1\nLine 2",
      append: true
    });

    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "fill",
        "--text",
        "Body",
        "--value-file",
        textFile,
        "--mock",
        "--json"
      ])
    ).toBe(0);
    expect(parseJson<{ data?: { matchText?: string; text?: string } }>(ctx.stdout()).data?.data).toMatchObject({
      matchText: "Body",
      text: "Line 1\nLine 2"
    });
  });

  it("rejects conflicting flags and missing files with clear error codes", async () => {
    const ctx = makeContext();

    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "fill",
        "--selector",
        '[contenteditable="true"]',
        "--html",
        "<p>A</p>",
        "--html-file",
        "a.html",
        "--mock",
        "--json"
      ])
    ).toBe(1);
    expect(parseJson(ctx.stdout()).error?.code).toBe("invalid_argument");

    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "fill",
        "--selector",
        '[contenteditable="true"]',
        "--html-file",
        join(ctx.dir, "does-not-exist.html"),
        "--mock",
        "--json"
      ])
    ).toBe(1);
    expect(parseJson(ctx.stdout()).error?.code).toBe("not_found");
  });

  it("validates html/append types on Relay /v1/act and /v1/batch", async () => {
    const token = "relay-validate-token";
    const running = await startRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      token,
      host: "127.0.0.1",
      port: 0,
      env: {}
    });
    cleanups.push(() => running.close());

    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${running.url}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`
        },
        body: JSON.stringify(body)
      });
      return (await res.json()) as { ok: boolean; error?: { code: string; message: string }; data?: unknown };
    };

    const badHtml = await post("/v1/act", {
      target: "browser:chrome:1",
      kind: "fill",
      selector: '[contenteditable="true"]',
      html: 12345
    });
    expect(badHtml.ok).toBe(false);
    expect(badHtml.error?.code).toBe("invalid_argument");

    const badAppend = await post("/v1/act", {
      target: "browser:chrome:1",
      kind: "fill",
      selector: '[contenteditable="true"]',
      text: "hello",
      append: "yes"
    });
    expect(badAppend.ok).toBe(false);
    expect(badAppend.error?.code).toBe("invalid_argument");

    const badBatchAppend = await post("/v1/batch", {
      target: "browser:chrome:1",
      steps: [
        {
          op: "act",
          request: {
            kind: "fill",
            selector: '[contenteditable="true"]',
            html: "<p>ok</p>",
            append: 1
          }
        }
      ]
    });
    expect(badBatchAppend.ok).toBe(false);
    expect(badBatchAppend.error?.code).toBe("invalid_argument");

    const goodBatch = await post("/v1/batch", {
      target: "browser:chrome:1",
      steps: [
        {
          op: "act",
          request: {
            kind: "fill",
            selector: '[contenteditable="true"]',
            html: "<h2>Part 1</h2><p>Hello</p>"
          }
        },
        {
          op: "act",
          request: {
            kind: "fill",
            selector: '[contenteditable="true"]',
            html: "<p>Part 2</p>",
            append: true
          }
        }
      ]
    });
    expect(goodBatch.ok).toBe(true);
  });
});
