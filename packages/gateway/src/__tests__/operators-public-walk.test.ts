/**
 * Every route of routes/operators-public.ts, walked with a stranger's proven wallet and with
 * nobody signed in; and the rule that a rating needs a finished order of the caller's own.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  CLAIMED, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedBoughtJob, seedKernel, seedRegistration, walkApp,
} from "./helpers/caller-walk.js";
import { operatorsPublicRoutes } from "../routes/operators-public.js";
import { getRepos } from "../db.js";

const K = "TEST-k-owner";
const REG = "TEST-reg-owner";
const BUYER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
let app: FastifyInstance;

beforeEach(async () => {
  app = await walkApp(operatorsPublicRoutes);
  seedKernel(K, OWNER);
  seedRegistration(REG, OWNER);
  seedBoughtJob("TEST-job-done", K, BUYER, "completed");
  seedBoughtJob("TEST-job-running", K, BUYER, "executing");
});
afterEach(async () => { await closeWalkApp(app); });

const rate = (headers: Record<string, string>, jobId: string, rating = 1) =>
  app.inject({ method: "POST", url: `/api/operators/${REG}/rate`, headers, payload: { rating, jobId } });
const ratingCount = () => getRepos().ratings.aggregateForOperator(REG).count;

describe("ratings need a finished order of the caller with that operator", () => {
  it("a stranger's proven wallet cannot rate a job it did not buy, nor an invented one", async () => {
    const foreign = await rate(PROVEN(STRANGER), "TEST-job-done");
    const invented = await rate(PROVEN(STRANGER), "TEST-job-invented");
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual(invented.json());
    expect(ratingCount()).toBe(0);
  });

  it("nobody signed in gets 401, and a key that only names the buyer gets 403", async () => {
    expect((await rate(NOBODY, "TEST-job-done")).statusCode).toBe(401);
    expect((await rate(CLAIMED(BUYER), "TEST-job-done")).statusCode).toBe(403);
    expect(ratingCount()).toBe(0);
  });

  it("the operator cannot rate its own machine's job", async () => {
    expect((await rate(PROVEN(OWNER), "TEST-job-done")).statusCode).toBe(404);
  });

  it("the buyer rates a completed job once; an unfinished job waits", async () => {
    expect((await rate(PROVEN(BUYER), "TEST-job-running")).statusCode).toBe(409);
    const first = await rate(PROVEN(BUYER), "TEST-job-done", 5);
    expect(first.statusCode).toBe(201);
    expect(first.json().rating.buyerId).toBe(`wallet:${BUYER}`);
    const second = await rate(PROVEN(BUYER), "TEST-job-done", 1);
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("already_rated");
    expect(getRepos().ratings.aggregateForOperator(REG)).toMatchObject({ count: 1, avg: 5 });
  });

  it("a job on another operator's machine is not rated under this operator", async () => {
    seedKernel("TEST-k-other", STRANGER);
    seedBoughtJob("TEST-job-elsewhere", "TEST-k-other", BUYER, "completed");
    expect((await rate(PROVEN(BUYER), "TEST-job-elsewhere")).statusCode).toBe(404);
  });

  it("the public reads answer a stranger and nobody alike", async () => {
    for (const url of [`/api/operators/${REG}/ratings`, "/api/operators/by-compliance/ISO-9001", `/api/operators/${REG}/discoverability`]) {
      const stranger = await app.inject({ method: "GET", url, headers: PROVEN(STRANGER) });
      const nobody = await app.inject({ method: "GET", url, headers: NOBODY });
      expect(stranger.statusCode, url).toBeLessThan(500);
      expect(nobody.statusCode, url).toBeLessThan(500);
    }
  });
});
