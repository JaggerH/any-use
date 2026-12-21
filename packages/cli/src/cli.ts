import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import * as C from "@omni-use/core";
import { badArg, compact, errMsg, intErr } from "@omni-use/core";
import { startHttpServer, startStdioServer } from "@omni-use/mcp";
import {
  RELAY_DEFAULT_HOST,
  RELAY_DEFAULT_PORT,
  startRelayServer,
  type RunningRelayServer,
} from "@omni-use/relay";
import { buildDoctorReport, registerDefaultDrivers, type DoctorReportData } from "./assembly.js";
import {
  SKILL_AGENTS,
  installSkill,
  isSkillAgent,
  readSkillContent,
  type SkillAgent,
} from "./skills.js";

export const CLI_VERSION = "0.1.0";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  onRelayServer?: (running: RunningRelayServer) => void;
}
type Parsed = [string[], Record<string, unknown>, Record<string, unknown>, string[]];

const GLOBAL = new Set(["json", "mock", "cdp-url", "relay"]);

function parseArgs(argv: string[], specStr: string): Parsed {
  const specs = new Map<string, [string, string, string]>();
  for (const raw of specStr.split(/\s+/).filter(Boolean)) {
    const [, name, alias, kind = "", dest] =
      /^([a-z-]+)(?:\|([a-z]))?([?#])?(?:>([A-Za-z]+))?$/.exec(raw)!;
    const e: [string, string, string] = [
      name!,
      kind,
      dest ?? name!.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()),
    ];
    specs.set(`--${name}`, e);
    if (alias) specs.set(`-${alias}`, e);
  }
  const pos: string[] = [];
  const g: Record<string, unknown> = {};
  const o: Record<string, unknown> = {};
  const relays: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith("-") || tok === "-") {
      pos.push(tok);
      continue;
    }
    const eq = tok.startsWith("--") ? tok.indexOf("=") : -1;
    const key = eq >= 0 ? tok.slice(0, eq) : tok;
    const inline = eq >= 0 ? tok.slice(eq + 1) : undefined;
    const spec = specs.get(key);
    if (!spec) throw badArg(`Unknown option "${key}"`);
    const [name, kind, dest] = spec;
    const dst = GLOBAL.has(name) ? g : o;
    if (kind === "?") {
      if (inline != null && inline !== "true" && inline !== "false")
        throw badArg(`"${key}" is boolean`);
      dst[dest] = inline !== "false";
      continue;
    }
    const val = inline ?? argv[++i];
    if (val == null) throw badArg(`"${key}" requires value`);
    if (name === "relay") relays.push(val);
    else if (kind === "#") {
      const n = Number(val.trim());
      if (!val.trim() || !Number.isInteger(n)) throw badArg(`--${name} must be an integer`);
      dst[dest] = n;
    } else dst[dest] = val;
  }
  return [pos, g, o, relays];
}

const needPos = (pos: string[], idx: number, msg: string) => {
  if (!pos[idx]) throw badArg(msg);
  return pos[idx]!;
};
const checkPort = (o: Record<string, unknown>, def: number) => {
  const v = (o.port as number | undefined) ?? def;
  if (v < 0 || v > 65535) throw badArg(`--port must be between 0 and 65535, got ${v}`);
  return v;
};

const emit = (io: CliIO, s: string) => io.stdout(s.endsWith("\n") ? s : `${s}\n`);
const emitJson = (io: CliIO, env: C.OmniEnvelope<unknown>) =>
  emit(io, JSON.stringify(env, null, 2));
function emitFail(io: CliIO, env: C.OmniFailureEnvelope, json: boolean) {
  if (json) emitJson(io, env);
  else {
    const e = env.error;
    io.stderr(
      `error${env.target ? ` [${env.target}]` : ""} [${e.code}]: ${e.message}\n${e.hint ? `hint: ${e.hint}\n` : ""}(retryable=${e.retryable}, sideEffectDelivered=${e.sideEffectDelivered})\n`,
    );
  }
  return 1;
}
function finish<T>(
  io: CliIO,
  env: C.OmniEnvelope<T>,
  json: boolean,
  render: (ok: C.OmniEnvelope<T> & { ok: true }) => void,
) {
  if (!env.ok) return emitFail(io, env, json);
  if (json) emitJson(io, env);
  else render(env);
  return 0;
}

const envPath = (io: CliIO, key: string, file: string) =>
  io.env[key]?.trim() || join(io.homeDir, ".omni-use", file);

function makeRouter(io: CliIO, g: Record<string, unknown>, relays: string[], withDrivers = true) {
  const leaseManager = new C.SessionLeaseManager({
    store: new C.FileLeaseStore(envPath(io, "OMNI_USE_SESSIONS_FILE", "sessions.json")),
  });
  const snapshotCacheStore = new C.FileSnapshotCacheStore(
    envPath(io, "OMNI_USE_SNAPSHOT_CACHE_FILE", "snapshot-cache.json"),
  );
  if (withDrivers && g.mock === true) {
    return C.createMockRouter({
      leaseManager,
      store: new C.FileMockStateStore(envPath(io, "OMNI_USE_MOCK_STATE_FILE", "mock-state.json")),
      snapshotCacheStore,
    });
  }
  const router = new C.OmniRouter({ leaseManager, snapshotCacheStore });
  if (withDrivers)
    registerDefaultDrivers(
      router,
      io,
      compact({
        cdpUrl: g.cdpUrl as string | undefined,
        relayFlags: relays.length ? relays : undefined,
      }),
    );
  return router;
}

const HELP_TEXT = `omni-use ${CLI_VERSION} — Browser, Desktop, Android and iOS automation
Usage: omni-use <command> [options] | Core loop: targets -> snapshot -> act -> wait -> snapshot
Commands: targets | snapshot | act | wait | screenshot | session | doctor | relay serve | skills print|install | omni-use mcp
Options: --json --mock --session <id> --cdp-url <url> --relay <host=url[,token=...]> -h/--help --version
`;
const T_OPTS = "json? mock? session>sessionId cdp-url relay";
const fmtLease = (l: C.SessionLease) =>
  `${l.sessionId} on ${l.target}${l.owner ? ` (owner: ${l.owner})` : ""} — expires ${new Date(l.expiresAt).toISOString()}`;

function renderTargets(io: CliIO, data?: C.TargetsData) {
  const list = data?.targets ?? [];
  if (!list.length) return emit(io, "No targets found. Pass --mock for MockDriver.");
  for (const t of list)
    emit(io, [t.target, t.title ?? "-", t.url, t.active && "[active]"].filter(Boolean).join("\t"));
  if (!data?.capabilities || !Object.keys(data.capabilities).length) return;
  emit(io, "capabilities:");
  for (const [s, c] of Object.entries(data.capabilities)) {
    if (!c) continue;
    const fl = (["snapshot", "act", "wait", "screenshot", "targets"] as const).filter((k) => c[k]);
    const pm =
      c.permissions &&
      Object.entries(c.permissions)
        .map(([k, v]) => `${k}:${v}`)
        .join(",");
    emit(
      io,
      [
        `  ${s}: ${fl.join(" ")}`,
        c.actions?.length && `actions=${c.actions.join(",")}`,
        pm && `permissions=${pm}`,
      ]
        .filter(Boolean)
        .join(" | "),
    );
  }
}

export function formatDoctorReport(data: DoctorReportData): string {
  const rows = [
    ["SURFACE", "STATUS", "ENGINE", "INSTALL / DETAIL"],
    ...C.SURFACES.map((s) => {
      const r = data.surfaces[s];
      return [
        s,
        r.status,
        r.engine,
        (r.ready ? (r.notes ?? "Ready") : (r.installCommand ?? r.error ?? "Not installed."))
          .replace(/\s+/g, " ")
          .trim(),
      ];
    }),
  ];
  const w = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i]!.length)));
  const relays = Object.values(data.relays);
  const rLines = relays.length
    ? [
        "Relays:",
        ...relays.map((r) =>
          [
            `  ${r.host}`,
            r.status,
            r.url,
            r.version && `version=${r.version}`,
            r.surfaces && `surfaces=${r.surfaces.join(",")}`,
            r.error && `error=${r.error}`,
          ]
            .filter(Boolean)
            .join("  "),
        ),
      ]
    : ["Relays: none configured (set OMNI_USE_RELAYS or pass --relay <host>=<url>)"];
  return [
    `omni-use doctor ${data.version}`,
    `Node v${data.node.version} (${data.node.required} required): ${data.node.ok ? "OK" : "Unsupported"}`,
    "",
    ...rows.map((r) =>
      r
        .map((c, i) => (i < 3 ? c.padEnd(w[i]!) : c))
        .join("  ")
        .trimEnd(),
    ),
    "",
    ...rLines,
  ].join("\n");
}

function bindShutdown(close: () => Promise<void>) {
  let closing = false;
  const stop = () => {
    if (!closing && (closing = true)) void close().finally(() => process.exit(0));
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);
}

type CmdDef = [string, (io: CliIO, p: Parsed, json: boolean) => Promise<number>];
const rCmd = <T>(
  spec: string,
  call: (r: C.OmniRouter, pos: string[], o: Record<string, unknown>) => Promise<C.OmniEnvelope<T>>,
  render: (io: CliIO, ok: C.OmniEnvelope<T> & { ok: true }) => void,
  withDrivers = true,
): CmdDef => [
  spec,
  async (io, [pos, g, o, relays], json) =>
    finish(io, await call(makeRouter(io, g, relays, withDrivers), pos, o), json, (ok) =>
      render(io, ok),
    ),
];

const COMMANDS: Record<string, CmdDef> = {
  targets: rCmd(
    `${T_OPTS} surface capabilities?>includeCapabilities`,
    (r, _pos, o) => r.targets(o as C.TargetsOptions),
    (io, ok) => renderTargets(io, ok.data),
  ),
  snapshot: rCmd(
    `${T_OPTS} interactive|i? query max-nodes# full-tree?`,
    (r, pos, o) => r.snapshot(needPos(pos, 0, "snapshot requires <target>"), o),
    (io, ok) => emit(io, ok.snapshot?.text || "(empty accessibility tree)"),
  ),
  act: rCmd(
    `${T_OPTS} ref text url key direction amount# foreground?`,
    (r, pos, o) =>
      r.act(needPos(pos, 0, "act requires <target> and <kind>"), {
        kind: needPos(pos, 1, "act requires <target> and <kind>"),
        ...o,
      }),
    (io, ok) => {
      const d = ok.data!;
      emit(
        io,
        `ok ${d.kind}${d.ref ? ` ${d.ref}` : ""}: ${d.message ?? "done"} (sideEffectDelivered=${d.sideEffectDelivered})`,
      );
    },
  ),
  wait: rCmd(
    `${T_OPTS} text gone enabled timeout#>timeoutMs`,
    (r, pos, o) => r.wait(needPos(pos, 0, "wait requires <target>"), o),
    (io, ok) =>
      emit(io, `wait satisfied in ${ok.data!.elapsedMs}ms: ${ok.data!.conditions.join(", ")}`),
  ),
  screenshot: [
    `${T_OPTS} out full-page? format`,
    async (io, [pos, g, o, relays], json) => {
      const { out, ...req } = o as { out?: string } & C.ScreenshotRequest & { sessionId?: string };
      const env = await makeRouter(io, g, relays).screenshot(
        needPos(pos, 0, "screenshot requires <target>"),
        req,
      );
      if (!env.ok) return emitFail(io, env, json);
      const data = env.data!;
      const outPath = out
        ? isAbsolute(out)
          ? out
          : resolve(io.cwd, out)
        : resolve(io.cwd, `omni-use-screenshot.${data.format}`);
      const buf = Buffer.from(data.data, "base64");
      try {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, buf);
      } catch (e) {
        throw intErr(`Write ${outPath} failed: ${errMsg(e)}`);
      }
      if (json) emitJson(io, { ...env, data: { ...data, savedTo: outPath } });
      else
        emit(
          io,
          `Saved screenshot to ${outPath} (${data.format}, ${data.width}x${data.height}, ${buf.length} bytes)`,
        );
      return 0;
    },
  ],
  session: rCmd(
    "json? owner session>sessionId ttl#>ttlMs force?",
    (r, pos, o) =>
      r.session({
        op: needPos(pos, 0, "session requires <op>"),
        ...(pos[1] ? { target: pos[1] } : {}),
        ...o,
      }),
    (io, ok) => {
      const d = ok.data;
      if (d?.lease)
        emit(io, `${d.active ? "Active lease" : "Lease released"}: ${fmtLease(d.lease)}`);
      else if (d?.leases)
        emit(io, d.leases.length ? d.leases.map(fmtLease).join("\n") : "No active session leases.");
      else emit(io, `No active lease${ok.target ? ` for ${ok.target}` : ""}.`);
    },
    false,
  ),
  skills: [
    "json? agent dir",
    async (io, [pos, , o], json) => {
      if (pos[0] === "print") return (io.stdout(readSkillContent()), 0);
      if (pos[0] !== "install") throw badArg(`Unknown skills subcommand "${pos[0] ?? ""}"`);
      const agent = (o.agent as string | undefined) ?? "generic";
      if (!isSkillAgent(agent))
        throw badArg(`Unknown agent "${agent}"`, `Use: ${SKILL_AGENTS.join(", ")}`);
      const res = installSkill(
        agent as SkillAgent,
        compact({ dir: o.dir as string | undefined, cwd: io.cwd, homeDir: io.homeDir }),
      );
      if (json) emitJson(io, { ok: true, data: res });
      else emit(io, `Installed omni-use skill to ${res.path}`);
      return 0;
    },
  ],
  doctor: [
    "json?",
    async (io, _p, json) =>
      finish(io, await buildDoctorReport(io, { version: CLI_VERSION }), json, (ok) =>
        emit(io, formatDoctorReport(ok.data!)),
      ),
  ],
  mcp: [
    "transport host port# mock? cdp-url relay",
    async (io, [, g, o, relays]) => {
      const tr = (o.transport as string | undefined) ?? "stdio";
      if (tr !== "stdio" && tr !== "http") throw badArg(`Unknown transport "${tr}"`);
      const router = makeRouter(io, g, relays);
      if (tr === "stdio") return (await startStdioServer(router), 0);
      const run = await startHttpServer(router, {
        host: (o.host as string) ?? "127.0.0.1",
        port: checkPort(o, 8765),
      });
      io.stderr(`omni-use MCP HTTP listening on ${run.url}\n`);
      bindShutdown(() => run.close());
      return 0;
    },
  ],
  relay: [
    "host port# token allow-insecure-localhost? mock? cdp-url relay",
    async (io, [pos, g, o, relays]) => {
      if (pos[0] !== "serve") throw badArg(`Unknown relay subcommand "${pos[0] ?? ""}"`);
      const run = await startRelayServer(
        makeRouter(io, g, relays),
        compact({
          host: (o.host as string) ?? RELAY_DEFAULT_HOST,
          port: checkPort(o, RELAY_DEFAULT_PORT),
          allowInsecureLocalhost: o.allowInsecureLocalhost === true,
          env: io.env,
          token: (o.token as string) || undefined,
        }),
      );
      emit(io, `omni-use relay listening on ${run.url}\nhealth: GET ${run.url}/health`);
      if (io.onRelayServer) io.onRelayServer(run);
      else bindShutdown(() => run.close());
      return 0;
    },
  ],
};

export async function runCli(argv: string[], ioIn: Partial<CliIO> = {}): Promise<number> {
  const io: CliIO = compact({
    stdout: ioIn.stdout ?? ((t: string) => process.stdout.write(t)),
    stderr: ioIn.stderr ?? ((t: string) => process.stderr.write(t)),
    cwd: ioIn.cwd ?? process.cwd(),
    env: ioIn.env ?? process.env,
    homeDir: ioIn.homeDir ?? os.homedir(),
    onRelayServer: ioIn.onRelayServer,
  });
  const first = argv[0];
  if (!first || first === "help" || argv.includes("--help") || argv.includes("-h"))
    return (io.stdout(HELP_TEXT), 0);
  if (first === "--version" || first === "-v" || first === "version")
    return (emit(io, CLI_VERSION), 0);
  const cmd = COMMANDS[first];
  if (!cmd) return (io.stderr(`error [invalid_argument]: Unknown command "${first}".\n`), 1);
  const rest = argv.slice(1);
  const wantJson = rest.includes("--json") || rest.includes("--json=true");
  try {
    const p = parseArgs(rest, cmd[0]);
    return await cmd[1](io, p, p[1].json === true);
  } catch (error) {
    const target = /^(?:snapshot|act|wait|screenshot)$/.test(first)
      ? rest.find((t) => !t.startsWith("-"))
      : undefined;
    return emitFail(io, C.toErrorEnvelope(error, target), wantJson);
  }
}
