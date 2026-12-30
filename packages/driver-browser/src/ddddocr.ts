import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { AnyError } from "@any-use/core";
import { isRecord, stripDataUrl } from "./common.js";

export interface DdddOcrClientOptions {
  /** Base URL of `python -m ddddocr api`, e.g. http://127.0.0.1:8767 */
  baseUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface DdddOcrTextResult {
  text: string;
  processingTime: number;
  raw: unknown;
}

export interface DdddOcrDetectResult {
  boxes: number[][];
  processingTime: number;
  raw: unknown;
}

export interface DdddOcrSlideResult {
  x: number;
  y: number;
  box?: number[];
  processingTime: number;
  raw: unknown;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseTargetBox(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length < 2) return undefined;
  const numbers = value.filter((item): item is number => typeof item === "number" && Number.isFinite(item));
  return numbers.length >= 2 ? numbers : undefined;
}

/**
 * Thin client for the ddddocr HTTP API sidecar.
 * The sidecar binds loopback by default; this client never uploads images
 * anywhere except the configured URL.
 */
export class DdddOcrClient {
  private baseUrl: string;
  private timeoutMs: number;
  private fetchImpl: typeof fetch;

  constructor(options: DdddOcrClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async health(): Promise<{ status: string; raw: unknown }> {
    const raw = await this.request("/health", { method: "GET" });
    const record = isRecord(raw) ? raw : {};
    return { status: stringValue(record.status) ?? "unknown", raw };
  }

  async ocr(
    imageBase64: string,
    options: { probability?: boolean; colors?: string[] } = {}
  ): Promise<DdddOcrTextResult> {
    const raw = await this.postJson("/ocr", {
      image: stripDataUrl(imageBase64),
      ...(options.probability === true ? { probability: true } : {}),
      ...(options.colors && options.colors.length > 0 ? { colors: options.colors } : {})
    });
    const record = isRecord(raw) ? raw : {};
    return {
      text: stringValue(record.result) ?? stringValue(record.text) ?? "",
      processingTime: numberValue(record.processing_time) ?? 0,
      raw
    };
  }

  async detect(imageBase64: string): Promise<DdddOcrDetectResult> {
    const raw = await this.postJson("/det", { image: stripDataUrl(imageBase64) });
    const record = isRecord(raw) ? raw : {};
    const boxes = Array.isArray(record.result)
      ? record.result
          .map((item) => parseTargetBox(item))
          .filter((item): item is number[] => item !== undefined)
      : [];
    return { boxes, processingTime: numberValue(record.processing_time) ?? 0, raw };
  }

  async slideMatch(
    targetImageBase64: string,
    backgroundImageBase64: string,
    options: { simpleTarget?: boolean; flag?: boolean } = {}
  ): Promise<DdddOcrSlideResult> {
    const raw = await this.postJson("/slide_match", {
      target_image: stripDataUrl(targetImageBase64),
      background_image: stripDataUrl(backgroundImageBase64),
      ...(options.simpleTarget === true ? { simple_target: true } : {}),
      ...(options.flag === true ? { flag: true } : {})
    });
    const record = isRecord(raw) ? raw : {};
    const result = isRecord(record.result) ? record.result : {};
    const box = parseTargetBox(result.target);
    const x = numberValue(result.target_x) ?? numberValue(result.x) ?? box?.[0] ?? 0;
    const y =
      numberValue(result.target_y) ??
      numberValue(result.y) ??
      (box && box.length >= 4 ? box[1] : undefined) ??
      0;
    return {
      x,
      y,
      ...(box && box.length >= 4 ? { box } : {}),
      processingTime: numberValue(record.processing_time) ?? 0,
      raw
    };
  }

  async slideComparison(targetImageBase64: string, backgroundImageBase64: string): Promise<DdddOcrSlideResult> {
    const raw = await this.postJson("/slide_comparison", {
      target_image: stripDataUrl(targetImageBase64),
      background_image: stripDataUrl(backgroundImageBase64)
    });
    const record = isRecord(raw) ? raw : {};
    const result = isRecord(record.result) ? record.result : {};
    const box = parseTargetBox(result.target);
    const x = numberValue(result.x) ?? box?.[0] ?? 0;
    const y = numberValue(result.y) ?? (box && box.length >= 2 ? box[1] : undefined) ?? 0;
    return {
      x,
      y,
      ...(box && box.length >= 4 ? { box } : {}),
      processingTime: numberValue(record.processing_time) ?? 0,
      raw
    };
  }

  async setCharsetRange(charsetRange: string): Promise<void> {
    await this.postJson("/set_charset_range", {
      charset_range: Array.from(charsetRange)
    });
  }

  private async postJson(path: string, body: unknown): Promise<unknown> {
    return this.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  private async request(path: string, init: RequestInit): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal
      });
      const text = await response.text();
      if (!response.ok) {
        throw new AnyError("internal_error", `ddddocr ${path} returned HTTP ${response.status}: ${text.slice(0, 240)}`);
      }
      if (text.trim() === "") return {};
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new AnyError("internal_error", `ddddocr ${path} returned a non-JSON response.`);
      }
    } catch (error) {
      if (error instanceof AnyError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new AnyError("wait_timeout", `ddddocr ${path} timed out after ${this.timeoutMs}ms`, {
          retryable: true,
          sideEffectDelivered: "no"
        });
      }
      throw new AnyError(
        "internal_error",
        `ddddocr ${path} request failed: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface DdddOcrSidecarOptions {
  python?: string;
  host?: string;
  /** 0 asks the OS for a free loopback port. */
  port?: number;
  startupTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  extraArgs?: string[];
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Optional convenience launcher for `python -m ddddocr api`.
 * The process is a local loopback-only sidecar and is killed on close().
 */
export class DdddOcrSidecar {
  private options: DdddOcrSidecarOptions;
  private child: ChildProcess | null = null;
  private baseUrl: string | null = null;

  constructor(options: DdddOcrSidecarOptions = {}) {
    this.options = options;
  }

  async start(): Promise<string> {
    if (this.baseUrl !== null) return this.baseUrl;
    const python = this.options.python ?? "python3";
    const host = this.options.host ?? "127.0.0.1";
    const port = this.options.port && this.options.port > 0 ? this.options.port : await allocateLoopbackPort();
    const args = [
      "-m",
      "ddddocr",
      "api",
      "--host",
      host,
      "--port",
      String(port),
      "--show-ad",
      "false",
      ...(this.options.extraArgs ?? [])
    ];
    const child = spawn(python, args, {
      env: { ...process.env, ...this.options.env },
      stdio: "ignore"
    });
    this.child = child;
    const url = `http://${host}:${port}`;
    const startupTimeoutMs = this.options.startupTimeoutMs ?? 15_000;
    const deadline = Date.now() + startupTimeoutMs;
    const spawnState: { error: Error | null } = { error: null };
    child.once("error", (error) => {
      spawnState.error = error;
    });
    for (;;) {
      if (spawnState.error !== null) {
        this.close();
        throw new AnyError("internal_error", `Failed to start ddddocr sidecar: ${spawnState.error.message}`);
      }
      if (child.exitCode !== null) {
        this.child = null;
        throw new AnyError(
          "internal_error",
          `ddddocr sidecar exited before becoming healthy (code ${child.exitCode}). Ensure Python 3 and \`pip install ddddocr\` are available.`
        );
      }
      try {
        const response = await fetch(`${url}/health`);
        if (response.ok) {
          this.baseUrl = url;
          return url;
        }
      } catch {
        // not ready yet
      }
      if (Date.now() >= deadline) {
        this.close();
        throw new AnyError(
          "wait_timeout",
          `ddddocr sidecar did not become healthy within ${startupTimeoutMs}ms at ${url}.`,
          { retryable: true, sideEffectDelivered: "no" }
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  close(): void {
    const child = this.child;
    this.child = null;
    this.baseUrl = null;
    if (child !== null && child.exitCode === null && child.killed !== true) {
      try {
        child.kill("SIGTERM");
      } catch {
        // best effort
      }
    }
  }

  url(): string | null {
    return this.baseUrl;
  }
}
