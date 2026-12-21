import type { SnapshotRefInfo, SnapshotView } from "./envelope.js";
import { OmniError } from "./errors.js";

export interface A11yRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Surface-agnostic accessibility node consumed by the snapshot engine. */
export interface A11yNode {
  role: string;
  name?: string;
  value?: string | number | boolean;
  disabled?: boolean;
  focused?: boolean;
  interactive?: boolean;
  rect?: A11yRect;
  /** Optional stable identity used to keep refs/diffs stable across snapshots. */
  key?: string;
  children?: A11yNode[];
}

export interface SnapshotOptions {
  /** Only render interactive nodes (plus ancestor context). */
  interactive?: boolean;
  /** Case-insensitive, whitespace-tokenized filter; matching nodes keep their ancestors. */
  query?: string;
  /** Maximum number of node lines to render (truncation adds a placeholder line). */
  maxNodes?: number;
  /** Maximum rendered tree depth, with roots at level 1. */
  maxDepth?: number;
  /** Previous snapshot state used to compute an incremental treeDiff. */
  previous?: SnapshotState;
}

export interface SnapshotEntry {
  id: string;
  parentId: string | null;
  depth: number;
  /** Formatted node line without indentation. */
  text: string;
  role: string;
  name?: string;
  key?: string;
  ref?: string;
  disabled?: boolean;
}

/** Serializable snapshot state used as `previous` for the next treeDiff. */
export interface SnapshotState {
  version: 1;
  entries: SnapshotEntry[];
}

export interface SnapshotBuildResult extends SnapshotView {
  /** Internal state for computing the next treeDiff (stripped from envelopes). */
  state: SnapshotState;
  /** Total number of nodes hidden by maxNodes / maxDepth. */
  hiddenCount: number;
}

/** ARIA-ish roles treated as interactive when `interactive` is not explicitly set. */
export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch", "slider", "spinbutton", "combobox", "listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem", "input", "textarea", "select"
]);

interface AnnotatedNode {
  node: A11yNode;
  id: string;
  depth: number;
  interactive: boolean;
  ref?: string;
  children: AnnotatedNode[];
}

interface FilteredNode {
  rec: AnnotatedNode;
  children: FilteredNode[];
}

interface RenderableNode {
  rec: AnnotatedNode;
  depth: number;
  depthHidden: number;
}

function isInteractive(node: A11yNode): boolean {
  if (typeof node.interactive === "boolean") return node.interactive;
  return INTERACTIVE_ROLES.has(node.role.toLowerCase());
}

function formatNodeText(rec: AnnotatedNode): string {
  const node = rec.node;
  const parts: string[] = [`- ${node.role}`];
  if (node.name !== undefined && node.name !== "") parts.push(JSON.stringify(node.name));
  if (node.value !== undefined && node.value !== "") {
    parts.push(`value=${JSON.stringify(String(node.value))}`);
  }
  if (node.focused) parts.push("[focused]"); if (node.disabled) parts.push("[disabled]");
  if (rec.ref !== undefined) parts.push(`[ref=${rec.ref}]`);
  return parts.join(" ");
}

function validatePositiveInt(name: string, value: number | undefined, allowZero: boolean): void {
  if (value === undefined) return; if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < (allowZero ? 0 : 1)
  ) {
    throw new OmniError(
      "invalid_argument",
      `${name} must be an integer ${allowZero ? ">= 0" : ">= 1"}, got ${String(value)}`
    );
  }
}

function queryTokensOf(query: string | undefined): string[] {
  if (query === undefined) return [];
  return query.trim().toLowerCase().split(/\s+/).filter((token) => token.length > 0);
}

function nodeHaystack(rec: AnnotatedNode): string {
  const node = rec.node;
  return `${node.role} ${node.name ?? ""} ${node.value !== undefined ? String(node.value) : ""}`.toLowerCase();
}

/**
 * Build a deterministic accessibility-tree snapshot with `@eN` refs, filtering,
 * maxNodes/maxDepth truncation and optional incremental treeDiff.
 * All traversals are iterative so deeply nested adversarial trees cannot
 * overflow the call stack.
 */
export function buildSnapshot(nodes: A11yNode[], opts: SnapshotOptions = {}): SnapshotBuildResult {
  if (!Array.isArray(nodes)) throw new OmniError("invalid_argument", "buildSnapshot expects an array of A11yNode roots");
  validatePositiveInt("maxNodes", opts.maxNodes, false);
  validatePositiveInt("maxDepth", opts.maxDepth, false);
  if (opts.query !== undefined && typeof opts.query !== "string") throw new OmniError("invalid_argument", "query must be a string");

  const usedIds = new Set<string>(); const idSuffix = new Map<string, number>(); let refCounter = 0;

  function uniqueId(base: string): string {
    if (!usedIds.has(base)) { usedIds.add(base); return base; }
    let suffix = idSuffix.get(base) ?? 0;
    let id = `${base}#${suffix + 1}`;
    while (usedIds.has(id)) {
      suffix += 1;
      id = `${base}#${suffix + 1}`;
    }
    idSuffix.set(base, suffix + 1); usedIds.add(id); return id;
  }

  // Pre-order iterative annotation preserving recursive ref/id assignment order.
  const annotated: AnnotatedNode[] = [];
  interface Frame {
    siblings: A11yNode[];
    index: number;
    parentId: string | null;
    depth: number;
    out: AnnotatedNode[];
    ordinals: Map<string, number>;
  }
  const stack: Frame[] = [{ siblings: nodes, index: 0, parentId: null, depth: 1, out: annotated, ordinals: new Map() }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1] as Frame; if (frame.index >= frame.siblings.length) {
      stack.pop();
      continue;
    }
    const node = frame.siblings[frame.index] as A11yNode;
    frame.index += 1;
        if (!node || typeof node.role !== "string" || node.role.length === 0) {
      throw new OmniError("invalid_argument", "Every A11yNode must have a non-empty role string");
    }
    const roleKey = node.role.toLowerCase();
    const ordinal = frame.ordinals.get(roleKey) ?? 0;
    frame.ordinals.set(roleKey, ordinal + 1);
    const baseId =
      node.key !== undefined
        ? `key:${node.key}`
        : `${frame.parentId ?? "root"}/${roleKey}[${ordinal}]`;
    const id = uniqueId(baseId); const interactive = isInteractive(node); let ref: string | undefined; if (interactive) {
      refCounter += 1;
      ref = `@e${refCounter}`;
    }
    const rec: AnnotatedNode = { node, id, depth: frame.depth, interactive, children: [] };
    if (ref !== undefined) rec.ref = ref;
    frame.out.push(rec);
    if (Array.isArray(node.children) && node.children.length > 0) {
      stack.push({
        siblings: node.children, index: 0, parentId: id, depth: frame.depth + 1, out: rec.children, ordinals: new Map()
      });
    }
  }

  const tokens = queryTokensOf(opts.query); const interactiveOnly = opts.interactive === true;

  // Pre-order list with inherited "force subtree" and self-match flags.
  interface WalkItem {
    rec: AnnotatedNode;
    includeSubtree: boolean;
    selfMatch: boolean;
  }
  const walk: WalkItem[] = [];
  const includeMap = new Map<AnnotatedNode, boolean>();
  const selfMatchMap = new Map<AnnotatedNode, boolean>();
  const walkStack: Array<{ rec: AnnotatedNode; include: boolean }> = [];
  for (let i = annotated.length - 1; i >= 0; i -= 1) walkStack.push({ rec: annotated[i] as AnnotatedNode, include: false });
  while (walkStack.length > 0) {
    const { rec, include } = walkStack.pop() as { rec: AnnotatedNode; include: boolean };
    const selfMatch = tokens.length === 0 ? true : tokens.every((token) => nodeHaystack(rec).includes(token));
    walk.push({ rec, includeSubtree: include, selfMatch });
    includeMap.set(rec, include);
    selfMatchMap.set(rec, selfMatch);
    const childInclude = include || (tokens.length > 0 && selfMatch);
    for (let i = rec.children.length - 1; i >= 0; i -= 1) walkStack.push({ rec: rec.children[i] as AnnotatedNode, include: childInclude });
  }

  const keptMap = new Map<AnnotatedNode, FilteredNode>(); for (let i = walk.length - 1; i >= 0; i -= 1) {
    const item = walk[i] as WalkItem;
    const rec = item.rec;
    const keptChildren: FilteredNode[] = [];
    for (const child of rec.children) { const kept = keptMap.get(child); if (kept !== undefined) keptChildren.push(kept); }
    const queryOk =
      tokens.length === 0 || item.includeSubtree || item.selfMatch || keptChildren.length > 0;
    if (!queryOk) continue;
    if (interactiveOnly && !rec.interactive && keptChildren.length === 0) continue;
    keptMap.set(rec, { rec, children: keptChildren });
  }
  const filtered: FilteredNode[] = [];
  for (const rec of annotated) { const kept = keptMap.get(rec); if (kept !== undefined) filtered.push(kept); }

  // Bottom-up subtree counts for depth truncation placeholders.
  const filteredWalk: FilteredNode[] = []; const fStack: FilteredNode[] = [];
  for (let i = filtered.length - 1; i >= 0; i -= 1) fStack.push(filtered[i] as FilteredNode);
    while (fStack.length > 0) {
    const item = fStack.pop() as FilteredNode;
    filteredWalk.push(item);
    for (let i = item.children.length - 1; i >= 0; i -= 1) fStack.push(item.children[i] as FilteredNode);
  }
  const subtreeCount = new Map<FilteredNode, number>();
    for (let i = filteredWalk.length - 1; i >= 0; i -= 1) {
    const item = filteredWalk[i] as FilteredNode;
    let count = 1;
    for (const child of item.children) count += subtreeCount.get(child) ?? 1;
    subtreeCount.set(item, count);
  }

  const maxDepth = opts.maxDepth; const flat: RenderableNode[] = []; const flattenStack: Array<{ item: FilteredNode; depth: number }> = [];
  for (let i = filtered.length - 1; i >= 0; i -= 1) flattenStack.push({ item: filtered[i] as FilteredNode, depth: 1 });
  while (flattenStack.length > 0) {
    const { item, depth } = flattenStack.pop() as { item: FilteredNode; depth: number };
    if (maxDepth !== undefined && depth > maxDepth) continue;
    const childrenCount = (subtreeCount.get(item) ?? 1) - 1;
    const depthHidden =
      maxDepth !== undefined && depth === maxDepth && item.children.length > 0
        ? childrenCount
        : 0;
    flat.push({ rec: item.rec, depth, depthHidden });
        if (depthHidden === 0 && item.children.length > 0) {
      for (let i = item.children.length - 1; i >= 0; i -= 1) flattenStack.push({ item: item.children[i] as FilteredNode, depth: depth + 1 });
    }
  }

  const lines: string[] = [];
  const entries: SnapshotEntry[] = [];
  const refs: Record<string, SnapshotRefInfo> = {};
  const ancestorStack: Array<{ depth: number; id: string }> = [];
  let hiddenByLimit = 0;
  let hiddenByDepth = 0;
  let truncated = false;
  let emitted = 0;

  for (let i = 0; i < flat.length; i += 1) {
    const item = flat[i] as RenderableNode;
    const indent = "  ".repeat(item.depth - 1);
    if (opts.maxNodes !== undefined && emitted >= opts.maxNodes) {
      let remaining = 0;
      for (let j = i; j < flat.length; j += 1) { const rest = flat[j] as RenderableNode; remaining += 1 + rest.depthHidden; }
      hiddenByLimit = remaining; truncated = true;
      lines.push(`${indent}... ${remaining} more not shown (snapshot limit)`);
      break;
    }

    const rec = item.rec; const node = rec.node; const text = formatNodeText(rec); lines.push(indent + text); emitted += 1;

    while (
      ancestorStack.length > 0 &&
      (ancestorStack[ancestorStack.length - 1] as { depth: number }).depth >= item.depth
    ) { ancestorStack.pop(); }
    const parentId =
      ancestorStack.length > 0 ? (ancestorStack[ancestorStack.length - 1] as { id: string }).id : null;
    ancestorStack.push({ depth: item.depth, id: rec.id });

    const entry: SnapshotEntry = {
      id: rec.id, parentId, depth: item.depth, text, role: node.role
    }; if (node.name !== undefined && node.name !== "") entry.name = node.name; if (node.key !== undefined) entry.key = node.key; if (node.disabled === true) entry.disabled = true; if (rec.ref !== undefined) entry.ref = rec.ref; entries.push(entry);

        if (rec.ref !== undefined) {
      const info: SnapshotRefInfo = { role: node.role };
      if (node.name !== undefined && node.name !== "") info.name = node.name;
      if (node.key !== undefined) info.key = node.key;
      refs[rec.ref] = info;
    }

    if (item.depthHidden > 0) {
      hiddenByDepth += item.depthHidden; truncated = true;
      lines.push(`${"  ".repeat(item.depth)}... ${item.depthHidden} more not shown (snapshot limit)`);
    }
  }

  const fullText = lines.join("\n");
  const state: SnapshotState = { version: 1, entries };
  let text = fullText;
  let treeDiff = false;
    if (opts.previous !== undefined) {
    const diff = computeTreeDiff(opts.previous, entries, fullText);
    text = diff.text;
    treeDiff = diff.treeDiff;
  }

  return {
    text, treeDiff, refs, nodeCount: entries.length, truncated, state, hiddenCount: hiddenByLimit + hiddenByDepth
  };
}

function indentFor(depth: number): string { return "  ".repeat(Math.max(0, depth - 1)); }

/**
 * Incremental diff: emits `~` changed lines and `-` removed lines when no nodes
 * were added and no nodes were moved/reparented; otherwise falls back to the full tree.
 */
function computeTreeDiff(
  previous: SnapshotState, entries: SnapshotEntry[],
  fullText: string): { text: string; treeDiff: boolean } {
  const prevIndex = new Map<string, number>();
  const prevById = new Map<string, SnapshotEntry>();
    for (let i = 0; i < previous.entries.length; i += 1) {
    const entry = previous.entries[i] as SnapshotEntry;
    prevIndex.set(entry.id, i);
    prevById.set(entry.id, entry);
  }
  for (const entry of entries) if (!prevById.has(entry.id)) return { text: fullText, treeDiff: false };
    for (const entry of entries) {
    if ((prevById.get(entry.id) as SnapshotEntry).parentId !== entry.parentId) return { text: fullText, treeDiff: false };
  }
  let lastPrevIndex = -1;
    for (const entry of entries) {
    const index = prevIndex.get(entry.id) as number;
    if (index <= lastPrevIndex) return { text: fullText, treeDiff: false };
    lastPrevIndex = index;
  }
  const curById = new Map<string, SnapshotEntry>();
  for (const entry of entries) curById.set(entry.id, entry);
  const deltaLines: string[] = [];
  for (const prev of previous.entries) {
    const cur = curById.get(prev.id); if (cur === undefined) {
      deltaLines.push(`- ${indentFor(prev.depth)}${prev.text}`);
    } else if (cur.text !== prev.text || cur.depth !== prev.depth) {
      deltaLines.push(`~ ${indentFor(cur.depth)}${cur.text}`);
    }
  }
  if (deltaLines.length === 0) return { text: "No change in accessibility tree", treeDiff: true };
  return { text: deltaLines.join("\n"), treeDiff: true };
}
