import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { closeStore, initStore } from "../db.js";
import type { CapabilityDTO, KernelDTO } from "../facades/types.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { capabilityRoutes } from "../routes/capabilities.js";
import { kernelRoutes } from "../routes/kernels.js";
import { recordedKernelOperator } from "../auth/kernel-authority.js";

it("a newly published capability reaches /discover for visitors and signed-in callers", async () => {
  const app = Fastify({ logger: false });
  const envNames = ["PCC_DB_PATH", "DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH"] as const;
  const savedEnv = new Map(envNames.map((name) => [name, process.env[name]]));
  process.env.PCC_DB_PATH = ":memory:";
  delete process.env.DATABASE_URL;
  delete process.env.RAILWAY_VOLUME_MOUNT_PATH;

  try {
    closeStore();
    initStore({ seed: false });
    __resetScopeCacheForTests();
    await app.register(apiGate);
    await app.register(scopeChecker);
    await app.register(kernelRoutes);
    await app.register(capabilityRoutes);
    await app.ready();

    const operator = provisionApiKey({ operatorId: randomUUID() });
    const signedIn = provisionApiKey({ operatorId: randomUUID() });
    expect(signedIn.record.operatorId).not.toBe(operator.record.operatorId);
    const operatorHeaders = { authorization: `Bearer ${operator.rawKey}` };
    // authorizedFetch sends the signed-in browser's own key as a Bearer token.
    const signedInHeaders = { authorization: `Bearer ${signedIn.rawKey}` };

    const registration = await app.inject({
      method: "POST",
      url: "/api/kernels",
      headers: operatorHeaders,
      payload: {},
    });
    expect(registration.statusCode).toBe(201);
    const { kernel } = registration.json<{ kernel: KernelDTO }>();
    // The public answer shows only a wallet operator; the row records the key's operator id.
    expect(kernel.operatorAddress).toBeNull();
    expect(recordedKernelOperator(kernel.id)?.operatorAddress).toBe(operator.record.operatorId);

    async function readDiscover(headers?: Record<string, string>) {
      const capabilities = await app.inject({
        method: "GET",
        url: "/api/capabilities?offset=0&limit=200",
        headers,
      });
      expect(capabilities.statusCode).toBe(200);
      const kernels = await app.inject({ method: "GET", url: "/api/kernels", headers });
      expect(kernels.statusCode).toBe(200);
      return {
        items: capabilities.json<{ items: CapabilityDTO[] }>().items,
        kernels: kernels.json<{ kernels: KernelDTO[] }>().kernels,
      };
    }

    // Omitting headers sends neither authorization nor a cookie for the visitor.
    const visitorBefore = await readDiscover();
    const signedInBefore = await readDiscover(signedInHeaders);
    expect(visitorBefore.items).toEqual([]);
    expect(signedInBefore.items).toEqual([]);

    const published = await app.inject({
      method: "POST",
      url: "/api/capabilities",
      headers: operatorHeaders,
      payload: { kernelId: kernel.id, type: "courier.dispatch" },
    });
    expect(published.statusCode).toBe(201);
    const { capability } = published.json<{ capability: CapabilityDTO }>();
    expect(capability.id).toEqual(expect.any(String));
    expect(capability.kernelId).toBe(kernel.id);
    for (const before of [visitorBefore, signedInBefore]) {
      expect(before.items.map((item) => item.id)).not.toContain(capability.id);
    }

    const visitorAfter = await readDiscover();
    const signedInAfter = await readDiscover(signedInHeaders);
    const visitorItem = visitorAfter.items.find((item) => item.id === capability.id);
    const signedInItem = signedInAfter.items.find((item) => item.id === capability.id);
    expect(visitorItem).toBeDefined();
    expect(signedInItem).toBeDefined();
    expect(visitorItem).toEqual(signedInItem);
    for (const after of [visitorAfter, signedInAfter]) {
      expect(after.kernels.map((item) => item.id)).toContain(kernel.id);
    }
  } finally {
    try {
      await app.close();
    } finally {
      closeStore();
      __resetScopeCacheForTests();
      for (const [name, value] of savedEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }
});
