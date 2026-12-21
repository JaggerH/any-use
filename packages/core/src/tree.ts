import type { SnapshotRefInfo, SnapshotView } from "./envelope.js";
import { badArg } from "./errors.js";

export interface A11yRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface A11yNode {
  role: string;
  name?: string;
  value?: string | number | boolean;
  disabled?: boolean;
  focused?: boolean;
  interactive?: boolean;
  rect?: A11yRect;
  key?: string;
  children?: A11yNode[];
}
export interface SnapshotOptions {
  interactive?: boolean;
  query?: string;
  maxNodes?: number;
  maxDepth?: number;
  previous?: SnapshotState;
}
export interface SnapshotEntry {
  id: string;
  parentId: string | null;
  depth: number;
  text: string;
  role: string;
  name?: string;
  key?: string;
  ref?: string;
  disabled?: boolean;
}
export interface SnapshotState {
  version: 1;
  entries: SnapshotEntry[];
}
export interface SnapshotBuildResult extends SnapshotView {
  state: SnapshotState;
  hiddenCount: number;
}

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set(
  "button link textbox searchbox checkbox radio switch slider spinbutton combobox listbox option menuitem menuitemcheckbox menuitemradio tab treeitem input textarea select".split(
    " ",
  ),
);
export const isInteractive = (n: A11yNode) =>
  typeof n.interactive === "boolean" ? n.interactive : INTERACTIVE_ROLES.has(n.role.toLowerCase());

type Ann = [A11yNode, string, boolean, string | undefined, Ann[]];
type Filt = [Ann, Filt[], number];
type Frame = [A11yNode[], number, string | null, Ann[], Map<string, number>];

function fmtNode(node: A11yNode, ref?: string) {
  let s = `- ${node.role}`;
  if (node.name) s += ` ${JSON.stringify(node.name)}`;
  if (node.value !== undefined && node.value !== "")
    s += ` value=${JSON.stringify(String(node.value))}`;
  if (node.focused) s += " [focused]";
  if (node.disabled) s += " [disabled]";
  if (ref) s += ` [ref=${ref}]`;
  return s;
}

export function buildSnapshot(nodes: A11yNode[], opts: SnapshotOptions = {}): SnapshotBuildResult {
  if (!Array.isArray(nodes)) throw badArg("buildSnapshot expects array");
  for (const [k, v] of [
    ["maxNodes", opts.maxNodes],
    ["maxDepth", opts.maxDepth],
  ] as const) {
    if (v !== undefined && (!Number.isInteger(v) || v < 1))
      throw badArg(`${k} must be an integer >= 1, got ${String(v)}`);
  }
  if (opts.query !== undefined && typeof opts.query !== "string")
    throw badArg("query must be string");

  const used = new Set<string>();
  const suf = new Map<string, number>();
  let refNum = 0;
  const uniqueId = (base: string) => {
    if (!used.has(base)) return (used.add(base), base);
    let n = (suf.get(base) ?? 0) + 1;
    let id = `${base}#${n}`;
    while (used.has(id)) id = `${base}#${++n}`;
    suf.set(base, n);
    used.add(id);
    return id;
  };

  const annotated: Ann[] = [];
  const stack: Frame[] = [[nodes, 0, null, annotated, new Map()]];
  while (stack.length) {
    const f = stack[stack.length - 1]!;
    if (f[1] >= f[0].length) {
      stack.pop();
      continue;
    }
    const node = f[0][f[1]++]!;
    if (!node || typeof node.role !== "string" || !node.role)
      throw badArg("A11yNode requires non-empty role");
    const rk = node.role.toLowerCase();
    const ord = f[4].get(rk) ?? 0;
    f[4].set(rk, ord + 1);
    const id = uniqueId(
      node.key !== undefined ? `key:${node.key}` : `${f[2] ?? "root"}/${rk}[${ord}]`,
    );
    const intr = isInteractive(node);
    const rec: Ann = [node, id, intr, intr ? `@e${++refNum}` : undefined, []];
    f[3].push(rec);
    if (node.children?.length) stack.push([node.children, 0, id, rec[4], new Map()]);
  }

  const tokens = opts.query ? opts.query.trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
  const onlyInt = opts.interactive === true;
  const walk: Array<[Ann, boolean, boolean]> = [];
  const wStack: Array<[Ann, boolean]> = annotated.map((r): [Ann, boolean] => [r, false]).reverse();
  while (wStack.length) {
    const [rec, inc] = wStack.pop()!;
    const n = rec[0];
    const hay = tokens.length ? `${n.role} ${n.name ?? ""} ${n.value ?? ""}`.toLowerCase() : "";
    const match = !tokens.length || tokens.every((t) => hay.includes(t));
    walk.push([rec, inc, match]);
    const cInc = inc || (tokens.length > 0 && match);
    for (let i = rec[4].length - 1; i >= 0; i -= 1) wStack.push([rec[4][i]!, cInc]);
  }

  const kept = new Map<Ann, Filt>();
  for (let i = walk.length - 1; i >= 0; i -= 1) {
    const [rec, inc, match] = walk[i]!;
    const kids: Filt[] = [];
    let size = 1;
    for (const c of rec[4]) {
      const k = kept.get(c);
      if (k) {
        kids.push(k);
        size += k[2];
      }
    }
    if ((tokens.length && !inc && !match && !kids.length) || (onlyInt && !rec[2] && !kids.length))
      continue;
    kept.set(rec, [rec, kids, size]);
  }

  const maxD = opts.maxDepth;
  const flat: Array<[Ann, number, number]> = [];
  const fStack: Array<[Filt, number]> = [];
  for (let i = annotated.length - 1; i >= 0; i -= 1) {
    const k = kept.get(annotated[i]!);
    if (k) fStack.push([k, 1]);
  }
  while (fStack.length) {
    const [item, depth] = fStack.pop()!;
    if (maxD !== undefined && depth > maxD) continue;
    const dh = maxD !== undefined && depth === maxD && item[1].length ? item[2] - 1 : 0;
    flat.push([item[0], depth, dh]);
    if (!dh) {
      for (let i = item[1].length - 1; i >= 0; i -= 1) fStack.push([item[1][i]!, depth + 1]);
    }
  }

  const lines: string[] = [];
  const entries: SnapshotEntry[] = [];
  const refs: Record<string, SnapshotRefInfo> = {};
  const anc: Array<[number, string]> = [];
  let hidden = 0;
  let truncated = false;

  for (let i = 0; i < flat.length; i += 1) {
    const [rec, depth, dh] = flat[i]!;
    const indent = "  ".repeat(depth - 1);
    if (opts.maxNodes !== undefined && entries.length >= opts.maxNodes) {
      let rem = 0;
      for (let j = i; j < flat.length; j += 1) rem += 1 + flat[j]![2];
      hidden += rem;
      truncated = true;
      lines.push(`${indent}... ${rem} more not shown (snapshot limit)`);
      break;
    }
    const [node, id, , ref] = rec;
    const text = fmtNode(node, ref);
    lines.push(indent + text);
    while (anc.length && anc[anc.length - 1]![0] >= depth) anc.pop();
    const parentId = anc.length ? anc[anc.length - 1]![1] : null;
    anc.push([depth, id]);
    const entry: SnapshotEntry = { id, parentId, depth, text, role: node.role };
    if (node.name) entry.name = node.name;
    if (node.key !== undefined) entry.key = node.key;
    if (node.disabled === true) entry.disabled = true;
    if (ref) {
      entry.ref = ref;
      const info: SnapshotRefInfo = { role: node.role };
      if (node.name) info.name = node.name;
      if (node.key !== undefined) info.key = node.key;
      refs[ref] = info;
    }
    entries.push(entry);
    if (dh > 0) {
      hidden += dh;
      truncated = true;
      lines.push(`${"  ".repeat(depth)}... ${dh} more not shown (snapshot limit)`);
    }
  }

  const full = lines.join("\n");
  const [text, treeDiff] = opts.previous
    ? computeDiff(opts.previous, entries, full)
    : [full, false];
  return {
    text,
    treeDiff,
    refs,
    nodeCount: entries.length,
    truncated,
    state: { version: 1, entries },
    hiddenCount: hidden,
  };
}

function computeDiff(
  previous: SnapshotState,
  entries: SnapshotEntry[],
  full: string,
): [string, boolean] {
  const prevMap = new Map<string, [number, SnapshotEntry]>();
  previous.entries.forEach((e, i) => prevMap.set(e.id, [i, e]));
  let last = -1;
  const curById = new Map<string, SnapshotEntry>();
  for (const e of entries) {
    const hit = prevMap.get(e.id);
    if (!hit || hit[1].parentId !== e.parentId || hit[0] <= last) return [full, false];
    last = hit[0];
    curById.set(e.id, e);
  }
  const delta: string[] = [];
  for (const p of previous.entries) {
    const c = curById.get(p.id);
    if (!c) delta.push(`- ${"  ".repeat(Math.max(0, p.depth - 1))}${p.text}`);
    else if (c.text !== p.text || c.depth !== p.depth)
      delta.push(`~ ${"  ".repeat(Math.max(0, c.depth - 1))}${c.text}`);
  }
  return [delta.length ? delta.join("\n") : "No change in accessibility tree", true];
}
