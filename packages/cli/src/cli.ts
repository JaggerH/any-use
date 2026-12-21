import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  FileLeaseStore, FileMockStateStore, FileSnapshotCacheStore, OmniError, OmniRouter, SessionLeaseManager, createMockRouter, errorEnvelope, toErrorEnvelope, type OmniEnvelope, type OmniFailureEnvelope, type SessionData, type SessionLease, type Surface, type TargetsData, type WaitResult
} from "@omni-use/core";
import { startHttpServer, startStdioServer } from "@omni-use/mcp";
import { RELAY_DEFAULT_HOST, RELAY_DEFAULT_PORT, startRelayServer, type RunningRelayServer } from "@omni-use/relay";
import { buildDoctorReport, registerDefaultDrivers, type DoctorReportData } from "./assembly.js";
import { SKILL_AGENTS, installSkill, isSkillAgent, readSkillContent, type SkillAgent } from "./skills.js";

export const CLI_VERSION = "0.1.0";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  onRelayServer?: (running: RunningRelayServer) => void;
}
type IOInput = Partial<CliIO>;

function createIO(io: IOInput = {}): CliIO {
  return {
    stdout: io.stdout ?? ((text) => process.stdout.write(text)), stderr: io.stderr ?? ((text) => process.stderr.write(text)), cwd: io.cwd ?? process.cwd(), env: io.env ?? process.env, homeDir: io.homeDir ?? os.homedir(), ...(io.onRelayServer !== undefined ? { onRelayServer: io.onRelayServer } : {})
  };
}

interface OptionSpec {
  name: string;
  alias?: string;
  type: "boolean" | "string";
}
interface ParsedArgs {
  positionals: string[];
    flags: Map<string, string | boolean>;
  lists: Map<string, string[]>;
  error?: string;
}

function parseArgs(argv: string[], specs: OptionSpec[]): ParsedArgs {
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  const byAlias = new Map(specs.filter((spec) => spec.alias !== undefined).map((spec) => [spec.alias as string, spec]));
  const positionals: string[] = [];
    const flags = new Map<string, string | boolean>();
  const lists = new Map<string, string[]>(); let error: string | undefined
  const setError = (message: string): void => {
    if (error === undefined) error = message;
  }; const recordString = (name: string, value: string): void => {
    const existing = lists.get(name); if (existing === undefined) lists.set(name, [value]);
    else existing.push(value);
  }; for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string; if (token === "--") {
      for (let j = i + 1; j < argv.length; j += 1) positionals.push(argv[j] as string);
      break;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      const name = eq >= 0 ? body.slice(0, eq) : body;
      const inline = eq >= 0 ? body.slice(eq + 1) : undefined
      const spec = byName.get(name); if (spec === undefined) {
        setError(`Unknown option "--${name}"`);
        continue;
      }
      if (spec.type === "boolean") {
        if (inline !== undefined && inline !== "true" && inline !== "false") {
          setError(`Option "--${name}" is a boolean flag`);
          continue;
        }
        flags.set(name, inline === undefined ? true : inline === "true");
      } else if (inline !== undefined) {
        flags.set(name, inline); recordString(name, inline);
      } else {
        const next = argv[i + 1]; if (next === undefined) {
          setError(`Option "--${name}" requires a value`);
          continue;
        }
        flags.set(name, next); recordString(name, next); i += 1;
      }
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const alias = token.slice(1); const spec = byAlias.get(alias); if (spec === undefined) {
        setError(`Unknown option "-${alias}"`);
        continue;
      }
      if (spec.type === "boolean") flags.set(spec.name, true);
      else {
        const next = argv[i + 1]; if (next === undefined) {
          setError(`Option "-${alias}" requires a value`);
          continue;
        }
        flags.set(spec.name, next); recordString(spec.name, next); i += 1;
      }
      continue;
    }
    positionals.push(token);
  }
  return error !== undefined ? { positionals, flags, lists, error } : { positionals, flags, lists };
}

const getString = (parsed: ParsedArgs, name: string): string | undefined => {
  const value = parsed.flags.get(name); return typeof value === "string" ? value : undefined
}; const getStrings = (parsed: ParsedArgs, name: string): string[] => parsed.lists.get(name) ?? []; const getBool = (parsed: ParsedArgs, name: string): boolean => parsed.flags.get(name) === true;

function emit(io: CliIO, line: string): void {
  io.stdout(line.endsWith("\n") ? line : `${line}\n`);
}
function emitJson(io: CliIO, envelope: OmniEnvelope<unknown>): void { emit(io, JSON.stringify(envelope, null, 2)); }
function emitFailureHuman(io: CliIO, envelope: OmniFailureEnvelope): void {
  const { error } = envelope;
  const target = envelope.target !== undefined ? ` [${envelope.target}]` : "";
  io.stderr(`error${target} [${error.code}]: ${error.message}\n`);
  if (error.hint !== undefined) io.stderr(`hint: ${error.hint}\n`);
  io.stderr(`(retryable=${String(error.retryable)}, sideEffectDelivered=${error.sideEffectDelivered})\n`);
}
function finishEnvelope(io: CliIO, envelope: OmniEnvelope<unknown>, json: boolean, renderSuccess: () => void): number {
  if (envelope.ok) {
    if (json) emitJson(io, envelope);
    else renderSuccess(); return 0;
  }
  if (json) emitJson(io, envelope);
  else emitFailureHuman(io, envelope); return 1;
}
function failure(code: OmniError["code"], message: string, hint?: string, target?: string): OmniFailureEnvelope { return errorEnvelope(new OmniError(code, message, hint !== undefined ? { hint } : {}).toPayload(), target); }
function finishError(io: CliIO, envelope: OmniFailureEnvelope, json: boolean): number {
  if (json) emitJson(io, envelope);
  else emitFailureHuman(io, envelope); return 1;
}
function parseInteger(value: string, name: string): number {
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new OmniError("invalid_argument", `${name} must be an integer, got "${value}"`);
  }
  return parsed;
}
const envPath = (io: CliIO, key: string, fallback: string): string => {
  const override = io.env[key];
  return override !== undefined && override.trim() !== "" ? override : join(io.homeDir, ".omni-use", fallback);
}; const sessionsFilePath = (io: CliIO): string => envPath(io, "OMNI_USE_SESSIONS_FILE", "sessions.json"); const mockStatePath = (io: CliIO): string => envPath(io, "OMNI_USE_MOCK_STATE_FILE", "mock-state.json");
const snapshotCachePath = (io: CliIO): string => envPath(io, "OMNI_USE_SNAPSHOT_CACHE_FILE", "snapshot-cache.json");

export interface CliRouterOptions {
  cdpUrl?: string;
  relayFlags?: string[];
}

function createBaseRouter(io: CliIO): OmniRouter {
  return new OmniRouter({
    leaseManager: new SessionLeaseManager({ store: new FileLeaseStore(sessionsFilePath(io)) }), snapshotCacheStore: new FileSnapshotCacheStore(snapshotCachePath(io))
  });
}

function createRouter(io: CliIO, mock: boolean, options: CliRouterOptions = {}): OmniRouter {
  const leaseManager = new SessionLeaseManager({ store: new FileLeaseStore(sessionsFilePath(io)) });
  const snapshotCacheStore = new FileSnapshotCacheStore(snapshotCachePath(io));
  if (mock) return createMockRouter({ leaseManager, store: new FileMockStateStore(mockStatePath(io)), snapshotCacheStore });
  const router = new OmniRouter({ leaseManager, snapshotCacheStore }); registerDefaultDrivers(router, io, {
    ...(options.cdpUrl !== undefined ? { cdpUrl: options.cdpUrl } : {}), ...(options.relayFlags !== undefined ? { relayFlags: options.relayFlags } : {})
  }); return router;
}

function routerFromParsed(io: CliIO, parsed: ParsedArgs, json: boolean, target?: string): OmniRouter | number {
  const cdpUrl = getString(parsed, "cdp-url"); const relayFlags = getStrings(parsed, "relay"); try {
    return createRouter(io, getBool(parsed, "mock"), {
      ...(cdpUrl !== undefined ? { cdpUrl } : {}), ...(relayFlags.length > 0 ? { relayFlags } : {})
    });
  } catch (error) { finishError(io, toErrorEnvelope(error, target), json); return 1; }
}

const HELP_TEXT = `omni-use ${CLI_VERSION} — one execution surface for Browser, Desktop, Android and iOS

Usage: omni-use <command> [options]

Core loop: targets -> snapshot -> act -> wait -> snapshot

Commands:
  targets [--surface <surface>] [--capabilities] [--json] [--mock]
  snapshot <target> [-i|--interactive] [--query <text>] [--max-nodes <n>] [--full-tree] [--json] [--mock]
  act <target> <kind> [--ref @e1] [--text <text>] [--url <url>] [--key <key>]
      [--direction up|down|left|right] [--amount <px>] [--foreground] [--json] [--mock]
  wait <target> [--text <text>] [--gone <text>] [--enabled @e1|<text>] [--timeout <ms>] [--json] [--mock]
  screenshot <target> [--out <file>] [--full-page] [--format png|jpeg|webp] [--json] [--mock]
  session <acquire|release|list|status> [target] [--owner <name>] [--session <id>] [--ttl <ms>] [--force] [--json]
  doctor [--json]
  relay serve [--host 127.0.0.1] [--port 8766] [--token <token>] [--allow-insecure-localhost] [--mock]
  skills print | skills install [--agent claude|codex|orca|generic] [--dir <path>] [--json]
  mcp [--transport stdio|http] [--host 127.0.0.1] [--port 8765] [--mock]
      Start the strict 6-tool MCP server: omni-use mcp (stdio) or omni-use mcp --transport http.

Common options:
  --json          Print the unified JSON envelope (exit 0 on ok, exit 1 on error)
  --mock          Use the offline MockDriver (browser + desktop)
  --session <id>  Pass a session lease id to target commands (snapshot/act/wait/screenshot)
  --cdp-url <url> Pass a Chrome/Edge CDP URL to the browser driver (or OMNI_USE_CDP_URL)
  --relay <host=url[,token=<token>]>  Route remote:<host>/<target> via an HTTP relay
  -h, --help      Show this help
  --version       Show the version

Environment:
  OMNI_USE_BROWSER_ENGINE=agent-browser|chrome-devtools-mcp
  OMNI_USE_CDP_URL=http://127.0.0.1:9222
  OMNI_USE_RELAYS={"cortana":{"url":"http://cortana:8766","token":"..."}}

Examples:
  omni-use targets --mock --json
  omni-use doctor --json
  omni-use relay serve --host 127.0.0.1 --port 8766 --token s3cret
  omni-use snapshot browser:chrome:1 --mock -i --json
  omni-use act browser:chrome:1 click --ref @e1 --mock --json
  omni-use act desktop:app/Notes right-click --ref @e1 --mock --json
  omni-use wait browser:chrome:1 --text "Order placed" --mock --json
  omni-use skills install --agent claude
`;

const COMMON_TARGET_SPECS: OptionSpec[] = [
  { name: "json", type: "boolean" }, { name: "mock", type: "boolean" }, { name: "session", type: "string" }, { name: "cdp-url", type: "string" }, { name: "relay", type: "string" }
];

function renderTargets(io: CliIO, data: TargetsData | undefined,): void {
  const targets = data?.targets ?? [];
    if (targets.length === 0) {
    emit(io, "No targets found. Pass --mock to explore the offline MockDriver, or use a build with native drivers.");
    return;
  }
    for (const target of targets) {
    const details = [target.target, target.title ?? "-"];
    if (target.url !== undefined) details.push(target.url);
    if (target.active === true) details.push("[active]");
    emit(io, details.join("\t"));
  }
  if (data?.capabilities !== undefined && Object.keys(data.capabilities).length > 0) {
    emit(io, "capabilities:"); for (const [surface, caps] of Object.entries(data.capabilities)) {
      if (!caps) continue;
            const flags = 
        [caps.snapshot ? "snapshot" : null, caps.act ? "act" : null, caps.wait ? "wait" : null, caps.screenshot ? "screenshot" : null, caps.targets ? "targets" : null].filter((v): v is string => v !== null);
      const parts = [`  ${surface}: ${flags.join(" ")}`];
      if (caps.actions && caps.actions.length > 0) parts.push(`actions=${caps.actions.join(",")}`);
      if (caps.permissions !== undefined && Object.keys(caps.permissions).length > 0) {
        parts.push(`permissions=${Object.entries(caps.permissions).map(([k, v]) => `${k}:${String(v)}`).join(",")}`);
      }
      emit(io, parts.join(" | "));
    }
  }
}

function formatLease(lease: SessionLease): string {
  const owner = lease.owner !== undefined ? ` (owner: ${lease.owner})` : "";
  return `${lease.sessionId} on ${lease.target}${owner} — expires ${new Date(lease.expiresAt).toISOString()}`;
}

function renderSession(io: CliIO, data: SessionData | undefined, target?: string): void {
  if (data?.active === true && data.lease) return emit(io, `Active lease: ${formatLease(data.lease)}`);
  if (data?.active === false && data.lease) return emit(io, `Lease released: ${formatLease(data.lease)}`);
    if (data?.leases !== undefined) {
    if (data.leases.length === 0) return emit(io, "No active session leases.");
    for (const lease of data.leases) emit(io, formatLease(lease));
    return;
  }
  emit(io, `No active lease${target !== undefined ? ` for ${target}` : ""}.`);
}

async function handleTargets(io: CliIO, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, [...COMMON_TARGET_SPECS, { name: "surface", type: "string" }, { name: "capabilities", type: "boolean" }]);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), json);
  const router = routerFromParsed(io, parsed, json);
  if (typeof router === "number") return router;
  const surface = getString(parsed, "surface");
    const envelope = 
    await router.targets({ ...(surface !== undefined ? { surface: surface as Surface } : {}), includeCapabilities: getBool(parsed, "capabilities") });
  return finishEnvelope(io, envelope, json, () => {
    if (envelope.ok) renderTargets(io, envelope.data as TargetsData | undefined,);
  });
}

async function handleSnapshot(io: CliIO, argv: string[]): Promise<number> {
    const parsed = 
    parseArgs(argv, [...COMMON_TARGET_SPECS, { name: "interactive", alias: "i", type: "boolean" }, { name: "query", type: "string" }, { name: "max-nodes", type: "string" }, { name: "full-tree", type: "boolean" }]);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), json);
  const target = parsed.positionals[0];
  if (target === undefined) return finishError(io, failure("invalid_argument", "snapshot requires a <target> URI", "Example: omni-use snapshot browser:chrome:1 --mock --json"), json);
  let maxNodes: number | undefined
  const maxNodesRaw = getString(parsed, "max-nodes"); if (maxNodesRaw !== undefined) {
    try { maxNodes = parseInteger(maxNodesRaw, "--max-nodes"); }
    catch (error) { return finishError(io, errorEnvelope(new OmniError("invalid_argument", (error as Error).message).toPayload(), target), json); }
  }
  const router = routerFromParsed(io, parsed, json, target);
  if (typeof router === "number") return router;
  const query = getString(parsed, "query");
  const envelope = await router.snapshot(target, {
    interactive: getBool(parsed, "interactive"), ...(query !== undefined ? { query } : {}), ...(maxNodes !== undefined ? { maxNodes } : {}), fullTree: getBool(parsed, "full-tree"), sessionId: getString(parsed, "session")
  }); return finishEnvelope(io, envelope, json, () => {
    if (envelope.ok && envelope.snapshot) emit(io, envelope.snapshot.text === "" ? "(empty accessibility tree)" : envelope.snapshot.text);
  });
}

async function handleAct(io: CliIO, argv: string[]): Promise<number> {
    const parsed = 
    parseArgs(argv, [...COMMON_TARGET_SPECS, { name: "ref", type: "string" }, { name: "text", type: "string" }, { name: "url", type: "string" }, { name: "key", type: "string" }, { name: "direction", type: "string" }, { name: "amount", type: "string" }, { name: "foreground", type: "boolean" }]);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), json);
  const target = parsed.positionals[0];
  const kind = parsed.positionals[1];
    if (target === undefined || kind === undefined) {
    return finishError(io, failure("invalid_argument", "act requires <target> and <kind>", "Example: omni-use act browser:chrome:1 click --ref @e1 --mock --json"), json);
  }
  let amount: number | undefined
  const amountRaw = getString(parsed, "amount"); if (amountRaw !== undefined) {
    try { amount = parseInteger(amountRaw, "--amount"); }
    catch (error) { return finishError(io, errorEnvelope(new OmniError("invalid_argument", (error as Error).message).toPayload(), target), json); }
  }
  const router = routerFromParsed(io, parsed, json, target);
  if (typeof router === "number") return router;
  const direction = getString(parsed, "direction");
  const envelope = await router.act(target, {
    kind, ref: getString(parsed, "ref"), text: getString(parsed, "text"), url: getString(parsed, "url"), key: getString(parsed, "key"), ...(direction !== undefined ? { direction: direction as "up" | "down" | "left" | "right" } : {}), ...(amount !== undefined ? { amount } : {}),
    foreground: getBool(parsed, "foreground"), sessionId: getString(parsed, "session")
  }); return finishEnvelope(io, envelope, json, () => {
    if (envelope.ok && envelope.data) {
      const data = envelope.data as { kind: string; ref?: string; message?: string; sideEffectDelivered: string };
            emit(
        io,
        `ok ${data.kind}${data.ref !== undefined ? ` ${data.ref}` : ""}: ${data.message ?? "done"} (sideEffectDelivered=${data.sideEffectDelivered})`
      );
    }
  });
}

async function handleWait(io: CliIO, argv: string[]): Promise<number> {
    const parsed = 
    parseArgs(argv, [...COMMON_TARGET_SPECS, { name: "text", type: "string" }, { name: "gone", type: "string" }, { name: "enabled", type: "string" }, { name: "timeout", type: "string" }]);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), json);
  const target = parsed.positionals[0];
  if (target === undefined) return finishError(io, failure("invalid_argument", "wait requires a <target> URI", 'Example: omni-use wait browser:chrome:1 --text "Order placed" --timeout 5000'), json);
  let timeoutMs: number | undefined
  const timeoutRaw = getString(parsed, "timeout"); if (timeoutRaw !== undefined) {
    try { timeoutMs = parseInteger(timeoutRaw, "--timeout"); }
    catch (error) { return finishError(io, errorEnvelope(new OmniError("invalid_argument", (error as Error).message).toPayload(), target), json); }
  }
  const router = routerFromParsed(io, parsed, json, target);
  if (typeof router === "number") return router;
  const envelope = await router.wait(target, {
    text: getString(parsed, "text"), gone: getString(parsed, "gone"), enabled: getString(parsed, "enabled"), ...(timeoutMs !== undefined ? { timeoutMs } : {}), sessionId: getString(parsed, "session")
  }); return finishEnvelope(io, envelope, json, () => {
    if (envelope.ok && envelope.data) {
      const result = envelope.data as WaitResult;
      emit(io, `wait satisfied in ${result.elapsedMs}ms: ${result.conditions.join(", ")}`);
    }
  });
}

async function handleScreenshot(io: CliIO, argv: string[]): Promise<number> {
    const parsed = 
    parseArgs(argv, [...COMMON_TARGET_SPECS, { name: "out", type: "string" }, { name: "full-page", type: "boolean" }, { name: "format", type: "string" }]);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), json);
  const target = parsed.positionals[0];
  if (target === undefined) return finishError(io, failure("invalid_argument", "screenshot requires a <target> URI", "Example: omni-use screenshot browser:chrome:1 --out shot.png --mock"), json);
  const format = getString(parsed, "format");
  const router = routerFromParsed(io, parsed, json, target);
  if (typeof router === "number") return router;
  const envelope = await router.screenshot(target, {
    fullPage: getBool(parsed, "full-page"), ...(format !== undefined ? { format: format as "png" | "jpeg" | "webp" } : {}), sessionId: getString(parsed, "session")
  }); if (!envelope.ok) return finishError(io, envelope, json); const data = envelope.data as { data: string; mimeType: string; format: "png" | "jpeg" | "webp"; width: number; height: number }; const outOption = getString(parsed, "out");
    const outPath = 
    outOption !== undefined ? (isAbsolute(outOption) ? outOption : resolve(io.cwd, outOption)) : resolve(io.cwd, `omni-use-screenshot.${data.format}`);
  try {
    mkdirSync(dirname(outPath), { recursive: true }); writeFileSync(outPath, Buffer.from(data.data, "base64"));
  } catch (error) {
    return finishError(io, failure("internal_error", `Failed to write screenshot to ${outPath}: ${error instanceof Error ? error.message : String(error)}`, undefined, target), json);
  }
  const bytes = Buffer.from(data.data, "base64").length; if (json) emitJson(io, { ...envelope, data: { ...data, savedTo: outPath } });
  else emit(io, `Saved screenshot to ${outPath} (${data.format}, ${data.width}x${data.height}, ${bytes} bytes)`);
  return 0;
}

async function handleSession(io: CliIO, argv: string[]): Promise<number> {
    const parsed = 
    parseArgs(argv, [{ name: "json", type: "boolean" }, { name: "owner", type: "string" }, { name: "session", type: "string" }, { name: "ttl", type: "string" }, { name: "force", type: "boolean" }]);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), json);
  const op = parsed.positionals[0];
  const target = parsed.positionals[1];
  if (op === undefined) return finishError(io, failure("invalid_argument", "session requires an <op>", "Use one of: acquire, release, list, status"), json);
  let ttlMs: number | undefined
  const ttlRaw = getString(parsed, "ttl"); if (ttlRaw !== undefined) {
    try { ttlMs = parseInteger(ttlRaw, "--ttl"); }
    catch (error) { return finishError(io, errorEnvelope(new OmniError("invalid_argument", (error as Error).message).toPayload(), target), json); }
  }
  const router = createBaseRouter(io); const envelope = await router.session({
    op, ...(target !== undefined ? { target } : {}), sessionId: getString(parsed, "session"), owner: getString(parsed, "owner"), ...(ttlMs !== undefined ? { ttlMs } : {}), ...(getBool(parsed, "force") ? { force: true } : {})
  }); return finishEnvelope(io, envelope, json, () => {
    if (envelope.ok) renderSession(io, envelope.data as SessionData | undefined, envelope.target);
  });
}

async function handleSkills(io: CliIO, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, [{ name: "json", type: "boolean" }, { name: "agent", type: "string" }, { name: "dir", type: "string" }]);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), json);
  const sub = parsed.positionals[0]; if (sub === "print") {
    try { io.stdout(readSkillContent()); return 0; }
    catch (error) { return finishError(io, errorEnvelope(new OmniError("internal_error", error instanceof Error ? error.message : String(error)).toPayload()), json); }
  }
  if (sub === "install") {
    const agentRaw = getString(parsed, "agent") ?? "generic";
    if (!isSkillAgent(agentRaw)) return finishError(io, failure("invalid_argument", `Unknown agent "${agentRaw}"`, `Use one of: ${SKILL_AGENTS.join(", ")}`), json);
    try {
      const dir = getString(parsed, "dir");
      const result = installSkill(agentRaw as SkillAgent, { ...(dir !== undefined ? { dir } : {}), cwd: io.cwd, homeDir: io.homeDir });
      if (json) emitJson(io, { ok: true, data: { agent: result.agent, dir: result.dir, path: result.path } });
      else emit(io, `Installed omni-use skill to ${result.path}`);
      return 0;
    } catch (error) { const omni = error instanceof OmniError ? error : new OmniError("internal_error", error instanceof Error ? error.message : String(error));
    return finishError(io, errorEnvelope(omni.toPayload()), json);
    }
  }
  return finishError(io, failure("invalid_argument", `Unknown skills subcommand "${sub ?? ""}"`, "Use: omni-use skills print | omni-use skills install [--agent claude|codex|orca|generic] [--dir <path>]"), json);
}

async function handleMcp(io: CliIO, argv: string[]): Promise<number> {
    const parsed = 
    parseArgs(argv, [{ name: "transport", type: "string" }, { name: "host", type: "string" }, { name: "port", type: "string" }, { name: "mock", type: "boolean" }, { name: "cdp-url", type: "string" }, { name: "relay", type: "string" }]);
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), false);
  const transport = getString(parsed, "transport") ?? "stdio";
  if (transport !== "stdio" && transport !== "http") return finishError(io, failure("invalid_argument", `Unknown transport "${transport}"`, "Use one of: stdio, http"), false);
  let port = 8765; const portRaw = getString(parsed, "port"); if (portRaw !== undefined) {
    try { port = parseInteger(portRaw, "--port"); }
    catch (error) { return finishError(io, failure("invalid_argument", (error as Error).message), false); }
    if (port < 0 || port > 65535) return finishError(io, failure("invalid_argument", `--port must be between 0 and 65535, got ${port}`), false);
  }
  const host = getString(parsed, "host") ?? "127.0.0.1";
  const router = routerFromParsed(io, parsed, false);
  if (typeof router === "number") return router;
  if (transport === "http") {
    const running = await startHttpServer(router, { host, port });
    io.stderr(`omni-use MCP Streamable HTTP server listening on ${running.url}\n`);
    const shutdown = (): void => { void running.close().finally(() => process.exit(0)); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return 0;
  }
  await startStdioServer(router); return 0;
}

export function formatDoctorReport(data: DoctorReportData): string {
  const lines = [
    `omni-use doctor ${data.version}`,
    `Node v${data.node.version} (${data.node.required} required): ${data.node.ok ? "OK" : "Unsupported"}`,
    ""
  ]; const rows: string[][] = [
    ["SURFACE", "STATUS", "ENGINE", "INSTALL / DETAIL"],
    ...(["browser", "desktop", "android", "ios"] as const).map((surface) => {
      const report = data.surfaces[surface];
            const detail = 
        report.ready ? (report.notes ?? "Ready") : (report.installCommand ?? report.error ?? "Install an official upstream engine.");
      return [surface, report.status, report.engine, detail.replace(/\s+/g, " ").trim()];
    })
  ]; const widths = [0, 0, 0, 0]; for (const row of rows) row.forEach((cell, index) => { widths[index] = Math.max(widths[index] ?? 0, cell.length); });
    for (const row of rows) {
    lines.push(row.map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0))).join("  ").trimEnd());
  }
  lines.push("");
  const relays = Object.values(data.relays);
    if (relays.length === 0) {
    lines.push("Relays: none configured (set OMNI_USE_RELAYS or pass --relay <host>=<url>)");
    return lines.join("\n");
  }
  lines.push("Relays:"); for (const relay of relays) {
    const parts = [`  ${relay.host}`, relay.status, relay.url];
    if (relay.version !== undefined) parts.push(`version=${relay.version}`);
    if (relay.surfaces !== undefined) parts.push(`surfaces=${relay.surfaces.join(",")}`);
    if (relay.error !== undefined) parts.push(`error=${relay.error}`);
    lines.push(parts.join("  "));
  }
  return lines.join("\n");
}

async function handleDoctor(io: CliIO, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, [{ name: "json", type: "boolean" }]); const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), json);
  let envelope: OmniEnvelope<DoctorReportData>; try {
    envelope = await buildDoctorReport(io, { version: CLI_VERSION });
  } catch (error) { return finishError(io, toErrorEnvelope(error), json); }
  if (!envelope.ok) return finishError(io, envelope, json); if (json) emitJson(io, envelope);
  else if (envelope.data !== undefined) emit(io, formatDoctorReport(envelope.data)); return 0;
}

async function handleRelay(io: CliIO, argv: string[]): Promise<number> {
  const sub = argv[0]; if (sub !== "serve") {
                return 
          finishError(io, failure("invalid_argument", `Unknown relay subcommand "${sub ?? ""}"`, "Use: omni-use relay serve [--host 127.0.0.1] [--port 8766] [--token <token>] [--allow-insecure-localhost] [--mock]"), false);

  }
    const parsed = 
    parseArgs(argv.slice(1), [{ name: "host", type: "string" }, { name: "port", type: "string" }, { name: "token", type: "string" }, { name: "allow-insecure-localhost", type: "boolean" }, { name: "mock", type: "boolean" }, { name: "cdp-url", type: "string" }, { name: "relay", type: "string" }]);
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `omni-use --help`."), false);
  let port = RELAY_DEFAULT_PORT; const portRaw = getString(parsed, "port"); if (portRaw !== undefined) {
    try { port = parseInteger(portRaw, "--port"); }
    catch (error) { return finishError(io, failure("invalid_argument", (error as Error).message), false); }
    if (port < 0 || port > 65535) return finishError(io, failure("invalid_argument", `--port must be between 0 and 65535, got ${port}`), false);
  }
  const host = getString(parsed, "host") ?? RELAY_DEFAULT_HOST;
  const token = getString(parsed, "token");
  const router = routerFromParsed(io, parsed, false);
  if (typeof router === "number") return router; let running: RunningRelayServer; try {
    running = await startRelayServer(router, {
      host, port, allowInsecureLocalhost: getBool(parsed, "allow-insecure-localhost"), env: io.env, ...(token !== undefined && token !== "" ? { token } : {})
    });
  } catch (error) { return finishError(io, toErrorEnvelope(error), false); }
  emit(io, `omni-use relay server listening on ${running.url}`);
  emit(io, `health check: GET ${running.url}/health`);
  if (io.onRelayServer !== undefined) { io.onRelayServer(running); return 0; }
  let closing = false; const shutdown = (): void => {
    if (closing) return; closing = true;
    void running.close().then(() => process.exit(0), () => process.exit(0));
  }; process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown); return 0;
}

/** Run the omni-use CLI and resolve with the process exit code (0 ok, 1 error). */
export async function runCli(argv: string[], ioInput: IOInput = {}): Promise<number> {
  const io = createIO(ioInput); if (argv.length === 0) { io.stdout(HELP_TEXT); return 0; }
  const first = argv[0] as string; if (first === "--help" || first === "-h" || first === "help") { io.stdout(HELP_TEXT); return 0; }
  if (first === "--version" || first === "-v" || first === "version") { emit(io, CLI_VERSION); return 0; }
  if (argv.includes("--help") || argv.includes("-h")) { io.stdout(HELP_TEXT); return 0; }
  const rest = argv.slice(1); switch (first) {
    case "targets": return handleTargets(io, rest);
    case "snapshot": return handleSnapshot(io, rest);
    case "act": return handleAct(io, rest);
    case "wait": return handleWait(io, rest);
    case "screenshot": return handleScreenshot(io, rest);
    case "session": return handleSession(io, rest);
    case "skills": return handleSkills(io, rest);
    case "mcp": return handleMcp(io, rest);
    case "doctor": return handleDoctor(io, rest);
    case "relay": return handleRelay(io, rest);
    default:
      io.stderr(`error [invalid_argument]: Unknown command "${first}". Run \`omni-use --help\` for usage.\n`);
      return 1;
  }
}
