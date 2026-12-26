/**
 * Every negotiation session route, walked with a stranger's proven wallet and with nobody
 * signed in. A session belongs to its buyer (the proven wallet it was created for); anyone else
 * gets the answer of a session that does not exist, and the session stays as it was.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { negotiationRoutes } from "../routes/negotiation.js";
import { initStore, closeStore, getStore } from "../db.js";
import { schema, eq } from "@pcc/store";

const KERNEL = "kernel-biolab-01";
const CAP = "liquid-handler";
const TEST_BUYER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; // local chain 31337, account 0
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1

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
  await app.ready();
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
});
