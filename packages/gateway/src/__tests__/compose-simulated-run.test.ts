/**
 * A composition's run is a simulation (real runs are refused): the answer, the stored result and
 * every replay say `execution: "simulated"`, a stored result written before the field existed is
 * read as simulated, and the run changes nobody's reputation.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { schema, eq } from "@pcc/store";
import { composeRoutes, _clearComposeForTests, _registerCandidateForTests } from "../routes/compose.js";
import { reputationRoutes, _clearReputationForTests } from "../routes/reputation.js";
import { getStore } from "../db.js";

const CREATOR = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; // local chain 31337, account 0

function STAND_IN_app(): FastifyInstance {
  const app = Fastify({ logger: false });
  for (const field of ["provenWallet", "provenWalletVia", "provenWalletCarrier", "userId", "operatorId", "apiKeyId"]) app.decorateRequest(field, null);
  app.addHook("onRequest", async (req) => {
    Object.assign(req, { provenWallet: CREATOR, provenWalletVia: "siwe-session", provenWalletCarrier: "bearer-session", userId: CREATOR });
  });
  void app.register(composeRoutes);
  void app.register(reputationRoutes);
  return app;
}

async function propose(app: FastifyInstance): Promise<string> {
  _registerCandidateForTests({
    capabilityId: "c-TEST", kernelId: "k-TEST", operatorAddress: "op-TEST", capabilityType: "3d-printing",
    estimatedPriceUSD: 10, estimatedDurationMs: 60_000, assuranceTier: 1, available: true,
  });
  const prop = await app.inject({ method: "POST", url: "/api/compose", payload: { outcomeType: "3d-printing", budgetUSD: 100, minAssuranceTier: 1 } });
  expect(prop.json().status).toBe("proposed");
  return prop.json().compositionId;
}

describe("a composition's run says it was simulated", () => {
  beforeEach(() => { _clearComposeForTests(); _clearReputationForTests(); });

  it("the answer and its replay say execution: simulated with one sentence, and nobody's reputation moved", async () => {
    const app = STAND_IN_app();
    const id = await propose(app);
    const first = await app.inject({ method: "POST", url: `/api/compose/${id}/execute`, payload: {} });
    expect(first.statusCode).toBe(202);
    expect(first.json().execution).toBe("simulated");
    expect(first.json().executionNote).toMatch(/no machine did anything/);
    const replay = await app.inject({ method: "POST", url: `/api/compose/${id}/execute`, payload: {} });
    expect(replay.json()).toMatchObject({ execution: "simulated", compositionId: id });
    expect((await app.inject({ method: "GET", url: "/api/reputation/op-TEST" })).json().reputation.score).toBe(500);
  });

  it("a stored result written without the field is read as simulated", async () => {
    const app = STAND_IN_app();
    const id = await propose(app);
    await app.inject({ method: "POST", url: `/api/compose/${id}/execute`, payload: {} });
    const db = getStore().db;
    const row = db.select().from(schema.compositionExecutions).where(eq(schema.compositionExecutions.compositionId, id)).get()!;
    expect((row.data as Record<string, unknown>).execution).toBe("simulated");
    const { execution: _e, executionNote: _n, ...older } = row.data as Record<string, unknown>;
    db.update(schema.compositionExecutions).set({ data: older as typeof row.data }).where(eq(schema.compositionExecutions.compositionId, id)).run();
    const replay = await app.inject({ method: "POST", url: `/api/compose/${id}/execute`, payload: {} });
    expect(replay.statusCode).toBe(202);
    expect(replay.json().execution).toBe("simulated");
  });
});
