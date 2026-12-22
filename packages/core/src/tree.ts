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
  /** Prefer a compact upstream tree (collapse single-child unnamed containers) when supported. */
  compact?: boolean;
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
  rect?: A11yRect;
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
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "treeitem",
  "input",
  "textarea",
  "select"
]);

interface AnnotatedNode {
  node: A11yNode;
  id: string;
  depth: number;
  interactive: boolean;
  ref?: string;
  children: AnnotatedNode[];
  /** Raw descendants cut off at maxDepth (not annotated to keep pruning cheap). */
  hiddenDescendants?: number;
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
  if (node.value !== undefined && node.value !== "") parts.push(`value=${JSON.stringify(String(node.value))}`);
  if (node.focused) parts.push("[focused]");
  if (node.disabled) parts.push("[disabled]");
  if (rec.ref !== undefined) parts.push(`[ref=${rec.ref}]`);
  return parts.join(" ");
}

function validatePositiveInt(name: string, value: number | undefined, allowZero: boolean): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new OmniError("invalid_argument", `${name} must be an integer ${allowZero ? ">= 0" : ">= 1"}, got ${String(value)}`);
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

function matchesTokens(rec: AnnotatedNode, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = nodeHaystack(rec);
  return tokens.every((token) => haystack.includes(token));
}

function countSubtree(nodes: FilteredNode[]): number {
  let count = 0;
  for (const node of nodes) {
    count += 1 + countSubtree(node.children);
  }
  return count;
}

function countRawSubtree(nodes: A11yNode[] | undefined): number {
  if (nodes === undefined || nodes.length === 0) return 0;
  let count = 0;
  for (const node of nodes) {
    count += 1 + countRawSubtree(node.children);
  }
  return count;
}

/**
 * Build a deterministic accessibility-tree snapshot with `@eN` refs, filtering,
 * maxNodes/maxDepth truncation and optional incremental treeDiff.
 */
export function buildSnapshot(nodes: A11yNode[], opts: SnapshotOptions = {}): SnapshotBuildResult {
  if (!Array.isArray(nodes)) {
    throw new OmniError("invalid_argument", "buildSnapshot expects an array of A11yNode roots");
  }
  validatePositiveInt("maxNodes", opts.maxNodes, false);
  validatePositiveInt("maxDepth", opts.maxDepth, false);
  if (opts.query !== undefined && typeof opts.query !== "string") {
    throw new OmniError("invalid_argument", "query must be a string");
  }

  const usedIds = new Set<string>();
  let refCounter = 0;
  const maxDepth = opts.maxDepth;

  function uniqueId(base: string): string {
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let suffix = 1;
    while (usedIds.has(`${base}#${suffix}`)) suffix += 1;
    const id = `${base}#${suffix}`;
    usedIds.add(id);
    return id;
  }

  function annotateSiblings(siblings: A11yNode[], parentId: string | null, depth: number): AnnotatedNode[] {
    const roleOrdinals = new Map<string, number>();
    const annotated: AnnotatedNode[] = [];
    for (const node of siblings) {
      if (!node || typeof node.role !== "string" || node.role.length === 0) {
        throw new OmniError("invalid_argument", "Every A11yNode must have a non-empty role string");
      }
      const roleKey = node.role.toLowerCase();
      const ordinal = roleOrdinals.get(roleKey) ?? 0;
      roleOrdinals.set(roleKey, ordinal + 1);
      const baseId = node.key !== undefined
        ? `key:${node.key}`
        : `${parentId ?? "root"}/${roleKey}[${ordinal}]`;
      const id = uniqueId(baseId);
      const interactive = isInteractive(node);
      let ref: string | undefined;
      if (interactive) {
        refCounter += 1;
        ref = `@e${refCounter}`;
      }
      const truncatedHere = maxDepth !== undefined && depth >= maxDepth;
      const children = truncatedHere ? [] : annotateSiblings(node.children ?? [], id, depth + 1);
      const rec: AnnotatedNode = { node, id, depth, interactive, children };
      if (truncatedHere) {
        const hidden = countRawSubtree(node.children);
        if (hidden > 0) rec.hiddenDescendants = hidden;
      }
      if (ref !== undefined) rec.ref = ref;
      annotated.push(rec);
    }
    return annotated;
  }

  const annotated = annotateSiblings(nodes, null, 1);
  const tokens = queryTokensOf(opts.query);
  const interactiveOnly = opts.interactive === true;

  function filterNode(rec: AnnotatedNode, forceSubtree: boolean): FilteredNode | null {
    const selfMatches = matchesTokens(rec, tokens);
    const includeSubtree = forceSubtree || (tokens.length > 0 && selfMatches);
    const keptChildren: FilteredNode[] = [];
    for (const child of rec.children) {
      const kept = filterNode(child, includeSubtree);
      if (kept) keptChildren.push(kept);
    }

    const queryOk = tokens.length === 0 || forceSubtree || selfMatches || keptChildren.length > 0;
    if (!queryOk) return null;
    if (interactiveOnly) {
      if (!rec.interactive && keptChildren.length === 0) return null;
      return { rec, children: keptChildren };
    }
    return { rec, children: keptChildren };
  }

  const filtered: FilteredNode[] = [];
  for (const rec of annotated) {
    const kept = filterNode(rec, false);
    if (kept) filtered.push(kept);
  }

  const flat: RenderableNode[] = [];
  function flatten(list: FilteredNode[], depth: number): void {
    for (const item of list) {
      if (maxDepth !== undefined && depth > maxDepth) return;
      const depthHidden = maxDepth !== undefined && depth === maxDepth
        ? (item.rec.hiddenDescendants ?? countSubtree(item.children))
        : 0;
      flat.push({ rec: item.rec, depth, depthHidden });
      if (depthHidden === 0 && item.children.length > 0) flatten(item.children, depth + 1);
    }
  }
  flatten(filtered, 1);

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
      for (let j = i; j < flat.length; j += 1) {
        const rest = flat[j] as RenderableNode;
        remaining += 1 + rest.depthHidden;
      }
      hiddenByLimit = remaining;
      truncated = true;
      lines.push(`${indent}... ${remaining} more not shown (snapshot limit)`);
      break;
    }

    const rec = item.rec;
    const text = formatNodeText(rec);
    lines.push(indent + text);
    emitted += 1;

    while (ancestorStack.length > 0 && (ancestorStack[ancestorStack.length - 1] as { depth: number }).depth >= item.depth) {
      ancestorStack.pop();
    }
    const parentId = ancestorStack.length > 0 ? (ancestorStack[ancestorStack.length - 1] as { id: string }).id : null;
    ancestorStack.push({ depth: item.depth, id: rec.id });

    const entry: SnapshotEntry = {
      id: rec.id,
      parentId,
      depth: item.depth,
      text,
      role: rec.node.role
    };
    if (rec.node.name !== undefined) entry.name = rec.node.name;
    if (rec.node.key !== undefined) entry.key = rec.node.key;
    if (rec.node.disabled !== undefined) entry.disabled = rec.node.disabled;
    if (rec.ref !== undefined) entry.ref = rec.ref;
    if (rec.node.rect !== undefined) entry.rect = { ...rec.node.rect };
    entries.push(entry);

    if (rec.ref !== undefined) {
      const info: SnapshotRefInfo = { role: rec.node.role };
      if (rec.node.name !== undefined) info.name = rec.node.name;
      if (rec.node.key !== undefined) info.key = rec.node.key;
      if (rec.node.rect !== undefined) info.rect = { ...rec.node.rect };
      refs[rec.ref] = info;
    }

    if (item.depthHidden > 0) {
      hiddenByDepth += item.depthHidden;
      truncated = true;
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
    text,
    treeDiff,
    refs,
    nodeCount: entries.length,
    truncated,
    state,
    hiddenCount: hiddenByLimit + hiddenByDepth
  };
}

function indentFor(depth: number): string {
  return "  ".repeat(Math.max(0, depth - 1));
}

/**
 * Incremental diff: emits `~` changed lines and `-` removed ranges when no nodes
 * were added and no nodes were moved/reparented; otherwise falls back to the full tree.
 */
function computeTreeDiff(previous: SnapshotState, entries: SnapshotEntry[], fullText: string): { text: string; treeDiff: boolean } {
  const prevIndex = new Map<string, number>();
  const prevById = new Map<string, SnapshotEntry>();
  previous.entries.forEach((entry, index) => {
    prevIndex.set(entry.id, index);
    prevById.set(entry.id, entry);
  });

  // Any added node (identity not present before) -> full tree fallback.
  for (const entry of entries) {
    if (!prevById.has(entry.id)) return { text: fullText, treeDiff: false };
  }
  // Any reparented node -> full tree fallback.
  for (const entry of entries) {
    const prev = prevById.get(entry.id) as SnapshotEntry;
    if (prev.parentId !== entry.parentId) return { text: fullText, treeDiff: false };
  }
  // Any reordering of surviving nodes -> full tree fallback.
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
    const cur = curById.get(prev.id);
    if (!cur) {
      deltaLines.push(`- ${indentFor(prev.depth)}${prev.text}`);
    } else if (cur.text !== prev.text || cur.depth !== prev.depth) {
      deltaLines.push(`~ ${indentFor(cur.depth)}${cur.text}`);
    }
  }

  if (deltaLines.length === 0) {
    return { text: "No change in accessibility tree", treeDiff: true };
  }
  return { text: deltaLines.join("\n"), treeDiff: true };
}
