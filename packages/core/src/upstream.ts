import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import type http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  OMNI_ERROR_CODES,
  OmniError,
  badArg,
  errMsg,
  intErr,
  omniErr,
  type OmniErrorCode,
} from "./errors.js";
import {
  buildSnapshot,
  INTERACTIVE_ROLES,
  isInteractive,
  type A11yNode,
  type A11yRect,
  type SnapshotBuildResult,
} from "./tree.js";
import type {
  ActRequest,
  DriverCapabilities,
  ScreenshotFormat,
  ScreenshotResult,
  WaitRequest,
  WaitResult,
} from "./driver.js";

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
export interface ExecCommandOptions {
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
}
export type ExecCommandFn = (
  cmd: string,
  args: string[],
  opts?: ExecCommandOptions,
) => Promise<ExecCommandResult>;

export function compact<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as T;
}

export const makeCaps = (
  ready: boolean,
  actions: readonly string[],
  extra: Partial<DriverCapabilities> = {},
): DriverCapabilities => ({
  snapshot: ready,
  act: ready,
  wait: ready,
  screenshot: ready,
  targets: ready,
  actions: [...actions],
  ...extra,
});

export function fileStamp(path: string) {
  try {
    const s = statSync(path);
    return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch {
    return null;
  }
}

export async function readHttpBody(req: http.IncomingMessage, maxBytes: number) {
  const decl = Number(req.headers["content-length"]);
  if (Number.isFinite(decl) && decl > maxBytes) throw badArg(`Body exceeds ${maxBytes} bytes.`);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const b = typeof c === "string" ? Buffer.from(c, "utf8") : (c as Buffer);
    if ((total += b.length) > maxBytes) chunks.length = 0;
    else chunks.push(b);
  }
  if (total > maxBytes) throw badArg(`Body exceeds ${maxBytes} bytes.`);
  return total ? Buffer.concat(chunks).toString("utf8").trim() : "";
}

export const listenHttp = (server: http.Server, port: number, host: string) =>
  new Promise<void>((res, rej) => {
    server.once("error", rej).once("listening", () => (server.off("error", rej), res()));
    server.listen(port, host);
  });

export const closeHttp = (server: http.Server, all = false) =>
  new Promise<void>((res, rej) => {
    if (!server.listening) return res();
    server.close((e) => (e ? rej(e) : res()));
    if (all) server.closeAllConnections?.();
    else server.closeIdleConnections();
  });

export const defaultExecCommand: ExecCommandFn = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      compact({
        timeout: opts.timeoutMs ?? 30_000,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8" as const,
        cwd: opts.cwd,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
      }),
      (err, stdout, stderr) => {
        const [out, errOut] = [String(stdout ?? ""), String(stderr ?? "")];
        if (!err) return resolve({ stdout: out, stderr: errOut, exitCode: 0 });
        const e = err as NodeJS.ErrnoException & { signal?: string | null };
        const exitCode =
          typeof e.code === "number"
            ? e.code
            : e.code === "ENOENT"
              ? 127
              : e.code === "ETIMEDOUT" || e.signal === "SIGTERM"
                ? 124
                : 1;
        resolve({
          stdout: out,
          stderr: errOut ? `${errOut}\n${err.message}` : err.message,
          exitCode,
        });
      },
    );
    if (opts.input != null) {
      try {
        child.stdin?.end(opts.input);
      } catch {}
    }
  });

export async function safeExec(
  exec: ExecCommandFn,
  cmd: string,
  args: string[],
  opts?: ExecCommandOptions,
) {
  try {
    return await exec(cmd, args, opts);
  } catch (e) {
    return { stdout: "", stderr: errMsg(e), exitCode: 127 };
  }
}

export interface McpItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}
export interface McpToolResult {
  content?: McpItem[];
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}
export type McpToolCaller = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<McpToolResult>;
export type ClosableMcpToolCaller = McpToolCaller & { close(): Promise<void> };
export interface StdioMcpOpts {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  name?: string;
  version?: string;
}

export async function createStdioMcpCaller(opts: StdioMcpOpts) {
  const env = opts.env
    ? Object.fromEntries(
        Object.entries({ ...process.env, ...opts.env }).filter(
          (p): p is [string, string] => typeof p[1] === "string",
        ),
      )
    : undefined;
  const client = new Client({
    name: opts.name ?? "omni-use-driver",
    version: opts.version ?? "0.1.0",
  });
  await client.connect(
    new StdioClientTransport(compact({ command: opts.command, args: opts.args, env })),
  );
  const call = (async (name: string, args?: Record<string, unknown>) =>
    (await client.callTool({
      name,
      arguments: args ?? {},
    })) as unknown as McpToolResult) as ClosableMcpToolCaller;
  call.close = () => client.close();
  return call;
}

export class LazyMcpClient {
  private owned?: ClosableMcpToolCaller;
  constructor(
    private caller: McpToolCaller | undefined,
    private connect: () => Promise<ClosableMcpToolCaller>,
    private mapErr: (e: unknown) => OmniError = (e) => mapUpstreamError(e),
  ) {}
  async call(name: string, args: Record<string, unknown> = {}) {
    if (!this.caller) this.caller = this.owned = await this.connect();
    try {
      const res = await this.caller(name, args);
      if (res.isError === true) throw this.mapErr(mcpText(res) || `${name} failed`);
      return res;
    } catch (e) {
      throw this.mapErr(e);
    }
  }
  async close() {
    if (this.owned) (await this.owned.close(), (this.owned = this.caller = undefined));
  }
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
export const firstStr = (...vals: unknown[]) =>
  vals.find((v): v is string => typeof v === "string" && v.trim() !== "");

const firstFrom = (r: Record<string, unknown>, keys: string[]) => {
  for (let i = 0; i < keys.length; i += 1) {
    const v = r[keys[i]!];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
};
export const pickStr = (o: Record<string, unknown>, keys: string) => firstFrom(o, keys.split(" "));
export function pickNum(o: Record<string, unknown>, keys: string) {
  for (const k of keys.split(" ")) {
    const v = o[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() && Number.isFinite(+v)) return +v;
  }
  return undefined;
}
export function pickId(o: Record<string, unknown>, keys: string) {
  for (const k of keys.split(" ")) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

export function findField(obj: unknown, keys: readonly string[]): unknown {
  if (!isRecord(obj)) return undefined;
  for (const k of keys) if (obj[k] !== undefined) return obj[k];
  return findField(obj.data, keys) ?? findField(obj.result, keys);
}

export function listOf(payload: unknown, keys: string): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return [];
  for (const k of `${keys} data result state appState`.split(" ")) {
    const v = payload[k];
    if (Array.isArray(v)) return v;
    const n = listOf(v, keys);
    if (n.length) return n;
  }
  return [];
}

export const mcpText = (r: McpToolResult) =>
  (r.content ?? []).flatMap((i) => (typeof i.text === "string" ? [i.text] : [])).join("\n");
export const mcpImage = (r: McpToolResult) => {
  const it = (r.content ?? []).find((i) => i.type === "image" && Boolean(i.data));
  return it?.data ? compact({ data: it.data, mimeType: it.mimeType }) : undefined;
};
export function mcpData(r: McpToolResult): unknown {
  if (r.structuredContent != null) return r.structuredContent;
  const t = mcpText(r).trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return t;
  }
}

const CHALLENGE_RE =
  /(challenge_detected|turnstile|cf-challenge|cloudflare|just a moment|checking your browser|verify (?:that )?(?:you are )?(?:a )?human|verify human|attention required|captcha|hcaptcha|recaptcha|human verification|are you a robot|i'?m not a robot|not a robot|security check|bot check)/i;
export const challengeError = (
  detail = "Human-verification challenge detected.",
  hint = "Stop and ask the user to complete the challenge. omni-use never bypasses CAPTCHAs or bot checks.",
) => omniErr("challenge_detected", detail, hint);
export const isChallengeText = (...parts: unknown[]) =>
  parts.some((p) => typeof p === "string" && CHALLENGE_RE.test(p));

const SKIP_DEEP = new Set(["data", "base64", "image", "imageBase64", "pngBase64"]);
export function assertNoChallengeDeep(...values: unknown[]) {
  const seen = new WeakSet<object>();
  const scan = (v: unknown, key?: string): void => {
    if (typeof v === "string") {
      if (key && SKIP_DEEP.has(key) && v.length > 256 && /^[A-Za-z0-9+/=:_-]+$/.test(v)) return;
      if (CHALLENGE_RE.test(v)) throw challengeError(v.slice(0, 300));
      return;
    }
    if (typeof v !== "object" || !v || seen.has(v)) return;
    seen.add(v);
    const arr = Array.isArray(v);
    for (const [k, c] of Object.entries(v)) scan(c, arr ? key : k);
  };
  for (const v of values) scan(v);
}
export const assertNoChallenge = (...parts: unknown[]) => {
  if (isChallengeText(...parts)) throw challengeError();
};

const ERR_PATS: ReadonlyArray<readonly [RegExp, OmniErrorCode]> = [
  [/timed?[_\s]*out|timeout/, "wait_timeout"],
  [
    /stale|detached|not attached|no app state|unknown element_index|prior element indexes/,
    "stale_ref",
  ],
  [/no[_ ]such[_ ]element|not[_ ]found|does not exist|unknown ref/, "not_found"],
  [/intercept|obscur|covered/, "covered"],
  [/disabled/, "disabled"],
  [/permission|denied|unauthori[sz]ed/, "permission_denied"],
  [/unsupported|not[_ ]supported/, "unsupported_capability"],
  [/offline|closed|disconnected|not reachable/, "target_offline"],
  [/verification failed|verification mismatch/, "verification_failed"],
  [/invalid|bad[_ ]request|missing required|required/, "invalid_argument"],
];
const KNOWN_CODES = new Set<string>(OMNI_ERROR_CODES);

export interface MapErrOpts {
  defaultMessage?: string;
  challengeHint?: string;
}
export function mapUpstreamError(input: unknown, opts: MapErrOpts = {}): OmniError {
  if (input instanceof OmniError) return input;
  const rec = isRecord(input) ? (isRecord(input.error) ? input.error : input) : undefined;
  const msg =
    typeof input === "string"
      ? input
      : input instanceof Error
        ? input.message || input.name
        : rec
          ? (str(rec.message) ?? str(rec.error) ?? JSON.stringify(rec))
          : (opts.defaultMessage ?? "Upstream error");
  const rawCode =
    input instanceof Error
      ? (str((input as NodeJS.ErrnoException).code) ?? "")
      : rec
        ? (str(rec.code) ?? str(rec.type) ?? str(rec.name) ?? "")
        : "";
  if (isChallengeText(rawCode, msg)) return challengeError(msg, opts.challengeHint);
  const lc = rawCode.toLowerCase();
  const txt = `${rawCode} ${msg}`.toLowerCase();
  const code = KNOWN_CODES.has(lc)
    ? (lc as OmniErrorCode)
    : (ERR_PATS.find(([re]) => re.test(txt))?.[1] ?? "internal_error");
  const d = rec ? str(rec.sideEffectDelivered) : undefined;
  return new OmniError(
    code,
    msg,
    d === "no" || d === "maybe" || d === "yes" ? { sideEffectDelivered: d } : {},
  );
}

const shortType = (t: string) => t.slice(t.lastIndexOf(".") + 1) || t;
const stripAx = (r: string) => (r.startsWith("AX") && r.length > 2 ? r.slice(2) : r);
const roleKey = (r: string) => r.toLowerCase().replace(/[\s_-]+/g, "");
const unesc = (s: string) =>
  s.replace(/\\(["\\nrt])/g, (_m, c: string) =>
    c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c,
  );
const unquote = (s: string) =>
  s.startsWith('"') && s.endsWith('"') && s.length >= 2 ? unesc(s.slice(1, -1)) : s;

function rectFromRaw(raw: unknown): A11yRect | undefined {
  if (isRecord(raw)) {
    const [x, y, r, b] = [
      pickNum(raw, "x left x1"),
      pickNum(raw, "y top y1"),
      pickNum(raw, "right x2"),
      pickNum(raw, "bottom y2"),
    ];
    const width = pickNum(raw, "width w") ?? (x != null && r != null ? r - x : undefined);
    const height = pickNum(raw, "height h") ?? (y != null && b != null ? b - y : undefined);
    if (x != null && y != null && width != null && height != null) return { x, y, width, height };
  }
  const m = typeof raw === "string" ? /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(raw) : null;
  return m ? { x: +m[1]!, y: +m[2]!, width: +m[3]! - +m[1]!, height: +m[4]! - +m[2]! } : undefined;
}

type IndexSink = (key: string, index: number) => void;
type StackEntry = [number, A11yNode];
function pushNode(roots: A11yNode[], stack: StackEntry[], depth: number, node: A11yNode) {
  while (stack.length && stack[stack.length - 1]![0] >= depth) stack.pop();
  const parent = stack[stack.length - 1]?.[1];
  if (parent) (parent.children ??= []).push(node);
  else roots.push(node);
  stack.push([depth, node]);
}

const ROLE_K = "role type className class controlType elementRole axRole".split(" ");
const NAME_K =
  "name title label text contentDescription accessibilityLabel description axTitle ariaLabel".split(
    " ",
  );
const ID_K = "key id resourceId identifier axIdentifier".split(" ");

function nodeFromRaw(raw: unknown, onIndex?: IndexSink, reqRole = false): A11yNode | undefined {
  if (!isRecord(raw) || (reqRole && typeof raw.role !== "string")) return undefined;
  const rr = (str(raw.role) ?? firstFrom(raw, ROLE_K) ?? "node").trim();
  const node: A11yNode = { role: stripAx(reqRole ? rr : shortType(rr)) };
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name : firstFrom(raw, NAME_K);
  if (name) node.name = name;
  const val = raw.value ?? raw.stringValue ?? raw.axValue;
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean")
    node.value = val;
  const st = Array.isArray(raw.states) ? raw.states.map((x) => String(x).toLowerCase()) : undefined;
  if (
    raw.disabled === true ||
    raw.enabled === false ||
    raw.isEnabled === false ||
    st?.includes("disabled")
  )
    node.disabled = true;
  else if (reqRole && (raw.disabled === false || raw.enabled === true || raw.isEnabled === true))
    node.disabled = false;
  if (
    raw.focused === true ||
    raw.hasFocus === true ||
    raw.isFocused === true ||
    st?.includes("focused")
  )
    node.focused = true;
  const ref = str(raw.ref_id) ?? str(raw.refId) ?? str(raw.ref) ?? str(raw.uid);
  const intr = raw.interactive ?? raw.isInteractive;
  if (typeof intr === "boolean") node.interactive = intr;
  else if (raw.clickable === true || ref?.startsWith("@")) node.interactive = true;
  const box = rectFromRaw(raw.coordinates ?? raw.rect ?? raw.bounds ?? raw.frame);
  if (box) node.rect = box;
  const idx = onIndex ? pickNum(raw, "index elementIndex element_index idx") : undefined;
  const key =
    ref ??
    (typeof raw.key === "string" && raw.key.trim() ? raw.key.trim() : undefined) ??
    (typeof raw.id === "number" ? String(raw.id) : firstFrom(raw, ID_K)) ??
    (idx != null ? `cli-index-${Math.trunc(idx)}` : undefined);
  if (key != null) {
    node.key = key;
    if (idx != null) onIndex?.(key, Math.trunc(idx));
  }
  const kids = raw.children ?? raw.nodes ?? raw.elements ?? raw.items;
  if (Array.isArray(kids) && kids.length) {
    const out: A11yNode[] = [];
    for (let i = 0; i < kids.length; i += 1) {
      const c = nodeFromRaw(kids[i], onIndex, reqRole);
      if (c) out.push(c);
    }
    if (out.length) node.children = out;
  }
  return node;
}

export function parseSnapshotText(text: string): A11yNode[] {
  const start = text.trimStart();
  const isMobile =
    /^(?:One element per line:|Found these elements on screen:)/.test(start) ||
    (!start.startsWith("- ") && /\bat=-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?\s+size=\d+/.test(text));
  const roots: A11yNode[] = [];
  const stack: StackEntry[] = [];
  for (const rawLine of (isMobile ? text : text.replace(/\t/g, "  ")).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("...")) continue;
    if (isMobile) {
      if (/^One element per line:/i.test(trimmed)) continue;
      if (/^Found these elements on screen:/i.test(trimmed)) {
        roots.push(...nodesFromAny(parseJsonLoose(trimmed.slice(trimmed.indexOf(":") + 1))));
        continue;
      }
      const rm = /^(@\S+)\s+(.*)$/.exec(trimmed);
      const tm = /^([A-Za-z][A-Za-z0-9_.-]*)(?:\s+|$)(.*)$/.exec(rm ? rm[2]! : trimmed);
      const tail0 = (tm?.[2] ?? "").trim();
      if (!tm || (!rm && !/\b(?:at=-?\d|size=)/.test(tail0))) continue;
      const a: Record<string, string> = {};
      const tail = tail0.replace(
        /\b(text|label|name|value|id)=("(?:[^"\\]|\\.)*"|\S+)/g,
        (_m, k: string, rv: string) => ((a[k] = unquote(rv)), " "),
      );
      const at = /\bat=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\b/.exec(tail);
      const sz = /\bsize=(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)\b/.exec(tail);
      roots.push(
        compact({
          role: shortType(tm[1]!),
          interactive: true,
          name: a.label || a.text || a.name || a.value || a.id || undefined,
          value: a.value,
          rect: at && sz ? { x: +at[1]!, y: +at[2]!, width: +sz[1]!, height: +sz[2]! } : undefined,
          disabled: /\bdisabled\b/.test(tail) || undefined,
          focused: /\bfocused\b/.test(tail) || undefined,
          key: rm?.[1] ?? a.id,
        }),
      );
      continue;
    }
    const depth = rawLine.length - rawLine.trimStart().length;
    let body = trimmed.replace(/^[-*]\s+/, "");
    let key: string | undefined;
    const pm = /^(?:uid=(\S+)|\[(\d+)\]|(?:ref=(\S+)|\[(?:ref=)?(@?[^\]\s]+)\]))\s+/.exec(body);
    if (pm) {
      key = pm[1] ?? (pm[2] ? `index:${pm[2]}` : (pm[3] ?? pm[4])?.replace(/^@/, ""));
      body = body.slice(pm[0].length);
    }
    const m = /^([A-Za-z][A-Za-z0-9_:-]*)(.*)$/.exec(body);
    if (!m) continue;
    let rest = m[2] ?? "";
    let name: string | undefined;
    const q = /"((?:[^"\\]|\\.)*)"/.exec(rest);
    if (q?.index != null) {
      name = unesc(q[1]!);
      rest = rest.slice(0, q.index) + rest.slice(q.index + q[0].length);
    } else if (/^:\s/.test(rest)) {
      name =
        rest
          .slice(1)
          .replace(/\s*(\[[^\]]*\]|\b(?:value|url)=.*)$/u, "")
          .trim() || undefined;
      rest = "";
    }
    const ra = /\[ref=(@?[^\]]+)\]/.exec(rest);
    const vm = /\bvalue=(?:"((?:[^"\\]|\\.)*)"|(\S+))/.exec(rest);
    pushNode(
      roots,
      stack,
      depth,
      compact({
        role: m[1]!,
        name,
        value: vm ? unesc(vm[1] ?? vm[2] ?? "") : undefined,
        disabled: /\[disabled\]|\bdisabled=true\b|\benabled=false\b/.test(rest) || undefined,
        focused: /\[focused\]|\bfocused=true\b/.test(rest) || undefined,
        interactive: /\[(?:interactive|clickable)\]/i.test(rest) || undefined,
        key: key ?? ra?.[1]?.replace(/^@/, ""),
      }),
    );
  }
  return roots;
}

const NODE_K = "tree nodes elements children items appState snapshot state data result".split(" ");
export function nodesFromAny(v: unknown, onIndex?: IndexSink, reqRole = false): A11yNode[] {
  if (typeof v === "string") {
    if (reqRole) return [];
    const t = v.trim();
    if (t.startsWith("[") || t.startsWith("{")) {
      try {
        return nodesFromAny(JSON.parse(t) as unknown, onIndex, reqRole);
      } catch {}
    }
    return parseSnapshotText(v);
  }
  if (Array.isArray(v)) {
    const out: A11yNode[] = [];
    for (let i = 0; i < v.length; i += 1) {
      const it = v[i];
      if (Array.isArray(it)) out.push(...nodesFromAny(it, onIndex, reqRole));
      else {
        const n = nodeFromRaw(it, onIndex, reqRole);
        if (n) out.push(n);
      }
    }
    return out;
  }
  if (!isRecord(v)) return [];
  for (const k of NODE_K) {
    if (v[k] !== undefined) {
      const nodes = nodesFromAny(v[k], onIndex, reqRole);
      if (nodes.length) return nodes;
    }
  }
  if (typeof v.treeText === "string") return parseOrcaTreeText(v.treeText, onIndex);
  const one = nodeFromRaw(v, onIndex, reqRole);
  return one ? [one] : [];
}
export const normalizeA11yNodes = (payload: unknown, onIndex?: IndexSink) =>
  nodesFromAny(payload, onIndex, true);

function walkNodes(nodes: A11yNode[], visit: (n: A11yNode) => boolean | void) {
  const stack: A11yNode[] = [...nodes].reverse();
  while (stack.length) {
    const n = stack.pop()!;
    if (visit(n) === true) return;
    if (n.children) {
      for (let i = n.children.length - 1; i >= 0; i -= 1) stack.push(n.children[i]!);
    }
  }
}

export function indexInteractiveRefs(nodes: A11yNode[]) {
  const refs = new Map<string, A11yNode>();
  let n = 0;
  walkNodes(nodes, (node) => {
    if (isInteractive(node)) refs.set(`@e${++n}`, node);
  });
  return refs;
}

function findA11yNode(nodes: A11yNode[], pred: (n: A11yNode) => boolean) {
  let hit: A11yNode | undefined;
  walkNodes(nodes, (n) => (pred(n) ? ((hit = n), true) : false));
  return hit;
}

const REF_RE = /^@?e[0-9]+$/;
export function normRef(ref: string) {
  const t = ref.trim();
  if (!REF_RE.test(t)) throw badArg(`Invalid ref "${ref}"`);
  return t.startsWith("@") ? t : `@${t}`;
}

export function validateScroll(req: ActRequest) {
  const direction = req.direction ?? "down";
  if (!/^(?:up|down|left|right)$/.test(direction))
    throw badArg(`Invalid scroll direction "${String(direction)}"`);
  const amount = req.amount ?? 300;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0)
    throw badArg("Scroll amount must be positive");
  return { direction: direction as "up" | "down" | "left" | "right", amount };
}

export interface WaitClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}
export interface WaitHooks {
  defaultTimeoutMs?: number;
  defaultPollIntervalMs?: number;
  checkEnabled?: (snapshot: SnapshotBuildResult) => NonNullable<WaitResult["matched"]> | false;
}
export const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function waitConditions(req: WaitRequest) {
  const out: string[] = [];
  for (const k of ["text", "gone", "enabled"] as const) {
    if (req[k] == null) continue;
    if (req[k] === "") throw badArg(`wait "${k}" must be non-empty`);
    out.push(`${k}=${JSON.stringify(req[k])}`);
  }
  return out;
}

export async function waitFastOrPoll(
  req: WaitRequest,
  clock: WaitClock,
  fastText: (text: string) => Promise<void>,
  getSnapshot: () => Promise<SnapshotBuildResult>,
): Promise<WaitResult> {
  const conditions = waitConditions(req);
  if (!conditions.length) throw badArg("wait requires text, gone, or enabled");
  if (req.text != null && req.gone == null && req.enabled == null) {
    const start = clock.now();
    await fastText(req.text);
    return {
      satisfied: true,
      elapsedMs: clock.now() - start,
      conditions,
      matched: { text: req.text },
    };
  }
  return waitForSnapshot(getSnapshot, req, clock);
}

export async function waitForSnapshot(
  getSnapshot: () => Promise<SnapshotBuildResult>,
  req: WaitRequest,
  clock: WaitClock,
  hooks: WaitHooks = {},
): Promise<WaitResult> {
  const conditions = waitConditions(req);
  if (!conditions.length) throw badArg("wait requires text, gone, or enabled");
  const timeoutMs = req.timeoutMs ?? hooks.defaultTimeoutMs ?? 5000;
  const pollMs = req.pollIntervalMs ?? hooks.defaultPollIntervalMs ?? 100;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw badArg("timeoutMs must be >= 0");
  if (!Number.isFinite(pollMs) || pollMs <= 0) throw badArg("pollIntervalMs must be > 0");
  const start = clock.now();
  for (;;) {
    const snap = await getSnapshot();
    const lc = snap.text.toLowerCase();
    let ok =
      (req.text == null || lc.includes(req.text.toLowerCase())) &&
      (req.gone == null || !lc.includes(req.gone.toLowerCase()));
    let enMatched: NonNullable<WaitResult["matched"]> | undefined;
    if (ok && req.enabled != null) {
      if (hooks.checkEnabled) {
        const res = hooks.checkEnabled(snap);
        if (res) enMatched = res;
        else ok = false;
      } else {
        const byRef = req.enabled.startsWith("@");
        const needle = req.enabled.toLowerCase();
        ok = snap.state.entries.some(
          (i) =>
            i.disabled !== true &&
            (byRef
              ? i.ref === req.enabled
              : Boolean(i.ref) && (i.name ?? "").toLowerCase().includes(needle)),
        );
        if (ok) enMatched = { [byRef ? "enabledRef" : "enabledKey"]: req.enabled };
      }
    }
    const elapsed = Math.max(0, clock.now() - start);
    if (ok) {
      const matched = compact({ text: req.text, gone: req.gone, ...enMatched });
      return compact({
        satisfied: true as const,
        elapsedMs: elapsed,
        conditions,
        matched: Object.keys(matched).length ? matched : undefined,
      });
    }
    if (elapsed >= timeoutMs)
      throw omniErr(
        "wait_timeout",
        `Timed out after ${timeoutMs}ms waiting for ${conditions.join(" and ")}.`,
        "Take a fresh snapshot.",
      );
    await clock.sleep(Math.max(1, Math.min(pollMs, timeoutMs - elapsed)));
  }
}

export async function waitNodes(
  getNodes: () => Promise<A11yNode[]>,
  req: WaitRequest,
  clock: WaitClock,
  resolveRef: (ref: string) => string | undefined,
  hooks: Pick<WaitHooks, "defaultTimeoutMs" | "defaultPollIntervalMs"> = {},
) {
  const ref =
    req.enabled != null && REF_RE.test(req.enabled.trim()) ? normRef(req.enabled) : undefined;
  const refKey = ref ? resolveRef(ref) : undefined;
  let nodes: A11yNode[] = [];
  return waitForSnapshot(async () => buildSnapshot((nodes = await getNodes()), {}), req, clock, {
    ...hooks,
    checkEnabled: () => {
      if (ref) {
        const n =
          (refKey ? findA11yNode(nodes, (x) => x.key === refKey) : undefined) ??
          indexInteractiveRefs(nodes).get(ref);
        return n && n.disabled !== true && isInteractive(n)
          ? compact({ enabledRef: ref, enabledKey: refKey ?? n.key })
          : false;
      }
      const q = req.enabled!.toLowerCase();
      const hit = findA11yNode(
        nodes,
        (n) =>
          isInteractive(n) &&
          n.disabled !== true &&
          `${n.role} ${n.name ?? ""} ${n.value ?? ""}`.toLowerCase().includes(q),
      );
      return hit ? { enabledKey: hit.key ?? hit.name ?? hit.role, enabledRef: req.enabled } : false;
    },
  });
}

export const normalizeFormat = (f: unknown): ScreenshotFormat => {
  const s = typeof f === "string" ? f.toLowerCase() : "";
  return s === "jpeg" || s === "jpg" ? "jpeg" : s === "webp" ? "webp" : "png";
};
export const mimeForFormat = (f: ScreenshotFormat) => `image/${f}`;
export const stripDataUrl = (d: string) =>
  d.startsWith("data:") && d.includes(",") ? d.slice(d.indexOf(",") + 1) : d;

export function imageDimensions(base64: string) {
  const buf = Buffer.from(base64, "base64");
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50)
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let o = 2; o + 9 < buf.length;) {
      if (buf[o] !== 0xff) {
        o += 1;
        continue;
      }
      if (buf[o + 1]! >= 0xc0 && buf[o + 1]! <= 0xc3)
        return { height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7) };
      const len = buf.readUInt16BE(o + 2);
      if (len <= 0) break;
      o += 2 + len;
    }
  }
  return { width: 0, height: 0 };
}

export function normalizeScreenshotResult(
  payload: unknown,
  requested: ScreenshotFormat,
  context: string,
  allowFile = false,
): ScreenshotResult {
  const cands = isRecord(payload)
    ? [payload, payload.screenshot, payload.image, payload.data, payload.result]
    : [payload];
  let data: string | undefined;
  let meta = isRecord(payload) ? payload : undefined;
  for (const c of cands) {
    if (typeof c === "string" && c.trim()) {
      data = c.trim();
      break;
    }
    const s = isRecord(c)
      ? pickStr(c, "data base64 imageBase64 pngBase64 image screenshot")
      : undefined;
    if (s) {
      data = s;
      meta = c as Record<string, unknown>;
      break;
    }
  }
  if (!data && allowFile && meta) {
    const fp = pickStr(meta, "path file");
    if (fp) data = readFileSync(fp).toString("base64");
  }
  if (!data) throw intErr(`${context}: no screenshot data.`);
  const stripped = stripDataUrl(data);
  assertNoChallengeDeep(meta ? { ...meta, data: undefined } : undefined);
  const mime = meta ? pickStr(meta, "mimeType mime") : undefined;
  const d = meta?.format;
  const format: ScreenshotFormat =
    d === "png" || d === "jpeg" || d === "webp"
      ? d
      : mime?.includes("jp")
        ? "jpeg"
        : mime?.includes("webp")
          ? "webp"
          : requested;
  const dims = imageDimensions(stripped);
  const dim = (k: string, fb: number) =>
    Math.max(0, Math.trunc((meta ? pickNum(meta, k) : undefined) ?? fb));
  return {
    data: stripped,
    mimeType: mime ?? mimeForFormat(format),
    format,
    width: dim("width w", dims.width),
    height: dim("height h", dims.height),
  };
}

export function parseJsonLoose(text: string): unknown {
  const t = text.trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t) as unknown;
  } catch {}
  for (let i = 0; i < t.length; i += 1) {
    if (t[i] !== "{" && t[i] !== "[") continue;
    const end = t.lastIndexOf(t[i] === "{" ? "}" : "]");
    if (end > i) {
      try {
        return JSON.parse(t.slice(i, end + 1)) as unknown;
      } catch {}
    }
  }
  return undefined;
}

const TREE_EXTRA_INT = new Set(
  "hyperlink textfield edit entry textentry searchfield radiobutton tabitem pagetab listitem menu menubutton togglebutton pushbutton splitbutton spinner popupbutton cell".split(
    " ",
  ),
);
const isTreeInt = (rk: string) => INTERACTIVE_ROLES.has(rk) || TREE_EXTRA_INT.has(rk);
const TREE_CONTAINER = new Set(
  "window application app group panel pane frame section filler document rootwebarea webarea browser view container generic region toolbar statusbar tablist tabpanel tree table grid row column columns list dialog alert sheet popup scrollpane splitter unknown element".split(
    " ",
  ),
);
const TREE_FLAGS = new Set(
  "disabled focused hasfocus selected expanded collapsed settable checked pressed required invalid readonly editable active enabled offscreen visible hidden".split(
    " ",
  ),
);
const MULTI_WORD_RE =
  /^(?:menu bar item|pop up button|popup button|check box|combo box|radio button|toggle button|split button|push button|text field|text area|text entry|static text|search field|password text|menu item|menu bar|menu button|tab group|page tab|tab item|list item|tree item|data item|title bar|tool bar|progress bar|scroll pane|scroll bar|header item|column header|row header|table cell|tab panel|tab list|data grid|image map|status bar|group box|radio group|split pane|popup window|help tag)(?=[\s"]|$)/i;
const SKIP_TREE_RE =
  /^(?:no change in the accessibility tree\b|changes since the previous snapshot\b|app=.*\(\s*pid\s+\d+\s*\)|window:\s*".*",\s*app:|showing element \d+ and its descendants\.?$|selected text:\s*\[|the focused ui element is\b|\d+ of \d+ elements match\b|showing the first \d+ of \d+ elements\.?$|no elements match\b|focused(?:\s+element)?\s*:|[^\n]*inactive browser tabs omitted|\.\.\.\s+[\s\S]*more not shown)/i;
const OCU_SKIP_RE =
  /^(?:App=|Window:|Selected text:|The focused UI element is\b|Screenshot (?:omitted|unavailable)|Accessibility omitted|---|Popup window|\[Accessibility tree truncated|\[Focus search incomplete|Help:)/;
const OCU_FRAME_RE =
  /Frame:\s*(?:\{\s*x:\s*(-?[\d.]+),\s*y:\s*(-?[\d.]+),\s*width:\s*(-?[\d.]+),\s*height:\s*(-?[\d.]+)\s*\}|x=(-?[\d.]+),\s*y=(-?[\d.]+),\s*w=(-?[\d.]+),\s*h=(-?[\d.]+))/;
const VALUE_RE =
  /"(?:[^"\\]|\\.)*"|value\s*=\s*(?:"((?:[^"\\]|\\.)*)"|(\S+))|(?:^|,\s*)value\s*:\s*("(?:[^"\\]|\\.)*"|[^,]*?)(?=,\s*(?:text|secondary actions|primary action)\s*:|$)/gi;
const TRAIL_RE = /"(?:[^"\\]|\\.)*"|,\s*(?:text|secondary actions|primary action)\s*:.*$/i;

function stripFlags(text: string): [string, boolean, boolean] {
  if (!text.includes("(")) return [text.trim(), false, false];
  let disabled = false;
  let focused = false;
  const clean = text.replace(/"(?:[^"\\]|\\.)*"|\(([^()]+)\)/g, (m, g?: string) => {
    if (!g) return m;
    const toks = g
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (!toks.length || !toks.every((t) => TREE_FLAGS.has(t))) return m;
    if (toks.includes("disabled")) disabled = true;
    if (toks.includes("focused") || toks.includes("hasfocus")) focused = true;
    return "";
  });
  return [clean.trim(), disabled, focused];
}

const splitRole = (body: string): [string, string] => {
  const m = MULTI_WORD_RE.exec(body) ?? /^([^\s"]+)/.exec(body);
  return [stripAx(m ? m[0].trim() : "element"), m ? body.slice(m[0].length).trim() : body];
};

export function parseOrcaTreeText(
  treeText: string,
  onIndex?: IndexSink,
  ocuActions?: Map<string, string[]>,
): A11yNode[] {
  const roots: A11yNode[] = [];
  const stack: StackEntry[] = [];
  for (const rawLine of treeText.split(/\r?\n/)) {
    let indent = 0;
    let pos = 0;
    while (rawLine[pos] === " " || rawLine[pos] === "\t") indent += rawLine[pos++] === "\t" ? 4 : 1;
    let text = rawLine.slice(pos).trim();
    if (!text || (ocuActions ? OCU_SKIP_RE.test(text) : SKIP_TREE_RE.test(text))) continue;
    if (ocuActions) {
      const m = /^(\d+)\s+(.*)$/.exec(text);
      if (!m) continue;
      const key = String(+m[1]!);
      const [role, initRest] = splitRole(m[2]!.trim());
      let sec: string[] = [];
      let rect: A11yRect | undefined;
      let value: string | undefined;
      const rest = initRest
        .replace(
          /(?:^|,\s*|\s+)Secondary Actions:\s*(.*?)(?=\s+,?\s*Frame:|$)/,
          (_s, a: string) => (
            (sec = a
              .split(/,\s*/)
              .map((s) => s.trim())
              .filter(Boolean)),
            ""
          ),
        )
        .replace(
          OCU_FRAME_RE,
          (_s, x1, y1, w1, h1, x2, y2, w2, h2) => (
            (rect = { x: +(x1 ?? x2), y: +(y1 ?? y2), width: +(w1 ?? w2), height: +(h1 ?? h2) }),
            ""
          ),
        )
        .replace(
          /(?:^|,\s*|\s+)Value:\s*(.*?)(?=\s+(?:Help|URL|ID|Placeholder|Frame|Secondary Actions):|$)/,
          (_s, v: string) => ((value = v.trim()), ""),
        );
      const [clean, disabled, focused] = stripFlags(rest);
      const name = clean.replace(/(?:^|,\s*|\s)ID:\s*\S+/g, "").replace(/^[\s,]+|[\s,]+$/g, "");
      if (sec.length) ocuActions.set(key, sec);
      pushNode(
        roots,
        stack,
        indent,
        compact({
          role,
          key,
          interactive: isTreeInt(roleKey(role)) || sec.length > 0,
          name: name || undefined,
          value: value || undefined,
          disabled: disabled || undefined,
          focused: focused || undefined,
          rect,
        }),
      );
      continue;
    }
    text = text.replace(/^[~+]\s*/, "");
    if (/^-\s*\[?\d/.test(text)) continue;
    const im = /^(?:\[(\d+)\]\s*|(\d+)\s*:\s*|(\d+)\s+)(.*)$/.exec(text);
    const index = im ? parseInt((im[1] ?? im[2] ?? im[3])!, 10) : undefined;
    const [clean, disabled, focused] = stripFlags((im ? im[4]! : text).trim());
    if (!clean) continue;
    const [role, rawRest] = splitRole(clean);
    let rest = rawRest;
    let value: string | undefined;
    if (/value\s*[:=]/i.test(rest)) {
      rest = rest
        .replace(VALUE_RE, (m, qv?: string, sv?: string, cv?: string) => {
          if (qv == null && sv == null && cv == null) return m;
          const v = qv != null ? unesc(qv) : (sv ?? (cv ? unquote(cv.trim()) : undefined));
          if (v) value = v;
          return " ";
        })
        .trim();
    }
    const qm = /^"((?:[^"\\]|\\.)*)"/.exec(rest);
    const name = qm
      ? unesc(qm[1]!).trim()
        ? unesc(qm[1]!)
        : undefined
      : rest
        ? (rest.includes(",") ? rest.replace(TRAIL_RE, (m) => (m[0] === '"' ? m : "")) : rest)
            .trim()
            .replace(/,$/, "")
            .trim() || undefined
        : undefined;
    const rk = roleKey(role);
    const node: A11yNode = {
      role,
      interactive: isTreeInt(rk) || (index != null && !TREE_CONTAINER.has(rk)),
    };
    if (name != null) node.name = name;
    if (value != null) node.value = value;
    if (disabled) node.disabled = true;
    if (focused) node.focused = true;
    if (index != null) {
      node.key = `cli-index-${index}`;
      onIndex?.(node.key, index);
    }
    pushNode(roots, stack, indent, node);
  }
  return roots;
}

export function cachedByExec<T>(
  cache: WeakMap<ExecCommandFn, Map<string, Promise<T>>>,
  exec: ExecCommandFn,
  key: string,
  compute: () => Promise<T>,
) {
  let per = cache.get(exec);
  if (!per) cache.set(exec, (per = new Map()));
  let p = per.get(key);
  if (!p) per.set(key, (p = compute()));
  return p;
}
const execProbeCache = new WeakMap<ExecCommandFn, Map<string, Promise<boolean>>>();
export const cachedExecProbe = (exec: ExecCommandFn, key: string, probe: () => Promise<boolean>) =>
  cachedByExec(execProbeCache, exec, key, probe);
