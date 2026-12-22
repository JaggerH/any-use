import { describe, expect, it } from "vitest";
import {
  OmniError,
  parseTarget,
  type A11yNode,
  type ActRequest,
  type ActResult,
  type DesktopTarget,
  type DriverCapabilities,
  type DriverTargetInfo,
  type ScreenshotRequest,
  type ScreenshotResult
} from "@omni-use/core";
import {
  DesktopA11yDriver,
  type DesktopActContext,
  type DesktopBackend,
  type DesktopBackendKind,
  type DesktopPermissions,
  type DesktopPlatform,
  type DesktopSnapshotOptions
} from "../src/index.js";

interface FakeBackend extends DesktopBackend {
  snapshotCalls: number;
  actCalls: number;
  contexts: Array<DesktopActContext | undefined>;
  onAct?: (target: DesktopTarget, req: ActRequest, context?: DesktopActContext) => ActResult | Promise<ActResult>;
  onSnapshot?: (call: number) => A11yNode[];
  emitTargetChange: (target?: string) => void;
}

function fakeBackend(tree: () => A11yNode[]): FakeBackend {
  const caps: DriverCapabilities = {
    snapshot: true,
    act: true,
    wait: true,
    screenshot: true,
    targets: true
  };
  const listeners = new Set<(target?: string) => void>();
  const backend: FakeBackend = {
    kind: "agent-desktop" as DesktopBackendKind,
    platform: "linux" as DesktopPlatform,
    snapshotCalls: 0,
    actCalls: 0,
    contexts: [],
    onTargetChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emitTargetChange: (target?: string) => {
      for (const listener of listeners) listener(target);
    },
    capabilities: () => caps,
    permissions: async (): Promise<DesktopPermissions> => ({ accessibility: true, screenRecording: true }),
    targets: async (): Promise<DriverTargetInfo[]> => [],
    snapshot: async (_target: DesktopTarget, _opts?: DesktopSnapshotOptions) => {
      backend.snapshotCalls += 1;
      return backend.onSnapshot ? backend.onSnapshot(backend.snapshotCalls) : tree();
    },
    act: async (target, req, context) => {
      backend.actCalls += 1;
      backend.contexts.push(context);
      if (backend.onAct) return backend.onAct(target, req, context);
      return { kind: req.kind, sideEffectDelivered: "yes", message: "clicked" };
    },
    screenshot: async (_target: DesktopTarget, req?: ScreenshotRequest): Promise<ScreenshotResult> => ({
      data: "",
      mimeType: "image/png",
      format: req?.format ?? "png",
      width: 1,
      height: 1
    })
  };
  return backend;
}

function desktopNodes(): A11yNode[] {
  return [
    {
      role: "window",
      name: "Notes",
      children: [
        {
          role: "button",
          name: "Save",
          key: "cli-index-12",
          rect: { x: 10, y: 20, width: 80, height: 30 }
        },
        { role: "textbox", name: "Body", key: "cli-index-13" }
      ]
    }
  ];
}

function refByName(refs: Record<string, { name?: string }>, name: string): string {
  for (const [ref, info] of Object.entries(refs)) {
    if (info.name === name) return ref;
  }
  throw new Error(`missing ref for ${name}`);
}

describe("DesktopA11yDriver optimistic handle pinning", () => {
  it("executes consecutive acts straight from pinned handles with zero extra snapshot/list-window calls", async () => {
    const backend = fakeBackend(desktopNodes);
    const driver = new DesktopA11yDriver({ backend });
    const target = parseTarget("desktop:app/Notes");
    try {
      const snap = await driver.snapshot(target);
      expect(backend.snapshotCalls).toBe(1);
      const saveRef = refByName(snap.refs, "Save");
      expect(driver.handleCountFor(target)).toBe(2);

      for (let i = 0; i < 5; i += 1) {
        const acted = await driver.act(target, { kind: "click", ref: saveRef });
        expect(acted.sideEffectDelivered).toBe("yes");
      }
      expect(backend.snapshotCalls).toBe(1);
      expect(backend.actCalls).toBe(5);
      expect(backend.contexts.every((ctx) => ctx?.key === "cli-index-12")).toBe(true);
      expect(backend.contexts.every((ctx) => ctx?.index === 12)).toBe(true);
      expect(backend.contexts.every((ctx) => ctx?.node?.rect?.width === 80)).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it("rescans once and retries stale_ref when sideEffectDelivered=no and role+name is unique", async () => {
    let snapshotVersion = 0;
    const backend = fakeBackend(desktopNodes);
    backend.onSnapshot = () => {
      snapshotVersion += 1;
      return snapshotVersion === 1
        ? desktopNodes()
        : [
            {
              role: "window",
              name: "Notes",
              children: [
                { role: "button", name: "Other", key: "cli-index-30" },
                { role: "button", name: "Save", key: "cli-index-31" },
                { role: "textbox", name: "Body", key: "cli-index-32" }
              ]
            }
          ];
    };
    const seenKeys: Array<string | undefined> = [];
    backend.onAct = (_target, req, context) => {
      seenKeys.push(context?.key);
      if (context?.key === "cli-index-12") {
        throw new OmniError("stale_ref", "stale ref", { sideEffectDelivered: "no" });
      }
      return { kind: req.kind, sideEffectDelivered: "yes", message: "clicked" };
    };
    const driver = new DesktopA11yDriver({ backend });
    const target = parseTarget("desktop:app/Notes");
    try {
      const snap = await driver.snapshot(target);
      const saveRef = refByName(snap.refs, "Save");
      const result = await driver.act(target, { kind: "click", ref: saveRef });
      expect(result.sideEffectDelivered).toBe("yes");
      expect(result.recovery?.staleRef).toMatchObject({ rescanned: true, retried: true });
      expect(seenKeys).toEqual(["cli-index-12", "cli-index-31"]);
      expect(backend.snapshotCalls).toBe(2);
      expect(backend.actCalls).toBe(2);
    } finally {
      await driver.close();
    }
  });

  it("never replays after stale_ref with sideEffectDelivered=maybe or duplicate controls", async () => {
    for (const scenario of ["maybe", "duplicate"] as const) {
      const backend = fakeBackend(() =>
        scenario === "duplicate"
          ? [
              {
                role: "window",
                name: "Notes",
                children: [
                  { role: "button", name: "Delete", key: "cli-index-1" },
                  { role: "button", name: "Delete", key: "cli-index-2" }
                ]
              }
            ]
          : desktopNodes()
      );
      backend.onAct = () => {
        throw new OmniError("stale_ref", "stale ref", {
          sideEffectDelivered: scenario === "maybe" ? "maybe" : "no"
        });
      };
      const driver = new DesktopA11yDriver({ backend });
      const target = parseTarget("desktop:app/Notes");
      try {
        const snap = await driver.snapshot(target);
        const ref =
          scenario === "duplicate" ? "@e1" : refByName(snap.refs, "Save");
        await expect(driver.act(target, { kind: "click", ref })).rejects.toMatchObject({
          code: "stale_ref",
          sideEffectDelivered: scenario === "maybe" ? "maybe" : "no"
        });
        expect(backend.actCalls).toBe(1);
        expect(backend.snapshotCalls).toBe(1);
      } finally {
        await driver.close();
      }
    }
  });

  it("forwards backend target-change events to router cache invalidation listeners", async () => {
    const backend = fakeBackend(desktopNodes);
    const driver = new DesktopA11yDriver({ backend });
    const target = parseTarget("desktop:app/Notes");
    const seen: Array<string | undefined> = [];
    const off = driver.onTargetChange((changed) => seen.push(changed));
    try {
      await driver.snapshot(target);
      backend.emitTargetChange("desktop:app/Notes");
      expect(seen).toEqual(["desktop:app/Notes"]);
    } finally {
      off();
      await driver.close();
    }
  });

  it("bounds the pinned handle table to 256 refs per target", async () => {
    const nodes: A11yNode[] = [
      {
        role: "window",
        name: "Many",
        children: Array.from({ length: 300 }, (_, index) => ({
          role: "button",
          name: `Button ${index}`,
          key: `cli-index-${index + 1}`
        }))
      }
    ];
    const backend = fakeBackend(() => nodes);
    const driver = new DesktopA11yDriver({ backend });
    const target = parseTarget("desktop:app/Many");
    try {
      await driver.snapshot(target);
      expect(driver.handleCountFor(target)).toBeLessThanOrEqual(256);
      expect(driver.handleTableStats()).toMatchObject({ maxPerTarget: 256 });
    } finally {
      await driver.close();
    }
  });
});
