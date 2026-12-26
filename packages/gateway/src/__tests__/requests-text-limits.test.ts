/**
 * A request's title and description have a length limit before the planner model sees them:
 * on create, on update, and on decompose of a stored row.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { requestRoutes, _setLLMClientForTests } from "../routes/requests.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { initJobOffersStore, _resetJobOffersStoreForTests } from "../services/job-offers-store.js";
import { setFeatureSwitch } from "../services/feature-switches.js";
import { REQUEST_DESCRIPTION_MAX_CHARS, REQUEST_TITLE_MAX_CHARS } from "../services/request-text-limits.js";

const body = {
  title: "TEST purity analysis",
  description: "TEST HPLC analysis and characterization of compound X, purity assay and quantification.",
  budget: 500,
  deadline: "2027-01-01T00:00:00.000Z",
};
let app: FastifyInstance;
let STAND_IN_PLAN_STEPS: ReturnType<typeof vi.fn<any[], any>>;

beforeAll(() => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  initStore({ seed: false });
  initJobOffersStore({});
});

afterAll(() => {
  closeStore();
  _resetJobOffersStoreForTests();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  setFeatureSwitch("request_planner", true, "TEST_admin");
  // Changing or decomposing a stored request is the admin's.
  vi.stubEnv("PCC_ADMIN_KEY", "TEST_requests_admin_key");
  vi.stubEnv("PCC_AGENTIC_DECOMPOSE_ENABLED", "1");
  STAND_IN_PLAN_STEPS = vi.fn(async () => [{ title: "TEST step", description: "TEST model step", searchQuery: "hplc", kind: "make" as const }]);
  _setLLMClientForTests({ planSteps: STAND_IN_PLAN_STEPS });
  app = Fastify({ logger: false });
  await app.register(requestRoutes);
  await app.ready();
});

afterEach(async () => {
  _setLLMClientForTests(undefined);
  await app.close();
});

describe("request text limits", () => {
  it("sends a text within the limits to the planner", async () => {
    const res = await app.inject({ method: "POST", url: "/api/requests", payload: body });
    expect(res.statusCode).toBe(201);
    expect(STAND_IN_PLAN_STEPS).toHaveBeenCalledTimes(1);
  });

  it("refuses a 100 KB description on create before the planner sees it", async () => {
    const res = await app.inject({ method: "POST", url: "/api/requests", payload: { ...body, description: "x".repeat(100_000) } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "request_text_too_long", field: "description", max: REQUEST_DESCRIPTION_MAX_CHARS });
    expect(STAND_IN_PLAN_STEPS).not.toHaveBeenCalled();
  });

  it("refuses an over-long title and a title that is not text", async () => {
    const long = await app.inject({ method: "POST", url: "/api/requests", payload: { ...body, title: "t".repeat(REQUEST_TITLE_MAX_CHARS + 1) } });
    expect(long.statusCode).toBe(400);
    expect(long.json()).toEqual({ error: "request_text_too_long", field: "title", max: REQUEST_TITLE_MAX_CHARS });
    const notText = await app.inject({ method: "POST", url: "/api/requests", payload: { ...body, title: ["TEST"] } });
    expect(notText.statusCode).toBe(400);
    expect(notText.json()).toEqual({ error: "request_text_invalid", field: "title" });
    expect(STAND_IN_PLAN_STEPS).not.toHaveBeenCalled();
  });

  it("accepts texts exactly at the limits", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/requests",
      payload: { ...body, title: "t".repeat(REQUEST_TITLE_MAX_CHARS), description: "d".repeat(REQUEST_DESCRIPTION_MAX_CHARS) },
    });
    expect(res.statusCode).toBe(201);
  });

  it("refuses an over-long description on update and keeps the stored text", async () => {
    const created = (await app.inject({ method: "POST", url: "/api/requests", payload: body })).json().request;
    const res = await app.inject({ method: "PUT", url: `/api/requests/${created.id}`, headers: { "x-admin-key": "TEST_requests_admin_key" }, payload: { description: "x".repeat(100_000) } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "request_text_too_long", field: "description", max: REQUEST_DESCRIPTION_MAX_CHARS, requestId: created.id });
    expect(getRepos().requests.findById(created.id)?.description).toBe(body.description);
  });

  it("refuses to decompose a stored row whose text is over the limit", async () => {
    const created = (await app.inject({ method: "POST", url: "/api/requests", payload: body })).json().request;
    getRepos().requests.update(created.id, { description: "x".repeat(100_000) });
    STAND_IN_PLAN_STEPS.mockClear();
    const res = await app.inject({ method: "POST", url: `/api/requests/${created.id}/decompose`, headers: { "x-admin-key": "TEST_requests_admin_key" } });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ error: "request_text_too_long", field: "description", max: REQUEST_DESCRIPTION_MAX_CHARS, requestId: created.id });
    expect(STAND_IN_PLAN_STEPS).not.toHaveBeenCalled();
  });
});

describe("budget, urgency and currency: one check for a creation and a change", () => {
  const admin = { "x-admin-key": "TEST_requests_admin_key" };
  const budget = { error: "bad_request", message: "budget must be a positive number" };
  const urgency = { error: "bad_request", field: "urgency", message: "urgency must be one of standard, rush, emergency" };
  const currency = { error: "bad_request", field: "currency", message: "currency must be a short code such as USDC: a capital letter, then 2 to 11 capital letters or digits" };
  /** The fields a body names, and the refusal both routes give (null: stored). The callers of this repository send the accepted forms. */
  const table: Array<[Record<string, unknown>, Record<string, unknown> | null]> = [
    [{ budget: 1500 }, null],
    [{ budget: 0.5 }, null],
    [{ urgency: "standard" }, null],
    [{ urgency: "rush" }, null],
    [{ urgency: "emergency" }, null],
    [{ currency: "USDC" }, null],
    [{ currency: "USD" }, null],
    [{ currency: "ETH" }, null],
    [{ budget: 0 }, budget],
    [{ budget: -5 }, budget],
    [{ budget: "500" }, budget],
    [{ budget: null }, budget],
    [{ urgency: "whenever" }, urgency],
    [{ urgency: "RUSH" }, urgency],
    [{ urgency: 3 }, urgency],
    [{ currency: "usdc" }, currency],
    [{ currency: "US" }, currency],
    [{ currency: "X".repeat(13) }, currency],
    [{ currency: "<b>USDC</b>" }, currency],
    [{ currency: 840 }, currency],
  ];

  it("the same table on POST /api/requests and PUT /api/requests/:id", async () => {
    const created = (await app.inject({ method: "POST", url: "/api/requests", payload: body })).json().request;
    for (const [fields, refusal] of table) {
      const what = JSON.stringify(fields);
      const post = await app.inject({ method: "POST", url: "/api/requests", payload: { ...body, ...fields } });
      const before = JSON.stringify(getRepos().requests.findById(created.id));
      const put = await app.inject({ method: "PUT", url: `/api/requests/${created.id}`, headers: admin, payload: fields });
      if (refusal === null) {
        expect(post.statusCode, what).toBe(201);
        expect(put.statusCode, what).toBe(200);
        const [key, value] = Object.entries(fields)[0]!;
        expect(put.json().request[key], what).toBe(value);
      } else {
        expect(post.statusCode, what).toBe(400);
        expect(post.json(), what).toEqual(refusal);
        expect(put.statusCode, what).toBe(400);
        expect(put.json(), what).toEqual({ ...refusal, requestId: created.id });
        expect(JSON.stringify(getRepos().requests.findById(created.id)), what).toBe(before);
      }
    }
  });

  it("a row stored before is served as it is, and a change of another field still works", async () => {
    const created = (await app.inject({ method: "POST", url: "/api/requests", payload: body })).json().request;
    getRepos().requests.update(created.id, { urgency: "TEST_old_word", currency: "usdc" });
    const read = await app.inject({ method: "GET", url: `/api/requests/${created.id}` });
    expect(read.json().request.urgency).toBe("TEST_old_word");
    expect(read.json().request.currency).toBe("usdc");
    const put = await app.inject({ method: "PUT", url: `/api/requests/${created.id}`, headers: admin, payload: { title: "TEST new title" } });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json().request.currency).toBe("usdc");
  });
});
