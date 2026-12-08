import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { getAddress } from "viem";

const REAL = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
const CHECKSUMMED = getAddress(REAL);
const BAD_CHECKSUM = CHECKSUMMED.replace(/[a-fA-F](?=[0-9]*$)/, (letter) =>
  letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase());
const MOCK_ADDR = "0x000000000000000000000000" + "ab".repeat(8);
const INVALID_ADDRESS = {
  error: "invalid_wallet_address",
  message: "walletAddress must be a valid EVM address",
};
const MOCK_CLIENT = {
  error: "cdp_wallet_mock",
  message: "Card checkout is off while the CDP wallet client is in mock mode.",
};
const MOCK_ADDRESS = {
  error: "mock_wallet_address",
  message: "Card checkout is off for a wallet address minted in mock mode.",
};
const NOT_CONFIGURED = {
  error: "not_configured",
  message: "Card checkout is not configured: COINBASE_APP_ID is not set.",
};

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function mountRoutes() {
  vi.resetModules();
  const { fiatRampRoutes } = await import("../routes/fiat-ramp.js");
  const app = Fastify();
  await app.register(fiatRampRoutes);
  await app.ready();
  return app;
}

function request(app: FastifyInstance, method: "POST" | "GET", address: unknown) {
  return method === "POST"
    ? app.inject({ method, url: "/api/fiat-ramp/coinbase/onramp", payload: { walletAddress: address } })
    : app.inject({ method, url: `/api/fiat-ramp/coinbase/onramp-url?wallet=${encodeURIComponent(String(address))}` });
}

function expectRefusal(
  response: { statusCode: number; json(): unknown },
  status: number,
  body: { error: string; message: string },
) {
  expect(response.statusCode).toBe(status);
  expect(response.json()).toEqual(body);
}

describe("mock mode builds no live payment link with a mock CDP client", () => {
  let mockApp: FastifyInstance;
  let previousKeyId: string | undefined;
  let previousAppId: string | undefined;

  beforeAll(async () => {
    previousKeyId = process.env.CDP_API_KEY_ID;
    delete process.env.CDP_API_KEY_ID;
    mockApp = await mountRoutes();
    await mockApp.inject({ method: "GET", url: `/api/fiat-ramp/cdp/wallet/${REAL}/balance` });
  });

  afterAll(async () => {
    await mockApp.close();
    restoreEnv("CDP_API_KEY_ID", previousKeyId);
  });

  beforeEach(() => {
    previousAppId = process.env.COINBASE_APP_ID;
  });

  afterEach(() => {
    restoreEnv("COINBASE_APP_ID", previousAppId);
  });

  it("G1 mock mode builds no live payment link on POST with a mock client", async () => {
    process.env.COINBASE_APP_ID = "app-test";
    const response = await request(mockApp, "POST", REAL);
    expectRefusal(response, 503, MOCK_CLIENT);
    expect(response.payload).not.toContain("coinbase.com");
    expect(response.payload).not.toContain(REAL);
  });

  it("G8 mock mode builds no live payment link on GET with a mock client", async () => {
    process.env.COINBASE_APP_ID = "app-test";
    const response = await request(mockApp, "GET", REAL);
    expectRefusal(response, 503, MOCK_CLIENT);
    expect(response.payload).not.toContain("coinbase.com");
    expect(response.payload).not.toContain(REAL);
  });

  it("G14 mock mode builds no live payment link or card instruction in provision", async () => {
    const response = await mockApp.inject({ method: "POST", url: "/api/fiat-ramp/cdp/provision", payload: {} });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.onrampUrl.startsWith("https://mock-onramp.invalid/pcc?sessionId=")).toBe(true);
    expect(response.payload).not.toContain("coinbase.com");
    expect(body.walletAddress.startsWith("0x000000000000000000000000")).toBe(true);
    expect(body.mock).toBe(true);
    expect(body.instructions).toBe("Mock mode: card checkout is off, and onrampUrl is a placeholder.");
  });

  describe("mock mode builds no live payment link with a live CDP client", () => {
    let liveApp: FastifyInstance;
    let previousLiveKeyId: string | undefined;

    beforeAll(async () => {
      previousLiveKeyId = process.env.CDP_API_KEY_ID;
      process.env.CDP_API_KEY_ID = "test-key-id";
      liveApp = await mountRoutes();
    });

    afterAll(async () => {
      await liveApp.close();
      restoreEnv("CDP_API_KEY_ID", previousLiveKeyId);
    });

    it("G2 mock mode builds no live payment link on POST for a mock address", async () => {
      process.env.COINBASE_APP_ID = "app-test";
      expectRefusal(await request(liveApp, "POST", MOCK_ADDR), 409, MOCK_ADDRESS);
    });

    it("G3 mock mode builds no live payment link on POST without an app id", async () => {
      for (const appId of [undefined, ""]) {
        restoreEnv("COINBASE_APP_ID", appId);
        const response = await request(liveApp, "POST", REAL);
        expectRefusal(response, 503, NOT_CONFIGURED);
        expect(response.payload).not.toContain("pcc-hackathon");
        expect(response.payload).not.toContain("coinbase.com");
      }
    });

    it("G4 mock mode builds no live payment link while valid live POST checkout is retained", async () => {
      process.env.COINBASE_APP_ID = "app-test";
      expect(CHECKSUMMED).toMatch(/[A-F]/);
      expect(CHECKSUMMED.slice(2)).toMatch(/[a-f]/);
      for (const address of [CHECKSUMMED, REAL]) {
        const response = await request(liveApp, "POST", address);
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.onrampUrl.startsWith("https://pay.coinbase.com/buy/select-asset?")).toBe(true);
        const url = new URL(body.onrampUrl);
        expect(url.searchParams.get("appId")).toBe("app-test");
        expect(JSON.parse(url.searchParams.get("addresses")!)).toEqual({ [address]: ["base"] });
        expect(body.mock).toBe(false);
        expect(body.note).toBe("Live Coinbase Onramp");
      }
    });

    it("G5 mock mode builds no live payment link on POST for invalid addresses", async () => {
      process.env.COINBASE_APP_ID = "app-test";
      for (const address of ["0x123", "not-an-address", BAD_CHECKSUM, 123]) {
        expectRefusal(await request(liveApp, "POST", address), 400, INVALID_ADDRESS);
      }
    });

    it("G6 mock mode builds no live payment link on POST with a missing wallet", async () => {
      for (const payload of [{}, undefined]) {
        const response = await liveApp.inject({ method: "POST", url: "/api/fiat-ramp/coinbase/onramp", payload });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "walletAddress is required" });
      }
    });

    it("G7 mock mode builds no live payment link with refusals in the required order", async () => {
      for (const method of ["POST", "GET"] as const) {
        process.env.COINBASE_APP_ID = "app-test";
        expectRefusal(await request(mockApp, method, "0x123"), 400, INVALID_ADDRESS);
        expectRefusal(await request(mockApp, method, MOCK_ADDR), 503, MOCK_CLIENT);
        delete process.env.COINBASE_APP_ID;
        expectRefusal(await request(mockApp, method, REAL), 503, MOCK_CLIENT);
        expectRefusal(await request(liveApp, method, MOCK_ADDR), 409, MOCK_ADDRESS);
      }
    });

    it("G9 mock mode builds no live payment link on GET for a mock address", async () => {
      process.env.COINBASE_APP_ID = "app-test";
      expectRefusal(await request(liveApp, "GET", MOCK_ADDR), 409, MOCK_ADDRESS);
    });

    it("G10 mock mode builds no live payment link on GET without an app id", async () => {
      for (const appId of [undefined, ""]) {
        restoreEnv("COINBASE_APP_ID", appId);
        const response = await request(liveApp, "GET", REAL);
        expectRefusal(response, 503, NOT_CONFIGURED);
        expect(response.payload).not.toContain("pcc-hackathon");
        expect(response.payload).not.toContain("coinbase.com");
      }
    });

    it("G11 mock mode builds no live payment link while valid live GET checkout is retained", async () => {
      process.env.COINBASE_APP_ID = "app-test";
      for (const wallet of [CHECKSUMMED, REAL]) {
        const response = await request(liveApp, "GET", wallet);
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.url.startsWith("https://pay.coinbase.com/buy/select-asset?")).toBe(true);
        const url = new URL(body.url);
        expect(url.searchParams.get("appId")).toBe("app-test");
        expect(JSON.parse(url.searchParams.get("addresses")!)).toEqual({ [wallet]: ["base"] });
        expect(body.wallet).toBe(wallet);
      }
    });

    it("G12 mock mode builds no live payment link on GET for invalid addresses", async () => {
      process.env.COINBASE_APP_ID = "app-test";
      for (const address of ["0x123", "not-an-address", BAD_CHECKSUM]) {
        expectRefusal(await request(liveApp, "GET", address), 400, INVALID_ADDRESS);
      }
    });

    it("G13 mock mode builds no live payment link on GET with a missing wallet", async () => {
      const response = await liveApp.inject({ method: "GET", url: "/api/fiat-ramp/coinbase/onramp-url" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        error: "wallet query param required",
        example: "/api/fiat-ramp/coinbase/onramp-url?wallet=0x...&amount=50&currency=USD",
      });
    });
  });
});
