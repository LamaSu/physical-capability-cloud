/**
 * Every negotiation session route, walked with a stranger's proven wallet and with nobody
 * signed in. A session belongs to its buyer (the proven wallet it was created for); anyone else
 * gets the answer of a session that does not exist, and the session stays as it was.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { negotiationRoutes } from "../routes/negotiation.js";
import { paidJobFlowRoutes } from "../routes/paid-job-flow.js";
import { initStore, closeStore, getStore } from "../db.js";
import { schema, eq } from "@pcc/store";

const KERNEL = "kernel-biolab-01";
const CAP = "liquid-handler";
const TEST_BUYER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; // local chain 31337, account 0
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1
const TEST_OPERATOR = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"; // local chain 31337, account 2
const TEST_OTHER_OPERATOR = "0x90f79bf6eb2c4f870365e785982e1f101e93b906"; // local chain 31337, account 3
const OTHER_KERNEL = "kernel-TEST-other";

/** Sets what apiGate would set for a signed-in wallet named by the test header. */
function STAND_IN_apiGate(req: FastifyRequest): void {
  const wallet = req.headers["x-test-wallet"];
  if (typeof wallet !== "string") return;
  const r = req as unknown as Record<string, unknown>;
  r.provenWallet = wallet;
  r.provenWalletVia = "siwe-session";
  r.provenWalletCarrier = "bearer-session";
  r.userId = wallet;
}

let app: FastifyInstance;
const asBuyer = { "x-test-wallet": TEST_BUYER };

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: true });
  app = Fastify({ logger: false });
  for (const field of ["provenWallet", "provenWalletVia", "provenWalletCarrier", "userId", "operatorId", "apiKeyId"]) {
    app.decorateRequest(field, null);
  }
  app.addHook("onRequest", async (req) => STAND_IN_apiGate(req));
  await app.register(negotiationRoutes);
  await app.register(paidJobFlowRoutes);
  await app.ready();
  const { db } = getStore();
  db.update(schema.shopKernels).set({ operatorAddress: TEST_OPERATOR } as any).where(eq(schema.shopKernels.id, KERNEL)).run();
  const kernel = db.select().from(schema.shopKernels).where(eq(schema.shopKernels.id, KERNEL)).get() as Record<string, unknown>;
  db.insert(schema.shopKernels).values({ ...kernel, id: OTHER_KERNEL, operatorAddress: TEST_OTHER_OPERATOR } as any).run();
});

afterAll(async () => {
  await app.close();
  closeStore();
});

async function newSession(): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/negotiate/session", headers: asBuyer, payload: { userAgentId: TEST_BUYER, kernelId: KERNEL, capabilityType: CAP } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().session.id;
}

const row = (id: string) => getStore().db.select().from(schema.negotiationSessions).where(eq(schema.negotiationSessions.id, id)).get();

const routes = (id: string) => [
  { method: "GET" as const, url: `/api/negotiate/session/${id}` },
  { method: "PATCH" as const, url: `/api/negotiate/session/${id}/select`, payload: { selections: { quantity: 2 } } },
  { method: "POST" as const, url: `/api/negotiate/session/${id}/quote` },
  { method: "POST" as const, url: `/api/negotiate/session/${id}/review` },
  { method: "DELETE" as const, url: `/api/negotiate/session/${id}` },
];

const callers: Array<[string, Record<string, string>]> = [
  ["a stranger's wallet", { "x-test-wallet": TEST_STRANGER }],
  ["nobody signed in", {}],
];

describe("a negotiation session is its buyer's", () => {
  for (const [who, headers] of callers) {
    it(`answers ${who} as for a missing session on read, select, quote, review and cancel`, async () => {
      const id = await newSession();
      expect((await app.inject({ method: "POST", url: `/api/negotiate/session/${id}/quote`, headers: asBuyer })).statusCode).toBe(200);
      const before = row(id);
      for (const r of [...routes(id)]) {
        const res = await app.inject({ ...r, headers });
        const missing = await app.inject({ ...r, url: r.url.replace(id, "TEST-missing-session"), headers });
        expect(res.statusCode, `${r.method} ${r.url}`).toBe(404);
        expect(res.json()).toEqual(missing.json());
      }
      // Commit and retry keep their own buyer rule.
      for (const url of [`/api/negotiate/session/${id}/commit`, `/api/negotiate/session/${id}/retry-settlement`]) {
        expect((await app.inject({ method: "POST", url, headers })).statusCode).toBeGreaterThanOrEqual(403);
      }
      expect(row(id)).toEqual(before);
    });
  }

  it("lets the buyer read, select, quote, review and cancel", async () => {
    const id = await newSession();
    for (const r of routes(id)) {
      const res = await app.inject({ ...r, headers: asBuyer });
      expect(res.statusCode, `${r.method} ${r.url} ${res.body}`).toBe(200);
    }
  });

  describe("the operator of the job's machine reads what the work needs", () => {
    const asOperator = { "x-test-wallet": TEST_OPERATOR };
    let n = 0;

    /** A session with selections, and the job made from it, as a commit leaves them. */
    async function sessionWithJob(): Promise<{ id: string; jobId: string }> {
      const id = await newSession();
      expect((await app.inject({ method: "PATCH", url: `/api/negotiate/session/${id}/select`, headers: asBuyer, payload: { selections: { quantity: 3 } } })).statusCode).toBe(200);
      const jobId = `job-TEST-session-read-${++n}`;
      const { db } = getStore();
      db.insert(schema.capabilities).values({
        id: `cap-${jobId}`, kernelId: KERNEL, type: CAP, name: "TEST", description: "TEST", materials: [],
        assuranceTiers: [0], pricing: { currency: "USDC", baseCost: "10", minimum: "5" }, location: { lat: 0, lng: 0 },
        queueDepth: 0, availability: { timezone: "UTC", windows: {} },
      } as any).run();
      db.insert(schema.jobs).values({ id: jobId, stepId: "step-TEST", cwmId: "cwm-TEST", capabilityId: `cap-${jobId}`, kernelId: KERNEL, status: "pending", assignedDevices: [] } as any).run();
      db.update(schema.negotiationSessions).set({ jobId, status: "committed", committedAt: new Date().toISOString(), quote: { total: "TEST_10" } } as any).where(eq(schema.negotiationSessions.id, id)).run();
      return { id, jobId };
    }

    it("answers the operator with the selections and nothing of the buyer's", async () => {
      const { id, jobId } = await sessionWithJob();
      const res = await app.inject({ method: "GET", url: `/api/negotiate/session/${id}`, headers: asOperator });
      expect(res.statusCode, res.body).toBe(200);
      const session = res.json().session;
      expect(Object.keys(session).sort()).toEqual(["capabilityType", "committedAt", "id", "jobId", "kernelId", "selections", "status"]);
      expect(session).toMatchObject({ id, jobId, kernelId: KERNEL, capabilityType: CAP, status: "committed", selections: { quantity: 3 } });
      // The buyer's answer stays whole.
      const buyer = await app.inject({ method: "GET", url: `/api/negotiate/session/${id}`, headers: asBuyer });
      expect(buyer.json().session.userAgentId).toBe(TEST_BUYER);
      expect(buyer.json().session.quote).toEqual({ total: "TEST_10" });
    });

    it("never sets a session to expired on the operator's read", async () => {
      const { id } = await sessionWithJob();
      getStore().db.update(schema.negotiationSessions).set({ status: "quoted", expiresAt: new Date(Date.now() - 60_000).toISOString() } as any).where(eq(schema.negotiationSessions.id, id)).run();
      const before = row(id);
      expect((await app.inject({ method: "GET", url: `/api/negotiate/session/${id}`, headers: asOperator })).statusCode).toBe(200);
      expect(row(id)).toEqual(before);
    });

    it("answers another machine's operator, a stranger and nobody as for a missing session; the operator writes nothing", async () => {
      const { id } = await sessionWithJob();
      const before = row(id);
      for (const headers of [{ "x-test-wallet": TEST_OTHER_OPERATOR }, { "x-test-wallet": TEST_STRANGER }, {}]) {
        const res = await app.inject({ method: "GET", url: `/api/negotiate/session/${id}`, headers });
        const missing = await app.inject({ method: "GET", url: "/api/negotiate/session/TEST-missing-session", headers });
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual(missing.json());
      }
      for (const r of routes(id).slice(1)) {
        expect((await app.inject({ ...r, headers: asOperator })).statusCode, `${r.method} ${r.url}`).toBe(404);
      }
      for (const url of [`/api/negotiate/session/${id}/commit`, `/api/negotiate/session/${id}/retry-settlement`]) {
        expect((await app.inject({ method: "POST", url, headers: asOperator })).statusCode).toBeGreaterThanOrEqual(403);
      }
      expect(row(id)).toEqual(before);
    });

    it("answers the later operator as for a missing session before the job exists", async () => {
      const id = await newSession();
      const res = await app.inject({ method: "GET", url: `/api/negotiate/session/${id}`, headers: asOperator });
      const missing = await app.inject({ method: "GET", url: "/api/negotiate/session/TEST-missing-session", headers: asOperator });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(missing.json());
    });

    it("gives a machine program's two calls of resolve_params the job's parameters", async () => {
      const { jobId } = await sessionWithJob();
      // GET /api/jobs/:id/settlement, then session.selections of the session it names, with the machine's credential.
      const settlement = await app.inject({ method: "GET", url: `/api/jobs/${encodeURIComponent(jobId)}/settlement`, headers: asOperator });
      expect(settlement.statusCode, settlement.body).toBe(200);
      const sessionId = settlement.json().session?.id;
      expect(typeof sessionId).toBe("string");
      const found = await app.inject({ method: "GET", url: `/api/negotiate/session/${encodeURIComponent(sessionId)}`, headers: asOperator });
      expect(found.statusCode, found.body).toBe(200);
      expect(found.json().session.selections).toEqual({ quantity: 3 });
    });
  });
});
