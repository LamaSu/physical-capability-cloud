import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ids } from "@pcc/spec";
import { MockFDMAdapter } from "../adapters/mock-fdm.js";
import { buildServer, kernelListenHost } from "../server.js";

vi.mock("../evidence-emitter.js", async original => {
  const module = await original<typeof import("../evidence-emitter.js")>();
  const nacl = (await import("tweetnacl")).default;
  const { signingPreimage } = await import("@pcc/spec");
  const key = nacl.sign.keyPair();
  return { ...module, EvidenceEmitter: class extends module.EvidenceEmitter {
    constructor(kernelId: string) {
      super(kernelId, async digest => ({ signer: `ed25519:${Buffer.from(key.publicKey).toString("hex")}`, algorithm: "ed25519", value: Buffer.from(nacl.sign.detached(signingPreimage(digest), key.secretKey)).toString("hex") }));
    }
  } };
});
const payload = { capabilityId: "cap", jobId: "server-gate-job", stepId: "step", cwmId: "cwm", gcodeHash: `sha256:${"ab".repeat(32)}`, assuranceTier: 0 };
const token = "kernel-server-test-token";
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("KERNEL_TOKEN", token);
  vi.stubEnv("KERNEL_CONFIG", JSON.stringify({ kernelId: "server-gate", mockMode: true, devices: [{ id: "server-machine", type: "machine", adapterType: "mock", config: {} }] }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
describe("kernel server gate", () => {
  it("K1 refuses missing and unequal bearer tokens before sending", async () => {
    const execute = vi.spyOn(MockFDMAdapter.prototype, "execute"); const app = await buildServer();
    try {
      for (const value of [undefined, "x".repeat(token.length), "short", "Basic credentials"]) {
        const response = await app.inject({ method: "POST", url: "/execute", payload, headers: value === undefined ? {} : { authorization: value.startsWith("Basic") ? value : `Bearer ${value}` } });
        expect(response.statusCode).toBe(401); expect(response.json()).toEqual({ error: "unauthorized" });
      }
      expect(execute).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it("K2 refuses an authenticated run without a grant", async () => {
    const execute = vi.spyOn(MockFDMAdapter.prototype, "execute"); const app = await buildServer();
    try {
      const response = await app.inject({ method: "POST", url: "/execute", payload, headers: { authorization: `Bearer ${token}` } });
      expect(response.statusCode).toBe(409); expect(response.json()).toEqual({ jobId: payload.jobId, status: "refused", reason: "no_grant" });
      expect((await app.inject({ method: "GET", url: `/jobs/${payload.jobId}` })).json().status).toBe("failed"); expect(execute).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it("K3 listens on the selected host with a loopback default", () => {
    expect(kernelListenHost({})).toBe("127.0.0.1"); expect(kernelListenHost({ KERNEL_HOST: "" })).toBe("127.0.0.1"); expect(kernelListenHost({ KERNEL_HOST: "0.0.0.0" })).toBe("0.0.0.0");
    expect(readFileSync(new URL("../server.ts", import.meta.url), "utf8")).toContain("host: kernelListenHost(process.env)");
  });
  it("K4 an unset or empty token refuses both routes", async () => {
    for (const value of [undefined, ""]) {
      vi.stubEnv("KERNEL_TOKEN", value); const app = await buildServer();
      try {
        for (const url of ["/execute", "/handoff"]) {
          const response = await app.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${token}` } });
          expect(response.statusCode).toBe(401); expect(response.json()).toEqual({ error: "unauthorized" });
        }
      } finally { await app.close(); }
    }
  });
  it("K5 authenticates handoff before recording custody", async () => {
    const custody = vi.spyOn(ids, "custody"); const app = await buildServer();
    try {
      await app.inject({ method: "POST", url: "/execute", payload, headers: { authorization: `Bearer ${token}` } });
      const handoff = { jobId: payload.jobId, courierService: "courier", externalDeliveryId: "delivery" };
      for (const authorization of [undefined, "Bearer wrong"]) {
        const response = await app.inject({ method: "POST", url: "/handoff", payload: handoff, headers: authorization ? { authorization } : {} });
        expect(response.statusCode).toBe(401); expect(response.json()).toEqual({ error: "unauthorized" });
      }
      expect(custody).not.toHaveBeenCalled();
      const response = await app.inject({ method: "POST", url: "/handoff", payload: handoff, headers: { authorization: `Bearer ${token}` } });
      expect(response.statusCode).toBe(200); expect(response.json()).toEqual({ custodyEventId: expect.any(String), status: "handed_off" }); expect(custody).toHaveBeenCalledTimes(1);
      expect((await app.inject({ method: "GET", url: `/jobs/${payload.jobId}` })).json().status).toBe("completed");
    } finally { await app.close(); }
  });
});
