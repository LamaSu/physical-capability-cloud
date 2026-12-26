/**
 * Every way into an order the server pays for itself refuses a caller who is not the administrator
 * by name, before anything of the order is written: the negotiation commit, its retry, and the A2A
 * commit. The administrator who reaches a server-spend limit is told the limit, not that only the
 * administrator may open it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

vi.mock("@pcc/kernel/evidence-storage-factory", () => ({
  createEvidenceStorage: vi.fn().mockResolvedValue({
    init: vi.fn().mockResolvedValue(undefined), isReady: vi.fn().mockReturnValue(true),
    archiveBundle: vi.fn(), retrieveBundle: vi.fn(), stop: vi.fn().mockResolvedValue(undefined),
  }),
}));

import { negotiationRoutes } from "../routes/negotiation.js";
import { createJobFromSession, ServerPaidOrderRefused, SERVER_PAID_ORDER_ADMIN_ONLY } from "../routes/paid-job-flow.js";
import { commitPccSession } from "../routes/a2a-tasks.js";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { schema, eq } from "@pcc/store";
import { actAsJobParty } from "./helpers/job-read-party.js";
import { __resetServerSpendForTests } from "../services/server-spend.js";
import { adminOpener } from "./helpers/admin-opener.js";

const ADMIN = { "x-admin-key": "TEST_commit_paths_admin_key" };
const BUYER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const KERNEL = "kernel-biolab-01";
const CAP = "liquid-handler";
const apps: FastifyInstance[] = [];

function limits(perCaller = "1000", all = "1000") {
  vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", perCaller);
  vi.stubEnv("PCC_SERVER_SPEND_ALL", all);
  vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
}

async function build(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  apps.push(app);
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  actAsJobParty(app, BUYER);
  await app.register(negotiationRoutes);
  await app.ready();
  return app;
}

/** A session of BUYER on KERNEL, up to its review, in mock settlement (nothing spends yet). */
async function reviewedSession(app: FastifyInstance): Promise<string> {
  const created = await app.inject({ method: "POST", url: "/api/negotiate/session", payload: { userAgentId: BUYER, kernelId: KERNEL, capabilityType: CAP } });
  expect(created.statusCode).toBe(200);
  const id = created.json().session.id as string;
  expect((await app.inject({ method: "POST", url: `/api/negotiate/session/${id}/quote` })).statusCode).toBe(200);
  expect((await app.inject({ method: "POST", url: `/api/negotiate/session/${id}/review` })).statusCode).toBe(200);
  return id;
}

function sessionRow(id: string) {
  return getStore().db.select().from(schema.negotiationSessions).where(eq(schema.negotiationSessions.id, id)).get()!;
}
const counts = () => ({
  jobs: getStore().db.select().from(schema.jobs).all().length,
  escrows: getRepos().escrows.findAll().length,
});

beforeEach(() => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_ADMIN_KEY", ADMIN["x-admin-key"]);
  vi.stubEnv("MOCK_SETTLEMENT", "true");
  initStore({ seed: true });
  __resetServerSpendForTests();
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  closeStore();
  vi.unstubAllEnvs();
});

describe("the negotiation commit of an order the server would pay for", () => {
  it("refuses the buyer who is not the administrator by name, and leaves the session as it was", async () => {
    limits();
    const app = await build();
    const id = await reviewedSession(app);
    vi.stubEnv("MOCK_SETTLEMENT", "false");
    const before = { ...counts(), status: sessionRow(id).status, transitions: (sessionRow(id).transitions as unknown[]).length };
    const res = await app.inject({ method: "POST", url: `/api/negotiate/session/${id}/commit` });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: SERVER_PAID_ORDER_ADMIN_ONLY, kernelId: KERNEL });
    const row = sessionRow(id);
    expect({ ...counts(), status: row.status, transitions: (row.transitions as unknown[]).length }).toEqual(before);
    expect(row.jobId).toBeNull();
  });

  it("refuses the buyer's retry of a failed settlement by name, and leaves it failed", async () => {
    limits();
    const app = await build();
    const id = await reviewedSession(app);
    vi.stubEnv("MOCK_SETTLEMENT", "false");
    vi.stubEnv("PCC_GATEWAY_PRIVATE_KEY", "");
    // The administrator's commit fails before any chain write: no signing key.
    const failed = await app.inject({ method: "POST", url: `/api/negotiate/session/${id}/commit`, headers: ADMIN });
    expect(failed.statusCode).toBe(502);
    const before = { ...counts(), status: sessionRow(id).status, transitions: (sessionRow(id).transitions as unknown[]).length };
    expect(before.status).toBe("settlement_failed");
    const res = await app.inject({ method: "POST", url: `/api/negotiate/session/${id}/retry-settlement` });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: SERVER_PAID_ORDER_ADMIN_ONLY, kernelId: KERNEL });
    const row = sessionRow(id);
    expect({ ...counts(), status: row.status, transitions: (row.transitions as unknown[]).length }).toEqual(before);
  });

  it("the administrator at the limit gets the limit's own answer, and the session is not committed", async () => {
    limits("1", "1000");
    const app = await build();
    const first = await reviewedSession(app);
    const second = await reviewedSession(app);
    vi.stubEnv("MOCK_SETTLEMENT", "false");
    vi.stubEnv("PCC_GATEWAY_PRIVATE_KEY", "");
    await app.inject({ method: "POST", url: `/api/negotiate/session/${first}/commit`, headers: ADMIN });
    const res = await app.inject({ method: "POST", url: `/api/negotiate/session/${second}/commit`, headers: ADMIN });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ error: "server_spend_caller_limit", spend: "server_paid_order" });
    expect(sessionRow(second).status).toBe("reviewing");
  });
});

describe("the A2A commit of an order the server would pay for", () => {
  it("refuses a caller who is not the administrator by name, before the session is committed", async () => {
    limits();
    const app = await build();
    const created = await app.inject({ method: "POST", url: "/api/negotiate/session", payload: { userAgentId: BUYER, kernelId: KERNEL, capabilityType: CAP } });
    const id = created.json().session.id as string;
    expect((await app.inject({ method: "POST", url: `/api/negotiate/session/${id}/quote` })).statusCode).toBe(200);
    vi.stubEnv("MOCK_SETTLEMENT", "false");
    const before = counts();
    const err = await commitPccSession(id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerPaidOrderRefused);
    expect((err as Error).message).toContain("does not take the buyer's own funding yet");
    expect(sessionRow(id).status).toBe("quoted");
    expect(counts()).toEqual(before);
  });
});

describe("createJobFromSession for the administrator at the limit", () => {
  it("names the limit, not the administrator rule", async () => {
    limits("1", "1000");
    vi.stubEnv("MOCK_SETTLEMENT", "false");
    const app = Fastify({ logger: false });
    apps.push(app);
    app.get("/TEST_open", async (req) => {
      const session = { id: "sess-TEST", kernelId: KERNEL, userAgentId: BUYER, capabilityType: CAP, quote: { totalPrice: "1.00" }, contractTerms: {}, jobId: null, cwmId: null } as never;
      vi.stubEnv("PCC_GATEWAY_PRIVATE_KEY", "");
      const results: unknown[] = [];
      for (let i = 0; i < 2; i++) {
        results.push(await createJobFromSession(session, req).then(() => "created", (e: Error) => e instanceof ServerPaidOrderRefused ? { refused: e.refusal, message: e.message } : e.message));
      }
      return results;
    });
    await app.ready();
    const [first, second] = (await app.inject({ method: "GET", url: "/TEST_open", headers: ADMIN })).json();
    expect(first).toMatch(/PCC_GATEWAY_PRIVATE_KEY required/);
    expect(second).toMatchObject({ refused: "server_spend_caller_limit" });
    expect(second.message).not.toMatch(/only by the administrator/);
  });
});

describe("an order the server would pay for, with amounts the chain would not take", () => {
  it("is refused by name before anything is built or sent", async () => {
    const opener = adminOpener();
    vi.stubEnv("MOCK_SETTLEMENT", "false");
    vi.stubEnv("PCC_GATEWAY_PRIVATE_KEY", "");
    for (const ms of [{ amount: "1.00", bondAmount: "TEST_bond" }, { amount: "1.0000001", bondAmount: "0" }, { amount: "-1", bondAmount: "0" }]) {
      const session = {
        id: "sess-TEST-amount", kernelId: KERNEL, userAgentId: BUYER, capabilityType: CAP, quote: { totalPrice: "1.00" },
        contractTerms: { milestones: [{ stepId: "step-TEST", challengeWindowSeconds: 0, ...ms }] }, jobId: null, cwmId: null,
      } as never;
      const before = counts();
      const err = await createJobFromSession(session, opener).catch((e: unknown) => e);
      expect({ ms, refusal: err instanceof ServerPaidOrderRefused ? err.refusal : String(err) }).toEqual({ ms, refusal: "invalid_amount" });
      expect(counts()).toEqual(before);
    }
  });
});
