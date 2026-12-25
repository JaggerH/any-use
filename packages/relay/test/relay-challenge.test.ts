import { afterEach, describe, expect, it } from "vitest";
import {
  AnyRouter,
  CHALLENGE_INTERVENTION_HINT,
  createChallengeError,
  type AnyDriver,
  type ChallengeWebhookPayload
} from "@any-use/core";
import { RemoteRelayClient, envelopeToAnyError, startRelayServer, type RunningRelayServer } from "../src/index.js";

const servers: RunningRelayServer[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()?.close();
  }
});

describe("Relay challenge_detected details passthrough & challengeWebhookUrl", () => {
  it("preserves structured error.details across HTTP relay and fires challengeWebhookUrl without double-notifying", async () => {
    const webhookCalls: ChallengeWebhookPayload[] = [];
    const webhookFetch: typeof fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      webhookCalls.push(JSON.parse(String(init?.body ?? "{}")) as ChallengeWebhookPayload);
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const driver: AnyDriver = {
      surface: "browser",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [],
      snapshot: async () => {
        throw createChallengeError("Turnstile wall on relay", {
          provider: "cloudflare_turnstile",
          signal: 'iframe[src*="challenges.cloudflare.com"]',
          url: "https://remote.example.com/portal",
          title: "Just a moment...",
          target: "browser:chrome:11",
          detectedAt: "2026-12-25T16:20:00.000Z"
        });
      },
      act: async () => ({ kind: "click", sideEffectDelivered: "yes" }),
      wait: async () => ({ satisfied: true, elapsedMs: 1, conditions: ["text"] }),
      screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 })
    };

    const router = new AnyRouter();
    router.registerDriver(driver);

    const running = await startRelayServer(router, {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      hostName: "cortana",
      challengeWebhookUrl: "https://hooks.example.com/relay-challenge",
      challengeWebhookFetch: webhookFetch
    });
    servers.push(running);

    const client = new RemoteRelayClient({ hosts: { cortana: running.url } });
    try {
      const envelope = await client.snapshot("cortana", "browser:chrome:11", { noCache: true });
      expect(envelope.ok).toBe(false);
      if (envelope.ok) return;
      expect(envelope.error.code).toBe("challenge_detected");
      expect(envelope.error.hint).toBe(CHALLENGE_INTERVENTION_HINT);
      expect(envelope.error.details).toEqual({
        provider: "cloudflare_turnstile",
        signal: 'iframe[src*="challenges.cloudflare.com"]',
        url: "https://remote.example.com/portal",
        title: "Just a moment...",
        target: "browser:chrome:11",
        detectedAt: "2026-12-25T16:20:00.000Z"
      });

      const rebuilt = envelopeToAnyError(envelope);
      expect(rebuilt?.code).toBe("challenge_detected");
      expect(rebuilt?.details).toEqual(envelope.error.details);

      await new Promise((r) => setTimeout(r, 15));
      expect(webhookCalls).toHaveLength(1);
      expect(webhookCalls[0]).toMatchObject({
        event: "challenge_detected",
        host: "cortana",
        target: "browser:chrome:11",
        provider: "cloudflare_turnstile",
        url: "https://remote.example.com/portal",
        title: "Just a moment..."
      });
    } finally {
      client.close();
    }
  });
});
