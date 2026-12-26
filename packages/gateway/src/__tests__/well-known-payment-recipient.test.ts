/**
 * The agent card's payment scheme names the recipient the payment gate asks for, from the same
 * settings, or says that none is configured. It never names an address nobody configured. Every
 * route of routes/well-known.ts is then walked with a stranger's wallet and with nobody signed in:
 * they are public documents, and each answers both callers alike.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { paymentGate } from "../middleware/x402-gate.js";
import { wellKnownRoutes } from "../routes/well-known.js";
import { NOBODY, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp } from "./helpers/caller-walk.js";
import { TEST_PAYMENT_RECIPIENT } from "./helpers/payment-recipient.js";
import { getAddress, keccak256, toHex } from "viem";

const TEST_TEMPO_RECIPIENT = getAddress(keccak256(toHex("TEST_tempo_recipient")).slice(0, 42));
const ENV = ["PCC_PAYMENT_ENABLED", "PCC_X402_ENABLED", "PCC_X402_LEGACY", "MPP_ENABLED", "MPP_SECRET_KEY", "TEMPO_RECIPIENT", "PCC_TREASURY_ADDRESS"];
let app: FastifyInstance | undefined;
const routes: string[] = [];

async function build(env: Record<string, string>): Promise<FastifyInstance> {
  // Each setting starts empty, so none set outside the test decides here.
  for (const k of ENV) vi.stubEnv(k, "");
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  routes.length = 0;
  app = await walkApp(async (a) => {
    a.addHook("onRoute", (r) => { if ([r.method].flat().includes("GET")) routes.push(r.url); });
    await paymentGate(a);
    a.post("/api/capabilities/quote", async () => ({ ok: true }));
    await wellKnownRoutes(a);
  });
  return app;
}
afterEach(async () => {
  if (app) await closeWalkApp(app);
  app = undefined;
  vi.unstubAllEnvs();
});

async function scheme(a: FastifyInstance) {
  const res = await a.inject({ method: "GET", url: "/.well-known/agent-card.json" });
  expect(res.statusCode).toBe(200);
  const card = res.json();
  return { x402: (card.securitySchemes ?? card.card?.securitySchemes).x402, body: res.body };
}
async function gateAsks(a: FastifyInstance) {
  const res = await a.inject({ method: "POST", url: "/api/capabilities/quote" });
  const required = res.headers["payment-required"];
  const decoded = typeof required === "string" ? Buffer.from(required, "base64").toString("utf8") : "";
  return { status: res.statusCode, text: JSON.stringify(res.headers) + decoded + res.body };
}

describe("the agent card's payment recipient", () => {
  it("with no recipient configured it names none and says so, and the gate refuses the priced route", async () => {
    const a = await build({ PCC_PAYMENT_ENABLED: "true", PCC_X402_LEGACY: "true" });
    const { x402, body } = await scheme(a);
    expect(x402["x-recipient"]).toBeNull();
    expect(x402["x-recipient-status"]).toBe("not_configured");
    expect(body).not.toContain("0x0000000000000000000000000000000000000001");
    expect((await gateAsks(a)).status).toBe(503);
  });

  it("an address the gate refuses as a recipient is not named either", async () => {
    const a = await build({ PCC_PAYMENT_ENABLED: "true", PCC_X402_LEGACY: "true", PCC_TREASURY_ADDRESS: "0x0000000000000000000000000000000000000001" });
    expect((await scheme(a)).x402["x-recipient"]).toBeNull();
    expect((await gateAsks(a)).status).toBe(503);
  });

  it("x402: it names the treasury the gate asks the priced route to pay", async () => {
    const a = await build({ PCC_PAYMENT_ENABLED: "true", PCC_X402_LEGACY: "true", PCC_TREASURY_ADDRESS: TEST_PAYMENT_RECIPIENT });
    const { x402 } = await scheme(a);
    expect(x402["x-recipient"]).toBe(TEST_PAYMENT_RECIPIENT);
    expect(x402["x-recipient-status"]).toBeUndefined();
    const asked = await gateAsks(a);
    expect(asked.status).toBe(402);
    expect(asked.text).toContain(TEST_PAYMENT_RECIPIENT);
  });

  it("MPP with its secret: it names TEMPO_RECIPIENT, and a TEMPO_RECIPIENT the gate refuses names nothing (no fall back to the treasury)", async () => {
    const mpp = await build({ PCC_PAYMENT_ENABLED: "true", MPP_SECRET_KEY: "TEST_mpp_secret", TEMPO_RECIPIENT: TEST_TEMPO_RECIPIENT, PCC_TREASURY_ADDRESS: TEST_PAYMENT_RECIPIENT });
    expect((await scheme(mpp)).x402["x-recipient"]).toBe(TEST_TEMPO_RECIPIENT);
    await closeWalkApp(mpp);
    app = undefined;

    const refused = await build({ PCC_PAYMENT_ENABLED: "true", MPP_SECRET_KEY: "TEST_mpp_secret", TEMPO_RECIPIENT: "0x0000000000000000000000000000000000000001", PCC_TREASURY_ADDRESS: TEST_PAYMENT_RECIPIENT });
    expect((await scheme(refused)).x402["x-recipient"]).toBeNull();
    expect((await gateAsks(refused)).status).toBe(503);
  });

  it("MPP without its secret pays the treasury, as the gate does", async () => {
    const a = await build({ PCC_PAYMENT_ENABLED: "true", TEMPO_RECIPIENT: TEST_TEMPO_RECIPIENT, PCC_TREASURY_ADDRESS: TEST_PAYMENT_RECIPIENT });
    expect((await scheme(a)).x402["x-recipient"]).toBe(TEST_PAYMENT_RECIPIENT);
    expect((await gateAsks(a)).text).toContain(TEST_PAYMENT_RECIPIENT);
  });

  it("names the protocol the gate runs: MPP with its secret, x402 when MPP has no secret or MPP_ENABLED is false", async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ PCC_PAYMENT_ENABLED: "true", MPP_SECRET_KEY: "TEST_mpp_secret", TEMPO_RECIPIENT: TEST_TEMPO_RECIPIENT }, "mpp"],
      [{ PCC_PAYMENT_ENABLED: "true", PCC_TREASURY_ADDRESS: TEST_PAYMENT_RECIPIENT }, "x402"],
      [{ PCC_PAYMENT_ENABLED: "true", MPP_ENABLED: "false", MPP_SECRET_KEY: "TEST_mpp_secret", PCC_TREASURY_ADDRESS: TEST_PAYMENT_RECIPIENT }, "x402"],
    ];
    for (const [env, protocol] of cases) {
      const a = await build(env);
      expect((await scheme(a)).x402["x-payment-protocol"], JSON.stringify(env)).toBe(protocol);
      await closeWalkApp(a);
      app = undefined;
      vi.unstubAllEnvs();
    }
  });
});

describe("every well-known route, walked with a stranger's wallet and with nobody signed in", () => {
  it("answers both alike, below 500, and names no unconfigured recipient", async () => {
    const a = await build({});
    seedKernel("TEST-k-card", "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266");
    const walked = routes.filter((u) => u !== "/api/capabilities/quote" && !u.startsWith("/api/x402")).map((u) => u.replace(":kernelId", "TEST-k-card"));
    expect(walked).toEqual(expect.arrayContaining(["/.well-known/agent-registration.json", "/.well-known/agent-card.json", "/.well-known/agent-descriptions", "/api/kernels/TEST-k-card/agent-card.json"]));
    for (const url of walked) {
      const nobody = await a.inject({ method: "GET", url, headers: NOBODY });
      const stranger = await a.inject({ method: "GET", url, headers: PROVEN(STRANGER) });
      expect(nobody.statusCode, url).toBeLessThan(500);
      expect(stranger.statusCode, url).toBe(nobody.statusCode);
      expect(nobody.body, url).not.toContain("0x0000000000000000000000000000000000000001");
    }
  });
});
