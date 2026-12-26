/**
 * A step of a request is taken only when the request is published and the step is open, and the
 * write fails when the request changed since it was read. A quantity and a deadline that can't be
 * are refused, and the request list is read in pages. Walked with a stranger's wallet and with
 * nobody signed in.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { requestRoutes, resetRequestsStore, REQUEST_PAGE_MAX } from "../routes/requests.js";
import { initStore, closeStore, getRepos, getStore } from "../db.js";
import { schema, eq } from "@pcc/store";
import { matchListings } from "../services/request-matcher.js";
import { initJobOffersStore, _resetJobOffersStoreForTests } from "../services/job-offers-store.js";

const TEST_ADMIN_KEY = "TEST_requests_steps_admin_key";
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1
const ADMIN = { "x-admin-key": TEST_ADMIN_KEY };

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

const ROBOT_REQUEST = {
  title: "TEST plush desk robot",
  description: "Build a cute animatronic plush desk robot with servo-driven head movement and arm wave.",
  budget: 2500,
};

const callers: Array<[string, Record<string, string>]> = [
  ["a stranger's wallet", { "x-test-wallet": TEST_STRANGER }],
  ["nobody signed in", {}],
];

let app: FastifyInstance;
let requestId: string;
let nodeId: string;

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  process.env.PCC_ADMIN_KEY = TEST_ADMIN_KEY;
  initStore({ seed: true });
  initJobOffersStore({});
  app = Fastify({ logger: false });
  for (const field of ["provenWallet", "provenWalletVia", "provenWalletCarrier", "userId", "operatorId", "apiKeyId"]) {
    app.decorateRequest(field, null);
  }
  app.addHook("onRequest", async (req) => STAND_IN_apiGate(req));
  await app.register(requestRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  delete process.env.PCC_ADMIN_KEY;
  closeStore();
  _resetJobOffersStoreForTests();
});

beforeEach(async () => {
  resetRequestsStore();
  const create = await app.inject({ method: "POST", url: "/api/requests", payload: ROBOT_REQUEST });
  expect(create.statusCode).toBe(201);
  requestId = create.json().request.id;
  nodeId = create.json().request.capabilityDag[0].id;
});

const assign = (headers: Record<string, string>, node = nodeId) =>
  app.inject({ method: "POST", url: `/api/requests/${requestId}/nodes/${node}/assign`, headers, payload: { operatorId: "TEST-operator" } });
const publish = () => app.inject({ method: "POST", url: `/api/requests/${requestId}/publish`, headers: ADMIN });

describe("a step of a request", () => {
  it("is not taken while the request is not published, and the DAG stays as it was", async () => {
    const before = getRepos().requests.findById(requestId);
    expect(before!.status).toBe("decomposed");
    const res = await assign(ADMIN);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "request_not_published", requestId });
    expect(getRepos().requests.findById(requestId)).toEqual(before);
  });

  it("is not taken from a cancelled request", async () => {
    expect((await publish()).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/api/requests/${requestId}`, headers: ADMIN })).statusCode).toBe(200);
    const before = getRepos().requests.findById(requestId);
    expect((await assign(ADMIN)).statusCode).toBe(409);
    expect(getRepos().requests.findById(requestId)).toEqual(before);
  });

  it("is taken once on a published request, and not again while held", async () => {
    expect((await publish()).statusCode).toBe(200);
    const first = await assign(ADMIN);
    expect(first.statusCode, first.body).toBe(200);
    const before = getRepos().requests.findById(requestId);
    const again = await assign(ADMIN);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: "node_not_open", currentStatus: "assigned" });
    expect(getRepos().requests.findById(requestId)).toEqual(before);
  });

  it("is not written when the request changed after it was read", async () => {
    expect((await publish()).statusCode).toBe(200);
    const current = getRepos().requests.findById(requestId)!;
    const STAND_IN_staleRead = vi.spyOn(getRepos().requests, "findById").mockImplementationOnce(() => ({ ...structuredClone(current), updatedAt: "2000-01-01T00:00:00.000Z" }));
    const res = await assign(ADMIN);
    STAND_IN_staleRead.mockRestore();
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("request_changed");
    expect(getRepos().requests.findById(requestId)).toEqual(current);
  });

  it("is not undone by a decomposition that read the request before the step was taken", async () => {
    expect((await publish()).statusCode).toBe(200);
    const read = structuredClone(getRepos().requests.findById(requestId)!);
    expect((await assign(ADMIN)).statusCode).toBe(200);
    const held = getRepos().requests.findById(requestId);
    const STAND_IN_staleRead = vi.spyOn(getRepos().requests, "findById").mockImplementationOnce(() => read);
    const res = await app.inject({ method: "POST", url: `/api/requests/${requestId}/decompose`, headers: ADMIN });
    STAND_IN_staleRead.mockRestore();
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: "request_changed", requestId });
    expect(getRepos().requests.findById(requestId)).toEqual(held);
  });

  for (const [who, headers] of callers) {
    it(`is not taken by ${who}, published or not`, async () => {
      expect((await assign(headers)).statusCode).toBe(403);
      expect((await publish()).statusCode).toBe(200);
      const before = getRepos().requests.findById(requestId);
      expect((await assign(headers)).statusCode).toBe(403);
      expect((await app.inject({ method: "PUT", url: `/api/requests/${requestId}/nodes/${nodeId}/status`, headers, payload: { status: "completed" } })).statusCode).toBe(403);
      expect(getRepos().requests.findById(requestId)).toEqual(before);
    });
  }
});

describe("every other request route", () => {
  for (const [who, headers] of callers) {
    it(`gives ${who} no write and no requester's address on the reads`, async () => {
      const TEST_EMAIL = "TEST_requester@example.invalid";
      const made = await app.inject({ method: "POST", url: "/api/requests", headers: ADMIN, payload: { ...ROBOT_REQUEST, requesterEmail: TEST_EMAIL } });
      expect(made.statusCode, made.body).toBe(201);
      const id = made.json().request.id as string;
      const before = getRepos().requests.findById(id);
      expect(before!.requesterEmail).toBe(TEST_EMAIL);
      for (const [method, url, payload] of [
        ["POST", `/api/requests/${id}/publish`, {}],
        ["POST", `/api/requests/${id}/decompose`, {}],
        ["PUT", `/api/requests/${id}`, { title: "TEST changed" }],
        ["DELETE", `/api/requests/${id}`, undefined],
      ] as const) {
        const res = await app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
      }
      expect(getRepos().requests.findById(id)).toEqual(before);
      for (const url of [`/api/requests/${id}`, `/api/requests/${id}/dag`, `/api/requests/${id}/critical-path`, `/api/requests/${id}/commitment`, "/api/requests"]) {
        const res = await app.inject({ method: "GET", url, headers });
        expect(res.statusCode, url).toBeLessThan(500);
        expect(res.body, url).not.toContain(TEST_EMAIL);
      }
      const match = await app.inject({ method: "POST", url: "/api/requests/match", headers, payload: { capabilityType: "TEST.none" } });
      expect(match.statusCode).toBeLessThan(500);
    });
  }
});

describe("a quantity and a deadline that can't be", () => {
  for (const [who, headers] of callers) {
    it(`are refused for ${who}, and no request is stored`, async () => {
      const count = () => getRepos().requests.findAll().length;
      const before = count();
      const bad = [
        { body: '{"title":"TEST","description":"TEST","capabilityType":"TEST.cap","quantity":1e400}', error: "invalid_quantity" },
        { body: '{"title":"TEST","description":"TEST","capabilityType":"TEST.cap","quantity":0}', error: "invalid_quantity" },
        { body: '{"title":"TEST","description":"TEST","deadline":"9999-12-31T00:00:00Z"}', error: "invalid_deadline" },
        { body: '{"title":"TEST","description":"TEST","deadline":"TEST-not-a-date"}', error: "invalid_deadline" },
        { body: '{"title":"TEST","description":"TEST","budget":1e400}', error: "bad_request" },
      ];
      for (const b of bad) {
        const res = await app.inject({ method: "POST", url: "/api/requests", headers: { ...headers, "content-type": "application/json" }, payload: b.body });
        expect(res.statusCode, b.body).toBe(400);
        expect(res.json().error, b.body).toBe(b.error);
      }
      expect(count()).toBe(before);
    });
  }

  it("refuses a far deadline in a change too", async () => {
    const res = await app.inject({ method: "PUT", url: `/api/requests/${requestId}`, headers: ADMIN, payload: { deadline: "9999-12-31T00:00:00Z" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_deadline");
  });
});

describe("the request list", () => {
  for (const [who, headers] of callers) {
    it(`is read in pages by ${who}`, async () => {
      for (let i = 0; i < 3; i++) {
        expect((await app.inject({ method: "POST", url: "/api/requests", payload: { ...ROBOT_REQUEST, title: `TEST page ${i}` } })).statusCode).toBe(201);
      }
      const total = getRepos().requests.findAll().length;
      const first = await app.inject({ method: "GET", url: "/api/requests?limit=2", headers });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toMatchObject({ count: 2, limit: 2, offset: 0, nextOffset: 2 });
      const seen: string[] = [];
      let offset: number | null = 0;
      for (let pages = 0; offset !== null; pages++) {
        expect(pages, "pages read").toBeLessThanOrEqual(total);
        const page: { json(): { requests: Array<{ id: string }>; nextOffset: number | null } } = await app.inject({ method: "GET", url: `/api/requests?limit=2&offset=${offset}`, headers });
        seen.push(...page.json().requests.map((r: { id: string }) => r.id));
        offset = page.json().nextOffset;
      }
      expect(new Set(seen).size).toBe(total);
      expect((await app.inject({ method: "GET", url: `/api/requests?limit=${REQUEST_PAGE_MAX + 1}`, headers })).statusCode).toBe(400);
    });
  }
});

describe("the request list, requests made in the same moment", () => {
  it("come in one order across pages, newest first and then by id", async () => {
    for (let i = 0; i < 6; i++) {
      expect((await app.inject({ method: "POST", url: "/api/requests", payload: { ...ROBOT_REQUEST, title: `TEST same moment ${i}` } })).statusCode).toBe(201);
    }
    const t = schema.capabilityRequests;
    const same = "2099-01-01T00:00:00.000Z";
    for (const r of getRepos().requests.findAll().filter((r) => String(r.title).startsWith("TEST same moment"))) {
      getStore().db.update(t).set({ createdAt: same } as never).where(eq(t.id, r.id as string)).run();
    }
    const ids: string[] = [];
    for (let offset = 0; offset < 6; offset++) {
      const page = await app.inject({ method: "GET", url: `/api/requests?limit=1&offset=${offset}`, headers: ADMIN });
      ids.push(page.json().requests[0].id);
    }
    expect(ids).toEqual([...ids].sort().reverse());
    expect(new Set(ids).size).toBe(6);
  });
});

describe("the order of the candidates", () => {
  it("does not follow the listing ids their operators chose when queue and price are equal", () => {
    const at = new Date().toISOString();
    const ids = Array.from({ length: 16 }, (_, i) => `TEST-tie-${String(i).padStart(2, "0")}`);
    getStore().db.insert(schema.shopKernels).values({
      id: "TEST-tie-kernel", name: "TEST kernel", operatorAddress: "0x90f79bf6eb2c4f870365e785982e1f101e93b906",
      location: { lat: 0, lng: 0 }, physicalAddress: "TEST", maxAssuranceTier: 1, publicKey: "TEST-key", reputation: 0,
      totalJobsCompleted: 0, status: "online", registeredAt: at, lastHeartbeat: at, version: "1.0.0",
    } as never).run();
    getStore().db.insert(schema.capabilities).values(ids.map((id) => ({
      id, kernelId: "TEST-tie-kernel", type: "TEST.tie", name: "TEST", description: "", materials: [], assuranceTiers: [0, 1],
      availability: {}, location: { lat: 0, lng: 0 }, queueDepth: 0, pricing: { currency: "USDC", baseCost: "5", minimum: "5" },
    })) as never).run();
    const first = matchListings("TEST.tie").matches.map((m) => m.capabilityId);
    expect([...first].sort()).toEqual(ids);
    expect(first).not.toEqual(ids);
    expect(matchListings("TEST.tie").matches.map((m) => m.capabilityId)).toEqual(first);
  });
});
