import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { vi } from "vitest";
import { closeStore, getRepos, initStore } from "../../db.js";
import { agentPlanRoutes, type AgentPlanRouteOptions } from "../../routes/agent-plans.js";
import type { ExternalPlanSubmission } from "../../services/external-plan-seam.js";

export const FIXED_INSTANT = new Date("2030-01-01T00:00:00.000Z");

type Repositories = ReturnType<typeof getRepos>;
export interface TraceSeedRows {
  kernels: Parameters<Repositories["kernels"]["insert"]>[0][];
  capabilities: Parameters<Repositories["capabilities"]["insert"]>[0][];
}

const OPERATOR = `0x${"aa".repeat(20)}`;

/** Real repository rows; addresses and the unused public-key field are only fixture data. */
export const COURIER_ONE_NODE = {
  principal: `0x${"11".repeat(20)}`,
  rows: {
    kernels: [{
      id: "kernel-trace-courier",
      name: "Trace Courier",
      operatorAddress: OPERATOR,
      location: { lat: 0, lng: 0 },
      physicalAddress: "1 Fixture Row",
      maxAssuranceTier: 0,
      publicKey: "",
      reputation: 0,
      totalJobsCompleted: 0,
      status: "online",
      registeredAt: FIXED_INSTANT.toISOString(),
      lastHeartbeat: FIXED_INSTANT.toISOString(),
      version: "1",
    }],
    capabilities: [{
      id: "cap-trace-courier",
      kernelId: "kernel-trace-courier",
      type: "courier-route",
      name: "Trace Courier Route",
      description: "One courier node for the plan path trace",
      materials: [],
      assuranceTiers: [0],
      pricing: { currency: "USDC", baseCost: "3.25", minimum: "3.25" },
      availability: {},
      location: { lat: 0, lng: 0 },
      tenantId: null,
    }],
  } satisfies TraceSeedRows,
  submission: {
    requestId: "request-trace-courier",
    reservationId: "reservation-trace-courier",
    nodes: [{
      nodeId: "courier",
      capabilityId: "cap-trace-courier",
      capabilityType: "courier-route",
      csd: "courier-route",
      price: "3.25",
      currency: "USDC",
      tierKey: "tier0",
      kernelId: "kernel-trace-courier",
      operator: OPERATOR,
    }],
    edges: [],
  } satisfies ExternalPlanSubmission,
};

const FIXTURES = { "courier-one-node": COURIER_ONE_NODE };

export interface TraceDependency {
  name: string;
  kind: "real" | "stand-in" | "missing";
}

export interface TraceStep {
  step: "validate" | "accept" | "verdict";
  method: "POST" | "CALL";
  url: string;
  inputDigest: string;
  status: number;
  observed: { error?: string; ok?: boolean; missing?: string[]; verdict?: string };
  disposition: "pass" | "fail" | "blocked";
  dependencies: TraceDependency[];
}

export type TraceResult = "pass" | "blocked" | "not-proven" | "fail";

/** A successful substitute can exercise a path, but cannot prove production wiring. */
export function result(steps: readonly TraceStep[]): TraceResult {
  const dependencies = steps.flatMap((step) => step.dependencies);
  if (steps.every((step) => step.disposition === "pass") && dependencies.every((dep) => dep.kind === "real")) return "pass";
  if (steps.some((step) => step.disposition === "blocked") || dependencies.some((dep) => dep.kind === "missing")) return "blocked";
  if (dependencies.some((dep) => dep.kind === "stand-in")) return "not-proven";
  return "fail";
}

export interface TraceOptions {
  fixtureId: keyof typeof FIXTURES;
  deps?: AgentPlanRouteOptions["deps"];
  oracle?: (input: { runId: string; fixtureId: string; accept: TraceStep["observed"] }) => { verdict: string };
  withStore?: boolean;
  /** Replaces the fixture rows; empty arrays explicitly seed nothing. */
  seedRows?: TraceSeedRows;
}

/** Test-only plan-path trace: real default route wiring, an isolated DB, and no listening socket. */
export async function runTrace({ fixtureId, deps, oracle, withStore = true, seedRows }: TraceOptions) {
  const runId = `trace/v1/${fixtureId}`;
  const fixture = FIXTURES[fixtureId];
  const steps: TraceStep[] = [];
  let app: FastifyInstance | undefined;

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(FIXED_INSTANT);
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    vi.stubEnv("DATABASE_URL", ":memory:");
    closeStore();
    if (withStore) {
      initStore({ seed: false });
      const repos = getRepos();
      const rows = seedRows ?? fixture.rows;
      for (const row of rows.kernels) repos.kernels.insert(row);
      for (const row of rows.capabilities) repos.capabilities.insert(row);
    }

    app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      const principal = req.headers["x-test-principal"];
      const request = req as unknown as { operatorId?: string };
      if (typeof principal === "string" && principal) request.operatorId = principal;
    });
    await agentPlanRoutes(app, deps ? { deps } : {});
    await app.ready();

    for (const request of [
      { step: "validate", url: "/api/agent-plans/validate", body: { nodes: fixture.submission.nodes } },
      { step: "accept", url: "/api/settlement/agent-plans/accept", body: fixture.submission },
    ] as const) {
      // Hash the exact JSON sent, rather than a second serialization of a mutable object.
      const payload = JSON.stringify(request.body);
      const response = await app.inject({
        method: "POST",
        url: request.url,
        headers: { "content-type": "application/json", "x-test-principal": fixture.principal },
        payload,
      });
      const body = response.json<TraceStep["observed"]>();
      const observed: TraceStep["observed"] = {};
      if (body.error !== undefined) observed.error = body.error;
      if (body.ok !== undefined) observed.ok = body.ok;
      if (body.missing !== undefined) observed.missing = body.missing;

      let disposition: TraceStep["disposition"] = "fail";
      if (request.step === "validate") {
        if (response.statusCode === 200 && body.ok === true) disposition = "pass";
      } else if (response.statusCode === 503 && body.error === "accept-not-wired") {
        disposition = "blocked";
      } else if (response.statusCode === 200) {
        disposition = "pass";
      }
      const dependencies: TraceDependency[] = request.step === "validate"
        ? [{ name: "live-rows-and-csd-registry", kind: "real" }]
        : Array.isArray(body.missing)
          ? body.missing.map((name) => ({ name, kind: "missing" }))
          : [{ name: "agent-plan-accept-wiring", kind: "real" }];
      if (deps) for (const dependency of dependencies) dependency.kind = "stand-in";

      const step: TraceStep = {
        step: request.step,
        method: "POST",
        url: request.url,
        inputDigest: createHash("sha256").update(payload).digest("hex"),
        status: response.statusCode,
        observed,
        disposition,
        dependencies,
      };
      steps.push(step);
      console.log(JSON.stringify({ runId, fixtureId, ...step }));
    }

    const accept = steps[1]!;
    const input = { runId, fixtureId, accept: accept.observed };
    const payload = JSON.stringify(input);
    const verdictStep: TraceStep = {
      step: "verdict",
      method: "CALL",
      url: "in-process:oracle-verdict",
      inputDigest: createHash("sha256").update(payload).digest("hex"),
      status: 0,
      observed: {},
      disposition: "blocked",
      dependencies: [{ name: "settlement-oracle", kind: oracle ? "stand-in" : "missing" }],
    };
    if (oracle && accept.disposition === "pass") {
      try {
        const verdict = oracle(input)?.verdict;
        if (typeof verdict === "string") verdictStep.observed.verdict = verdict;
        verdictStep.disposition = verdict === "accepted" ? "pass" : "fail";
      } catch {
        verdictStep.observed = { error: "oracle-threw" };
        verdictStep.disposition = "fail";
      }
    }
    steps.push(verdictStep);
    console.log(JSON.stringify({ runId, fixtureId, ...verdictStep }));

    const verdict = result(steps);
    console.log(JSON.stringify({ runId, fixtureId, result: verdict }));
    return { runId, fixtureId, steps, result: verdict };
  } finally {
    try {
      await app?.close();
    } finally {
      try {
        closeStore();
      } finally {
        vi.unstubAllEnvs();
        vi.useRealTimers();
      }
    }
  }
}
