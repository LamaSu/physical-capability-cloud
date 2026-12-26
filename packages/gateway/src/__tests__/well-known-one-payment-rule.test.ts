/**
 * The agent card has no rule of its own for whom a priced route pays: it names the recipient and
 * the protocol that the payment gate's settings function (paymentGateSettings) gives. Here that
 * function stands in with values no setting holds, and the card names exactly those.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { getAddress, keccak256, toHex } from "viem";

const TEST_GATE_RECIPIENT = getAddress(keccak256(toHex("TEST_gate_recipient")).slice(0, 42));
const STAND_IN_gateSettings = vi.fn(() => ({
  enabled: true, useMpp: false, mppSecret: undefined, recipient: TEST_GATE_RECIPIENT as `0x${string}` | null, runs: "x402" as "mpp" | "x402",
}));
vi.mock("../middleware/x402-gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../middleware/x402-gate.js")>()),
  paymentGateSettings: () => STAND_IN_gateSettings(),
}));

import { wellKnownRoutes } from "../routes/well-known.js";
import { closeWalkApp, walkApp } from "./helpers/caller-walk.js";

const ENV = ["PCC_PAYMENT_ENABLED", "PCC_X402_ENABLED", "PCC_X402_LEGACY", "MPP_ENABLED", "MPP_SECRET_KEY", "TEMPO_RECIPIENT", "PCC_TREASURY_ADDRESS"];
let app: FastifyInstance | undefined;

afterEach(async () => {
  if (app) await closeWalkApp(app);
  app = undefined;
  vi.unstubAllEnvs();
});

async function cardScheme(): Promise<Record<string, unknown>> {
  for (const k of ENV) vi.stubEnv(k, "");
  app = await walkApp(async (a) => { await wellKnownRoutes(a); });
  const res = await app.inject({ method: "GET", url: "/.well-known/agent-card.json" });
  expect(res.statusCode).toBe(200);
  const card = res.json();
  return (card.securitySchemes ?? card.card?.securitySchemes).x402;
}

describe("one rule for the payment recipient", () => {
  it("the agent card names the recipient and protocol the gate's settings give, with no setting of its own", async () => {
    const x402 = await cardScheme();
    expect(STAND_IN_gateSettings).toHaveBeenCalled();
    expect(x402["x-recipient"]).toBe(TEST_GATE_RECIPIENT);
    expect(JSON.stringify(x402)).toContain("x402");
  });

  it("when the gate's settings give no recipient, the card names none", async () => {
    STAND_IN_gateSettings.mockReturnValueOnce({ enabled: true, useMpp: true, mppSecret: undefined, recipient: null, runs: "mpp" });
    const x402 = await cardScheme();
    expect(x402["x-recipient"]).toBeNull();
    expect(x402["x-recipient-status"]).toBe("not_configured");
  });
});
