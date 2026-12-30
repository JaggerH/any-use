import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import {
  CHALLENGE_WEBHOOK_ENV,
  FileLeaseStore,
  FileMockStateStore,
  FileSnapshotCacheStore,
  LEGACY_CHALLENGE_WEBHOOK_ENV,
  AnyError,
  AnyRouter,
  SessionLeaseManager,
  createMockRouter,
  errorEnvelope,
  normalizeChallengeWebhookUrl,
  readEnvWithFallback,
  resolveCallerIdentity,
  runWithBrowserAuditContext,
  toErrorEnvelope,
  type ActSecurityPolicy,
  type BatchPostSnapshotMode,
  type BatchRequest,
  type BatchResult,
  type BatchStep,
  type AnyEnvelope,
  type AnyFailureEnvelope,
  type SessionData,
  type SessionLease,
  type Surface,
  type TargetsData,
  type WaitResult
} from "@any-use/core";
import { startHttpServer, startStdioServer } from "@any-use/mcp";
import {
  LEGACY_RELAY_EVAL_TOKEN_ENV,
  RELAY_DEFAULT_HOST,
  RELAY_DEFAULT_PORT,
  RELAY_EVAL_TOKEN_ENV,
  startRelayServer,
  type RunningRelayServer
} from "@any-use/relay";
import {
  attachRelayTargetsProvider,
  buildDoctorReport,
  createDefaultDrivers,
  registerDefaultDrivers,
  resolveAssemblyRelays,
  type DefaultDrivers,
  type DoctorReportData
} from "./assembly.js";
import {
  SKILL_AGENTS,
  installSkill,
  isSkillAgent,
  readSkillContent,
  type SkillAgent
} from "./skills.js";

export const CLI_VERSION = "0.1.0";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  /** Optional stdin reader used by `--steps-file -` (defaults to reading fd 0). */
  readStdin?: () => string;
  /** Test hook: capture a started `relay serve` server instead of installing process signal handlers. */
  onRelayServer?: (running: RunningRelayServer) => void;
  /** Test hook: observe routers created for CLI commands (e.g. to assert close()). */
  onRouter?: (router: AnyRouter) => void;
}

type IOInput = Partial<CliIO>;

function createIO(io: IOInput = {}): CliIO {
  return {
    stdout: io.stdout ?? ((text) => process.stdout.write(text)),
    stderr: io.stderr ?? ((text) => process.stderr.write(text)),
    cwd: io.cwd ?? process.cwd(),
    env: io.env ?? process.env,
    homeDir: io.homeDir ?? os.homedir(),
    ...(io.readStdin !== undefined ? { readStdin: io.readStdin } : {}),
    ...(io.onRelayServer !== undefined ? { onRelayServer: io.onRelayServer } : {}),
    ...(io.onRouter !== undefined ? { onRouter: io.onRouter } : {})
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
  const byName = new Map<string, OptionSpec>();
  const byAlias = new Map<string, OptionSpec>();
  for (const spec of specs) {
    byName.set(spec.name, spec);
    if (spec.alias !== undefined) byAlias.set(spec.alias, spec);
  }
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  const lists = new Map<string, string[]>();
  const recordString = (name: string, value: string): void => {
    const existing = lists.get(name);
    if (existing === undefined) lists.set(name, [value]);
    else existing.push(value);
  };
  let error: string | undefined;
  const setError = (message: string): void => {
    if (error === undefined) error = message;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (token === "--") {
      for (let j = i + 1; j < argv.length; j += 1) positionals.push(argv[j] as string);
      break;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      const name = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
      const spec = byName.get(name);
      if (!spec) {
        setError(`Unknown option "--${name}"`);
        continue;
      }
      if (spec.type === "boolean") {
        if (inlineValue !== undefined && inlineValue !== "true" && inlineValue !== "false") {
          setError(`Option "--${name}" is a boolean flag`);
          continue;
        }
        flags.set(name, inlineValue === undefined ? true : inlineValue === "true");
      } else if (inlineValue !== undefined) {
        flags.set(name, inlineValue);
        recordString(name, inlineValue);
      } else {
        const next = argv[i + 1];
        if (next === undefined) {
          setError(`Option "--${name}" requires a value`);
          continue;
        }
        flags.set(name, next);
        recordString(name, next);
        i += 1;
      }
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const alias = token.slice(1);
      const spec = byAlias.get(alias);
      if (!spec) {
        setError(`Unknown option "-${alias}"`);
        continue;
      }
      if (spec.type === "boolean") {
        flags.set(spec.name, true);
      } else {
        const next = argv[i + 1];
        if (next === undefined) {
          setError(`Option "-${alias}" requires a value`);
          continue;
        }
        flags.set(spec.name, next);
        recordString(spec.name, next);
        i += 1;
      }
      continue;
    }
    positionals.push(token);
  }
  return error !== undefined ? { positionals, flags, lists, error } : { positionals, flags, lists };
}
function getString(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function getStrings(parsed: ParsedArgs, name: string): string[] {
  return parsed.lists.get(name) ?? [];
}

function getBool(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.get(name) === true;
}

function emit(io: CliIO, line: string): void {
  io.stdout(line.endsWith("\n") ? line : `${line}\n`);
}

function emitJson(io: CliIO, envelope: AnyEnvelope<unknown>): void {
  emit(io, JSON.stringify(envelope, null, 2));
}

function emitFailureHuman(io: CliIO, envelope: AnyFailureEnvelope): void {
  const { error } = envelope;
  const target = envelope.target !== undefined ? ` [${envelope.target}]` : "";
  io.stderr(`error${target} [${error.code}]: ${error.message}\n`);
  if (error.hint !== undefined) io.stderr(`hint: ${error.hint}\n`);
  io.stderr(`(retryable=${String(error.retryable)}, sideEffectDelivered=${error.sideEffectDelivered})\n`);
}

function finishEnvelope(
  io: CliIO,
  envelope: AnyEnvelope<unknown>,
  json: boolean,
  renderSuccess: () => void
): number {
  if (envelope.ok) {
    if (json) emitJson(io, envelope);
    else renderSuccess();
    return 0;
  }
  if (json) emitJson(io, envelope);
  else emitFailureHuman(io, envelope);
  return 1;
}

function failure(code: AnyError["code"], message: string, hint?: string, target?: string): AnyFailureEnvelope {
  const error = new AnyError(code, message, hint !== undefined ? { hint } : {});
  return errorEnvelope(error.toPayload(), target);
}

function finishError(io: CliIO, envelope: AnyFailureEnvelope, json: boolean): number {
  if (json) emitJson(io, envelope);
  else emitFailureHuman(io, envelope);
  return 1;
}

function parseInteger(value: string, name: string): number {
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new AnyError("invalid_argument", `${name} must be an integer, got "${value}"`);
  }
  return parsed;
}

function parseCoordinate(value: string, name: string): number {
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(parsed) || parsed < 0) {
    throw new AnyError("invalid_argument", `${name} must be a finite non-negative number, got "${value}"`);
  }
  return parsed;
}

function sessionsFilePath(io: CliIO): string {
  const override = readEnvWithFallback("ANY_USE_SESSIONS_FILE", "OMNI_USE_SESSIONS_FILE", io.env);
  if (override !== undefined && override.trim() !== "") return override;
  return join(io.homeDir, ".any-use", "sessions.json");
}

function mockStatePath(io: CliIO): string {
  const override = readEnvWithFallback("ANY_USE_MOCK_STATE_FILE", "OMNI_USE_MOCK_STATE_FILE", io.env);
  if (override !== undefined && override.trim() !== "") return override;
  return join(io.homeDir, ".any-use", "mock-state.json");
}

function snapshotCachePath(io: CliIO): string {
  const override = readEnvWithFallback("ANY_USE_SNAPSHOT_CACHE_FILE", "OMNI_USE_SNAPSHOT_CACHE_FILE", io.env);
  if (override !== undefined && override.trim() !== "") return override;
  return join(io.homeDir, ".any-use", "snapshot-cache.json");
}

export interface CliRouterOptions {
  cdpUrl?: string;
  relayFlags?: string[];
  security?: ActSecurityPolicy;
  challengeWebhookUrl?: string;
  caller?: string;
  auditLogPath?: string | false;
  auditStderr?: ((line: string) => void) | false;
}

function resolveChallengeWebhookUrl(io: CliIO, flagValue?: string): string | undefined {
  const raw =
    flagValue !== undefined
      ? flagValue
      : readEnvWithFallback(CHALLENGE_WEBHOOK_ENV, LEGACY_CHALLENGE_WEBHOOK_ENV, io.env);
  return normalizeChallengeWebhookUrl(raw);
}

function envEvalAllowed(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true";
}

/** Build an ActSecurityPolicy from CLI flags/env; servers default to deny-all. */
function resolveCliActSecurity(
  io: CliIO,
  flags: { allowEval: boolean; uploadDirs: string[] },
  defaultSafe: boolean
): ActSecurityPolicy | undefined {
  const envAllow = envEvalAllowed(readEnvWithFallback("ANY_USE_ALLOW_EVAL", "OMNI_USE_ALLOW_EVAL", io.env));
  const allowEval = flags.allowEval ? true : envAllow;
  const envDirsRaw = readEnvWithFallback("ANY_USE_UPLOAD_DIRS", "OMNI_USE_UPLOAD_DIRS", io.env);
  const envDirs =
    envDirsRaw !== undefined
      ? envDirsRaw
          .split(delimiter)
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
      : undefined;
  const uploadDirs = flags.uploadDirs.length > 0 ? flags.uploadDirs : envDirs;
  if (defaultSafe) {
    return { allowEval: allowEval ?? false, uploadDirs: uploadDirs ?? [] };
  }
  if (allowEval === undefined && uploadDirs === undefined) return undefined;
  return {
    ...(allowEval !== undefined ? { allowEval } : {}),
    ...(uploadDirs !== undefined ? { uploadDirs } : {})
  };
}

function createBaseRouter(io: CliIO): AnyRouter {
  const leaseManager = new SessionLeaseManager({ store: new FileLeaseStore(sessionsFilePath(io)) });
  const snapshotCacheStore = new FileSnapshotCacheStore(snapshotCachePath(io));
  return new AnyRouter({ leaseManager, snapshotCacheStore });
}

function createRouter(io: CliIO, mock: boolean, options: CliRouterOptions = {}): AnyRouter {
  const leaseManager = new SessionLeaseManager({ store: new FileLeaseStore(sessionsFilePath(io)) });
  const snapshotCacheStore = new FileSnapshotCacheStore(snapshotCachePath(io));
  if (mock) {
    const router = createMockRouter({
      leaseManager,
      store: new FileMockStateStore(mockStatePath(io)),
      snapshotCacheStore,
      ...(options.security !== undefined ? { security: options.security } : {}),
      ...(options.challengeWebhookUrl !== undefined ? { challengeWebhookUrl: options.challengeWebhookUrl } : {})
    });
    attachRelayTargetsProvider(
      router,
      io,
      resolveAssemblyRelays(io, {
        ...(options.relayFlags !== undefined ? { relayFlags: options.relayFlags } : {})
      }),
      undefined,
      options.security?.uploadDirs
    );
    io.onRouter?.(router);
    return router;
  }
  const router = new AnyRouter({
    leaseManager,
    snapshotCacheStore,
    ...(options.security !== undefined ? { security: options.security } : {}),
    ...(options.challengeWebhookUrl !== undefined ? { challengeWebhookUrl: options.challengeWebhookUrl } : {})
  });
  registerDefaultDrivers(router, io, {
    ...(options.cdpUrl !== undefined ? { cdpUrl: options.cdpUrl } : {}),
    ...(options.relayFlags !== undefined ? { relayFlags: options.relayFlags } : {}),
    ...(options.security?.uploadDirs !== undefined ? { uploadDirs: options.security.uploadDirs } : {}),
    ...(options.caller !== undefined ? { caller: options.caller } : {}),
    ...(options.auditLogPath !== undefined ? { auditLogPath: options.auditLogPath } : {}),
    ...(options.auditStderr !== undefined ? { auditStderr: options.auditStderr } : {})
  });
  io.onRouter?.(router);
  return router;
}

/** Build the assembled router from parsed options, reporting invalid configuration as an envelope. */
function routerFromParsed(
  io: CliIO,
  parsed: ParsedArgs,
  json: boolean,
  target?: string,
  security?: ActSecurityPolicy,
  extra?: Pick<CliRouterOptions, "caller" | "auditLogPath" | "auditStderr">
): AnyRouter | number {
  const mock = getBool(parsed, "mock");
  const cdpUrl = getString(parsed, "cdp-url");
  const relayFlags = getStrings(parsed, "relay");
  try {
    const challengeWebhookUrl = resolveChallengeWebhookUrl(io, getString(parsed, "challenge-webhook"));
    return createRouter(io, mock, {
      ...(cdpUrl !== undefined ? { cdpUrl } : {}),
      ...(relayFlags.length > 0 ? { relayFlags } : {}),
      ...(security !== undefined ? { security } : {}),
      ...(challengeWebhookUrl !== undefined ? { challengeWebhookUrl } : {}),
      ...(extra?.caller !== undefined ? { caller: extra.caller } : {}),
      ...(extra?.auditLogPath !== undefined ? { auditLogPath: extra.auditLogPath } : {}),
      ...(extra?.auditStderr !== undefined ? { auditStderr: extra.auditStderr } : {})
    });
  } catch (error) {
    finishError(io, toErrorEnvelope(error, target), json);
    return 1;
  }
}

const HELP_TEXT = `any-use ${CLI_VERSION} — one execution surface for Browser, Desktop, Android and iOS

Usage: any-use <command> [options]

Core loop: targets -> snapshot -> act -> wait -> snapshot

Commands:
  targets [--surface <surface>] [--host <name|all>] [--capabilities] [--json] [--mock]
      List controllable targets with Target URIs and optional capability self-check.
      --host <name> forwards /v1/targets to a configured relay and prefixes URIs with remote:<name>/;
      --host all aggregates local targets plus every configured relay host.

  snapshot <target> [-i|--interactive] [--compact] [--query <text>] [--max-nodes <n>] [--max-depth <n>] [--root @eN] [--full-tree] [--no-cache] [--json] [--mock]
      Print the accessibility tree with @eN refs; --root limits to one subtree; --max-depth prunes deep subtrees; incremental treeDiff on repeat calls.

  act <target> <kind> [--ref @e1] [--x <n>] [--y <n>] [--text <text>] [--text-file <path|->]
      [--value <text>] [--value-file <path|->] [--html <htmlString>] [--html-file <path|->] [--append]
      [--match-text <text>] [--label <label>] [--placeholder <text>] [--near <text>] [--role <role>] [--nth <n>]
      [--url <url>] [--key <key>] [--direction up|down|left|right] [--amount <px>] [--expression <js>] [--file <path>]...
      [--selector <css>] [--expect-download] [--download-dir <dir>] [--download-timeout <ms>]
      [--allow-eval] [--upload-dir <dir>]... [--foreground] [--json] [--mock]
      Atomic action: click, dblclick, right-click, type, fill, select, check, uncheck, press, key, scroll,
      navigate, goto, open, focus, hover, tab-open, tab-close, eval, upload.
      Rich-text fill (browser [contenteditable="true"]): pass --html or --html-file <path|-> (reads local UTF-8 file) to paste both text/html and text/plain; add --append to collapse caret to the end and paste without clearing existing content. --text-file / --value-file read long plain-text values from UTF-8 files (or '-' for stdin).
      Semantic locators (browser): --label, --placeholder, --near, --role, --nth (0-based visible non-occluded match), --match-text (and --text on click/dblclick/hover/focus/check/uncheck/upload; on fill/type/select --text is input value, or pass --text <locator> --value <input>).
      Download verification (browser click): --expect-download monitors --download-dir (default ~/Downloads on execution host) for --download-timeout ms (default 15000, max 60000) and fails with download_not_triggered if 0 files land.

  batch <target> (--steps '<json>' | --steps-file <path|->) [--post-snapshot final|none|each]
      [--session <id>] [--foreground] [--continue-on-error]
      [--allow-eval] [--upload-dir <dir>]... [--json] [--mock]
      Execute a deterministic small sequence (max 20 act/wait/snapshot steps) in order on one target;
      stops at the first failing step by default. Defaults to postSnapshot="final" (skips intermediate snapshots
      and captures one clean post-batch snapshot). Remote targets are forwarded in one relay request.

  wait <target> [--text <text>] [--gone <text>] [--enabled @e1|<text>] [--selector <css>] [--timeout <ms>] [--json] [--mock]
      Declaratively wait for a condition (including fast DOM CSS selector polling). Never use sleep loops.

  screenshot <target> [--out <file>] [--full-page] [--format png|jpeg|webp] [--annotate] [--foreground] [--json] [--mock]
      Capture a screenshot (saved to --out or ./any-use-screenshot.<format>). Background-only by default; pass --foreground only after explicit user approval when a hidden browser tab cannot render offscreen. Pass --annotate for opt-in Set-of-Mark @eN boxes.

  session <acquire|release|list|status> [target] [--owner <name>] [--session <id>] [--ttl <ms>] [--foreground] [--json]
      Manage cross-agent session leases for targets. Acquire with --foreground to let
      steps in that lease fall back to foreground when background is unavailable.

  doctor [--json]
      Diagnose Node version, all 4 official upstream drivers, and configured relays.

  relay serve [--host 127.0.0.1] [--port 8766] [--token <secret>] [--eval-token <secret>] [--allow-insecure-localhost] [--allow-eval] [--upload-dir <dir>]... [--audit-log <path>] [--challenge-webhook <url>] [--mock]
      Start the cross-machine HTTP relay exposing local drivers (GET /health, POST /v1/*).
      --eval-token <secret> (or ANY_USE_EVAL_TOKEN) allows eval (/v1/act, /v1/batch) ONLY for loopback TCP clients (127.0.0.1 / ::1).

  skills print
      Print the bundled SKILL.md agent guide.

  skills install [--agent claude|codex|orca|generic] [--dir <path>] [--json]
      Install SKILL.md into the agent's skills directory (or an explicit directory).

  mcp [--transport stdio|http] [--host 127.0.0.1] [--port 8765] [--allow-eval] [--upload-dir <dir>]... [--challenge-webhook <url>] [--mock]
      Start the strict 6-tool MCP server: any_targets, any_snapshot, any_act,
      any_wait, any_screenshot, any_session.
      HTTP endpoint: http://127.0.0.1:8765/mcp

      Examples: any-use mcp           (stdio)
                any-use mcp --mock    (offline demo)
                any-use mcp --transport http --port 8765

Common options:
  --json          Print the unified JSON envelope (exit 0 on ok, exit 1 on error)
  --mock          Use the offline MockDriver (browser + desktop)
  --session <id>  Pass a session lease id to target commands (snapshot/act/batch/wait/screenshot)
  --cdp-url <url> Pass a Chrome/Edge CDP URL to the browser driver (or ANY_USE_CDP_URL)
  --challenge-webhook <url>  Optional HTTP(S) webhook notified (fire-and-forget, 30s dedupe) on challenge_detected
  --relay <host=url[,token=<token>]>  Route remote:<host>/<target> via an HTTP relay
                  (repeatable; or set ANY_USE_RELAYS to a JSON host map)
  -h, --help      Show this help
  --version       Show the version

Environment:
  ANY_USE_BROWSER_ENGINE=chrome-devtools-mcp|agent-browser   (default: chrome-devtools-mcp hot channel; agent-browser fallback)
  ANY_USE_CDP_URL=http://127.0.0.1:9222
  ANY_USE_ALLOW_EVAL=1                  Allow eval on relay/mcp (denied by default)
  ANY_USE_EVAL_TOKEN=<secret>           Loopback-only bearer token allowing eval on relay serve
  ANY_USE_UPLOAD_DIRS=/a:/b             Allowed upload dirs on relay/mcp (empty = denied)
  ANY_USE_CALLER=<label>                Caller label sent in X-Any-Use-Caller and audit logs
  ANY_USE_AUDIT_LOG=<path|off>          JSONL audit log for browser requests & MCP spawns (default: <tmpdir>/any-use-browser-connect.jsonl)
  ANY_USE_CHALLENGE_WEBHOOK=https://... Optional HTTP(S) webhook notified when challenge_detected triggers
  ANY_USE_CHALLENGE_POLICY=escalate|auto  Opt-in automatic challenge resolution (default: escalate)
  ANY_USE_CHALLENGE_MAX_ATTEMPTS=2        Max solver attempts per challenge (1-5)
  ANY_USE_CHALLENGE_ARTIFACT_DIR=<dir>    Write JSON challenge evidence bundles when resolving
  ANY_USE_CHALLENGE_CAPTURE=1             Also save screenshot/DOM/probe evidence on challenge_detected
  ANY_USE_DDDDOCR_URL=http://127.0.0.1:8767  Running ddddocr API sidecar URL
  ANY_USE_DDDDOCR_AUTOSTART=1             Auto-start python -m ddddocr api when URL is unset
  ANY_USE_DDDDOCR_CHARSET=0123456789      Optional ddddocr character range hint
  ANY_USE_CHROME_AUTO_ALLOW_REMOTE_DEBUG=1  Use desktop UI automation to click Chrome's remote-debugging Allow dialog
  ANY_USE_RELAYS={"cortana":{"url":"http://cortana:8766","token":"..."}}
  (~/.config/any-use/relays.json is auto-loaded when ANY_USE_RELAYS is unset; falls back to ~/.config/omni-use/relays.json; legacy OMNI_USE_* env vars remain supported)

Examples:
  any-use targets --mock --json
  any-use doctor --json
  any-use relay serve --host 127.0.0.1 --port 8766 --token <secret>
  any-use snapshot browser:chrome:1 --mock -i --json
  any-use act browser:chrome:1 click --ref @e1 --mock --json
  any-use batch desktop:app/Notes --steps '[{"op":"snapshot","request":{}},{"op":"act","request":{"kind":"click","ref":"@e2"}}]' --mock --json
  any-use act desktop:app/Notes right-click --ref @e1 --mock --json
  any-use wait browser:chrome:1 --text "Order placed" --mock --json
  any-use skills install --agent claude
`;

const COMMON_TARGET_SPECS: OptionSpec[] = [
  { name: "json", type: "boolean" },
  { name: "mock", type: "boolean" },
  { name: "session", type: "string" },
  { name: "cdp-url", type: "string" },
  { name: "relay", type: "string" },
  { name: "challenge-webhook", type: "string" }
];

function renderTargets(io: CliIO, data: TargetsData | undefined): void {
  const emitUnavailable = (): void => {
    if (!data?.unavailable) return;
    for (const [surface, info] of Object.entries(data.unavailable)) {
      if (!info) continue;
      emit(
        io,
        `Unavailable: ${surface} — ${info.code}: ${info.message}${info.hint !== undefined ? ` (${info.hint})` : ""}`
      );
    }
  };
  const targets = data?.targets ?? [];
  if (targets.length === 0) {
    emit(io, "No targets found. Pass --mock to explore the offline MockDriver, or use a build with native drivers.");
    emitUnavailable();
    return;
  }
  for (const target of targets) {
    const details: string[] = [target.target, target.title ?? "-"];
    if (target.url !== undefined) details.push(target.url);
    if (target.active === true) details.push("[active]");
    emit(io, details.join("\t"));
  }
  if (data?.capabilities !== undefined && Object.keys(data.capabilities).length > 0) {
    emit(io, "capabilities:");
    for (const [surface, caps] of Object.entries(data.capabilities)) {
      if (!caps) continue;
      const flags = [
        caps.snapshot ? "snapshot" : null,
        caps.act ? "act" : null,
        caps.wait ? "wait" : null,
        caps.screenshot ? "screenshot" : null,
        caps.targets ? "targets" : null
      ].filter((value): value is string => value !== null);
      const parts = [`  ${surface}: ${flags.join(" ")}`];
      if (caps.actions && caps.actions.length > 0) parts.push(`actions=${caps.actions.join(",")}`);
      if (caps.permissions !== undefined && Object.keys(caps.permissions).length > 0) {
        parts.push(`permissions=${Object.entries(caps.permissions).map(([k, v]) => `${k}:${String(v)}`).join(",")}`);
      }
      emit(io, parts.join(" | "));
    }
  }
  emitUnavailable();
}

function formatLease(lease: SessionLease): string {
  const owner = lease.owner !== undefined ? ` (owner: ${lease.owner})` : "";
  return `${lease.sessionId} on ${lease.target}${owner} — expires ${new Date(lease.expiresAt).toISOString()}`;
}

function renderSession(io: CliIO, data: SessionData | undefined, target?: string): void {
  if (data?.active === true && data.lease) {
    emit(io, `Active lease: ${formatLease(data.lease)}`);
    return;
  }
  if (data?.active === false && data.lease) {
    emit(io, `Lease released: ${formatLease(data.lease)}`);
    return;
  }
  if (data?.leases !== undefined) {
    if (data.leases.length === 0) {
      emit(io, "No active session leases.");
      return;
    }
    for (const lease of data.leases) emit(io, formatLease(lease));
    return;
  }
  emit(io, `No active lease${target !== undefined ? ` for ${target}` : ""}.`);
}

function renderWait(io: CliIO, result: WaitResult | undefined): void {
  if (!result) return;
  emit(io, `wait satisfied in ${result.elapsedMs}ms: ${result.conditions.join(", ")}`);
}

async function handleTargets(io: CliIO, argv: string[]): Promise<number> {
  const specs: OptionSpec[] = [
    ...COMMON_TARGET_SPECS,
    { name: "surface", type: "string" },
    { name: "host", type: "string" },
    { name: "capabilities", type: "boolean" }
  ];
  const parsed = parseArgs(argv, specs);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), json);
  const router = routerFromParsed(io, parsed, json);
  if (typeof router === "number") return router;
  try {
    const surface = getString(parsed, "surface");
    const host = getString(parsed, "host");
    const envelope = await router.targets({
      ...(surface !== undefined ? { surface: surface as Surface } : {}),
      ...(host !== undefined ? { host } : {}),
      includeCapabilities: getBool(parsed, "capabilities")
    });
    return finishEnvelope(io, envelope, json, () => {
      if (envelope.ok) renderTargets(io, envelope.data as TargetsData | undefined);
    });
  } finally {
    await router.close();
  }
}

async function handleSnapshot(io: CliIO, argv: string[]): Promise<number> {
  const specs: OptionSpec[] = [
    ...COMMON_TARGET_SPECS,
    { name: "interactive", alias: "i", type: "boolean" },
    { name: "compact", type: "boolean" },
    { name: "query", type: "string" },
    { name: "max-nodes", type: "string" },
    { name: "max-depth", type: "string" },
    { name: "root", type: "string" },
    { name: "full-tree", type: "boolean" },
    { name: "no-cache", type: "boolean" }
  ];
  const parsed = parseArgs(argv, specs);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), json);
  const target = parsed.positionals[0];
  if (target === undefined) {
    return finishError(io, failure("invalid_argument", "snapshot requires a <target> URI", "Example: any-use snapshot browser:chrome:1 --mock --json"), json);
  }
  let maxNodes: number | undefined;
  const maxNodesRaw = getString(parsed, "max-nodes");
  if (maxNodesRaw !== undefined) {
    try {
      maxNodes = parseInteger(maxNodesRaw, "--max-nodes");
    } catch (error) {
      return finishError(io, errorEnvelope(new AnyError("invalid_argument", (error as Error).message).toPayload(), target), json);
    }
  }
  let maxDepth: number | undefined;
  const maxDepthRaw = getString(parsed, "max-depth");
  if (maxDepthRaw !== undefined) {
    try {
      maxDepth = parseInteger(maxDepthRaw, "--max-depth");
    } catch (error) {
      return finishError(io, errorEnvelope(new AnyError("invalid_argument", (error as Error).message).toPayload(), target), json);
    }
  }
  const router = routerFromParsed(io, parsed, json, target);
  if (typeof router === "number") return router;
  try {
    const query = getString(parsed, "query");
    const root = getString(parsed, "root");
    const envelope = await router.snapshot(target, {
      interactive: getBool(parsed, "interactive"),
      compact: getBool(parsed, "compact"),
      ...(query !== undefined ? { query } : {}),
      ...(maxNodes !== undefined ? { maxNodes } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(root !== undefined ? { rootRef: root } : {}),
      fullTree: getBool(parsed, "full-tree"),
      noCache: getBool(parsed, "no-cache"),
      sessionId: getString(parsed, "session")
    });
    return finishEnvelope(io, envelope, json, () => {
      if (envelope.ok && envelope.snapshot) {
        emit(io, envelope.snapshot.text === "" ? "(empty accessibility tree)" : envelope.snapshot.text);
      }
    });
  } finally {
    await router.close();
  }
}

function readActInputFile(
  io: CliIO,
  flagName: string,
  filePath: string,
  target: string
): string | AnyFailureEnvelope {
  try {
    if (filePath === "-") {
      return io.readStdin !== undefined ? io.readStdin() : readFileSync(0, "utf8");
    }
    const resolved = isAbsolute(filePath) ? filePath : resolve(io.cwd, filePath);
    return readFileSync(resolved, "utf8");
  } catch (error) {
    return failure(
      "not_found",
      `Failed to read ${flagName} "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
      "Provide an existing UTF-8 file path or '-' to read from stdin.",
      target
    );
  }
}

async function handleAct(io: CliIO, argv: string[]): Promise<number> {
  const specs: OptionSpec[] = [
    ...COMMON_TARGET_SPECS,
    { name: "ref", type: "string" },
    { name: "text", type: "string" },
    { name: "text-file", type: "string" },
    { name: "value", type: "string" },
    { name: "value-file", type: "string" },
    { name: "html", type: "string" },
    { name: "html-file", type: "string" },
    { name: "append", type: "boolean" },
    { name: "match-text", type: "string" },
    { name: "label", type: "string" },
    { name: "placeholder", type: "string" },
    { name: "near", type: "string" },
    { name: "role", type: "string" },
    { name: "nth", type: "string" },
    { name: "url", type: "string" },
    { name: "key", type: "string" },
    { name: "direction", type: "string" },
    { name: "amount", type: "string" },
    { name: "x", type: "string" },
    { name: "y", type: "string" },
    { name: "expression", type: "string" },
    { name: "file", type: "string" },
    { name: "selector", type: "string" },
    { name: "expect-download", type: "boolean" },
    { name: "download-dir", type: "string" },
    { name: "download-timeout", type: "string" },
    { name: "allow-eval", type: "boolean" },
    { name: "upload-dir", type: "string" },
    { name: "foreground", type: "boolean" }
  ];
  const parsed = parseArgs(argv, specs);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), json);
  const target = parsed.positionals[0];
  const kind = parsed.positionals[1];
  if (target === undefined || kind === undefined) {
    return finishError(
      io,
      failure("invalid_argument", "act requires <target> and <kind>", "Example: any-use act browser:chrome:1 click --ref @e1 --mock --json"),
      json
    );
  }
  let amount: number | undefined;
  const amountRaw = getString(parsed, "amount");
  if (amountRaw !== undefined) {
    try {
      amount = parseInteger(amountRaw, "--amount");
    } catch (error) {
      return finishError(io, errorEnvelope(new AnyError("invalid_argument", (error as Error).message).toPayload(), target), json);
    }
  }
  let nth: number | undefined;
  const nthRaw = getString(parsed, "nth");
  if (nthRaw !== undefined) {
    try {
      nth = parseInteger(nthRaw, "--nth");
    } catch (error) {
      return finishError(io, errorEnvelope(new AnyError("invalid_argument", (error as Error).message).toPayload(), target), json);
    }
  }
  let downloadTimeoutMs: number | undefined;
  const downloadTimeoutRaw = getString(parsed, "download-timeout");
  if (downloadTimeoutRaw !== undefined) {
    try {
      downloadTimeoutMs = parseInteger(downloadTimeoutRaw, "--download-timeout");
    } catch (error) {
      return finishError(io, errorEnvelope(new AnyError("invalid_argument", (error as Error).message).toPayload(), target), json);
    }
  }
  const direction = getString(parsed, "direction");
  let x: number | undefined;
  let y: number | undefined;
  for (const [flagName, setter] of [["x", (value: number) => { x = value; }], ["y", (value: number) => { y = value; }]] as const) {
    const raw = getString(parsed, flagName);
    if (raw === undefined) continue;
    try {
      setter(parseCoordinate(raw, `--${flagName}`));
    } catch (error) {
      return finishError(io, errorEnvelope(new AnyError("invalid_argument", (error as Error).message).toPayload(), target), json);
    }
  }
  const htmlFlag = getString(parsed, "html");
  const htmlFileFlag = getString(parsed, "html-file");
  if (htmlFlag !== undefined && htmlFileFlag !== undefined) {
    return finishError(
      io,
      failure("invalid_argument", "Pass either --html or --html-file, not both.", undefined, target),
      json
    );
  }
  let html: string | undefined = htmlFlag;
  if (htmlFileFlag !== undefined) {
    const loaded = readActInputFile(io, "--html-file", htmlFileFlag, target);
    if (typeof loaded !== "string") return finishError(io, loaded, json);
    html = loaded;
  }

  const textFlag = getString(parsed, "text");
  const textFileFlag = getString(parsed, "text-file");
  if (textFlag !== undefined && textFileFlag !== undefined) {
    return finishError(
      io,
      failure("invalid_argument", "Pass either --text or --text-file, not both.", undefined, target),
      json
    );
  }
  let rawText: string | undefined = textFlag;
  if (textFileFlag !== undefined) {
    const loaded = readActInputFile(io, "--text-file", textFileFlag, target);
    if (typeof loaded !== "string") return finishError(io, loaded, json);
    rawText = loaded;
  }

  const valueFlag = getString(parsed, "value");
  const valueFileFlag = getString(parsed, "value-file");
  if (valueFlag !== undefined && valueFileFlag !== undefined) {
    return finishError(
      io,
      failure("invalid_argument", "Pass either --value or --value-file, not both.", undefined, target),
      json
    );
  }
  let rawValue: string | undefined = valueFlag;
  if (valueFileFlag !== undefined) {
    const loaded = readActInputFile(io, "--value-file", valueFileFlag, target);
    if (typeof loaded !== "string") return finishError(io, loaded, json);
    rawValue = loaded;
  }

  const files = getStrings(parsed, "file");
  const security = resolveCliActSecurity(
    io,
    { allowEval: getBool(parsed, "allow-eval"), uploadDirs: getStrings(parsed, "upload-dir") },
    false
  );
  const router = routerFromParsed(io, parsed, json, target, security);
  if (typeof router === "number") return router;
  try {
    const expression = getString(parsed, "expression");
    const selector = getString(parsed, "selector");
    const rawMatchText = getString(parsed, "match-text");
    const label = getString(parsed, "label");
    const placeholder = getString(parsed, "placeholder");
    const near = getString(parsed, "near");
    const role = getString(parsed, "role");
    const expectDownload = getBool(parsed, "expect-download");
    const downloadDir = getString(parsed, "download-dir");
    const isValueCarryingKind = kind === "fill" || kind === "type" || kind === "select";
    let text = rawText;
    let matchText = rawMatchText;
    if (isValueCarryingKind && rawValue !== undefined) {
      if (rawText !== undefined && matchText === undefined) {
        matchText = rawText;
      }
      text = rawValue;
    }
    const envelope = await router.act(target, {
      kind,
      ref: getString(parsed, "ref"),
      text,
      ...(html !== undefined ? { html } : {}),
      ...(parsed.flags.has("append") ? { append: getBool(parsed, "append") } : {}),
      ...(matchText !== undefined ? { matchText } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...(near !== undefined ? { near } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(nth !== undefined ? { nth } : {}),
      url: getString(parsed, "url"),
      key: getString(parsed, "key"),
      ...(direction !== undefined ? { direction: direction as "up" | "down" | "left" | "right" } : {}),
      ...(amount !== undefined ? { amount } : {}),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(expression !== undefined ? { expression } : {}),
      ...(files.length > 0 ? { paths: files } : {}),
      ...(selector !== undefined ? { selector } : {}),
      ...(expectDownload ? { expectDownload: true } : {}),
      ...(downloadDir !== undefined ? { downloadDir } : {}),
      ...(downloadTimeoutMs !== undefined ? { downloadTimeoutMs } : {}),
      ...(parsed.flags.has("foreground") ? { foreground: getBool(parsed, "foreground") } : {}),
      sessionId: getString(parsed, "session")
    });
    return finishEnvelope(io, envelope, json, () => {
      if (envelope.ok && envelope.data) {
        const data = envelope.data as {
          kind: string;
          ref?: string;
          message?: string;
          sideEffectDelivered: string;
          downloads?: Array<{ filename: string; sizeBytes: number; state: string }>;
          snapshot?: { refs?: Record<string, unknown>; text?: string };
        };
        const refsUpdated = data.snapshot !== undefined && Object.keys(data.snapshot.refs ?? {}).length > 0;
        const dlSummary =
          Array.isArray(data.downloads) && data.downloads.length > 0
            ? ` (downloaded: ${data.downloads.map((d) => `${d.filename} [${d.sizeBytes}B, ${d.state}]`).join(", ")})`
            : "";
        emit(
          io,
          `ok ${data.kind}${data.ref !== undefined ? ` ${data.ref}` : ""}: ${data.message ?? "done"} (sideEffectDelivered=${data.sideEffectDelivered})${dlSummary}${refsUpdated ? " (refs updated)" : ""}`
        );
      }
    });
  } finally {
    await router.close();
  }
}

function parseBatchPayload(
  raw: string,
  sourceLabel: string
): { steps: BatchStep[]; postSnapshot?: BatchPostSnapshotMode; stopOnError?: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new AnyError(
      "invalid_argument",
      `${sourceLabel} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      {
        hint: 'Example: --steps \'[{"op":"act","request":{"kind":"click","ref":"@e1"}}]\''
      }
    );
  }
  let steps: unknown = parsed;
  let postSnapshot: BatchPostSnapshotMode | undefined;
  let stopOnError: boolean | undefined;
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as { steps?: unknown }).steps)
  ) {
    const obj = parsed as { steps: unknown; postSnapshot?: unknown; stopOnError?: unknown };
    steps = obj.steps;
    if (obj.postSnapshot !== undefined) {
      if (obj.postSnapshot !== "final" && obj.postSnapshot !== "none" && obj.postSnapshot !== "each") {
        throw new AnyError(
          "invalid_argument",
          `batch "postSnapshot" must be "final", "none", or "each", got ${JSON.stringify(obj.postSnapshot)}`
        );
      }
      postSnapshot = obj.postSnapshot;
    }
    if (typeof obj.stopOnError === "boolean") stopOnError = obj.stopOnError;
  }
  if (!Array.isArray(steps)) {
    throw new AnyError("invalid_argument", `${sourceLabel} must be a JSON array of batch steps (or {"steps":[...]})`, {
      hint: 'Example: --steps \'[{"op":"act","request":{"kind":"click","ref":"@e1"}}]\''
    });
  }
  return {
    steps: steps as BatchStep[],
    ...(postSnapshot !== undefined ? { postSnapshot } : {}),
    ...(stopOnError !== undefined ? { stopOnError } : {})
  };
}

function renderBatch(io: CliIO, result: BatchResult): void {
  for (const step of result.results) {
    if (step.ok) {
      emit(io, `step ${step.index} ${step.op}: ok (${step.durationMs}ms)`);
    } else {
      const code = step.error?.code ?? "internal_error";
      emit(io, `step ${step.index} ${step.op}: error [${code}]: ${step.error?.message ?? "failed"} (${step.durationMs}ms)`);
    }
  }
  emit(
    io,
    `batch ${result.completed}/${result.total} completed in ${result.totalDurationMs}ms${result.stoppedEarly ? " (stopped early)" : ""}`
  );
}

async function handleBatch(io: CliIO, argv: string[]): Promise<number> {
  const specs: OptionSpec[] = [
    ...COMMON_TARGET_SPECS,
    { name: "steps", type: "string" },
    { name: "steps-file", type: "string" },
    { name: "post-snapshot", type: "string" },
    { name: "foreground", type: "boolean" },
    { name: "continue-on-error", type: "boolean" },
    { name: "allow-eval", type: "boolean" },
    { name: "upload-dir", type: "string" }
  ];
  const parsed = parseArgs(argv, specs);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), json);
  const target = parsed.positionals[0];
  if (target === undefined) {
    return finishError(
      io,
      failure("invalid_argument", "batch requires a <target> URI", "Example: any-use batch browser:chrome:1 --steps '[...]' --mock --json"),
      json
    );
  }
  const stepsRaw = getString(parsed, "steps");
  const stepsFile = getString(parsed, "steps-file");
  if (stepsRaw !== undefined && stepsFile !== undefined) {
    return finishError(
      io,
      failure("invalid_argument", "Pass either --steps or --steps-file, not both.", undefined, target),
      json
    );
  }
  if (stepsRaw === undefined && stepsFile === undefined) {
    return finishError(
      io,
      failure(
        "invalid_argument",
        "batch requires --steps '<json>' or --steps-file <path|->",
        'Example: any-use batch browser:chrome:1 --steps \'[{"op":"act","request":{"kind":"click","ref":"@e1"}}]\' --mock --json'
      ),
      json
    );
  }
  let payloadText: string;
  let sourceLabel = "--steps";
  if (stepsFile !== undefined) {
    sourceLabel = "--steps-file";
    try {
      if (stepsFile === "-") {
        payloadText = io.readStdin !== undefined ? io.readStdin() : readFileSync(0, "utf8");
      } else {
        const resolved = isAbsolute(stepsFile) ? stepsFile : resolve(io.cwd, stepsFile);
        payloadText = readFileSync(resolved, "utf8");
      }
    } catch (error) {
      return finishError(
        io,
        failure(
          "not_found",
          `Failed to read --steps-file "${stepsFile}": ${error instanceof Error ? error.message : String(error)}`,
          "Provide an existing JSON file path or '-' to read from stdin.",
          target
        ),
        json
      );
    }
  } else {
    payloadText = stepsRaw as string;
  }
  let parsedPayload: { steps: BatchStep[]; postSnapshot?: BatchPostSnapshotMode; stopOnError?: boolean };
  try {
    parsedPayload = parseBatchPayload(payloadText, sourceLabel);
  } catch (error) {
    const envelope = errorEnvelope(
      error instanceof AnyError ? error.toPayload() : new AnyError("invalid_argument", String(error)).toPayload(),
      target
    );
    return finishError(io, envelope, json);
  }
  const postSnapshotFlag = getString(parsed, "post-snapshot");
  let postSnapshot: BatchPostSnapshotMode | undefined = parsedPayload.postSnapshot;
  if (postSnapshotFlag !== undefined) {
    if (postSnapshotFlag !== "final" && postSnapshotFlag !== "none" && postSnapshotFlag !== "each") {
      return finishError(
        io,
        failure(
          "invalid_argument",
          `--post-snapshot must be "final", "none", or "each", got "${postSnapshotFlag}"`,
          undefined,
          target
        ),
        json
      );
    }
    postSnapshot = postSnapshotFlag;
  }
  const security = resolveCliActSecurity(
    io,
    { allowEval: getBool(parsed, "allow-eval"), uploadDirs: getStrings(parsed, "upload-dir") },
    false
  );
  const router = routerFromParsed(io, parsed, json, target, security);
  if (typeof router === "number") return router;
  try {
    const sessionId = getString(parsed, "session");
    const continueOnError = getBool(parsed, "continue-on-error");
    const stopOnError = continueOnError ? false : (parsedPayload.stopOnError ?? true);
    const request: BatchRequest = {
      steps: parsedPayload.steps,
      stopOnError,
      ...(postSnapshot !== undefined ? { postSnapshot } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(parsed.flags.has("foreground") ? { foreground: getBool(parsed, "foreground") } : {})
    };
    const envelope = await router.batch(target, request);
    return finishEnvelope(io, envelope, json, () => {
      if (envelope.ok && envelope.data) renderBatch(io, envelope.data as BatchResult);
    });
  } finally {
    await router.close();
  }
}

async function handleWait(io: CliIO, argv: string[]): Promise<number> {
  const specs: OptionSpec[] = [
    ...COMMON_TARGET_SPECS,
    { name: "text", type: "string" },
    { name: "gone", type: "string" },
    { name: "enabled", type: "string" },
    { name: "selector", type: "string" },
    { name: "timeout", type: "string" }
  ];
  const parsed = parseArgs(argv, specs);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), json);
  const target = parsed.positionals[0];
  if (target === undefined) {
    return finishError(io, failure("invalid_argument", "wait requires a <target> URI", 'Example: any-use wait browser:chrome:1 --text "Order placed" --timeout 5000'), json);
  }
  let timeoutMs: number | undefined;
  const timeoutRaw = getString(parsed, "timeout");
  if (timeoutRaw !== undefined) {
    try {
      timeoutMs = parseInteger(timeoutRaw, "--timeout");
    } catch (error) {
      return finishError(io, errorEnvelope(new AnyError("invalid_argument", (error as Error).message).toPayload(), target), json);
    }
  }
  const router = routerFromParsed(io, parsed, json, target);
  if (typeof router === "number") return router;
  try {
    const selector = getString(parsed, "selector");
    const envelope = await router.wait(target, {
      text: getString(parsed, "text"),
      gone: getString(parsed, "gone"),
      enabled: getString(parsed, "enabled"),
      ...(selector !== undefined ? { selector } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      sessionId: getString(parsed, "session")
    });
    return finishEnvelope(io, envelope, json, () => {
      if (envelope.ok) renderWait(io, envelope.data as WaitResult | undefined);
    });
  } finally {
    await router.close();
  }
}

async function handleScreenshot(io: CliIO, argv: string[]): Promise<number> {
  const specs: OptionSpec[] = [
    ...COMMON_TARGET_SPECS,
    { name: "out", type: "string" },
    { name: "full-page", type: "boolean" },
    { name: "format", type: "string" },
    { name: "annotate", type: "boolean" },
    { name: "foreground", type: "boolean" }
  ];
  const parsed = parseArgs(argv, specs);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), json);
  const target = parsed.positionals[0];
  if (target === undefined) {
    return finishError(io, failure("invalid_argument", "screenshot requires a <target> URI", "Example: any-use screenshot browser:chrome:1 --out shot.png --mock"), json);
  }
  const format = getString(parsed, "format");
  const router = routerFromParsed(io, parsed, json, target);
  if (typeof router === "number") return router;
  try {
    const annotate = getBool(parsed, "annotate");
    const envelope = await router.screenshot(target, {
      fullPage: getBool(parsed, "full-page"),
      ...(format !== undefined ? { format: format as "png" | "jpeg" | "webp" } : {}),
      ...(annotate ? { annotate: true } : {}),
      ...(parsed.flags.has("foreground") ? { foreground: getBool(parsed, "foreground") } : {}),
      sessionId: getString(parsed, "session")
    });
    if (!envelope.ok) return finishFailure(io, envelope, json);
    const data = envelope.data as { data: string; mimeType: string; format: "png" | "jpeg" | "webp"; width: number; height: number };
    const outOption = getString(parsed, "out");
    const outPath = outOption !== undefined
      ? (isAbsolute(outOption) ? outOption : resolve(io.cwd, outOption))
      : resolve(io.cwd, `any-use-screenshot.${data.format}`);
    try {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, Buffer.from(data.data, "base64"));
    } catch (error) {
      return finishError(
        io,
        failure("internal_error", `Failed to write screenshot to ${outPath}: ${error instanceof Error ? error.message : String(error)}`, undefined, target),
        json
      );
    }
    const bytes = Buffer.from(data.data, "base64").length;
    if (json) {
      emitJson(io, { ...envelope, data: { ...data, savedTo: outPath } });
    } else {
      emit(io, `Saved screenshot to ${outPath} (${data.format}, ${data.width}x${data.height}, ${bytes} bytes)`);
    }
    return 0;
  } finally {
    await router.close();
  }
}

function finishFailure(io: CliIO, envelope: AnyFailureEnvelope, json: boolean): number {
  if (json) emitJson(io, envelope);
  else emitFailureHuman(io, envelope);
  return 1;
}

async function handleSession(io: CliIO, argv: string[]): Promise<number> {
  const specs: OptionSpec[] = [
    { name: "json", type: "boolean" },
    { name: "owner", type: "string" },
    { name: "session", type: "string" },
    { name: "ttl", type: "string" },
    { name: "foreground", type: "boolean" }
  ];
  const parsed = parseArgs(argv, specs);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), json);
  const op = parsed.positionals[0];
  const target = parsed.positionals[1];
  if (op === undefined) {
    return finishError(io, failure("invalid_argument", "session requires an <op>", "Use one of: acquire, release, list, status"), json);
  }
  let ttlMs: number | undefined;
  const ttlRaw = getString(parsed, "ttl");
  if (ttlRaw !== undefined) {
    try {
      ttlMs = parseInteger(ttlRaw, "--ttl");
    } catch (error) {
      return finishError(io, errorEnvelope(new AnyError("invalid_argument", (error as Error).message).toPayload(), target), json);
    }
  }
  const router = createBaseRouter(io);
  const envelope = await router.session({
    op,
    ...(target !== undefined ? { target } : {}),
    sessionId: getString(parsed, "session"),
    owner: getString(parsed, "owner"),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    ...(parsed.flags.has("foreground") ? { foreground: getBool(parsed, "foreground") } : {})
  });
  return finishEnvelope(io, envelope, json, () => {
    if (envelope.ok) renderSession(io, envelope.data as SessionData | undefined, envelope.target);
  });
}

async function handleSkills(io: CliIO, argv: string[]): Promise<number> {
  const specs: OptionSpec[] = [
    { name: "json", type: "boolean" },
    { name: "agent", type: "string" },
    { name: "dir", type: "string" }
  ];
  const parsed = parseArgs(argv, specs);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), json);
  const sub = parsed.positionals[0];
  if (sub === "print") {
    try {
      io.stdout(readSkillContent());
      return 0;
    } catch (error) {
      return finishError(io, errorEnvelope(new AnyError("internal_error", error instanceof Error ? error.message : String(error)).toPayload()), json);
    }
  }
  if (sub === "install") {
    const agentRaw = getString(parsed, "agent") ?? "generic";
    if (!isSkillAgent(agentRaw)) {
      return finishError(
        io,
        failure("invalid_argument", `Unknown agent "${agentRaw}"`, `Use one of: ${SKILL_AGENTS.join(", ")}`),
        json
      );
    }
    const agent: SkillAgent = agentRaw;
    try {
      const result = installSkill(agent, {
        ...(getString(parsed, "dir") !== undefined ? { dir: getString(parsed, "dir") } : {}),
        cwd: io.cwd,
        homeDir: io.homeDir
      });
      if (json) {
        emitJson(io, { ok: true, data: { agent: result.agent, dir: result.dir, path: result.path } });
      } else {
        emit(io, `Installed any-use skill to ${result.path}`);
      }
      return 0;
    } catch (error) {
      const anyErr = error instanceof AnyError ? error : new AnyError("internal_error", error instanceof Error ? error.message : String(error));
      return finishError(io, errorEnvelope(anyErr.toPayload()), json);
    }
  }
  return finishError(
    io,
    failure("invalid_argument", `Unknown skills subcommand "${sub ?? ""}"`, "Use: any-use skills print | any-use skills install [--agent claude|codex|orca|generic] [--dir <path>]"),
    json
  );
}

async function handleMcp(io: CliIO, argv: string[]): Promise<number> {
  const specs: OptionSpec[] = [
    { name: "transport", type: "string" },
    { name: "host", type: "string" },
    { name: "port", type: "string" },
    { name: "allow-eval", type: "boolean" },
    { name: "upload-dir", type: "string" },
    { name: "audit-log", type: "string" },
    { name: "mock", type: "boolean" },
    { name: "cdp-url", type: "string" },
    { name: "relay", type: "string" },
    { name: "challenge-webhook", type: "string" }
  ];
  const parsed = parseArgs(argv, specs);
  if (parsed.error) return finishFailure(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), false);
  const transport = getString(parsed, "transport") ?? "stdio";
  if (transport !== "stdio" && transport !== "http") {
    return finishFailure(io, failure("invalid_argument", `Unknown transport "${transport}"`, "Use one of: stdio, http"), false);
  }
  let port = 8765;
  const portRaw = getString(parsed, "port");
  if (portRaw !== undefined) {
    try {
      port = parseInteger(portRaw, "--port");
    } catch (error) {
      return finishFailure(io, failure("invalid_argument", (error as Error).message), false);
    }
    if (port < 0 || port > 65535) {
      return finishFailure(io, failure("invalid_argument", `--port must be between 0 and 65535, got ${port}`), false);
    }
  }
  const host = getString(parsed, "host") ?? "127.0.0.1";
  const security = resolveCliActSecurity(
    io,
    { allowEval: getBool(parsed, "allow-eval"), uploadDirs: getStrings(parsed, "upload-dir") },
    true
  ) as ActSecurityPolicy;
  const auditLog = getString(parsed, "audit-log");
  const mcpCaller = resolveCallerIdentity({ role: "mcp", env: io.env });
  const router = routerFromParsed(io, parsed, false, undefined, security, {
    caller: mcpCaller,
    ...(auditLog !== undefined ? { auditLogPath: auditLog } : {})
  });
  if (typeof router === "number") return router;
  if (transport === "http") {
    const running = await startHttpServer(router, { host, port, security });
    io.stderr(`any-use MCP Streamable HTTP server listening on ${running.url}\n`);
    const shutdown = (): void => {
      void Promise.allSettled([running.close(), router.close()]).finally(() => {
        process.exit(0);
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return 0;
  }
  await startStdioServer(router, { security });
  return 0;
}


export function formatDoctorReport(data: DoctorReportData): string {
  const lines: string[] = [];
  lines.push(`any-use doctor ${data.version}`);
  lines.push(`Node v${data.node.version} (${data.node.required} required): ${data.node.ok ? "OK" : "Unsupported"}`);
  lines.push("");
  const rows: string[][] = [
    ["SURFACE", "STATUS", "ENGINE", "INSTALL / DETAIL"],
    ...(["browser", "desktop", "android", "ios"] as const).map((surface) => {
      const report = data.surfaces[surface];
      const detail = report.ready
        ? (report.notes ?? "Ready")
        : (report.installCommand ?? report.error ?? "Install an official upstream engine.");
      return [
        surface,
        report.status,
        report.engine,
        detail.replace(/\s+/g, " ").trim()
      ];
    })
  ];
  const widths = [0, 0, 0, 0];
  for (const row of rows) {
    for (let i = 0; i < row.length; i += 1) {
      widths[i] = Math.max(widths[i] ?? 0, (row[i] ?? "").length);
    }
  }
  for (const row of rows) {
    lines.push(row.map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0))).join("  ").trimEnd());
  }
  lines.push("");
  const relays = Object.values(data.relays);
  if (relays.length === 0) {
    lines.push("Relays: none configured (set ANY_USE_RELAYS or pass --relay <host>=<url>)");
    return lines.join("\n");
  }
  lines.push("Relays:");
  for (const relay of relays) {
    const parts = [`  ${relay.host}`, relay.status, relay.url];
    if (relay.version !== undefined) parts.push(`version=${relay.version}`);
    if (relay.surfaces !== undefined) parts.push(`surfaces=${relay.surfaces.join(",")}`);
    if (relay.error !== undefined) parts.push(`error=${relay.error}`);
    lines.push(parts.join("  "));
  }
  return lines.join("\n");
}

function renderDoctor(io: CliIO, data: DoctorReportData): void {
  emit(io, formatDoctorReport(data));
}

async function handleDoctor(io: CliIO, argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, [{ name: "json", type: "boolean" }]);
  const json = getBool(parsed, "json");
  if (parsed.error) return finishError(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), json);
  let drivers: DefaultDrivers | undefined;
  let router: AnyRouter | undefined;
  let envelope: AnyEnvelope<DoctorReportData> | undefined;
  try {
    drivers = createDefaultDrivers(io, {});
    router = new AnyRouter();
    for (const driver of Object.values(drivers)) router.registerDriver(driver);
    envelope = await buildDoctorReport(io, { version: CLI_VERSION, drivers });
  } catch (error) {
    return finishError(io, toErrorEnvelope(error), json);
  } finally {
    await router?.close();
  }
  if (envelope === undefined) return 1;
  if (!envelope.ok) return finishError(io, envelope, json);
  if (json) emitJson(io, envelope);
  else if (envelope.data !== undefined) renderDoctor(io, envelope.data);
  return 0;
}

async function handleRelay(io: CliIO, argv: string[]): Promise<number> {
  const sub = argv[0];
  if (sub !== "serve") {
    return finishError(
      io,
      failure(
        "invalid_argument",
        `Unknown relay subcommand "${sub ?? ""}"`,
        "Use: any-use relay serve [--host 127.0.0.1] [--port 8766] [--token <secret>] [--allow-insecure-localhost] [--mock]"
      ),
      false
    );
  }
  const specs: OptionSpec[] = [
    { name: "host", type: "string" },
    { name: "port", type: "string" },
    { name: "token", type: "string" },
    { name: "eval-token", type: "string" },
    { name: "allow-insecure-localhost", type: "boolean" },
    { name: "allow-eval", type: "boolean" },
    { name: "upload-dir", type: "string" },
    { name: "audit-log", type: "string" },
    { name: "mock", type: "boolean" },
    { name: "cdp-url", type: "string" },
    { name: "relay", type: "string" },
    { name: "challenge-webhook", type: "string" }
  ];
  const parsed = parseArgs(argv.slice(1), specs);
  if (parsed.error) return finishFailure(io, failure("invalid_argument", parsed.error, "Run `any-use --help`."), false);
  let port = RELAY_DEFAULT_PORT;
  const portRaw = getString(parsed, "port");
  if (portRaw !== undefined) {
    try {
      port = parseInteger(portRaw, "--port");
    } catch (error) {
      return finishFailure(io, failure("invalid_argument", (error as Error).message), false);
    }
    if (port < 0 || port > 65535) {
      return finishFailure(io, failure("invalid_argument", `--port must be between 0 and 65535, got ${port}`), false);
    }
  }
  const host = getString(parsed, "host") ?? RELAY_DEFAULT_HOST;
  const token = getString(parsed, "token");
  const evalTokenFlag = getString(parsed, "eval-token");
  const envEvalToken = readEnvWithFallback(RELAY_EVAL_TOKEN_ENV, LEGACY_RELAY_EVAL_TOKEN_ENV, io.env, false);
  const evalToken =
    evalTokenFlag !== undefined && evalTokenFlag.trim() !== ""
      ? evalTokenFlag
      : envEvalToken !== undefined && envEvalToken.trim() !== ""
        ? envEvalToken
        : undefined;
  const allowInsecureLocalhost = getBool(parsed, "allow-insecure-localhost");
  const security = resolveCliActSecurity(
    io,
    { allowEval: getBool(parsed, "allow-eval"), uploadDirs: getStrings(parsed, "upload-dir") },
    true
  ) as ActSecurityPolicy;
  // When --eval-token is configured, RelayServer enforces per-request allowEval
  // (true ONLY for strict loopback + timing-safe evalToken match; false for all
  // other requests). The private router keeps uploadDirs enforcement while
  // delegating the per-request allowEval gate to RelayServer.
  const routerSecurity: ActSecurityPolicy =
    evalToken !== undefined ? { ...security, allowEval: true } : security;
  const auditLog = getString(parsed, "audit-log");
  const auditStderr = (line: string): void => {
    io.stderr(line);
  };
  const router = routerFromParsed(io, parsed, false, undefined, routerSecurity, {
    caller: resolveCallerIdentity({ role: "relay", env: io.env }),
    ...(auditLog !== undefined ? { auditLogPath: auditLog } : {}),
    auditStderr
  });
  if (typeof router === "number") return router;
  let running: RunningRelayServer;
  try {
    const challengeWebhookUrl = resolveChallengeWebhookUrl(io, getString(parsed, "challenge-webhook"));
    running = await startRelayServer(router, {
      host,
      port,
      allowInsecureLocalhost,
      env: io.env,
      security,
      auditStderr,
      ...(auditLog !== undefined ? { auditLogPath: auditLog } : {}),
      ...(challengeWebhookUrl !== undefined ? { challengeWebhookUrl } : {}),
      ...(token !== undefined && token !== "" ? { token } : {}),
      ...(evalToken !== undefined ? { evalToken } : {})
    });
  } catch (error) {
    await router.close();
    return finishFailure(io, toErrorEnvelope(error), false);
  }
  emit(io, `any-use relay server listening on ${running.url}`);
  emit(io, `health check: GET ${running.url}/health`);
  if (io.onRelayServer !== undefined) {
    io.onRelayServer(running);
    return 0;
  }
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void Promise.allSettled([running.close(), router.close()]).then(
      () => process.exit(0),
      () => process.exit(0)
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return 0;
}

/** Run the any-use CLI and resolve with the process exit code (0 ok, 1 error). */
export async function runCli(argv: string[], ioInput: IOInput = {}): Promise<number> {
  const io = createIO(ioInput);
  if (argv.length === 0) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  const first = argv[0] as string;
  if (first === "--help" || first === "-h" || first === "help") {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (first === "--version" || first === "-v" || first === "version") {
    emit(io, CLI_VERSION);
    return 0;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  const rest = argv.slice(1);
  const cliCaller = resolveCallerIdentity({ role: "cli", env: io.env });
  const runWithCliCaller = <T>(fn: () => Promise<T>): Promise<T> =>
    runWithBrowserAuditContext({ caller: cliCaller }, fn);
  switch (first) {
    case "targets":
      return runWithCliCaller(() => handleTargets(io, rest));
    case "snapshot":
      return runWithCliCaller(() => handleSnapshot(io, rest));
    case "act":
      return runWithCliCaller(() => handleAct(io, rest));
    case "batch":
      return runWithCliCaller(() => handleBatch(io, rest));
    case "wait":
      return runWithCliCaller(() => handleWait(io, rest));
    case "screenshot":
      return runWithCliCaller(() => handleScreenshot(io, rest));
    case "session":
      return handleSession(io, rest);
    case "skills":
      return handleSkills(io, rest);
    case "mcp":
      return handleMcp(io, rest);
    case "doctor":
      return handleDoctor(io, rest);
    case "relay":
      return handleRelay(io, rest);
    default: {
      io.stderr(`error [invalid_argument]: Unknown command "${first}". Run \`any-use --help\` for usage.\n`);
      return 1;
    }
  }
}
