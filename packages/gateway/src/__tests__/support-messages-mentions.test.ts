/**
 * The support message is posted to the configured Discord webhook with mentions switched off,
 * so operator text such as "@everyone" cannot call a whole channel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";

let stub: http.Server;
let received: Array<Record<string, unknown>>;
let app: FastifyInstance;

beforeEach(async () => {
  received = [];
  stub = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      received.push(JSON.parse(raw));
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("DISCORD_WEBHOOK_URL", `http://127.0.0.1:${(stub.address() as AddressInfo).port}/TEST_webhook`);
  vi.stubEnv("PCC_ADMIN_KEY", "TEST_support_admin_key");
  vi.resetModules();
  const { supportMessageRoutes } = await import("../routes/support-messages.js");
  app = Fastify({ logger: false });
  await app.register(supportMessageRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await new Promise<void>((resolve) => stub.close(() => resolve()));
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function delivered(count: number): Promise<void> {
  for (let i = 0; i < 100 && received.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("support message Discord post", () => {
  it("switches mentions off for a new thread and for a message added to it", async () => {
    for (const message of ["@everyone TEST help", "@here <@&123> TEST again"]) {
      const res = await app.inject({
        method: "POST", url: "/api/operator/support",
        // A message joins a kernel's thread as from its operator; the admin may write for any kernel.
        headers: { "x-admin-key": "TEST_support_admin_key" },
        payload: { kernelId: "TEST_kernel_mentions", kernelName: "@everyone", message },
      });
      expect(res.statusCode).toBe(200);
    }
    await delivered(2);
    expect(received).toHaveLength(2);
    for (const post of received) {
      expect(String(post.content)).toContain("@everyone");
      expect(post.allowed_mentions).toEqual({ parse: [] });
    }
  });
});
