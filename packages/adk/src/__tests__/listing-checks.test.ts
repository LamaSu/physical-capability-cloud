import { describe, expect, it, vi } from "vitest";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { EVIDENCE_DEVICE_TYPES, loadBuiltinCsds } from "@pcc/spec";
import { checkListing } from "../listing-checks.js";

// These are create_kernel / create_capability request bodies, not an onboard-kit config.
function listing() {
  return {
    kernel: {
      id: "kernel_test_001",
      name: "Test Workshop",
      location: { lat: 37.77, lng: -122.41 },
      config: {
        devices: [{ deviceType: "controller" }],
        adapters: [{ deviceType: "power_monitor" }],
      },
    } as Record<string, any>,
    capabilities: [{
      kernelId: "kernel_test_001",
      type: "fdm",
      name: "Test Printer",
      assuranceTiers: [0],
      pricing: { currency: "USDC", baseCost: 5, minimum: 0 },
    }] as Array<Record<string, any>>,
    gatewayUrl: "http://localhost:3200",
  };
}

const field = "capabilities[0]";

describe("checkListing request bodies", () => {
  it("reports no issues for a locally valid listing without claiming registration", () => {
    const result = checkListing(listing());
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.checks).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/\b(?:registered|accepted)\b/i);
  });

  it("uses the kernel body id, and permits an omitted generated id and location", () => {
    const input = listing();
    delete input.kernel.id;
    delete input.kernel.location;
    expect(checkListing(input).errors).toEqual([]);
    input.kernel.id = "kernel acme cnc";
    expect(checkListing(input).errors).toContainEqual(expect.objectContaining({ name: "kernel.id" }));
    delete input.kernel.id;
    input.kernel.kernelId = "not a body id";
    expect(checkListing(input).errors).toEqual([]);
  });

  it("requires the pinned create_kernel name and create_capability fields", () => {
    const input = listing();
    delete input.kernel.name;
    delete input.capabilities[0]!.kernelId;
    delete input.capabilities[0]!.type;
    const result = checkListing(input);
    expect(result.valid).toBe(false);
    expect(result.errors.map(error => error.name)).toEqual(expect.arrayContaining([
      "kernel.name", `${field}.kernelId`, `${field}.type`,
    ]));
  });

  it("CV7: applies the funded-deal kernel-id rule to both request bodies", () => {
    for (const id of ["", "kernel_acme cnc", "EIP155:1:abc", "Ed25519:abc", "x".repeat(129), "kernel_\n"]) {
      const input = listing();
      input.kernel.id = id;
      input.capabilities[0]!.kernelId = id;
      const result = checkListing(input);
      expect(result.valid, id).toBe(false);
      expect(result.errors).toContainEqual(expect.objectContaining({ name: "kernel.id" }));
      expect(result.errors).toContainEqual(expect.objectContaining({ name: `${field}.kernelId` }));
    }
    for (const id of ["my-shop", "x", "x".repeat(128)]) {
      const input = listing();
      input.kernel.id = id;
      input.capabilities[0]!.kernelId = id;
      expect(checkListing(input).errors, id).toEqual([]);
    }
  });

  it.each([
    ["lat", -90, true], ["lat", 90, true], ["lat", -90.01, false], ["lat", 90.01, false],
    ["lng", -180, true], ["lng", 180, true], ["lng", -180.01, false], ["lng", 180.01, false],
    ["lat", NaN, false], ["lng", Infinity, false], ["lat", "37.77", false],
  ])("checks kernel.location.%s for %s", (coordinate, value, valid) => {
    const input = listing();
    input.kernel.location[coordinate as string] = value;
    const result = checkListing(input);
    expect(result.valid).toBe(valid);
    expect(result.errors.some(error => error.name === `kernel.location.${coordinate}`)).toBe(!valid);
  });

  it("permits the gateway's legacy string location", () => {
    const input = listing();
    input.kernel.location = "San Francisco";
    expect(checkListing(input).errors).toEqual([]);
  });

  it("does not apply scaffold identifiers, environment names, ports, or adapter references", () => {
    const input = listing();
    Object.assign(input.kernel, {
      walletPrivateKeyEnvVar: "not-an-environment-name", httpPort: 99999,
    });
    input.kernel.config.adapters = [
      { adapterId: "__proto__", className: "class", protocol: "opcua" },
      { adapterId: "__proto__", className: "not a JS identifier", protocol: "modbus" },
    ];
    Object.assign(input.capabilities[0]!, {
      adapterId: "missing-adapter", workEnvelope: { x: 1, y: 1, z: 1, unit: "cm" },
    });
    expect(checkListing(input).checks).toEqual([]);
  });

  it("returns field-named errors for malformed request bodies without throwing", () => {
    for (const body of [null, [], 7, "not a body"]) {
      const input = listing();
      input.kernel = body as any;
      input.capabilities = [body as any];
      expect(() => checkListing(input)).not.toThrow();
      const result = checkListing(input);
      expect(result.valid).toBe(false);
      expect(result.errors.map(error => error.name)).toEqual(expect.arrayContaining(["kernel", field]));
    }
  });
});

describe("checkListing shared discovery price rules (ported CV3-CV6 and CV16)", () => {
  it.each([
    ["ETH", "capability_price_unsupported_currency"],
    ["DAI", "capability_price_unsupported_currency"],
    ["SOL", "capability_price_unsupported_currency"],
    ["eth", "invalid-currency"],
  ])("refuses currency %s with the gateway refusal %s", (currency, refusal) => {
    const input = listing();
    input.capabilities[0]!.pricing.currency = currency;
    const result = checkListing(input);
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({
      name: `${field}.pricing.currency`, message: expect.stringContaining(refusal),
    }));
  });

  it.each(["5abc", "10.555", "05.00", "1e2", -1, NaN, Infinity, true, {}])(
    "refuses a noncanonical baseCost %s", baseCost => {
      const input = listing();
      input.capabilities[0]!.pricing.baseCost = baseCost;
      const result = checkListing(input);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(expect.objectContaining({
        name: `${field}.pricing.baseCost`, message: expect.stringContaining("invalid-price"),
      }));
    },
  );

  it("refuses a zero baseCost but permits a zero minimum", () => {
    for (const baseCost of [0, "0", "0.00"]) {
      const input = listing();
      input.capabilities[0]!.pricing.baseCost = baseCost;
      expect(checkListing(input).errors).toContainEqual(expect.objectContaining({
        name: `${field}.pricing.baseCost`, message: expect.stringContaining("zero-price"),
      }));
    }
    expect(checkListing(listing()).errors).toEqual([]);
  });

  it("uses registeredQuotePrice's numeric body amounts as well as string amounts", () => {
    for (const pricing of [
      { currency: "USDC", baseCost: 5.25, minimum: 0, perMinute: 0, perGram: 0, perCm3: 0 },
      { currency: "USDC", baseCost: "5.25", minimum: "0.00", perMinute: "0.000000" },
    ]) {
      const input = listing();
      input.capabilities[0]!.pricing = pricing;
      expect(checkListing(input).checks).toEqual([]);
    }
  });

  it("uses the gateway's zero-price fallback for omitted or falsy pricing", () => {
    for (const pricing of [undefined, null, false, 0, ""]) {
      const input = listing();
      if (pricing === undefined) delete input.capabilities[0]!.pricing;
      else input.capabilities[0]!.pricing = pricing;
      expect(checkListing(input).errors).toContainEqual(expect.objectContaining({
        name: `${field}.pricing.baseCost`, message: expect.stringContaining("zero-price"),
      }));
    }
  });

  it("names an invalid minimum", () => {
    const input = listing();
    input.capabilities[0]!.pricing = { currency: "USDC", baseCost: 5, minimum: "1.5.0" };
    expect(checkListing(input).errors).toContainEqual(expect.objectContaining({
      name: `${field}.pricing.minimum`, message: expect.stringContaining("invalid-minimum"),
    }));
  });

  it("refuses nonplain pricing without running a class getter", () => {
    const getter = vi.fn(() => { throw new Error("pricing getter must not run"); });
    class Pricing {
      get currency() { return getter(); }
      baseCost = 5;
    }
    const input = listing();
    input.capabilities[0]!.pricing = new Pricing();
    expect(() => checkListing(input)).not.toThrow();
    expect(checkListing(input).errors).toContainEqual(expect.objectContaining({
      name: `${field}.pricing`, message: expect.stringContaining("no-pricing"),
    }));
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(["perMinute", "perGram", "perCm3"])("enforces six decimals for %s", rate => {
    const input = listing();
    input.capabilities[0]!.pricing[rate] = "0.1234567";
    const result = checkListing(input);
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({
      name: expect.stringContaining(`${field}.pricing`), message: expect.stringContaining("invalid-usage"),
    }));
  });

  it("warns about plan refusal for nonzero usage and a minimum above baseCost", () => {
    const input = listing();
    input.capabilities[0]!.pricing = {
      currency: "USDC", baseCost: 5, minimum: 10, perMinute: 0.000001,
    };
    const result = checkListing(input);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    const pricing = result.warnings.filter(warning => warning.name.startsWith(`${field}.pricing`));
    expect(pricing).toHaveLength(2);
    expect(pricing.every(warning => /plan.*refus/i.test(warning.message))).toBe(true);
  });
});

describe("checkListing capability taxonomy, tiers, and ambiguity", () => {
  it("CV1: knows every built-in spec CSD, including 2d-print", () => {
    const types = loadBuiltinCsds().list().map(csd => {
      const record = csd as Record<string, unknown>;
      return typeof record.type === "string" && record.type.trim()
        ? record.type.trim()
        : /^pcc:\/\/capabilities\/([^/]+)\//i.exec(String(record.url))?.[1];
    });
    expect(types).toContain("2d-print");
    for (const type of types) {
      expect(type).toBeTruthy();
      const input = listing();
      input.capabilities[0]!.type = type;
      expect(checkListing(input).checks.filter(check => check.name === `${field}.type`), type).toEqual([]);
    }
  });

  it.each(["cnc-3-axis", "FDM", "zzzz-unrelated", "Not A Type!", "  ", "liquid-handler"])(
    "CV2/CV17: unknown open-taxonomy type %s only warns once", type => {
      const input = listing();
      input.capabilities[0]!.type = type;
      const result = checkListing(input);
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.warnings.filter(warning => warning.name === `${field}.type`)).toHaveLength(1);
      expect(JSON.stringify(result)).not.toMatch(/slug|template|contract.builder/i);
    },
  );

  it("CV19: an empty type gets one named refusal", () => {
    const input = listing();
    input.capabilities[0]!.type = "";
    const result = checkListing(input);
    expect(result.valid).toBe(false);
    expect(result.checks.filter(check => check.name === `${field}.type`)).toHaveLength(1);
    expect(result.errors).toContainEqual(expect.objectContaining({ name: `${field}.type` }));
  });

  it("CV8: refuses each duplicate (kernelId, type) group exactly once", () => {
    const input = listing();
    input.capabilities.push(...[
      { ...input.capabilities[0], name: "Second printer" },
      { ...input.capabilities[0], name: "Third printer" },
    ]);
    const result = checkListing(input);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({
      name: `${field}.type`, message: expect.stringContaining("capability_ambiguous"),
    })]);
    input.capabilities[1]!.kernelId = "kernel_second";
    input.capabilities[2]!.kernelId = "kernel_third";
    expect(checkListing(input).errors).toEqual([]);
  });

  it.each([
    ["cnc-3axis", [0, 1, 2], true], ["cnc-3axis", [2, 1, 2, 0], true],
    ["cnc-3axis", [0, 1], true], ["cnc-3axis", [0], false],
    ["document-print-leg", [0, 1], false], ["document-print-and-mail", [0, 2], false],
    ["document-print-and-mail", [0, 1, 2], true],
  ])("CV9: checks committed programs for %s tiers %s", (type, tiers, missing) => {
    const input = listing();
    input.capabilities[0]!.type = type;
    input.capabilities[0]!.assuranceTiers = tiers;
    const result = checkListing(input);
    expect(result.valid).toBe(true);
    const warnings = result.warnings.filter(warning => warning.name === `${field}.assuranceTiers`);
    expect(warnings).toHaveLength(missing ? 1 : 0);
    if (missing) expect(warnings[0]!.message).toMatch(/committed program/i);
  });

  it("checks default [0,1] tiers when assuranceTiers is omitted or falsy", () => {
    for (const tiers of [undefined, null, false, 0, ""]) {
      const input = listing();
      input.capabilities[0]!.type = "cnc-3axis";
      if (tiers === undefined) delete input.capabilities[0]!.assuranceTiers;
      else input.capabilities[0]!.assuranceTiers = tiers;
      const result = checkListing(input);
      expect(result.errors).toEqual([]);
      expect(result.warnings).toContainEqual(expect.objectContaining({ name: `${field}.assuranceTiers` }));
    }
  });

  it.each([[-1], [4], [1.5], ["1"], [null], "tier1"])("refuses invalid tiers %s", (...tiers) => {
    const input = listing();
    input.capabilities[0]!.assuranceTiers = tiers[0] === "tier1" ? "tier1" : tiers;
    const result = checkListing(input);
    expect(result.valid).toBe(false);
    expect(result.errors.some(error => error.name.startsWith(`${field}.assuranceTiers`))).toBe(true);
  });
});

describe("checkListing device and gateway policy", () => {
  it("CV13: recognizes only evidence device types, including explicitly declared camera types", () => {
    for (const deviceType of EVIDENCE_DEVICE_TYPES) {
      const input = listing();
      input.kernel.config.devices[0].deviceType = deviceType;
      expect(checkListing(input).errors).toEqual([]);
    }
    const input = listing();
    input.kernel.config.devices[0].deviceType = "robot";
    input.kernel.config.adapters = [{ adapterType: "camera", deviceType: "sensor" }];
    const result = checkListing(input);
    expect(result.valid).toBe(false);
    expect(result.errors.map(error => error.name)).toEqual([
      "kernel.config.devices[0].deviceType", "kernel.config.adapters[0].deviceType",
    ]);
    expect(result.errors.every(error => /evidence.device.type/i.test(error.message))).toBe(true);
  });

  it("requires no kit config or device hint to check a listing", () => {
    const input = listing();
    delete input.kernel.config;
    expect(checkListing(input).errors).toEqual([]);
    input.kernel.config = { devices: [{}], adapters: [{}], arbitrary: "ignored" };
    expect(checkListing(input).errors).toEqual([]);
  });

  it.each([
    "http://localhost:3200", "http://127.0.0.1:3200", "http://[::1]:3200", "https://gw.example",
  ])("CV15: permits gateway %s", gatewayUrl => {
    const input = listing();
    input.gatewayUrl = gatewayUrl;
    expect(checkListing(input).checks.filter(check => check.name === "gatewayUrl")).toEqual([]);
  });

  it.each([
    "ftp://user:pw@x", "not a url", "http://gw.example", "http://localhost.evil.example",
    "http://127.0.0.2:3200", "https://user:password@gw.example", "https://gw.example?token=secret",
    "https://gw.example#secret", " https://gw.example", "https://gw.example/with space",
    "http:\\localhost:3200", "https://gw.example\\secret",
  ])("CV15: refuses unsafe or malformed gateway %s", gatewayUrl => {
    const input = listing();
    input.gatewayUrl = gatewayUrl;
    const result = checkListing(input);
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({ name: "gatewayUrl" }));
  });
});

describe("checkListing remains local and safe to report", () => {
  it("does not echo secrets from any request body or gateway URL", () => {
    const secrets = ["0x" + "ab".repeat(32), "cd".repeat(32), "sk-live-" + "private".repeat(8)];
    for (const secret of secrets) {
      const input = listing();
      input.kernel.id = secret + " ";
      input.kernel.name = secret;
      input.kernel.config.devices[0].deviceType = secret;
      input.kernel.config.adapters[0].deviceType = secret;
      input.kernel.walletPrivateKey = secret;
      input.capabilities[0]!.kernelId = secret + " ";
      input.capabilities[0]!.type = secret;
      input.capabilities[0]!.pricing = { currency: "USDC", baseCost: secret };
      input.capabilities[0]!.arbitrary = { token: secret };
      input.gatewayUrl = `http://user:${secret}@gateway.example/${secret}?apiKey=${secret}#${secret}`;
      const result = checkListing(input);
      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(result.checks.every(check => check.passed === false && check.message.length > 0)).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/\b(?:registered|accepted)\b/i);
    }
  });

  it("does not mutate frozen request bodies while checking duplicate types and tiers", () => {
    const input = listing();
    input.capabilities[0]!.assuranceTiers = [2, 1, 2, 0];
    input.capabilities.push(structuredClone(input.capabilities[0]!));
    const before = structuredClone(input);
    const freeze = (value: unknown): void => {
      if (value && typeof value === "object") {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
      }
    };
    freeze(input);
    expect(() => checkListing(input)).not.toThrow();
    expect(input).toEqual(before);
  });

  it("imports and checks success and failure cases without fetch, HTTP, HTTPS, or sockets", async () => {
    vi.resetModules();
    const networkAttempt = () => { throw new Error("checkListing attempted network access"); };
    const fetchSpy = vi.fn(networkAttempt);
    vi.stubGlobal("fetch", fetchSpy);
    const spies = [
      vi.spyOn(http, "request").mockImplementation(networkAttempt),
      vi.spyOn(http, "get").mockImplementation(networkAttempt),
      vi.spyOn(https, "request").mockImplementation(networkAttempt),
      vi.spyOn(https, "get").mockImplementation(networkAttempt),
      vi.spyOn(net, "connect").mockImplementation(networkAttempt),
      vi.spyOn(net, "createConnection").mockImplementation(networkAttempt),
      vi.spyOn(net.Socket.prototype, "connect").mockImplementation(networkAttempt),
    ];
    try {
      const { checkListing: offlineCheck } = await import("../listing-checks.js");
      expect(offlineCheck(listing()).valid).toBe(true);
      const bad = listing();
      bad.gatewayUrl = "http://gateway.example";
      bad.kernel.id = "bad id";
      bad.capabilities[0]!.pricing.baseCost = "5abc";
      expect(offlineCheck(bad).valid).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      spies.forEach(spy => spy.mockRestore());
      vi.unstubAllGlobals();
    }
  });
});
