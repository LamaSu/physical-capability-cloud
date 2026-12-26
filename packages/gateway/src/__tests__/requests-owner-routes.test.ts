/**
 * Every request route, walked with a stranger's proven wallet and with nobody signed in.
 * A request row records no creator, so every write is the gateway admin's; reads never show
 * who a node was assigned to, except to the admin.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { requestRoutes, resetRequestsStore } from "../routes/requests.js";
import { initStore, closeStore, getRepos } from "../db.js";
import { initJobOffersStore, _resetJobOffersStoreForTests } from "../services/job-offers-store.js";

const TEST_ADMIN_KEY = "TEST_requests_owner_admin_key";
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1
const TEST_ASSIGNEE = "TEST_assignee@example.invalid";

/** Sets what apiGate would set for a signed-in wallet named by the test header. */
function STAND_IN_apiGate(req: FastifyRequest): void {
  const wallet = req.headers["x-test-wallet"];
  if (typeof wallet !== "string") return;
  const r = req as unknown as Record<string, unknown>;
  r.provenWallet = wallet;
  r.provenWalletVia = "siwe-session";
  r.provenWalletCarrier = "bearer-session";
  r.userId = wallet;
  r.operatorId = wallet;
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  for (const field of ["provenWallet", "provenWalletVia", "provenWalletCarrier", "userId", "operatorId", "apiKeyId"]) {
    app.decorateRequest(field, null);
  }
  app.addHook("onRequest", async (req) => STAND_IN_apiGate(req));
  await app.register(requestRoutes);
  await app.ready();
  return app;
}

const ROBOT_REQUEST = {
  title: "TEST plush desk robot",
  description: "Build a cute animatronic plush desk robot with servo-driven head movement and arm wave.",
  budget: 2500,
};

let app: FastifyInstance;
let requestId: string;
let nodeId: string;

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  process.env.PCC_ADMIN_KEY = TEST_ADMIN_KEY;
  initStore({ seed: true });
  initJobOffersStore({});
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
  delete process.env.PCC_ADMIN_KEY;
  closeStore();
  _resetJobOffersStoreForTests();
});

beforeEach(async () => {
  resetRequestsStore();
  const create = await app.inject({ method: "POST", url: "/api/requests", headers: { "x-test-wallet": TEST_STRANGER }, payload: ROBOT_REQUEST });
  expect(create.statusCode).toBe(201);
  requestId = create.json().request.id;
  nodeId = create.json().request.capabilityDag[0].id;
});

const callers: Array<[string, Record<string, string>]> = [
  ["a stranger's wallet", { "x-test-wallet": TEST_STRANGER }],
  ["nobody signed in", {}],
];

const writes = () => [
  { method: "PUT" as const, url: `/api/requests/${requestId}`, payload: { title: "TEST changed" } },
  { method: "DELETE" as const, url: `/api/requests/${requestId}` },
  { method: "POST" as const, url: `/api/requests/${requestId}/decompose` },
  { method: "POST" as const, url: `/api/requests/${requestId}/publish` },
  { method: "POST" as const, url: `/api/requests/${requestId}/nodes/${nodeId}/assign`, payload: { operatorId: TEST_STRANGER } },
  { method: "PUT" as const, url: `/api/requests/${requestId}/nodes/${nodeId}/status`, payload: { status: "completed" } },
];

describe("request writes belong to the admin while rows record no creator", () => {
  for (const [who, headers] of callers) {
    it(`refuses every write from ${who} and leaves the row unchanged`, async () => {
      const before = getRepos().requests.findById(requestId);
      for (const w of writes()) {
        const res = await app.inject({ ...w, headers });
        expect(res.statusCode, `${w.method} ${w.url}`).toBe(403);
        expect(res.json().reason).toBe("request_creator_unrecorded");
      }
      expect(getRepos().requests.findById(requestId)).toEqual(before);
    });

    it(`gives ${who} the same answer for a request that does not exist`, async () => {
      const real = await app.inject({ method: "DELETE", url: `/api/requests/${requestId}`, headers });
      const missing = await app.inject({ method: "DELETE", url: "/api/requests/req-TEST-missing", headers });
      expect(missing.statusCode).toBe(real.statusCode);
      expect(missing.json()).toEqual(real.json());
    });
  }

  it("lets the admin write", async () => {
    const res = await app.inject({ method: "PUT", url: `/api/requests/${requestId}`, headers: { "x-admin-key": TEST_ADMIN_KEY }, payload: { title: "TEST changed" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().request.title).toBe("TEST changed");
  });
});

describe("reads never show who was assigned, except to the admin", () => {
  beforeEach(async () => {
    // A step is assigned only on a published request.
    const published = await app.inject({ method: "POST", url: `/api/requests/${requestId}/publish`, headers: { "x-admin-key": TEST_ADMIN_KEY } });
    expect(published.statusCode).toBe(200);
    const res = await app.inject({
      method: "POST",
      url: `/api/requests/${requestId}/nodes/${nodeId}/assign`,
      headers: { "x-admin-key": TEST_ADMIN_KEY },
      payload: { operatorId: TEST_ASSIGNEE },
    });
    expect(res.statusCode).toBe(200);
  });

  for (const [who, headers] of callers) {
    it(`hides the assignee from ${who} on the list, the request, the DAG and the critical path`, async () => {
      for (const url of ["/api/requests", `/api/requests/${requestId}`, `/api/requests/${requestId}/dag`, `/api/requests/${requestId}/critical-path`]) {
        const res = await app.inject({ method: "GET", url, headers });
        expect(res.statusCode, url).toBe(200);
        expect(res.body, url).not.toContain(TEST_ASSIGNEE);
      }
    });
  }

  it("shows the assignee to the admin", async () => {
    const res = await app.inject({ method: "GET", url: `/api/requests/${requestId}/dag`, headers: { "x-admin-key": TEST_ADMIN_KEY } });
    expect(res.body).toContain(TEST_ASSIGNEE);
  });
});
