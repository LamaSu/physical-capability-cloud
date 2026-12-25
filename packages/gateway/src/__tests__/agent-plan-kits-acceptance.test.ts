import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalize, computeAcceptedPolicyDigest, computeKitDigest,
  computeSubjectBlockHash, normalizeKitManifest,
  type CapabilityKitManifestV1, type CompiledAcceptedPlan, type SubjectBlockFields,
} from "@pcc/spec";
import { closeStore, getRepos, initStore } from "../db.js";
import { agentPlanRoutes, KIT_VALIDATE_CACHE_TTL_MS, productionAgentPlanDeps, type AgentPlanRouteDeps } from "../routes/agent-plans.js";
import { type DealEncoder } from "../services/agent-plan-deal.js";
import { acceptExternalPlan, type ExternalPlanSubmission, type ReservationRecord, type SeamDeps } from "../services/external-plan-seam.js";
import * as kitRegistry from "../services/kit-registry.js";
import { principalHash } from "../services/kit-bindings.js";
import { type LiveCapability, type LiveKernel, type LiveKitBinding, type RevalidationDeps } from "../services/plan-snapshot-revalidation.js";

const OP = `0x${"ab".repeat(20)}` as `0x${string}`;
const OTHER_OP = `0x${"cd".repeat(20)}` as `0x${string}`;
const OWNER_HASH = principalHash(OP);
const PAYER = `0x${"11".repeat(20)}` as `0x${string}`;
const NOW = 1_900_000_000;
const PRINCIPAL = "agent:kit-buyer";
const TYPE = "kit-print";
const CSD_URL = "pcc://capabilities/kit-print/v2";
const H = (c: string) => `sha256:${c.repeat(64)}`;
const roots: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  closeStore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function manifest(spdxLicense = "Apache-2.0"): CapabilityKitManifestV1 {
  return {
    schema: "pcc.capability-kit/v1", name: "Acceptance kit", version: "1.0.0", parentKitDigest: null,
    capabilities: [{ csdUrl: CSD_URL, capabilityContractDigest: H("a") }],
    artifacts: [
      { role: "method", name: "print.py", mediaType: "text/x-python", digest: H("1") },
      { role: "tests", name: "tests.json", mediaType: "application/json", digest: H("2") },
      { role: "install-recipe", name: "INSTALL.md", mediaType: "text/markdown", digest: H("3") },
      { role: "provenance-recipe", name: "provenance.json", mediaType: "application/json", digest: H("4") },
    ], economics: { spdxLicense }, declaredAssuranceTiers: [0],
  };
}

function capability(over: Partial<LiveCapability> = {}): LiveCapability {
  return { id: "cap-kit", type: TYPE, kernelId: "kernel-kit", pricing: { currency: "USDC", baseCost: "6.50", minimum: "6.50" }, assuranceTiers: [0], tenantId: null, validUntil: null, ...over };
}
function kernel(over: Partial<LiveKernel> = {}): LiveKernel {
  return { id: "kernel-kit", operatorAddress: OP, status: "online", ...over };
}
function submission(kitDigest?: string): ExternalPlanSubmission {
  return { requestId: "req-kit", reservationId: "resv-kit", nodes: [{
    nodeId: "print", capabilityId: "cap-kit", kernelId: "kernel-kit", operator: OP,
    price: "6.50", currency: "USDC", tierKey: "tier0", ...(kitDigest === undefined ? {} : { kitDigest }),
  }], edges: [] };
}
function revalidation(kitDigest?: string, over: Partial<RevalidationDeps> = {}): RevalidationDeps {
  return {
    loadCapabilities: () => [capability()], loadKernels: () => [kernel()],
    csdForType: () => "kit-print", csdUrlForType: () => CSD_URL,
    // The content the server resolves now for CSD_URL: the digest every test manifest pins.
    csdDigestForUrl: () => H("a"),
    ...(kitDigest === undefined ? {} : {
      loadKits: () => [{ kitDigest, status: "published" as const, licensed: true }],
      loadKitBindings: () => [{ capabilityId: "cap-kit", kernelId: "kernel-kit", csdUrl: CSD_URL, kitDigest, boundBy: OWNER_HASH }],
    }),
    ...over,
  };
}
function seam(live: RevalidationDeps): SeamDeps {
  const reservation: ReservationRecord = { reservationId: "resv-kit", principal: PRINCIPAL, requestId: "req-kit", currency: "USDC", maxAmountBaseUnits: 100_000_000n, expiresAt: NOW + 3600, state: "issued", payer: PAYER };
  return {
    revalidation: live, resolveProgram: () => null, assertProgramForTier: () => ({ ok: true }),
    evidenceFor: () => [{ requirementId: "declared", evidenceTypeId: "decl.self_attested", tier: 0 }],
    loadReservation: () => reservation,
    policy: { feeBps: 0, feeRecipient: `0x${"00".repeat(20)}`, reclaimAfterSec: 3600 }, now: () => NOW,
  };
}
function policy(address: string) {
  const word = `0x${"a1".repeat(32)}` as `0x${string}`;
  const fields = ["payer", "operatorPrincipal", "authorizedTuplesRoot", "expertSetRoot", "executorSetRoot", "expectedRecipient", "targetSystemIdentity", "committedProgramHash", "recipeRef", "sampleManifestRef", "childrenRoot", "operatingEnvelopeHash", "expectedRouteArea", "expectedLocationHash", "captureNonceAnchor", "challengeAnchor"];
  const subject = { ...Object.fromEntries(fields.map((key) => [key, word])), operatorSettlementAddress: address, integrityGrade: 1 } as SubjectBlockFields;
  return { subject, termsHash: word, bindingsRoot: word, acceptedPolicyDigest: computeAcceptedPolicyDigest({ termsHash: word, subjectBlockHash: computeSubjectBlockHash(subject), bindingsRoot: word }) };
}
const encoder: DealEncoder = (plan) => plan.jobs.map((job) => ({ jobId: job.jobId, unitIds: job.units.map((_, index) => `0x${createHash("sha256").update(`${job.jobId}:${index}`).digest("hex")}`), ...policy(job.operator) }));
async function appWith(deps: AgentPlanRouteDeps) {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => { (req as unknown as { operatorId: string }).operatorId = PRINCIPAL; });
  await app.register(agentPlanRoutes, { deps: () => deps });
  await app.ready();
  apps.push(app);
  return app;
}
const sendValidate = (app: FastifyInstance, proposed: ExternalPlanSubmission) => app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes: proposed.nodes } });
const sendAccept = (app: FastifyInstance, proposed: ExternalPlanSubmission) => app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: proposed });
function routeDeps(live: RevalidationDeps, extra: Partial<AgentPlanRouteDeps> = {}) {
  const acceptSeam = seam(live);
  const consume = vi.fn((_id: string, _principal: string, _plan: CompiledAcceptedPlan, _now: number) => {
    acceptSeam.loadReservation("resv-kit")!.state = "consumed";
    return { ok: true as const };
  });
  return { consume, deps: { revalidation: live, accept: { seam: acceptSeam, encodeDeal: encoder, consumeReservation: consume }, ...extra } as AgentPlanRouteDeps };
}
function expectKitRefusal(response: { statusCode: number; json(): any }, reason: string, nodeId = "print") {
  expect(response.json()).toMatchObject({ verdicts: expect.arrayContaining([{ nodeId, status: "unavailable", reason }]) });
}
/** Validate does not reveal binding state: these four reasons are all shown as kit-binding-not-current. */
const BINDING_STATE = new Set(["kit-owner-unknown", "kit-bindings-unreadable", "kit-binding-not-current", "kit-seal-unavailable"]);
const shownByValidate = (reason: string) => BINDING_STATE.has(reason) ? "kit-binding-not-current" : reason;
function acceptWiring(deps: AgentPlanRouteDeps) {
  if (!("seam" in deps.accept)) throw new Error("Expected acceptance wiring");
  return deps.accept;
}
function expectIssued(deps: AgentPlanRouteDeps) {
  if (!("seam" in deps.accept)) throw new Error("Expected acceptance wiring");
  expect(deps.accept.seam.loadReservation("resv-kit")?.state).toBe("issued");
}
async function expectBothRoutesRefuse(app: FastifyInstance, proposed: ExternalPlanSubmission, reason: string, deps: AgentPlanRouteDeps, consume: ReturnType<typeof routeDeps>["consume"]) {
  const validation = await sendValidate(app, proposed);
  expect(validation.statusCode).toBe(200);
  expect(validation.json().ok).toBe(false);
  expectKitRefusal(validation, shownByValidate(reason));
  const accepted = await sendAccept(app, proposed);
  expect(accepted.statusCode).toBe(422);
  expectKitRefusal(accepted, reason);
  expect(accepted.json()).toMatchObject({ refusal: { stage: "revalidation", verdicts: [{ nodeId: "print", status: "unavailable", reason }] } });
  expect(consume).not.toHaveBeenCalled();
  expectIssued(deps);
}

async function registryFixture(options: { missing?: boolean; license?: string; noLicense?: boolean; rightsTermsHash?: string; corrupt?: boolean } = {}) {
  vi.stubEnv("DATABASE_URL", ":memory:");
  closeStore();
  initStore({ seed: false });
  const registeredAt = new Date().toISOString();
  getRepos().kernels.insert({ id: "kernel-kit", name: "Kit printer", operatorAddress: OP, location: { lat: 0, lng: 0 }, physicalAddress: "Test", maxAssuranceTier: 0, publicKey: "pk", status: "online", registeredAt, lastHeartbeat: registeredAt, version: "1" });
  getRepos().capabilities.insert({ ...capability(), name: "Kit print", materials: [], availability: { mode: "always" }, location: { lat: 0, lng: 0 } } as never);
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-kit-acceptance-"));
  roots.push(rootDir);
  const registry = new kitRegistry.KitRegistry({ rootDir, now: () => new Date(NOW * 1000), durable: () => true, audit: () => {} });
  let kitDigest: string;
  if (options.missing) {
    kitDigest = H("b");
  } else if (options.license !== undefined || options.noLicense) {
    const value = normalizeKitManifest({ ...manifest(options.license), ...(options.noLicense ? { economics: {} } : {}) });
    kitDigest = await computeKitDigest(value);
    const hex = kitDigest.slice(7);
    for (const area of ["manifests", "publications"]) await fs.mkdir(path.join(rootDir, area, hex.slice(0, 2)), { recursive: true });
    await fs.writeFile(path.join(rootDir, "manifests", hex.slice(0, 2), `${hex}.json`), canonicalize(value));
    await fs.writeFile(path.join(rootDir, "publications", hex.slice(0, 2), `${hex}.json`), canonicalize({ schema: "pcc.kit-publication.v1", kitDigest, publisher: "publisher@synthetic.test", publishedAt: new Date(NOW * 1000).toISOString() }));
  } else {
    ({ kitDigest } = await registry.publish({ ...manifest(), ...(options.rightsTermsHash ? { economics: { rightsTermsHash: options.rightsTermsHash } } : {}) }, "publisher@synthetic.test"));
  }
  const { binding } = await registry.createBindingIfAbsent({ kitDigest, csdUrl: CSD_URL, target: { kind: "kernel", kernelId: "kernel-kit", capabilityId: "cap-kit" }, identityStatus: "proven", boundBy: OWNER_HASH }, OP, new Date(NOW * 1000));
  if (options.corrupt) {
    const hex = kitDigest.slice(7);
    await fs.writeFile(path.join(rootDir, "manifests", hex.slice(0, 2), `${hex}.json`), "{}");
  }
  vi.spyOn(kitRegistry, "getKitRegistry").mockReturnValue(registry);
  const production = productionAgentPlanDeps();
  const live = revalidation(undefined, { loadCapabilities: production.revalidation.loadCapabilities, loadKernels: production.revalidation.loadKernels });
  const { consume, deps } = routeDeps(live, { kitBindings: production.kitBindings });
  return { app: await appWith(deps), registry, kitDigest, binding, consume, deps };
}

const bindingFor = (kitDigest: string, over: Partial<LiveKitBinding> = {}): LiveKitBinding => ({
  capabilityId: "cap-kit", kernelId: "kernel-kit", csdUrl: CSD_URL, kitDigest, boundBy: OWNER_HASH, ...over,
});

describe("kit plans checked through validate and accept", () => {
  it.each([
    ["kit-unreadable", { loadKits: () => [{ kitDigest: H("a"), status: "unreadable" as const }] }],
    ["kit-not-published", { loadKits: () => [{ kitDigest: H("a"), status: "not-published" as const }] }],
    ["kit-license-missing", { loadKits: () => [{ kitDigest: H("a"), status: "published" as const, licensed: false }] }],
    ["kit-license-withdrawn", { loadKits: () => [{ kitDigest: H("a"), status: "published" as const, licensed: true, retired: true }] }],
    ["kit-owner-unknown", { loadKernels: () => [kernel({ operatorAddress: `0x${"00".repeat(20)}` })] }],
    ["kit-binding-not-current", { loadKitBindings: () => [] }],
    ["kit-binding-not-current", { loadKitBindings: () => [bindingFor(H("a"), { boundBy: principalHash(OTHER_OP) })] }],
    ["kit-binding-not-current", { loadKitBindings: () => [bindingFor(H("a"), { withdrawn: true })] }],
    ["kit-binding-not-current", { loadKitBindings: () => [bindingFor(H("a"), { csdUrl: "pcc://capabilities/kit-print/v1" })] }],
    ["kit-bindings-unreadable", { loadKitBindings: () => null as never }],
    ["kit-seal-unavailable", {}],
  ] satisfies [string, Partial<RevalidationDeps>][])("refuses %s at revalidation and leaves the reservation issued", async (reason, over) => {
    const { consume, deps } = routeDeps(revalidation(H("a"), over));
    await expectBothRoutesRefuse(await appWith(deps), submission(H("a")), reason, deps, consume);
  });

  it("refuses every kit node above the digest limit before consuming a reservation", async () => {
    const digests = Array.from({ length: 33 }, (_, i) => `sha256:${(i + 1).toString(16).padStart(64, "0")}`);
    const live = revalidation(H("a"), {
      loadKits: () => digests.map((kitDigest) => ({ kitDigest, status: "published", licensed: true })),
      loadKitBindings: () => digests.map((kitDigest) => bindingFor(kitDigest)),
    });
    const { consume, deps } = routeDeps(live);
    const proposed = submission();
    proposed.nodes = digests.map((kitDigest, i) => ({ ...submission(kitDigest).nodes[0]!, nodeId: `print-${i}` }));
    const app = await appWith(deps);
    const verdicts = digests.map((_, i) => ({ nodeId: `print-${i}`, status: "unavailable", reason: "kit-limit-exceeded" })).sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    const validation = await sendValidate(app, proposed);
    expect(validation.statusCode).toBe(200);
    expect(validation.json().verdicts).toEqual(verdicts);
    const accepted = await sendAccept(app, proposed);
    expect(accepted.statusCode).toBe(422);
    expect(accepted.json()).toMatchObject({ refusal: { stage: "revalidation", verdicts }, verdicts });
    expect(consume).not.toHaveBeenCalled();
    expectIssued(deps);
  });

  it("refuses a binding without a recorded owner hash as unreadable bindings", async () => {
    const binding = bindingFor(H("a"));
    delete (binding as Partial<LiveKitBinding>).boundBy;
    const { consume, deps } = routeDeps(revalidation(H("a"), { loadKitBindings: () => [binding] }));
    await expectBothRoutesRefuse(await appWith(deps), submission(H("a")), "kit-bindings-unreadable", deps, consume);
  });

  it("rechecks production binding ownership and withdrawal while refusing every kit request", async () => {
    const f = await registryFixture();
    const proposed = submission(f.kitDigest);
    await expectBothRoutesRefuse(f.app, proposed, "kit-seal-unavailable", f.deps, f.consume);
    getRepos().kernels.update("kernel-kit", { operatorAddress: OTHER_OP });
    proposed.nodes[0]!.operator = OTHER_OP;
    await expectBothRoutesRefuse(f.app, proposed, "kit-binding-not-current", f.deps, f.consume);
    getRepos().kernels.update("kernel-kit", { operatorAddress: OP });
    proposed.nodes[0]!.operator = OP;
    await f.registry.withdrawBinding({ bindingId: f.binding.bindingId, withdrawnAs: "owner", withdrawnBy: OWNER_HASH });
    await expectBothRoutesRefuse(f.app, proposed, "kit-binding-not-current", f.deps, f.consume);
  });

  it.each(["validate", "accept"] as const)("reads each named manifest once per %s request, and bindings once on accept and never on validate, while refusing unsealed kits", async (route) => {
    const f = await registryFixture();
    const { kitDigest: secondDigest } = await f.registry.publish({ ...manifest(), name: "Second acceptance kit" }, "publisher@synthetic.test");
    await f.registry.createBindingIfAbsent({ kitDigest: secondDigest, csdUrl: CSD_URL, target: { kind: "kernel", kernelId: "kernel-kit", capabilityId: "cap-kit" }, identityStatus: "proven", boundBy: OWNER_HASH }, OP, new Date(NOW * 1000));
    const proposed = submission(f.kitDigest);
    proposed.nodes.push({ ...proposed.nodes[0]!, nodeId: "print-again" }, { ...proposed.nodes[0]!, nodeId: "second-kit", kitDigest: secondDigest });
    const get = vi.spyOn(f.registry, "get");
    const listBindings = vi.spyOn(f.registry, "listBindings");
    const response = await (route === "validate" ? sendValidate(f.app, proposed) : sendAccept(f.app, proposed));
    expect(response.statusCode).toBe(route === "validate" ? 200 : 422);
    expect(response.json().verdicts.every((v: any) => v.reason === (route === "validate" ? "kit-binding-not-current" : "kit-seal-unavailable"))).toBe(true);
    expect(get.mock.calls.map(([digest]) => digest).sort()).toEqual([f.kitDigest, secondDigest].sort());
    expect(listBindings).toHaveBeenCalledTimes(route === "validate" ? 0 : 1);
    expect(f.consume).not.toHaveBeenCalled();
    expectIssued(f.deps);
  });

  it.each([
    ["an unpublished digest", { missing: true }, "kit-not-published"],
    ["a manifest integrity failure", { corrupt: true }, "kit-unreadable"],
    ["a license outside the publication allowlist", { license: "EUPL-1.2" }, "kit-license-missing"],
    ["a manifest without a license or rights terms", { noLicense: true }, "kit-license-missing"],
    ["a recorded rights terms hash without a seal", { rightsTermsHash: `0x${"91".repeat(32)}` }, "kit-seal-unavailable"],
  ] as const)("refuses %s using the production registry loader", async (_name, options, reason) => {
    const f = await registryFixture(options);
    await expectBothRoutesRefuse(f.app, submission(f.kitDigest), reason, f.deps, f.consume);
  });

  it.each([
    [41, 1, 0, 0],
    [6, 1, 6, 1],
    [6, 0, 6, 0],
  ])("bounds registry reads and refuses %i distinct claims with %i published kits", async (count, published, gets, scans) => {
    const digests = Array.from({ length: count }, (_, i) => `sha256:${(i + 1).toString(16).padStart(64, "0")}`);
    const get = vi.fn(async (digest: string) => published > 0 && digest === digests[0]
      ? { kitDigest: digest, manifest: manifest(), publishedAt: new Date(NOW * 1000).toISOString() } : null);
    const listBindings = vi.fn(async () => [{ binding: {
      kitDigest: digests[0]!, csdUrl: CSD_URL,
      target: { kind: "kernel", kernelId: "kernel-kit", capabilityId: "cap-kit" }, boundBy: OWNER_HASH,
    }, withdrawal: null }]);
    const retirement = vi.fn(async () => null);
    vi.spyOn(kitRegistry, "getKitRegistry").mockReturnValue({ get, retirement, listBindings } as unknown as kitRegistry.KitRegistry);
    const production = productionAgentPlanDeps();
    const { consume, deps } = routeDeps(revalidation(), { kitBindings: production.kitBindings });
    const proposed = submission();
    proposed.nodes = digests.map((kitDigest, i) => ({ ...submission(kitDigest).nodes[0]!, nodeId: `print-${i}` }));
    const app = await appWith(deps);
    for (const [route, response] of [["validate", await sendValidate(app, proposed)], ["accept", await sendAccept(app, proposed)]] as const) {
      expect(response.json().verdicts).toHaveLength(count);
      for (const verdict of response.json().verdicts) {
        const sealed = route === "validate" ? "kit-binding-not-current" : "kit-seal-unavailable";
        expect(verdict).toEqual({ nodeId: verdict.nodeId, status: "unavailable", reason: count > 32 ? "kit-limit-exceeded" : verdict.nodeId === "print-0" && published > 0 ? sealed : "kit-not-published" });
      }
    }
    expect(get).toHaveBeenCalledTimes(gets * 2);
    // Only accept reads bindings; validate never does.
    expect(listBindings).toHaveBeenCalledTimes(scans);
    expect(consume).not.toHaveBeenCalled();
    expectIssued(deps);
  });

  it("refuses malformed kit node ids at revalidation without throwing", () => {
    const proposed = submission(H("a"));
    proposed.nodes = [{ ...proposed.nodes[0]!, nodeId: {} as never }, { ...proposed.nodes[0]!, nodeId: "valid" }];
    const accept = () => acceptExternalPlan(proposed, { principal: PRINCIPAL }, seam(revalidation(H("a"))));
    expect(accept).not.toThrow();
    expect(accept()).toMatchObject({ ok: false, refusal: { stage: "revalidation" } });
  });

  it("reads the reservation and the live rows first, then calls the kit loader once, immediately before judging", async () => {
    const f = await registryFixture();
    const wiring = acceptWiring(f.deps);
    const order: string[] = [];
    const loadReservation = wiring.seam.loadReservation;
    const reservationRead = vi.fn((id: string) => { order.push("reservation"); return loadReservation(id); });
    wiring.seam.loadReservation = reservationRead;
    const live = f.deps.revalidation;
    const { loadCapabilities, loadKernels, csdForType } = live;
    const capabilityRead = vi.fn((ids: string[]) => { order.push("capabilities"); return loadCapabilities(ids); });
    const kernelRead = vi.fn((ids: string[]) => { order.push("kernels"); return loadKernels(ids); });
    live.loadCapabilities = capabilityRead;
    live.loadKernels = kernelRead;
    // The CSD lookup runs only while a step is judged.
    live.csdForType = (type) => { order.push("judge"); return csdForType(type); };
    const kitLoader = f.deps.kitBindings!;
    const kitRead = vi.fn((...args: Parameters<typeof kitLoader>) => { order.push("kits"); return kitLoader(...args); });
    f.deps.kitBindings = kitRead;
    const response = await sendAccept(f.app, submission(f.kitDigest));
    expect(response.statusCode).toBe(422);
    expectKitRefusal(response, "kit-seal-unavailable");
    expect(order).toEqual(["reservation", "capabilities", "kernels", "kits", "judge"]);
    expect(kitRead).toHaveBeenCalledTimes(1);
    expect(kitRead).toHaveBeenCalledWith([f.kitDigest], ["cap-kit"], expect.objectContaining({ bindings: "read" }));
    expect(reservationRead).toHaveBeenCalledTimes(1);
    expect(capabilityRead).toHaveBeenCalledTimes(1);
    expect(kernelRead).toHaveBeenCalledTimes(1);
    expect(f.consume).not.toHaveBeenCalled();
    expectIssued(f.deps);
  });

  it("sees a retirement that lands while accept reads the reservation", async () => {
    const f = await registryFixture();
    const wiring = acceptWiring(f.deps);
    const encode = vi.fn(encoder);
    wiring.encodeDeal = encode;
    const proposed = submission(f.kitDigest);
    // The quote: published, licensed and bound.
    expectKitRefusal(await sendValidate(f.app, proposed), "kit-binding-not-current");
    let landing: Promise<unknown> | undefined;
    const loadReservation = wiring.seam.loadReservation;
    wiring.seam.loadReservation = (id) => {
      landing ??= f.registry.retire(f.kitDigest, "publisher@synthetic.test");
      return loadReservation(id);
    };
    // A write that has started is complete before the kit state is read.
    const kitLoader = f.deps.kitBindings!;
    f.deps.kitBindings = async (...args) => { await landing; return kitLoader(...args); };
    const accepted = await sendAccept(f.app, proposed);
    await landing;
    expect(landing).toBeDefined();
    expect(accepted.statusCode).toBe(422);
    expect(accepted.json()).toMatchObject({ refusal: { stage: "revalidation", verdicts: [{ nodeId: "print", status: "unavailable", reason: "kit-license-withdrawn" }] } });
    expect(encode).not.toHaveBeenCalled();
    expect(f.consume).not.toHaveBeenCalled();
    expectIssued(f.deps);
  });

  it("sees a binding withdrawal that lands while accept reads the live rows", async () => {
    const f = await registryFixture();
    const wiring = acceptWiring(f.deps);
    const encode = vi.fn(encoder);
    wiring.encodeDeal = encode;
    const proposed = submission(f.kitDigest);
    expectKitRefusal(await sendValidate(f.app, proposed), "kit-binding-not-current");
    let landing: Promise<unknown> | undefined;
    const live = f.deps.revalidation;
    const loadCapabilities = live.loadCapabilities;
    live.loadCapabilities = (ids) => {
      landing ??= f.registry.withdrawBinding({ bindingId: f.binding.bindingId, withdrawnAs: "owner", withdrawnBy: OWNER_HASH });
      return loadCapabilities(ids);
    };
    const kitLoader = f.deps.kitBindings!;
    f.deps.kitBindings = async (...args) => { await landing; return kitLoader(...args); };
    const accepted = await sendAccept(f.app, proposed);
    await landing;
    expect(landing).toBeDefined();
    expect(accepted.statusCode).toBe(422);
    expect(accepted.json()).toMatchObject({ refusal: { stage: "revalidation", verdicts: [{ nodeId: "print", status: "unavailable", reason: "kit-binding-not-current" }] } });
    expect(encode).not.toHaveBeenCalled();
    expect(f.consume).not.toHaveBeenCalled();
    expectIssued(f.deps);
  });

  it.each([
    ["at the request clock", () => new Date(NOW * 1000).toISOString(), "capability-expired"],
    ["without a time zone", () => "2030-01-01T00:00:00", "capability-expiry-unreadable"],
    ["a natural language date", () => "Jan 1 2030", "capability-expiry-unreadable"],
    ["unparseable", () => "not-a-date", "capability-expiry-unreadable"],
    ["undefined", () => undefined, "capability-expiry-unreadable"],
    ["null", () => null, "kit-seal-unavailable"],
    ["empty", () => "", "capability-expiry-unreadable"],
  ] as const)("refuses a kit when capability expiry is %s", async (_name, expiry, reason) => {
    const { consume, deps } = routeDeps(revalidation(H("a"), { loadCapabilities: () => [capability({ validUntil: expiry() })] }));
    const app = await appWith(deps);
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    await expectBothRoutesRefuse(app, submission(H("a")), reason, deps, consume);
    // The same row on a kit-free step keeps its verdict: only a kit step reads the expiry.
    const plain = await sendValidate(app, submission());
    expect(plain.json()).toMatchObject({ ok: true, verdicts: [{ nodeId: "print", status: "current" }] });
  });

  it("reads Date.now once while refusing a validate request for an unsealed kit", async () => {
    const now = Date.parse("2030-01-01T00:00:00.000Z");
    const { consume, deps } = routeDeps(revalidation(H("a"), { loadCapabilities: () => [capability({ validUntil: new Date(now + 1).toISOString() })] }));
    const app = await appWith(deps);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    expectKitRefusal(await sendValidate(app, submission(H("a"))), "kit-binding-not-current");
    expect(clock).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
  });

  // Accept's clock is whole seconds: an expiry is compared against the END of the (floored) clock second.
  it.each([
    [499, "capability-expired"],
    [999, "capability-expired"],
    [1000, "kit-seal-unavailable"],
  ] as const)("compares accept expiry at clock second +%ims against now*1000+999: %s", async (offset, reason) => {
    const { consume, deps } = routeDeps(revalidation(H("a"), { loadCapabilities: () => [capability({ validUntil: new Date(NOW * 1000 + offset).toISOString() })] }));
    if (!("seam" in deps.accept)) throw new Error("Expected acceptance wiring");
    deps.accept.seam.now = () => NOW + 0.5;
    const response = await sendAccept(await appWith(deps), submission(H("a")));
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ refusal: { stage: "revalidation", verdicts: [{ nodeId: "print", status: "unavailable", reason }] } });
    expect(consume).not.toHaveBeenCalled();
    expectIssued(deps);
  });

  it("sees a kit retired after the quote on accept at once and on validate after the cache window", async () => {
    let clock = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const f = await registryFixture();
    const proposed = submission(f.kitDigest);
    await expectBothRoutesRefuse(f.app, proposed, "kit-seal-unavailable", f.deps, f.consume);
    await f.registry.retire(f.kitDigest, "publisher@synthetic.test");
    // Inside the window validate still answers from its cache; accept always reads the registry.
    expectKitRefusal(await sendValidate(f.app, proposed), "kit-binding-not-current");
    const accepted = await sendAccept(f.app, proposed);
    expect(accepted.statusCode).toBe(422);
    expectKitRefusal(accepted, "kit-license-withdrawn");
    clock += KIT_VALIDATE_CACHE_TTL_MS + 1;
    await expectBothRoutesRefuse(f.app, proposed, "kit-license-withdrawn", f.deps, f.consume);
  });

  it.each(["validate", "accept"] as const)("reads bindings exactly once on accept and never on validate for a 32-node plan naming 32 published kits (%s)", async (route) => {
    const digests = Array.from({ length: 32 }, (_, i) => `sha256:${(i + 1).toString(16).padStart(64, "0")}`);
    const get = vi.fn(async (digest: string) => ({ kitDigest: digest, manifest: manifest(), publishedAt: new Date(NOW * 1000).toISOString() }));
    const retirement = vi.fn(async () => null);
    const listBindings = vi.fn(async () => digests.map((kitDigest) => ({ binding: {
      kitDigest, csdUrl: CSD_URL, target: { kind: "kernel", kernelId: "kernel-kit", capabilityId: "cap-kit" }, boundBy: OWNER_HASH,
    }, withdrawal: null })));
    vi.spyOn(kitRegistry, "getKitRegistry").mockReturnValue({ get, retirement, listBindings } as unknown as kitRegistry.KitRegistry);
    const { consume, deps } = routeDeps(revalidation(), { kitBindings: productionAgentPlanDeps().kitBindings });
    const proposed = submission();
    proposed.nodes = digests.map((kitDigest, i) => ({ ...submission(kitDigest).nodes[0]!, nodeId: `print-${i}` }));
    const response = await (route === "validate" ? sendValidate(await appWith(deps), proposed) : sendAccept(await appWith(deps), proposed));
    expect(response.statusCode).toBe(route === "validate" ? 200 : 422);
    expect(response.json().verdicts).toHaveLength(32);
    const reason = route === "validate" ? "kit-binding-not-current" : "kit-seal-unavailable";
    expect(response.json().verdicts.every((v: any) => v.status === "unavailable" && v.reason === reason)).toBe(true);
    expect(get).toHaveBeenCalledTimes(32);
    expect(listBindings).toHaveBeenCalledTimes(route === "validate" ? 0 : 1);
    expect(consume).not.toHaveBeenCalled();
    expectIssued(deps);
  });

  it.each([
    ["unpublished", async () => null, async () => null],
    ["unlicensed", async (digest: string) => ({ kitDigest: digest, manifest: manifest("EUPL-1.2"), publishedAt: new Date(NOW * 1000).toISOString() }), async () => null],
    ["retired", async (digest: string) => ({ kitDigest: digest, manifest: manifest(), publishedAt: new Date(NOW * 1000).toISOString() }), async () => ({ retiredAt: new Date(NOW * 1000).toISOString() })],
  ] as const)("does not read bindings when every named kit is %s", async (_name, getImpl, retirementImpl) => {
    const digests = Array.from({ length: 4 }, (_, i) => `sha256:${(i + 1).toString(16).padStart(64, "0")}`);
    const get = vi.fn(getImpl);
    const retirement = vi.fn(retirementImpl);
    const listBindings = vi.fn(async () => []);
    vi.spyOn(kitRegistry, "getKitRegistry").mockReturnValue({ get, retirement, listBindings } as unknown as kitRegistry.KitRegistry);
    const { consume, deps } = routeDeps(revalidation(), { kitBindings: productionAgentPlanDeps().kitBindings });
    const proposed = submission();
    proposed.nodes = digests.map((kitDigest, i) => ({ ...submission(kitDigest).nodes[0]!, nodeId: `print-${i}` }));
    const app = await appWith(deps);
    for (const response of [await sendValidate(app, proposed), await sendAccept(app, proposed)]) {
      expect(response.json().verdicts).toHaveLength(4);
      expect(response.json().verdicts.every((v: any) => v.status === "unavailable" && v.reason.startsWith("kit-"))).toBe(true);
    }
    expect(get).toHaveBeenCalledTimes(8);
    expect(listBindings).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expectIssued(deps);
  });
});

/** A spy registry: `published` digests are published with a licensed manifest; one live binding per published digest. */
function spyRegistry(options: { published: string[]; getFault?: string; retirementFault?: string }) {
  const publishedAt = new Date(NOW * 1000).toISOString();
  const get = vi.fn(async (digest: string) => {
    if (digest === options.getFault) throw new Error("synthetic read fault");
    return options.published.includes(digest) ? { kitDigest: digest, manifest: manifest(), publishedAt } : null;
  });
  const retirement = vi.fn(async (digest: string) => {
    if (digest === options.retirementFault) throw new Error("synthetic read fault");
    return null;
  });
  const listBindings = vi.fn(async () => options.published.map((kitDigest) => ({ binding: {
    kitDigest, csdUrl: CSD_URL, target: { kind: "kernel", kernelId: "kernel-kit", capabilityId: "cap-kit" }, boundBy: OWNER_HASH,
  }, withdrawal: null })));
  vi.spyOn(kitRegistry, "getKitRegistry").mockReturnValue({ get, retirement, listBindings } as unknown as kitRegistry.KitRegistry);
  return { get, retirement, listBindings };
}

describe("validate reads no binding; accept reads them once per request", () => {
  const caps = (price = "6.50") => (ids: string[]) =>
    [capability({ pricing: { currency: "USDC", baseCost: price, minimum: price } }), capability({ id: "cap-kit-2", pricing: { currency: "USDC", baseCost: price, minimum: price } })]
      .filter((c) => ids.includes(c.id));

  it("validates a published, licensed kit without reading bindings, for any capability id, while accept reads them once", async () => {
    const registry = spyRegistry({ published: [H("c")] });
    const { consume, deps } = routeDeps(revalidation(undefined, { loadCapabilities: caps() }), { kitBindings: productionAgentPlanDeps().kitBindings });
    const app = await appWith(deps);
    const proposed = submission(H("c"));
    const first = await sendValidate(app, proposed);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ ok: false, verdicts: [{ nodeId: "print", status: "unavailable", reason: "kit-binding-not-current" }] });
    expect(registry.get).toHaveBeenCalledTimes(1);
    expect(registry.retirement).toHaveBeenCalledTimes(1);
    expect(registry.listBindings).toHaveBeenCalledTimes(0);
    // Another capability id for the same kit: still no binding read.
    const other = await sendValidate(app, { ...proposed, nodes: [{ ...proposed.nodes[0]!, capabilityId: "cap-kit-2" }] });
    expect(other.statusCode).toBe(200);
    expect(other.json()).toMatchObject({ ok: false, verdicts: [{ nodeId: "print", status: "unavailable", reason: "kit-binding-not-current" }] });
    expect(registry.listBindings).toHaveBeenCalledTimes(0);
    const accepted = await sendAccept(app, proposed);
    expect(accepted.statusCode).toBe(422);
    expectKitRefusal(accepted, "kit-seal-unavailable");
    expect(registry.listBindings).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
    expectIssued(deps);
  });

  it("shows a changed price on validate as stale with its diff, without reading bindings", async () => {
    const registry = spyRegistry({ published: [H("c")] });
    const { consume, deps } = routeDeps(revalidation(undefined, { loadCapabilities: caps("7.25") }), { kitBindings: productionAgentPlanDeps().kitBindings });
    const app = await appWith(deps);
    const validation = await sendValidate(app, submission(H("c")));
    expect(validation.statusCode).toBe(200);
    expect(validation.json()).toMatchObject({ ok: false, verdicts: [{ nodeId: "print", status: "stale", diffs: [{ field: "price", claimed: "6.5", live: "7.25" }] }] });
    expect(registry.listBindings).toHaveBeenCalledTimes(0);
    const accepted = await sendAccept(app, submission(H("c")));
    expect(accepted.statusCode).toBe(422);
    expect(accepted.json()).toMatchObject({ verdicts: [{ nodeId: "print", status: "stale", diffs: [{ field: "price", claimed: "6.5", live: "7.25" }] }] });
    expect(registry.listBindings).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
    expectIssued(deps);
  });
});

describe("any registry error marks that kit unreadable", () => {
  it("answers validate and accept with kit-unreadable for the failing digests, logs each once per request, and still judges the others", async () => {
    const [failingGet, failingRetirement, healthy] = [H("c"), H("d"), H("e")];
    spyRegistry({ published: [failingRetirement, healthy], getFault: failingGet, retirementFault: failingRetirement });
    const { consume, deps } = routeDeps(revalidation(), { kitBindings: productionAgentPlanDeps().kitBindings });
    const logged: unknown[][] = [];
    const app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      (req as unknown as { operatorId: string }).operatorId = PRINCIPAL;
      // The request logger the route passes to the kit read, observed.
      req.log = Object.assign(Object.create(req.log), { error: (...args: unknown[]) => { logged.push(args); } });
    });
    await app.register(agentPlanRoutes, { deps: () => deps });
    await app.ready();
    apps.push(app);
    const proposed = submission();
    proposed.nodes = [
      { ...submission(failingGet).nodes[0]!, nodeId: "a-get-fault" },
      { ...submission(failingRetirement).nodes[0]!, nodeId: "b-retirement-fault" },
      { ...submission(healthy).nodes[0]!, nodeId: "c-healthy" },
    ];
    const readFaults = () => logged.filter(([, message]) => message === "agent-plans: kit registry read failed").map(([fields]) => fields);
    const expectedLog = [{ kitDigest: failingGet, errorName: "Error" }, { kitDigest: failingRetirement, errorName: "Error" }];

    const validation = await sendValidate(app, proposed);
    expect(validation.statusCode).toBe(200);
    expect(validation.json().verdicts).toEqual([
      { nodeId: "a-get-fault", status: "unavailable", reason: "kit-unreadable" },
      { nodeId: "b-retirement-fault", status: "unavailable", reason: "kit-unreadable" },
      { nodeId: "c-healthy", status: "unavailable", reason: "kit-binding-not-current" },
    ]);
    expect(readFaults()).toEqual(expectedLog);

    const accepted = await sendAccept(app, proposed);
    expect(accepted.statusCode).toBe(422);
    expect(accepted.json()).toMatchObject({ refusal: { stage: "revalidation" }, verdicts: [
      { nodeId: "a-get-fault", status: "unavailable", reason: "kit-unreadable" },
      { nodeId: "b-retirement-fault", status: "unavailable", reason: "kit-unreadable" },
      { nodeId: "c-healthy", status: "unavailable", reason: "kit-seal-unavailable" },
    ] });
    expect(readFaults()).toEqual([...expectedLog, ...expectedLog]);
    // Never the error's message.
    expect(JSON.stringify(logged)).not.toContain("synthetic read fault");
    expect(consume).not.toHaveBeenCalled();
    expectIssued(deps);
  });
});

describe("the content of a kit's pinned definition", () => {
  it("refuses a kit whose definition content changed at the same URL, and keeps the verdict when it did not", async () => {
    const f = await registryFixture();
    const proposed = submission(f.kitDigest);
    // Unchanged content: the verdict as before.
    await expectBothRoutesRefuse(f.app, proposed, "kit-seal-unavailable", f.deps, f.consume);
    // Same URL, different content now.
    f.deps.revalidation.csdDigestForUrl = () => H("f");
    await expectBothRoutesRefuse(f.app, proposed, "kit-definition-changed", f.deps, f.consume);
    // The server cannot read the definition.
    f.deps.revalidation.csdDigestForUrl = () => null;
    await expectBothRoutesRefuse(f.app, proposed, "kit-unreadable", f.deps, f.consume);
  });
});
