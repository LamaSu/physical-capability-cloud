/**
 * One rating for one job, also when the buyer's two ratings arrive at the same moment: the look
 * for an earlier rating and the write happen without a pause in one server process, so one call
 * gets 201 and the other 409 already_rated, which shows the buyer their own rating.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { OWNER, PROVEN, closeWalkApp, seedBoughtJob, seedKernel, seedRegistration, walkApp } from "./helpers/caller-walk.js";
import { operatorsPublicRoutes } from "../routes/operators-public.js";
import { getRepos } from "../db.js";

const K = "TEST-k-once", REG = "TEST-reg-once", JOB = "TEST-job-once";
const BUYER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"; // local chain 31337, account 2
let app: FastifyInstance;

beforeEach(async () => {
  app = await walkApp(operatorsPublicRoutes);
  seedKernel(K, OWNER);
  seedRegistration(REG, OWNER);
  seedBoughtJob(JOB, K, BUYER, "completed");
});
afterEach(async () => { await closeWalkApp(app); });

describe("one rating for one job", () => {
  it("two ratings at the same moment: one 201, one 409 already_rated naming the buyer's own rating", async () => {
    const rate = (rating: number) => app.inject({ method: "POST", url: `/api/operators/${REG}/rate`, headers: PROVEN(BUYER), payload: { rating, jobId: JOB } });
    const answers = await Promise.all([rate(5), rate(1)]);
    const codes = answers.map((a) => a.statusCode).sort();
    expect(codes).toEqual([201, 409]);
    const won = answers.find((a) => a.statusCode === 201)!.json().rating;
    const lost = answers.find((a) => a.statusCode === 409)!.json();
    expect(lost.error).toBe("already_rated");
    expect(lost.existing).toMatchObject({ id: won.id, rating: won.rating });
    expect(getRepos().ratings.aggregateForOperator(REG).count).toBe(1);
  });
});
