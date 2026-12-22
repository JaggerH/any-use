import { describe, expect, it } from "vitest";
import { buildSnapshot, createMockRouter } from "../src/index.js";

function refFor(refs: Record<string, { name?: string }>, name: string): string {
  for (const [ref, info] of Object.entries(refs)) {
    if (info.name === name) return ref;
  }
  throw new Error(`no ref for ${name}`);
}

describe("fast path primitives", () => {
  it("keeps cached element rects on snapshot refs and entries", () => {
    const result = buildSnapshot([
      {
        role: "window",
        name: "Notes",
        children: [
          { role: "button", name: "Save", rect: { x: 10, y: 20, width: 80, height: 30 } }
        ]
      }
    ]);
    expect(result.refs["@e1"]?.rect).toEqual({ x: 10, y: 20, width: 80, height: 30 });
    expect(result.state.entries.find((entry) => entry.ref === "@e1")?.rect).toEqual({
      x: 10,
      y: 20,
      width: 80,
      height: 30
    });
  });

  it("prunes deep subtrees with maxDepth and reports hidden nodes", () => {
    const nodes = [
      {
        role: "window",
        name: "Root",
        children: [
          {
            role: "button",
            name: "A",
            children: [{ role: "button", name: "B", children: [{ role: "button", name: "C" }] }]
          }
        ]
      }
    ];
    const pruned = buildSnapshot(nodes, { maxDepth: 2 });
    expect(pruned.truncated).toBe(true);
    expect(pruned.hiddenCount).toBe(2);
    expect(pruned.text).toContain('button "A"');
    expect(pruned.text).not.toContain('button "C"');
    expect(pruned.refs["@e1"]?.name).toBe("A");
    expect(Object.keys(pruned.refs)).toHaveLength(1);
  });

  it("returns a post-action snapshot from mock act and keeps refs usable", async () => {
    const router = createMockRouter({ asyncDelayMs: 1 });
    const target = "desktop:app/Notes";
    const initial = await router.snapshot(target);
    expect(initial.ok).toBe(true);
    if (!initial.ok || !initial.snapshot) throw new Error("missing initial snapshot");
    const saveRef = refFor(initial.snapshot.refs, "Save");

    const acted = await router.act(target, { kind: "click", ref: saveRef });
    expect(acted.ok).toBe(true);
    if (!acted.ok) throw new Error("act failed");
    expect(acted.data?.snapshot?.text).toContain('button "Save"');
    expect(acted.data?.snapshot?.refs["@e1"]).toBeDefined();
    expect(typeof acted.data?.timingsMs?.total).toBe("number");
    expect(typeof acted.data?.timingsMs?.upstream).toBe("number");

    const nextSaveRef = refFor(acted.data?.snapshot?.refs ?? {}, "Save");
    const second = await router.act(target, { kind: "click", ref: nextSaveRef });
    expect(second.ok).toBe(true);
    await router.close();
  });
});
