/**
 * The payment gate asks for payment only to a recipient the operator configured. With payments
 * switched on and no recipient, a malformed one, an address in the zero range, a repeated-digit
 * address or an account of the public test mnemonic, every priced route is refused by name, and
 * free routes stay free.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { getAddress } from "viem";
import { paymentGate } from "../middleware/x402-gate.js";
import { TEST_PAYMENT_RECIPIENT as TEST_RECIPIENT } from "./helpers/payment-recipient.js";
const apps: FastifyInstance[] = [];

async function gated(env: Record<string, string>): Promise<FastifyInstance> {
  vi.stubEnv("PCC_PAYMENT_ENABLED", "true");
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const app = Fastify({ logger: false });
  apps.push(app);
  await app.register(async (scope) => {
    await paymentGate(scope);
    scope.post("/api/capabilities/quote", async () => ({ ok: true }));
    scope.get("/api/TEST_free", async () => ({ ok: true }));
  });
  await app.ready();
  return app;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.unstubAllEnvs();
});

describe("the payment gate's recipient", () => {
  it("without a configured recipient, a priced route is refused by name and a free route stays free", async () => {
    const app = await gated({ PCC_X402_LEGACY: "true", PCC_TREASURY_ADDRESS: "" });
    const priced = await app.inject({ method: "POST", url: "/api/capabilities/quote" });
    expect(priced.statusCode).toBe(503);
    expect(priced.json().error).toBe("payments_not_configured");
    expect((await app.inject({ method: "GET", url: "/api/TEST_free" })).statusCode).toBe(200);
  });

  it("refuses the made-up and the publicly known addresses as a recipient", async () => {
    const known = [
      "0x0000000000000000000000000000000000000001",
      "0x0000000000000000000000000000000000000000",
      getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
      "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
      "0x123",
    ];
    for (const address of known) {
      const app = await gated({ PCC_X402_LEGACY: "true", PCC_TREASURY_ADDRESS: address });
      const priced = await app.inject({ method: "POST", url: "/api/capabilities/quote" });
      expect({ address, status: priced.statusCode }).toEqual({ address, status: 503 });
    }
  });

  it("MPP refuses too when its recipient is set but not a real address, without falling back to the treasury", async () => {
    const app = await gated({ MPP_SECRET_KEY: "TEST_mpp_secret", TEMPO_RECIPIENT: "0x0000000000000000000000000000000000000001", PCC_TREASURY_ADDRESS: TEST_RECIPIENT });
    const priced = await app.inject({ method: "POST", url: "/api/capabilities/quote" });
    expect(priced.statusCode).toBe(503);
    expect(priced.json().error).toBe("payments_not_configured");
  });

  it("with a configured recipient, a priced route asks for payment to it", async () => {
    const app = await gated({ PCC_X402_LEGACY: "true", PCC_TREASURY_ADDRESS: TEST_RECIPIENT });
    const priced = await app.inject({ method: "POST", url: "/api/capabilities/quote" });
    expect(priced.statusCode).toBe(402);
    const required = JSON.parse(Buffer.from(String(priced.headers["payment-required"]), "base64").toString("utf8"));
    expect(JSON.stringify(required)).toContain(TEST_RECIPIENT);
  });
});
