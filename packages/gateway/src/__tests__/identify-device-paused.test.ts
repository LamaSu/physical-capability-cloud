import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { __resetIdentifyDeviceBudgetForTest, identifyDeviceRoutes } from "../routes/identify-device.js";

const sdk = vi.hoisted(() => ({ create: vi.fn(), constructed: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class FakeAnthropic {
    messages = { create: sdk.create };
    constructor(options: unknown) {
      sdk.constructed(options);
    }
  },
}));

const switches = vi.hoisted(() => ({ isFeatureEnabled: vi.fn() }));
vi.mock("../services/feature-switches.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/feature-switches.js")>();
  return { ...actual, isFeatureEnabled: switches.isFeatureEnabled };
});

const FAKE_KEY = "device-paused-test-key";
const PHOTO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9z8AAAAASUVORK5CYII=";

const apps: FastifyInstance[] = [];

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  apps.push(app);
  app.register(identifyDeviceRoutes);
  await app.ready();
  return app;
}

function send(app: FastifyInstance, payload: object, remoteAddress = "192.0.2.1") {
  return app.inject({ method: "POST", url: "/api/onboard/identify-device", remoteAddress, payload });
}

async function pausedBody() {
  const actual = await vi.importActual<typeof import("../services/feature-switches.js")>("../services/feature-switches.js");
  return actual.featurePaused("device_identify");
}

beforeEach(() => {
  __resetIdentifyDeviceBudgetForTest();
  sdk.create.mockReset();
  sdk.constructed.mockClear();
  switches.isFeatureEnabled.mockReset();
  switches.isFeatureEnabled.mockImplementation((name: string) => name !== "device_identify");
  vi.stubEnv("ANTHROPIC_API_KEY", FAKE_KEY);
});

afterEach(async () => {
  try {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  } finally {
    __resetIdentifyDeviceBudgetForTest();
    sdk.create.mockReset();
    sdk.constructed.mockClear();
    vi.unstubAllEnvs();
  }
});

describe("device identification with its feature switch off", () => {
  it.each([
    ["a text description", { text: "Prusa MK4 printer" }],
    ["a photo", { photoBase64: PHOTO }],
    ["an empty body", {}],
  ])("refuses %s with feature_paused and calls no model", async (_label, payload) => {
    const app = await buildApp();
    const response = await send(app, payload);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual(await pausedBody());
    expect(switches.isFeatureEnabled).toHaveBeenCalledWith("device_identify");
    expect(sdk.constructed).toHaveBeenCalledTimes(0);
    expect(sdk.create).toHaveBeenCalledTimes(0);
  });

  it("refuses 31 requests from one address with feature_paused and calls no model", async () => {
    const app = await buildApp();
    const paused = await pausedBody();
    for (let i = 0; i < 31; i++) {
      const response = await send(app, { text: "Prusa MK4 printer" }, "192.0.2.7");
      expect(response.statusCode, `request ${i + 1}`).toBe(409);
      expect(response.json()).toEqual(paused);
    }
    expect(sdk.create).not.toHaveBeenCalled();
    expect(sdk.constructed).not.toHaveBeenCalled();
  });
});
