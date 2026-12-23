import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { setupRoutes } from "../routes/setup.js";

const spies = vi.hoisted(() => ({
  anthropicConstructor: vi.fn(),
  fetch: vi.fn(),
  getRepos: vi.fn(),
  getStore: vi.fn(),
  trackServerEvent: vi.fn(),
  auditLog: vi.fn(),
  auditQuery: vi.fn(),
  auditStats: vi.fn(),
  isFeatureEnabled: vi.fn().mockReturnValue(false),
  featurePaused: vi.fn(),
}));

vi.mock("@anthropic-ai/sdk", () => ({
  default: spies.anthropicConstructor,
  Anthropic: spies.anthropicConstructor,
}));

vi.mock("../db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db.js")>();
  return { ...actual, getRepos: spies.getRepos, getStore: spies.getStore };
});

vi.mock("../services/posthog-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/posthog-service.js")>();
  return { ...actual, trackServerEvent: spies.trackServerEvent };
});

vi.mock("../services/audit-service.js", () => ({
  auditService: { log: spies.auditLog, query: spies.auditQuery, stats: spies.auditStats },
}));

vi.mock("../services/feature-switches.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/feature-switches.js")>();
  return { ...actual, isFeatureEnabled: spies.isFeatureEnabled, featurePaused: spies.featurePaused };
});

const URL = "/api/setup/check-identification";
const validFinding = {
  vendor: "Prusa",
  model: "MK4",
  firmware: "6.1.0",
  mappedAdapterType: "octoprint",
  confidence: 0.92,
};
const allFields = ["confidence", "mappedAdapterType", "model", "vendor"];

function invalidResult(fields: string[]) {
  return {
    valid: false,
    error: "invalid_identification",
    fields,
    manualEntry: true,
    registered: false,
  };
}

describe("POST /api/setup/check-identification", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(setupRoutes);
    await app.ready();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", spies.fetch);
  });

  afterEach(() => {
    try {
      for (const [name, spy] of Object.entries(spies)) {
        expect(spy, `${name} must not be called`).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  afterAll(async () => {
    await app.close();
  });

  // Serialize explicitly so JSON primitives and NaN (as null) reach Fastify
  // exactly as they would over HTTP. Omitted payload means an empty body.
  function post(payload?: unknown) {
    return app.inject({
      method: "POST",
      url: URL,
      ...(payload === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, payload: JSON.stringify(payload) }),
    });
  }

  it("I1 returns only the trimmed finding and requires human confirmation", async () => {
    const res = await post({ ...validFinding, vendor: " Prusa ", raw: "x" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({
      valid: true,
      finding: {
        make: "Prusa",
        model: "MK4",
        firmware: "6.1.0",
        adapterType: "octoprint",
        confidence: 0.92,
      },
      requiresConfirmation: true,
      registered: false,
    });
  });

  it("F1 accepts a finding without firmware", async () => {
    const { firmware: _firmware, ...finding } = validFinding;
    const res = await post(finding);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({
      valid: true,
      finding: {
        make: "Prusa",
        model: "MK4",
        firmware: null,
        adapterType: "octoprint",
        confidence: 0.92,
      },
      requiresConfirmation: true,
      registered: false,
    });
  });

  it("F2 accepts null firmware", async () => {
    const res = await post({ ...validFinding, firmware: null });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({
      valid: true,
      finding: {
        make: "Prusa",
        model: "MK4",
        firmware: null,
        adapterType: "octoprint",
        confidence: 0.92,
      },
      requiresConfirmation: true,
      registered: false,
    });
  });

  it("F3 trims firmware", async () => {
    const res = await post({ ...validFinding, firmware: " 6.1.0 " });

    expect(res.statusCode).toBe(200);
    expect(res.json().finding.firmware).toBe("6.1.0");
  });

  it("F4 rejects empty firmware", async () => {
    const res = await post({ ...validFinding, firmware: "" });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult(["firmware"]));
  });

  it("F5 reports only missing model when firmware is absent", async () => {
    const { firmware: _firmware, model: _model, ...finding } = validFinding;
    const res = await post(finding);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult(["model"]));
  });

  it.each(["octoprint", "modbus", "opcua", "sila", "ipp", "generic-http"])(
    "I2 accepts the %s adapter",
    async (mappedAdapterType) => {
      const res = await post({ ...validFinding, mappedAdapterType });

      expect(res.statusCode).toBe(200);
      expect(res.json().finding.adapterType).toBe(mappedAdapterType);
    },
  );

  it.each([0, 1])("I2 accepts confidence boundary %s", async (confidence) => {
    const res = await post({ ...validFinding, confidence });

    expect(res.statusCode).toBe(200);
    expect(res.json().finding.confidence).toBe(confidence);
  });

  it.each(["mock", "hamilton", "OctoPrint", "", " octoprint", "octoprint "])(
    "I3 rejects the unsupported or inexact adapter %j",
    async (mappedAdapterType) => {
      const res = await post({ ...validFinding, mappedAdapterType });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toStrictEqual(invalidResult(["mappedAdapterType"]));
    },
  );

  it.each([
    ["a numeric string", "0.9"],
    ["NaN serialized as null", NaN],
    ["greater than one", 1.5],
    ["less than zero", -0.1],
  ])("I4 rejects confidence that is %s", async (_description, confidence) => {
    const res = await post({ ...validFinding, confidence });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult(["confidence"]));
  });

  it("I4 rejects a blank vendor", async () => {
    const res = await post({ ...validFinding, vendor: " \t\n " });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult(["vendor"]));
  });

  it("I4 rejects firmware longer than 64 characters", async () => {
    const res = await post({ ...validFinding, firmware: "f".repeat(65) });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult(["firmware"]));
  });

  it("I4 reports all missing fields in sorted order", async () => {
    const { model: _model, confidence: _confidence, ...finding } = validFinding;
    const res = await post(finding);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult(["confidence", "model"]));
  });

  it.each([
    ["an empty body", undefined],
    ["null", null],
    ["an array", []],
    ["a string", "text"],
  ])("I5 requests manual entry for %s", async (_description, body) => {
    const res = await post(body);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult(allFields));
  });

  it("I6 never registers the device, including when registration fields are supplied", async () => {
    const res = await post({
      ...validFinding,
      kernelId: "kernel-must-not-register",
      deviceId: "device-must-not-register",
      adapterConfig: { url: "https://must-not-be-called.invalid" },
      register: true,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({
      valid: true,
      finding: {
        make: "Prusa",
        model: "MK4",
        firmware: "6.1.0",
        adapterType: "octoprint",
        confidence: 0.92,
      },
      requiresConfirmation: true,
      registered: false,
    });
  });

  it.each([
    ["vendor", null],
    ["vendor", 200],
    ["model", []],
    ["firmware", {}],
    ["mappedAdapterType", 1],
    ["confidence", true],
  ])("rejects a wrong type for %s: %j", async (field, value) => {
    const res = await post({ ...validFinding, [field as string]: value });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult([field as string]));
  });

  it.each(["model", "firmware"])("rejects blank %s", async (field) => {
    const res = await post({ ...validFinding, [field]: " \t\n " });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult([field]));
  });

  it.each(["vendor", "model"])("rejects %s longer than 200 characters", async (field) => {
    const res = await post({ ...validFinding, [field]: "x".repeat(201) });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult([field]));
  });

  it("trims all text fields and accepts their maximum lengths", async () => {
    const res = await post({
      ...validFinding,
      vendor: ` ${"v".repeat(200)} `,
      model: ` ${"m".repeat(200)} `,
      firmware: ` ${"f".repeat(64)} `,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({
      valid: true,
      finding: {
        make: "v".repeat(200),
        model: "m".repeat(200),
        firmware: "f".repeat(64),
        adapterType: "octoprint",
        confidence: 0.92,
      },
      requiresConfirmation: true,
      registered: false,
    });
  });

  it("reports every required field for an empty object", async () => {
    const res = await post({});

    expect(res.statusCode).toBe(400);
    expect(res.json()).toStrictEqual(invalidResult(allFields));
  });
});
