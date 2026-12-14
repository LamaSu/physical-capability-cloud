import Fastify, { type FastifyInstance } from "fastify";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DHTNode } from "@pcc/dht";
import { generateKeyPair } from "jose";
import * as signingKey from "../signing-key.js";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { KitRegistry, _resetKitRegistryForTests } from "../services/kit-registry.js";
import { _resetRegistrySnapshotStoreForTests } from "../services/registry-snapshot-store.js";
import { initJobOffersStore, _resetJobOffersStoreForTests } from "../services/job-offers-store.js";

const KERNEL_OPTIONAL_KEYS = ["operatorAddress", "activeJobCount"];
const CARD_OPTIONAL_KEYS = ["x-pcc-kernel-operator", "operatorAddress"];
const OFFER_OPTIONAL_KEYS = ["serviceAreaGeofence", "claimSignature", "sourceVerifyUrl"];
const HEALTH_OPTIONAL_KEYS = ["deployMetadata"];
const NEVER_KEYS = ["posterDid", "driverContact", "idempotencyKey", "email", "phone", "phoneE164", "requesterEmail", "buyerId"];
const PAGE_KEYS = ["items", "total", "offset", "limit", "hasMore"];
const CAPABILITY_KEYS = [
  "id", "kernelId", "type", "name", "description", "materials", "tolerances", "envelope",
  "assuranceTiers", "pricing", "location", "locationPrecision", "locationCell", "tags",
  "queueDepth", "available", "estimatedWaitMinutes", "kernelName", "kernelStatus",
];
const KERNEL_KEYS = [
  "id", "name", "location", "locationPrecision", "locationCell", "physicalAddress", "maxAssuranceTier",
  "status", "lastHeartbeat", "version", "signingAddress", "signingKey", "capabilityCount",
  "capabilityTypes", "capabilities", "reputation", "totalJobsCompleted", "isStale",
];
const OFFER_KEYS = [
  "id", "capabilityType", "requirements", "requirementsValidated", "pricing", "deadlineIso", "assuranceTier",
  "evidenceRequirements", "requireHeartbeat", "posterKernelId", "status", "postedAt", "validUntil",
  "claimedByKernelId", "claimedAt", "driverEtaMin", "verified", "lastVerifyAt", "lastHeartbeatAt",
  "deliveredAt", "cancelledAt", "expiredAt",
];

type Body = Record<string, any>;
let app: FastifyInstance;
let root: string;
let kitDigests: string[];
const replies = new Map<string, Body>();
const digest = (character: string) => `sha256:${character.repeat(64)}`;

// All records and identities in this file are synthetic fixtures.
const publisher = ["public-publisher", "example.invalid"].join("@");
const contact = ["+1", "555", "010", "0234"].join("");
const manifest = (rich: boolean) => ({
  schema: "pcc.capability-kit/v1", name: "Public serial dilution", version: rich ? "1.0.1" : "1.0.0",
  parentKitDigest: null,
  capabilities: [{ csdUrl: "pcc://capabilities/liquid-handling/v1", capabilityContractDigest: digest("a") }],
  artifacts: [
    { role: "method", name: "method.py", mediaType: "text/x-python", digest: digest("1") },
    { role: "tests", name: "checks.json", mediaType: "application/json", digest: digest("5") },
    { role: "install-recipe", name: "INSTALL.md", mediaType: "text/markdown", digest: digest("6") },
    { role: "provenance-recipe", name: "provenance.json", mediaType: "application/json", digest: digest("7") },
  ],
  economics: { spdxLicense: "Apache-2.0" },
  ...(rich ? { compatibility: { deviceFamilies: ["opentrons-ot2"], interfaces: ["opentrons"] }, declaredAssuranceTiers: [0, 1] } : {}),
});

function keys(value: unknown, required: readonly string[], optional: readonly string[] = []) {
  expect(value).not.toBeNull();
  expect(typeof value).toBe("object");
  expect(Object.keys(value as object).filter((key) => !optional.includes(key)).sort()).toEqual([...required].sort());
}

function noPrivateKeys(value: unknown, path: string, optional: readonly string[] = []) {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (optional.includes(key)) continue;
    expect(NEVER_KEYS, `${path}.${key}`).not.toContain(key);
    noPrivateKeys(child, `${path}.${key}`, optional);
  }
}

async function read(url: string, optional: readonly string[] = [], payload?: object): Promise<Body> {
  const response = await app.inject({ method: payload ? "POST" : "GET", url, ...(payload ? { payload } : {}) });
  expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
  const body = response.json<Body>();
  noPrivateKeys(body, url, optional);
  replies.set(url, body);
  return body;
}

beforeAll(async () => {
  root = await fs.mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "public-reply-"));
  vi.stubEnv("DATABASE_URL", join(root, "database", "pcc.sqlite"));
  vi.stubEnv("PCC_DB_PATH", join(root, "database", "pcc.sqlite"));
  vi.stubEnv("PCC_REGISTRY_SNAPSHOT_DIR", join(root, "snapshots"));
  vi.stubEnv("PCC_CSD_PERSIST", "true");
  initStore({ seed: false });
  _resetRegistrySnapshotStoreForTests();
  const registry = new KitRegistry({ rootDir: join(root, "kits"), durable: () => true, audit: () => undefined });
  _resetKitRegistryForTests(registry);
  kitDigests = [];
  for (const rich of [false, true]) kitDigests.push((await registry.publish(manifest(rich), publisher)).kitDigest);

  const repos = getRepos();
  const now = new Date().toISOString();
  for (const [index, rich] of [false, true, true].entries()) {
    const kernelId = `public-kernel-${index}`;
    repos.kernels.insert({
      id: kernelId, name: `Public kernel ${index}`, operatorAddress: publisher,
      location: rich ? { lat: 47.6204931, lng: -122.3492447 } : { lat: 0, lng: 0 },
      physicalAddress: "Synthetic workshop", maxAssuranceTier: 1, publicKey: "synthetic-key",
      status: "online", registeredAt: now, lastHeartbeat: now, version: "1.0.0",
      ...(index === 1 ? { signingKeyAlgorithm: "ed25519", signingKeyPublicKey: "0x" + "12".repeat(32) } : {}),
      ...(index === 2 ? { signingAddress: "0x" + "34".repeat(20), signingKeyAlgorithm: "secp256k1" } : {}),
    });
    repos.capabilities.insert({
      id: `public-cap-${index}`, kernelId, type: "3d-printing", name: `Public sample ${index}`,
      materials: ["PLA"], assuranceTiers: [0, 1], availability: {}, queueDepth: 0,
      location: rich ? { lat: 47.6204931, lng: -122.3492447 } : { lat: 0, lng: 0 },
      pricing: { currency: "USDC", baseCost: "1", minimum: "1", ...(rich ? { perMinute: "1", perGram: "1", perCm3: "1" } : {}) },
      ...(rich ? { description: "Synthetic sample", tolerances: { linear: "1", surface: "1", positional: "1" },
        envelope: { x: 10, y: 20, z: 30, unit: "mm" }, tags: ["sample"] } : {}),
    });
  }
  repos.registrations.insert({
    id: "public-operator", name: "Public operator", category: "3d-printing", manufacturer: "Synthetic",
    model: "Sample", photos: [], capabilities: [], spaceRequirements: {},
    pricing: { currency: "USDC", baseCost: "1", minimum: "1" },
    operator: { walletAddress: "0x" + "56".repeat(20), displayName: "Sample", certifications: [], trainingAcknowledgments: {} },
    status: "active", createdAt: now,
  });
  repos.ratings.insert({ id: "public-rating", operatorId: "public-operator", jobId: "synthetic-job",
    buyerId: "0x" + "78".repeat(20), rating: 5, comment: "Synthetic rating", createdAt: now });
  const offers = initJobOffersStore({ sqlite: (getStore().db as any).$client });
  for (const rich of [false, true]) {
    const result = await offers.create({ id: `public-offer-${rich}`, capabilityType: "public.sample",
      requirements: { items: ["sample"], customer: { email: publisher, phone: contact, phoneE164: contact, requesterEmail: publisher },
        pickup: { lat: 47.6204931, lng: -122.3492447, email: publisher },
        raw: { posterDid: publisher, driverContact: contact, idempotencyKey: "synthetic-token", buyerId: "synthetic-buyer" } },
      pricing: { amount: 1, currency: "USD", model: "fixed" }, posterDid: publisher, idempotencyKey: `synthetic-${rich}`,
      ...(rich ? { deadline: now, assuranceTier: 1, evidenceRequirements: { events_required: ["delivered"] }, posterKernelId: "public-kernel-1" } : {}),
    });
    expect(result.ok).toBe(true);
    // Hydrated records can omit these fields as well as carry them.
    if (!rich) for (const key of OFFER_OPTIONAL_KEYS) delete (offers.get(`public-offer-${rich}`) as any)[key];
  }

  const start = DHTNode.prototype.start;
  vi.spyOn(DHTNode.prototype, "start").mockImplementation(async function (this: DHTNode) {
    await start.call(this);
    this.getRegistry().store({ kernelDid: "did:pcc:public-kernel", kernelId: "public-kernel-1",
      capabilities: [{ type: "3d-printing", materials: ["PLA"], queueDepth: 0 }, { type: "3d-printing" }],
      endpoints: [], ttlSeconds: 3600, timestamp: now, signature: "synthetic-signature" });
  });
  app = Fastify({ logger: false });
  const modules = await Promise.all([
    import("../middleware/api-gate.js"), import("../routes/capabilities.js"), import("../routes/kernels.js"),
    import("../routes/graph-search.js"), import("../routes/orchestrator-templates.js"), import("../routes/registry-snapshot.js"),
    import("../routes/kits.js"), import("../routes/well-known.js"), import("../routes/operators-public.js"),
    import("../routes/job-offers.js"), import("../routes/dht-ws.js"), import("../routes/waitlist.js"), import("../routes/health.js"),
  ]);
  const [gate, caps, kernels, graph, templates, snapshots, kits, cards, operators, jobs, dht, waitlist, health] = modules;
  await app.register(gate.apiGate);
  for (const plugin of [caps.capabilityRoutes, kernels.kernelRoutes, graph.graphSearchRoutes, templates.orchestratorTemplatesRoutes,
    snapshots.registrySnapshotRoutes, kits.kitRoutes, cards.wellKnownRoutes, operators.operatorsPublicRoutes,
    jobs.jobOffersRoutes, dht.dhtWebSocketRoutes, waitlist.waitlistRoutes, health.healthRoutes]) await app.register(plugin);
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  closeStore();
  _resetJobOffersStoreForTests();
  _resetKitRegistryForTests();
  _resetRegistrySnapshotStoreForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

function capability(value: Body, enriched: boolean) {
  keys(value, [...CAPABILITY_KEYS, ...(enriched ? ["reputation"] : [])]);
  const rich = value.id !== "public-cap-0";
  keys(value.pricing, ["currency", "baseCost", "minimum", ...(rich ? ["perMinute", "perGram", "perCm3"] : [])]);
  if (rich) {
    keys(value.tolerances, ["linear", "surface", "positional"]);
    keys(value.envelope, ["x", "y", "z", "unit"]);
    keys(value.location, ["lat", "lng"]);
  }
}

describe("anonymous public reply keys", () => {
  it("lists, searches and retrieves capability DTOs with bounded keys", async () => {
    for (const [url, enriched] of [["/api/capabilities", false], ["/api/capabilities/search?q=Public", true]] as const) {
      const body = await read(url);
      keys(body, PAGE_KEYS);
      expect(body.items).toHaveLength(3);
      for (const item of body.items) capability(item, enriched);
    }
    keys(await read("/api/capabilities/search?q="), ["capabilities"]);
    expect(replies.get("/api/capabilities/search?q=")!.capabilities).toEqual([]);
    for (let index = 0; index < 3; index++) capability(await read(`/api/capabilities/public-cap-${index}`), true);
  });

  it("bounds button and Thing Description replies", async () => {
    for (const index of [0, 1]) {
      const button = await read(`/api/capabilities/public-cap-${index}/button?format=json`);
      keys(button, ["capability", "button", "html", "embedScript"]);
      keys(button.capability, ["id", "kernelId", "type", "name", "description", "available", "queueDepth",
        "estimatedWaitMinutes", "pricing", "kernelName", "kernelStatus", "reputation"]);
      keys(button.button, ["command", "label", "prompt", "contextUrl", "mcpServer"]);
      keys(await read(`/api/capabilities/public-cap-${index}/td`), ["@context", "@type", "id", "title", "description",
        "version", "securityDefinitions", "security", "properties", "actions", "events", "pcc:capabilityType",
        "pcc:kernelId", "pcc:assuranceTiers", "pcc:pricing"]);
    }
  });

  it("bounds type, template, matcher and graph replies", async () => {
    keys(await read("/api/capabilities/types"), ["types"]);
    const templates = await read("/api/capabilities/templates");
    keys(templates, ["templates"]);
    expect(templates.templates.length).toBeGreaterThan(0);
    for (const template of templates.templates) keys(template, ["capabilityType", "name", "version", "description", "paramCount", "groups", "basePrice", "currency"]);
    keys(await read("/api/capabilities/graph-stats"), ["nodeCount", "edgeCount", "capabilityTypeCount", "capabilityTypes", "lastRebuiltAt"]);
    const directory = await read("/api/orchestrator/templates");
    keys(directory, ["templates"]);
    expect(directory.templates.length).toBeGreaterThan(0);
    for (const template of directory.templates) keys(template, ["slug", "display_name", "description", "produces_kind", "capability_class", "greeting", "api_base"]);
    const matches = await read("/api/capabilities/templates/match", [], { input: "3d printing shop" });
    keys(matches, ["matches"]);
    expect(matches.matches.length).toBeGreaterThan(0);
    for (const match of matches.matches) keys(match, ["slug", "score", "reason"]);
  });

  it("bounds both snapshot envelopes", async () => {
    const current = await read("/api/compose/registry-snapshot");
    keys(current, ["registryVersion", "snapshot", "registryDigest"]);
    keys(await read(`/api/compose/registry-snapshot/${current.registryDigest}`), ["registryVersion", "snapshot", "registryDigest"]);
  });

  it("requires every kit summary field furnished by its manifest", async () => {
    const listing = await read("/api/kits");
    expect(listing.kits).toHaveLength(2);
    for (const item of listing.kits) {
      const rich = item.kitDigest === kitDigests[1];
      keys(item, ["kitDigest", "name", "version", "parentKitDigest", "csdUrls", "publishedAt",
        ...(rich ? ["compatibility", "declaredAssuranceTiers"] : [])]);
    }
    // Envelope and detail key sets are also checked by the existing kit route tests.
    for (const kitDigest of kitDigests) await read(`/api/kits/${kitDigest}`);
  });

  it("bounds kernel DTOs and signing identity objects", async () => {
    const body = await read("/api/kernels", KERNEL_OPTIONAL_KEYS);
    keys(body, ["kernels"]);
    expect(body.kernels).toHaveLength(3);
    for (const kernel of body.kernels) {
      keys(kernel, KERNEL_KEYS, KERNEL_OPTIONAL_KEYS);
      if (kernel.location !== null) keys(kernel.location, ["lat", "lng"]);
      if (kernel.signingKey !== null) keys(kernel.signingKey,
        kernel.id === "public-kernel-1" ? ["algorithm", "publicKey"] : ["algorithm", "address"]);
    }
  });

  it("bounds signed and unsigned kernel agent cards and their list items", async () => {
    const pair = await generateKeyPair("ES256");
    const active = vi.spyOn(signingKey, "getActiveSigningKey");
    try {
      for (const signed of [false, true]) {
        active.mockReturnValue(signed ? { ...pair, kid: "synthetic-card", alg: "ES256" } : null);
        const body = await read("/api/kernels/public-kernel-1/agent-card.json", CARD_OPTIONAL_KEYS);
        keys(body, ["protocolVersion", "name", "description", "url", "version", "preferredTransport", "supportedInterfaces",
          "provider", "capabilities", "defaultInputModes", "defaultOutputModes", "securitySchemes", "security", "securityRequirements",
          "skills", "x-pcc-kernel-id", "x-pcc-kernel-status", "x-pcc-capability-types", "x-pcc-agent-package",
          ...(signed ? ["signatures"] : [])], CARD_OPTIONAL_KEYS);
        for (const skill of body.skills) keys(skill, ["id", "name", "description", "tags", "inputModes", "outputModes"], CARD_OPTIONAL_KEYS);
        for (const iface of body.supportedInterfaces) keys(iface, ["url", "protocolBinding", "protocolVersion"], CARD_OPTIONAL_KEYS);
        if (signed) {
          expect(body.signatures).toHaveLength(1);
          for (const signature of body.signatures) keys(signature, ["protected", "signature"], CARD_OPTIONAL_KEYS);
        }
      }
    } finally {
      active.mockRestore();
    }
  });

  it("bounds ratings and their public rows", async () => {
    const body = await read("/api/operators/public-operator/ratings");
    keys(body, ["operatorId", "avg", "count", "distribution", "recent"]);
    expect(body.recent).toHaveLength(1);
    for (const item of body.recent) keys(item, ["id", "rating", "comment", "createdAt"]);
  });

  it("bounds anonymous offer listings, details and event items", async () => {
    const body = await read("/api/job-offers/open?capabilityType=public.sample", OFFER_OPTIONAL_KEYS);
    keys(body, ["offers", "count", "total", "offset", "limit", "ts"]);
    expect(body.offers).toHaveLength(2);
    for (const item of body.offers) keys(item, OFFER_KEYS, OFFER_OPTIONAL_KEYS);
    for (const rich of [false, true]) {
      const detail = await read(`/api/job-offers/public-offer-${rich}`, OFFER_OPTIONAL_KEYS);
      keys(detail, ["offer", "events"]);
      keys(detail.offer, OFFER_KEYS, OFFER_OPTIONAL_KEYS);
      expect(detail.events).toHaveLength(1);
      for (const event of detail.events) keys(event, ["at", "event", "verified", "capabilityType", "by"]);
    }
  });

  it("bounds distributed discovery items and public counters", async () => {
    const body = await read("/api/dht/query?type=3d-printing");
    keys(body, ["results", "count"]);
    expect(body.results).toHaveLength(1);
    for (const result of body.results) keys(result, ["kernelDid", "kernelId", "capabilities", "endpoints", "ttlSeconds", "timestamp", "signature"]);
    keys(await read("/api/job-offers/healthz"), ["ok", "service", "offers", "open", "expired", "claimed", "in_progress", "delivered", "cancelled", "ts"]);
    keys(await read("/api/waitlist/count"), ["count", "beta"]);
    keys(await read("/api/health", HEALTH_OPTIONAL_KEYS), ["status", "timestamp", "version", "commit", "commitSource", "buildArg", "sourceDigest", "sourceDigestSpec"], HEALTH_OPTIONAL_KEYS);
  });

  it("accepts each optional key independently of its presence", () => {
    for (const optional of [KERNEL_OPTIONAL_KEYS, CARD_OPTIONAL_KEYS, OFFER_OPTIONAL_KEYS, HEALTH_OPTIONAL_KEYS]) {
      for (const withKeys of [false, true]) {
        const fixture = { id: "synthetic", ...(withKeys ? Object.fromEntries(optional.map((key) => [key, { sample: true }])) : {}) };
        keys(fixture, ["id"], optional);
      }
    }
  });

  it("shows no provider for a capability whose kernel is absent", async () => {
    expect(getRepos().kernels.findById("absent-kernel")).toBeUndefined();
    getRepos().capabilities.insert({ id: "orphan-capability", kernelId: "absent-kernel", type: "public.sample",
      name: "Synthetic orphan", materials: [], assuranceTiers: [0], pricing: { currency: "USDC", baseCost: "1", minimum: "1" },
      availability: {}, location: { lat: 0, lng: 0 } });
    for (const url of ["/api/capabilities/orphan-capability", "/api/capabilities", "/api/capabilities/search?q=orphan"]) {
      const body = await read(url);
      const orphan = body.items ? body.items.find((item: Body) => item.id === "orphan-capability") : body;
      expect(orphan).toBeDefined();
      expect(orphan).not.toHaveProperty("kernelName");
      expect(orphan.kernelStatus).not.toBe("online");
      expect(orphan.available).toBe(false);
    }
  });
});
