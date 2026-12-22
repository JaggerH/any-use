import { afterEach, describe, expect, it } from "vitest";
import {
  OmniRouter,
  buildSnapshot,
  createMockRouter,
  type OmniDriver,
  type OmniEnvelope,
  type SnapshotView
} from "@omni-use/core";
import {
  RemoteRelayClient,
  startRelayServer,
  type RunningRelayServer
} from "@omni-use/relay";

const TOKEN = "relay-fast-token";
const EMPTY_ENV: NodeJS.ProcessEnv = { OMNI_USE_RELAY_TOKEN: "" };
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
});

function refFor(snapshot: SnapshotView | undefined, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  for (const [ref, info] of Object.entries(snapshot.refs)) {
    if (info.name === name) return ref;
  }
  throw new Error(`no ref for ${name}`);
}

describe("relay fast path pass-through", () => {
  it("relays maxDepth snapshots and act snapshot/timings untouched", async () => {
    const running = await startRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      hostName: "cortana-fast",
      env: EMPTY_ENV
    });
    closers.push(() => running.close());
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });

    const pruned = await client.snapshot("cortana", "browser:chrome:1", { maxDepth: 1, fullTree: true });
    expect(pruned.ok).toBe(true);
    if (pruned.ok) {
      expect(pruned.data?.truncated).toBe(true);
      expect(pruned.snapshot?.truncated).toBe(true);
    }

    const initial = await client.snapshot("cortana", "desktop:app/Notes", { fullTree: true });
    if (!initial.ok) throw new Error("expected snapshot ok");
    const saveRef = refFor(initial.snapshot, "Save");
    const acted = await client.act("cortana", "desktop:app/Notes", { kind: "click", ref: saveRef });
    expect(acted.ok).toBe(true);
    if (acted.ok) {
      const data = acted.data as {
        snapshot?: SnapshotView;
        timingsMs?: { total: number; upstream?: number };
      };
      expect(data.snapshot?.text).toContain('button "Save"');
      expect(typeof data.timingsMs?.total).toBe("number");
      expect(typeof data.timingsMs?.upstream).toBe("number");
    }
  });

  it("keeps one router and driver instance hot across relay requests", async () => {
    let snapshotCalls = 0;
    const driver: OmniDriver = {
      surface: "desktop",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [],
      snapshot: async () => {
        snapshotCalls += 1;
        return buildSnapshot([{ role: "button", name: "X" }]);
      },
      act: async () => ({ kind: "click", sideEffectDelivered: "yes" }),
      wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
      screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 })
    };
    const router = new OmniRouter();
    router.registerDriver(driver);
    const started: RunningRelayServer = await startRelayServer(router, {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      env: EMPTY_ENV
    });
    closers.push(() => started.close());
    const client = new RemoteRelayClient({ baseUrl: started.url, token: TOKEN });
    const first: OmniEnvelope<unknown> = await client.snapshot("cortana", "desktop:app/X");
    expect(first.ok).toBe(true);
    const second = await client.snapshot("cortana", "desktop:app/X");
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect((second.data as { meta?: { cacheHit?: boolean } })?.meta?.cacheHit).toBe(true);
    }
    expect(snapshotCalls).toBe(1);
    const third = await client.snapshot("cortana", "desktop:app/X", { fullTree: true });
    expect(third.ok).toBe(true);
    expect(snapshotCalls).toBe(2);
    expect(router.getDriver("desktop")).toBe(driver);
  });
});
