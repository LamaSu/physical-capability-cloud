/**
 * What the server keeps only in memory says so when it is handed in: a run-time capability
 * definition and an operator's notification channel answer `kept: "until the server restarts"`,
 * and a definition handed in again after a restart gives the same digest.
 */
import { describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { actAsAdmin } from "./helpers/act-as-admin.js";
import { csdRoutes, resetCsdRegistry } from "../routes/csd.js";
import { operatorChannelsRoutes, _clearOperatorChannelsForTests } from "../routes/operator-channels.js";

const TEST_CSD = {
  url: "pcc://capabilities/test-kept/v1", version: "1.0.0", status: "active", name: "TEST kept capability",
  description: "A test capability handed in at run time", kind: "base", baseDefinition: null,
  parameters: [], constraints: [], pricing: { basePrice: "1.00", currency: "USDC" },
};

async function STAND_IN_app(register: (app: FastifyInstance) => Promise<void>): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => { (req as unknown as { apiKeyId: string }).apiKeyId = "STAND_IN_csd_key"; });
  await register(app);
  await app.ready();
  return app;
}

describe("kept until the server restarts", () => {
  it("a definition says it is kept until the server restarts, and handed in again after one gives the same digest", async () => {
    resetCsdRegistry();
    const app = await STAND_IN_app(async (a) => { await a.register(csdRoutes); });
    const first = await app.inject({ method: "POST", url: "/api/csd", payload: TEST_CSD });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ registered: true, kept: "until the server restarts" });
    expect(first.json().keptNote).toMatch(/hand in the same document again/);
    expect(first.json().keptNote).toMatch(/who handed it in is kept in memory too/i);
    expect(first.json().digest).toMatch(/[0-9a-f]{64}/);
    resetCsdRegistry(); // what a restart leaves: only the built-in definitions
    expect((await app.inject({ method: "GET", url: `/api/csd/${encodeURIComponent(TEST_CSD.url)}` })).statusCode).toBe(404);
    const again = await app.inject({ method: "POST", url: "/api/csd", payload: TEST_CSD });
    expect(again.statusCode).toBe(200);
    expect(again.json().digest).toBe(first.json().digest);
    await app.close();
  });

  it("a notification channel says it is kept until the server restarts", async () => {
    _clearOperatorChannelsForTests();
    const app = Fastify({ logger: false });
    actAsAdmin(app);
    await app.register(operatorChannelsRoutes);
    await app.ready();
    const res = await app.inject({
      method: "POST", url: "/api/operators/test-shop/channels",
      payload: { label: "TEST counter", transport: "manual", describe: "TEST staff watch the dashboard" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ kept: "until the server restarts" });
    expect(res.json().keptNote).toMatch(/attach this channel again/);
    await app.close();
  });
});
