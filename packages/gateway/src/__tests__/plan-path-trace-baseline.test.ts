import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeAcceptedPolicyDigest, computeSubjectBlockHash, type SubjectBlockFields } from "@pcc/spec";
import * as agentPlanRouteModule from "../routes/agent-plans.js";
import type { AgentPlanRouteDeps } from "../routes/agent-plans.js";
import * as db from "../db.js";
import {
  COURIER_ONE_NODE,
  FIXED_INSTANT,
  result,
  runTrace,
  type TraceStep,
} from "./support/plan-path-trace.js";

const FIXTURE_ID = "courier-one-node";
const VALIDATE_URL = "/api/agent-plans/validate";
const ACCEPT_URL = "/api/settlement/agent-plans/accept";
const digest = (body: unknown) => createHash("sha256").update(JSON.stringify(body)).digest("hex");
const address = (byte: string) => `0x${byte.repeat(20)}` as `0x${string}`;

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every dependency here is a stand-in, including the successful consume and encoder. */
function memoryStandIns(): () => AgentPlanRouteDeps {
  const { rows, submission, principal } = COURIER_ONE_NODE;
  const now = Math.floor(FIXED_INSTANT.getTime() / 1000);
  const revalidation: AgentPlanRouteDeps["revalidation"] = {
    loadCapabilities: (ids) => rows.capabilities.filter((row) => ids.includes(row.id)),
    loadKernels: (ids) => rows.kernels.filter((row) => ids.includes(row.id)),
    csdForType: (type) => type === "courier-route" ? "courier-route" : null,
  };
  const deps: AgentPlanRouteDeps = {
    revalidation,
    accept: {
      seam: {
        revalidation,
        resolveProgram: () => null,
        assertProgramForTier: () => ({ ok: true }),
        evidenceFor: () => [{ requirementId: "courier.declared", evidenceTypeId: "decl.self_attested", tier: 0 }],
        loadReservation: (reservationId) => reservationId === submission.reservationId ? {
          reservationId,
          principal,
          requestId: submission.requestId,
          currency: "USDC",
          maxAmountBaseUnits: 3_250_000n,
          expiresAt: now + 3600,
          state: "issued",
          payer: address("11"),
        } : null,
        policy: { feeBps: 0, feeRecipient: address("00"), reclaimAfterSec: 3600 },
        now: () => now,
      },
      encodeDeal: (plan) => plan.jobs.map((job) => {
        const word = `0x${"12".repeat(32)}` as `0x${string}`;
        const subject: SubjectBlockFields = {
          payer: word,
          operatorPrincipal: word,
          operatorSettlementAddress: job.operator.toLowerCase() as `0x${string}`,
          authorizedTuplesRoot: word,
          expertSetRoot: word,
          executorSetRoot: word,
          expectedRecipient: word,
          targetSystemIdentity: word,
          committedProgramHash: word,
          recipeRef: word,
          sampleManifestRef: word,
          childrenRoot: word,
          operatingEnvelopeHash: word,
          expectedRouteArea: word,
          expectedLocationHash: word,
          captureNonceAnchor: word,
          challengeAnchor: word,
          integrityGrade: 1,
        };
        return {
          jobId: job.jobId,
          unitIds: job.units.map((_, index) => `0x${digest([plan.acceptedDealDigest, job.jobId, index])}`),
          termsHash: word,
          bindingsRoot: word,
          subject,
          acceptedPolicyDigest: computeAcceptedPolicyDigest({
            termsHash: word,
            bindingsRoot: word,
            subjectBlockHash: computeSubjectBlockHash(subject),
          }),
        };
      }),
      consumeReservation: () => ({ ok: true }),
    },
  };
  return () => deps;
}

describe("plan-path trace baseline", () => {
  it("uses default live-row wiring and reports all five unwired accept pieces as blocked", async () => {
    const log = vi.spyOn(console, "log");
    const trace = await runTrace({ fixtureId: FIXTURE_ID });
    const [validate, accept, verdict] = trace.steps;
    const wiring = agentPlanRouteModule.productionAgentPlanDeps().accept;
    if (!("missing" in wiring)) throw new Error("The baseline expects production accept wiring to be incomplete.");

    expect(trace.runId).toBe("trace/v1/courier-one-node");
    expect(trace.fixtureId).toBe(FIXTURE_ID);
    expect(trace.steps).toHaveLength(3);
    expect(validate).toEqual({
      step: "validate",
      method: "POST",
      url: VALIDATE_URL,
      inputDigest: digest({ nodes: COURIER_ONE_NODE.submission.nodes }),
      status: 200,
      observed: { ok: true },
      disposition: "pass",
      dependencies: [{ name: "live-rows-and-csd-registry", kind: "real" }],
    });
    expect(accept).toEqual({
      step: "accept",
      method: "POST",
      url: ACCEPT_URL,
      inputDigest: digest(COURIER_ONE_NODE.submission),
      status: 503,
      observed: { error: "accept-not-wired", missing: wiring.missing },
      disposition: "blocked",
      dependencies: wiring.missing.map((name) => ({ name, kind: "missing" })),
    });
    expect(accept!.dependencies.map(({ name }) => name)).toEqual(wiring.missing);
    expect(accept!.dependencies).toHaveLength(5);
    expect(verdict).toEqual({
      step: "verdict",
      method: "CALL",
      url: "in-process:oracle-verdict",
      inputDigest: digest({
        runId: "trace/v1/courier-one-node",
        fixtureId: FIXTURE_ID,
        accept: accept!.observed,
      }),
      status: 0,
      observed: {},
      disposition: "blocked",
      dependencies: [{ name: "settlement-oracle", kind: "missing" }],
    });
    expect(trace.result).toBe("blocked");
    for (const step of trace.steps) {
      expect(log.mock.calls).toContainEqual([JSON.stringify({ runId: trace.runId, fixtureId: FIXTURE_ID, ...step })]);
    }
    expect(log.mock.calls).toContainEqual([JSON.stringify({ runId: trace.runId, fixtureId: FIXTURE_ID, result: "blocked" })]);
    expect(vi.isFakeTimers()).toBe(false);
    expect(() => db.getRepos()).toThrow();
  });

  it("fails validation when no store is initialized and cannot report a pass", async () => {
    const initStore = vi.spyOn(db, "initStore");
    const trace = await runTrace({ fixtureId: FIXTURE_ID, withStore: false });

    expect(initStore).not.toHaveBeenCalled();
    expect(trace.steps[0]).toMatchObject({
      step: "validate",
      status: 500,
      disposition: "fail",
      observed: { error: "internal-error" },
    });
    expect(trace.result).not.toBe("pass");
    expect(() => db.getRepos()).toThrow();
  });

  it("labels injected in-memory dependencies as stand-ins even when both requests pass", async () => {
    const trace = await runTrace({ fixtureId: FIXTURE_ID, deps: memoryStandIns(), withStore: false });

    expect(trace.steps).toHaveLength(3);
    expect(trace.steps.slice(0, 2).map(({ status, disposition }) => ({ status, disposition }))).toEqual([
      { status: 200, disposition: "pass" },
      { status: 200, disposition: "pass" },
    ]);
    expect(trace.steps[0]!.observed).toEqual({ ok: true });
    for (const step of trace.steps.slice(0, 2)) {
      expect(step.dependencies.length).toBeGreaterThan(0);
      expect(step.dependencies.every(({ kind }) => kind === "stand-in")).toBe(true);
    }
    expect(trace.steps[2]).toMatchObject({
      step: "verdict",
      disposition: "blocked",
      dependencies: [{ name: "settlement-oracle", kind: "missing" }],
    });
    expect(trace.result).toBe("blocked");
  });

  it("cannot prove a pass when an injected oracle accepts the stand-in requests", async () => {
    const oracle = vi.fn(() => ({ verdict: "accepted" }));
    const trace = await runTrace({ fixtureId: FIXTURE_ID, deps: memoryStandIns(), withStore: false, oracle });

    expect(oracle).toHaveBeenCalledTimes(1);
    expect(oracle).toHaveBeenCalledWith({
      runId: trace.runId,
      fixtureId: FIXTURE_ID,
      accept: trace.steps[1]!.observed,
    });
    expect(trace.steps.map(({ disposition }) => disposition)).toEqual(["pass", "pass", "pass"]);
    expect(trace.steps[2]).toMatchObject({
      step: "verdict",
      method: "CALL",
      url: "in-process:oracle-verdict",
      status: 0,
      observed: { verdict: "accepted" },
      dependencies: [{ name: "settlement-oracle", kind: "stand-in" }],
    });
    for (const step of trace.steps) {
      expect(step.dependencies.length).toBeGreaterThan(0);
      expect(step.dependencies.every(({ kind }) => kind === "stand-in")).toBe(true);
    }
    expect(trace.result).toBe("not-proven");
  });

  it("does not call an injected oracle when default accept wiring is blocked", async () => {
    const oracle = vi.fn(() => ({ verdict: "accepted" }));
    const trace = await runTrace({ fixtureId: FIXTURE_ID, oracle });

    expect(oracle).not.toHaveBeenCalled();
    expect(trace.steps[1]!.disposition).toBe("blocked");
    expect(trace.steps[2]).toMatchObject({
      step: "verdict",
      status: 0,
      observed: {},
      disposition: "blocked",
      dependencies: [{ name: "settlement-oracle", kind: "stand-in" }],
    });
    expect(trace.result).toBe("blocked");
  });

  it("records rejecting and throwing oracle failures and cleans up the throwing run", async () => {
    const rejected = await runTrace({
      fixtureId: FIXTURE_ID,
      deps: memoryStandIns(),
      oracle: () => ({ verdict: "rejected" }),
    });

    expect(rejected.steps[2]).toMatchObject({
      step: "verdict",
      status: 0,
      observed: { verdict: "rejected" },
      disposition: "fail",
      dependencies: [{ name: "settlement-oracle", kind: "stand-in" }],
    });
    expect(rejected.result).toBe("not-proven");
    const envBefore = { dbPath: process.env.PCC_DB_PATH, databaseUrl: process.env.DATABASE_URL };
    const threw = await runTrace({
      fixtureId: FIXTURE_ID,
      deps: memoryStandIns(),
      oracle: () => { throw new Error("Injected oracle failed."); },
    });

    expect(threw.steps[2]).toMatchObject({
      step: "verdict",
      status: 0,
      observed: { error: "oracle-threw" },
      disposition: "fail",
      dependencies: [{ name: "settlement-oracle", kind: "stand-in" }],
    });
    expect(threw.result).toBe("not-proven");
    expect(vi.isFakeTimers()).toBe(false);
    expect(() => db.getRepos()).toThrow();
    expect({ dbPath: process.env.PCC_DB_PATH, databaseUrl: process.env.DATABASE_URL }).toEqual(envBefore);
  });

  it("requires real dependencies for pass and gives missing dependencies precedence", () => {
    const passed: TraceStep = {
      step: "validate",
      method: "POST",
      url: VALIDATE_URL,
      inputDigest: digest({ nodes: [] }),
      status: 200,
      observed: { ok: true },
      disposition: "pass",
      dependencies: [{ name: "example-dep", kind: "real" }],
    };

    expect(result([{ ...passed, dependencies: [{ name: "example-dep", kind: "stand-in" }] }])).toBe("not-proven");
    expect(result([passed])).toBe("pass");
    expect(result([{ ...passed, dependencies: [{ name: "example-dep", kind: "missing" }] }])).toBe("blocked");
    expect(result([{ ...passed, dependencies: [
      { name: "example-dep", kind: "stand-in" },
      { name: "unavailable-dep", kind: "missing" },
    ] }])).toBe("blocked");
    expect(result([{ ...passed, disposition: "blocked", dependencies: [{ name: "example-dep", kind: "stand-in" }] }])).toBe("blocked");
    expect(result([{ ...passed, disposition: "fail" }])).toBe("fail");
  });

  it("repeats the run id and full trace with the real validation response at the fixed instant", async () => {
    const originalRoutes = agentPlanRouteModule.agentPlanRoutes;
    const validationAsOf: unknown[] = [];
    vi.spyOn(agentPlanRouteModule, "agentPlanRoutes").mockImplementation(async (app, options) => {
      app.addHook("onSend", async (request, _reply, payload) => {
        if (request.url === VALIDATE_URL && typeof payload === "string") {
          validationAsOf.push((JSON.parse(payload) as { asOf?: unknown }).asOf);
        }
        return payload;
      });
      await originalRoutes(app, options);
    });
    const envBefore = { dbPath: process.env.PCC_DB_PATH, databaseUrl: process.env.DATABASE_URL };

    const first = await runTrace({ fixtureId: FIXTURE_ID });
    const second = await runTrace({ fixtureId: FIXTURE_ID });

    expect(first.runId).toBe("trace/v1/courier-one-node");
    expect(second.runId).toBe(first.runId);
    expect(first.steps.map(({ step }) => step)).toEqual(["validate", "accept", "verdict"]);
    expect(second.steps).toHaveLength(3);
    expect(second.steps).toEqual(first.steps);
    expect(validationAsOf).toEqual([FIXED_INSTANT.toISOString(), FIXED_INSTANT.toISOString()]);
    expect(first.steps[0]!.dependencies).toEqual([{ name: "live-rows-and-csd-registry", kind: "real" }]);
    expect(first.steps[0]!.observed).toEqual({ ok: true });
    expect({ dbPath: process.env.PCC_DB_PATH, databaseUrl: process.env.DATABASE_URL }).toEqual(envBefore);
    expect(vi.isFakeTimers()).toBe(false);
  });

  it("does not retain rows when a later run seeds nothing", async () => {
    const seeded = await runTrace({ fixtureId: FIXTURE_ID });
    const empty = await runTrace({ fixtureId: FIXTURE_ID, seedRows: { kernels: [], capabilities: [] } });

    expect(seeded.steps[0]).toMatchObject({ status: 200, disposition: "pass", observed: { ok: true } });
    expect(empty.steps[0]).toMatchObject({ status: 200, disposition: "fail", observed: { ok: false } });
    expect(empty.result).not.toBe("pass");
    expect(() => db.getRepos()).toThrow();
  });
});
