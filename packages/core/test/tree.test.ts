import { describe, expect, it } from "vitest";
import { OmniError, buildSnapshot, type A11yNode } from "@omni-use/core";

function sampleTree(): A11yNode[] {
  return [
    {
      role: "WebArea",
      name: "Shop",
      children: [
        { role: "heading", name: "Welcome" },
        { role: "textbox", name: "Email", value: "user@example.com" },
        { role: "button", name: "Sign in" },
        {
          role: "dialog",
          name: "Cookie banner",
          children: [{ role: "button", name: "Accept" }]
        },
        { role: "checkbox", name: "Remember me", disabled: true }
      ]
    }
  ];
}

describe("buildSnapshot", () => {
  it("renders the full tree with deterministic @eN refs in pre-order", () => {
    const result = buildSnapshot(sampleTree());
    expect(result.treeDiff).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe([
      '- WebArea "Shop"',
      '  - heading "Welcome"',
      '  - textbox "Email" value="user@example.com" [ref=@e1]',
      '  - button "Sign in" [ref=@e2]',
      '  - dialog "Cookie banner"',
      '    - button "Accept" [ref=@e3]',
      '  - checkbox "Remember me" [disabled] [ref=@e4]'
    ].join("\n"));
    expect(Object.keys(result.refs)).toEqual(["@e1", "@e2", "@e3", "@e4"]);
    expect(result.refs["@e1"]).toEqual({ role: "textbox", name: "Email" });
    expect(result.refs["@e4"]).toEqual({ role: "checkbox", name: "Remember me" });
    expect(result.nodeCount).toBe(7);
    expect(result.state.version).toBe(1);
    expect(result.state.entries).toHaveLength(7);
  });

  it("is deterministic and stable across repeated calls", () => {
    const a = buildSnapshot(sampleTree());
    const b = buildSnapshot(sampleTree());
    expect(b.text).toBe(a.text);
    expect(b.refs).toEqual(a.refs);
    expect(b.state).toEqual(a.state);
  });

  it("filters to interactive elements while keeping ancestor context and ref stability", () => {
    const full = buildSnapshot(sampleTree());
    const interactive = buildSnapshot(sampleTree(), { interactive: true });
    expect(interactive.text).not.toContain('heading "Welcome"');
    expect(interactive.text).toContain('- WebArea "Shop"');
    expect(interactive.text).toContain('- dialog "Cookie banner"');
    expect(interactive.text).toContain('textbox "Email"');
    expect(interactive.text).toContain('button "Accept"');
    expect(interactive.refs).toEqual(full.refs);
    expect(interactive.nodeCount).toBe(6);
  });

  it("supports case-insensitive query filtering that keeps ancestors", () => {
    const result = buildSnapshot(sampleTree(), { query: "email" });
    expect(result.text).toBe([
      '- WebArea "Shop"',
      '  - textbox "Email" value="user@example.com" [ref=@e1]'
    ].join("\n"));
    expect(Object.keys(result.refs)).toEqual(["@e1"]);

    const multi = buildSnapshot(sampleTree(), { query: "SIGN in" });
    expect(multi.text).toContain('button "Sign in"');
    expect(multi.text).not.toContain('textbox "Email"');
    expect(multi.text).toContain('- WebArea "Shop"');

    const mismatched = buildSnapshot(sampleTree(), { query: "sign email" });
    expect(mismatched.text).toBe("");
    expect(mismatched.nodeCount).toBe(0);
  });

  it("composes interactive and query filters without leaking unmatched siblings", () => {
    const combined = buildSnapshot(sampleTree(), { interactive: true, query: "sign in" });
    expect(combined.text).toContain('- WebArea "Shop"');
    expect(combined.text).toContain('button "Sign in"');
    expect(combined.text).not.toContain('button "Accept"');
    expect(combined.text).not.toContain('textbox "Email"');
    expect(combined.text).not.toContain("dialog");
  });

  it("keeps the subtree of a matching container and combines with interactive", () => {
    const dialog = buildSnapshot(sampleTree(), { query: "cookie" });
    expect(dialog.text).toContain('dialog "Cookie banner"');
    expect(dialog.text).toContain('button "Accept"');

    const combined = buildSnapshot(sampleTree(), { query: "cookie", interactive: true });
    expect(combined.text).toContain('dialog "Cookie banner"');
    expect(combined.text).toContain('button "Accept"');
  });

  it("respects explicit interactive overrides and node keys", () => {
    const nodes: A11yNode[] = [
      {
        role: "panel",
        name: "Root",
        children: [
          { role: "custom-widget", name: "Magic", interactive: true, key: "magic" },
          { role: "button", name: "Ignored", interactive: false }
        ]
      }
    ];
    const result = buildSnapshot(nodes);
    expect(result.text).toContain('custom-widget "Magic" [ref=@e1]');
    expect(result.text).not.toContain("[ref=@e2]");
    expect(result.text).toContain('button "Ignored"');
    expect(result.refs["@e1"]).toEqual({ role: "custom-widget", name: "Magic", key: "magic" });
  });

  it("truncates with maxNodes and inserts a snapshot-limit placeholder", () => {
    const result = buildSnapshot(sampleTree(), { interactive: true, maxNodes: 2 });
    expect(result.truncated).toBe(true);
    expect(result.nodeCount).toBe(2);
    expect(result.hiddenCount).toBe(4);
    expect(result.text).toMatch(/\.\.\. 4 more not shown \(snapshot limit\)$/);
    expect(result.text.split("\n")).toHaveLength(3);
    expect(result.text).toContain('- WebArea "Shop"');
    expect(result.text).toContain('textbox "Email"');
    expect(result.text).not.toContain('button "Sign in"');
  });

  it("truncates with maxDepth and counts hidden descendants", () => {
    const result = buildSnapshot(sampleTree(), { maxDepth: 2 });
    expect(result.truncated).toBe(true);
    // Depth 3 holds Accept (1 node); depth 2 nodes are all shown.
    expect(result.hiddenCount).toBe(1);
    expect(result.text).toContain('  - dialog "Cookie banner"');
    expect(result.text).not.toContain('button "Accept"');
    expect(result.text).toContain("    ... 1 more not shown (snapshot limit)");

    const shallow = buildSnapshot(sampleTree(), { maxDepth: 1 });
    expect(shallow.text).toBe('- WebArea "Shop"\n  ... 6 more not shown (snapshot limit)');
    expect(shallow.hiddenCount).toBe(6);
  });

  it("rejects invalid limits", () => {
    for (const opts of [{ maxNodes: 0 }, { maxNodes: -1 }, { maxNodes: 1.5 }, { maxDepth: 0 }]) {
      try {
        buildSnapshot(sampleTree(), opts);
        expect.unreachable("expected invalid_argument");
      } catch (error) {
        expect(error).toBeInstanceOf(OmniError);
        expect((error as OmniError).code).toBe("invalid_argument");
      }
    }
  });

  it("reports no change as a treeDiff delta", () => {
    const first = buildSnapshot(sampleTree());
    const second = buildSnapshot(sampleTree(), { previous: first.state });
    expect(second.treeDiff).toBe(true);
    expect(second.text).toBe("No change in accessibility tree");
    expect(second.nodeCount).toBe(first.nodeCount);
    expect(second.state).toEqual(first.state);
  });

  it("emits only ~ changed lines when values/flags change", () => {
    const first = buildSnapshot(sampleTree());
    const changed = sampleTree();
    const textbox = changed[0]?.children?.[1];
    if (textbox) textbox.value = "new@example.com";
    const checkbox = changed[0]?.children?.[4];
    if (checkbox) checkbox.disabled = false;

    const second = buildSnapshot(changed, { previous: first.state });
    expect(second.treeDiff).toBe(true);
    const lines = second.text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('~   - textbox "Email" value="new@example.com" [ref=@e1]');
    expect(lines[1]).toBe('~   - checkbox "Remember me" [ref=@e4]');
  });

  it("emits - removed ranges when nodes disappear but nothing is added or moved", () => {
    const first = buildSnapshot(sampleTree());
    const removed = sampleTree();
    const dialog = removed[0]?.children?.[3];
    if (dialog) dialog.children = [];
    // Also drop the dialog itself to keep identities of later siblings stable.
    if (removed[0]?.children) removed[0].children.splice(3, 1);

    const second = buildSnapshot(removed, { previous: first.state });
    expect(second.treeDiff).toBe(true);
    const lines = second.text.split("\n");
    expect(lines.some((line) => line.startsWith("- ") && line.includes('dialog "Cookie banner"'))).toBe(true);
    expect(lines.some((line) => line.startsWith("- ") && line.includes('button "Accept"'))).toBe(true);
    expect(lines.some((line) => line.startsWith("~ "))).toBe(true);
  });

  it("falls back to the full tree when nodes are added", () => {
    const first = buildSnapshot(sampleTree());
    const added = sampleTree();
    added[0]?.children?.push({ role: "link", name: "Help" });
    const second = buildSnapshot(added, { previous: first.state });
    expect(second.treeDiff).toBe(false);
    expect(second.text).toContain('- WebArea "Shop"');
    expect(second.text).toContain('link "Help"');
    expect(second.text.startsWith("~ ")).toBe(false);
  });

  it("falls back to the full tree when nodes are reordered or reparented", () => {
    const keyed = (): A11yNode[] => [
      {
        role: "WebArea",
        name: "App",
        children: [
          { role: "button", name: "A", key: "a" },
          { role: "button", name: "B", key: "b" }
        ]
      }
    ];
    const first = buildSnapshot(keyed());
    const reordered = keyed();
    const children = reordered[0]?.children;
    if (children) [children[0], children[1]] = [children[1] as A11yNode, children[0] as A11yNode];
    const second = buildSnapshot(reordered, { previous: first.state });
    expect(second.treeDiff).toBe(false);
    expect(second.text).toContain('- WebArea "App"');
    expect(second.text.indexOf('button "B"')).toBeLessThan(second.text.indexOf('button "A"'));

    const reparented: A11yNode[] = [
      {
        role: "WebArea",
        name: "App",
        children: [
          { role: "group", name: "Box", children: [{ role: "button", name: "A", key: "a" }] },
          { role: "button", name: "B", key: "b" }
        ]
      }
    ];
    const third = buildSnapshot(reparented, { previous: first.state });
    expect(third.treeDiff).toBe(false);
    expect(third.text).toContain('- WebArea "App"');
  });

  it("detects keyed attribute changes as ~ lines even when names differ", () => {
    const first = buildSnapshot([{ role: "button", name: "Old", key: "btn" }]);
    const second = buildSnapshot([{ role: "button", name: "New", key: "btn" }], { previous: first.state });
    expect(second.treeDiff).toBe(true);
    expect(second.text).toBe('~ - button "New" [ref=@e1]');
  });

  it("handles an empty tree", () => {
    const empty = buildSnapshot([]);
    expect(empty.text).toBe("");
    expect(empty.refs).toEqual({});
    expect(empty.nodeCount).toBe(0);
    const again = buildSnapshot([], { previous: empty.state });
    expect(again.treeDiff).toBe(true);
    expect(again.text).toBe("No change in accessibility tree");
  });

  it("assigns refs to clickable ARIA grid rows and non-empty gridcells without flooding header or empty layout cells", () => {
    const gmailGrid: A11yNode[] = [
      {
        role: "RootWebArea",
        name: "Search results - Gmail",
        children: [
          {
            role: "tree",
            children: [{ role: "treeitem", name: "Inbox", key: "tree_1" }]
          },
          {
            role: "grid",
            children: [
              {
                role: "row",
                key: "hdr_row",
                children: [
                  { role: "columnheader", name: "Sender", key: "hdr_1" },
                  { role: "columnheader", name: "Subject", key: "hdr_2" }
                ]
              },
              {
                role: "row",
                key: "empty_spacer_row",
                children: [{ role: "gridcell", key: "empty_cell" }]
              },
              {
                role: "row",
                key: "mail_row_1",
                name: "Anthropic Security - Bug Bounty Update",
                focusable: true,
                children: [
                  { role: "gridcell", key: "spacer_cell_1" },
                  {
                    role: "gridcell",
                    key: "cb_cell",
                    children: [{ role: "checkbox", name: "Select", key: "cb_1" }]
                  },
                  { role: "gridcell", name: "Anthropic Security", key: "sender_cell_1" },
                  {
                    role: "gridcell",
                    key: "subject_cell_1",
                    children: [{ role: "StaticText", name: "Re: Scope Expansion", key: "txt_1" }]
                  }
                ]
              },
              {
                role: "row",
                key: "mail_row_2",
                children: [
                  {
                    role: "gridcell",
                    key: "sender_cell_2",
                    children: [{ role: "StaticText", name: "HackerOne", key: "txt_2" }]
                  },
                  {
                    role: "gridcell",
                    key: "subject_cell_2",
                    children: [{ role: "StaticText", name: "Report Triaged", key: "txt_3" }]
                  }
                ]
              }
            ]
          }
        ]
      }
    ];

    const full = buildSnapshot(gmailGrid);
    const interactive = buildSnapshot(gmailGrid, { interactive: true });
    expect(interactive.refs).toEqual(full.refs);

    const refKeys = new Set(Object.values(interactive.refs).map((info) => info.key));
    expect(refKeys.has("tree_1")).toBe(true);
    expect(refKeys.has("mail_row_1")).toBe(true);
    expect(refKeys.has("cb_1")).toBe(true);
    expect(refKeys.has("sender_cell_1")).toBe(true);
    expect(refKeys.has("subject_cell_1")).toBe(true);
    expect(refKeys.has("mail_row_2")).toBe(true);
    expect(refKeys.has("sender_cell_2")).toBe(true);
    expect(refKeys.has("subject_cell_2")).toBe(true);

    // Header rows and empty layout spacer cells/rows must NOT receive refs.
    expect(refKeys.has("hdr_row")).toBe(false);
    expect(refKeys.has("empty_spacer_row")).toBe(false);
    expect(refKeys.has("empty_cell")).toBe(false);
    expect(refKeys.has("spacer_cell_1")).toBe(false);
    expect(refKeys.has("cb_cell")).toBe(false);

    // Unnamed rows/gridcells derive readable names from descendant StaticText.
    const row2 = Object.values(interactive.refs).find((info) => info.key === "mail_row_2");
    expect(row2?.name).toContain("HackerOne");
    expect(row2?.name).toContain("Report Triaged");
    const subj1 = Object.values(interactive.refs).find((info) => info.key === "subject_cell_1");
    expect(subj1?.name).toBe("Re: Scope Expansion");

    // Query filtering finds unnamed rows/gridcells by derived text.
    const queried = buildSnapshot(gmailGrid, { interactive: true, query: "Report Triaged" });
    expect(queried.text).toContain("Report Triaged");
    expect(Object.values(queried.refs).some((info) => info.key === "subject_cell_2")).toBe(true);
  });
});
