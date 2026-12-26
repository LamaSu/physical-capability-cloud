/**
 * The NEAR bridge's stores (intent owners, quotes, mock intents) and the shared skill registry hold
 * an own share for each caller (OWNER_SHARE_OF): an entry counts for the identity the caller proved,
 * or for the caller's network when nothing is proven. Past its share a caller is refused with a
 * named 429, another caller still gets a place, and the first caller gets one again once its
 * entries have run out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { OwnerShareFullError } from "../services/bounded-store.js";
import { unbrowseRoutes, __resetSharedSkills } from "../routes/unbrowse.js";
import { nearRoutes, __resetNearIntentOwners } from "../routes/near.js";
import { resetNearMockState, submitOneClickIntent } from "../contracts/near-client.js";

process.env.NEAR_MOCK = "true";

const SHARE = 2_500; // a quarter of each store's 10,000 entries
const DAY_MS = 24 * 60 * 60 * 1000;
let app: FastifyInstance;
let caller: string | null = "TEST_key_a";

beforeEach(async () => {
  caller = "TEST_key_a";
  app = Fastify({ logger: false });
  app.decorateRequest("apiKeyId", null);
  app.addHook("onRequest", async (req) => { (req as unknown as { apiKeyId: string | null }).apiKeyId = caller; });
  await app.register(unbrowseRoutes);
  await app.register(nearRoutes);
  await app.ready();
  __resetSharedSkills();
  __resetNearIntentOwners();
  resetNearMockState();
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

type Res = { statusCode: number; json(): Record<string, unknown> };
async function untilRefused(send: (i: number) => Promise<Res>, ok: number): Promise<{ refused: Res | null; placed: number }> {
  let placed = 0;
  for (let i = 0; i <= SHARE; i++) {
    const res = await send(i);
    if (res.statusCode !== ok) return { refused: res, placed };
    placed++;
  }
  return { refused: null, placed };
}

describe("NEAR quotes", () => {
  const quote = (remoteAddress = "127.0.0.1") => app.inject({
    method: "POST", url: "/api/near/quote", remoteAddress,
    payload: { fromChain: "near", fromAsset: "USDC", toChain: "base", toAsset: "USDC", amount: "1000" },
  });

  it("one caller at its share gets 429 near_share_full, another still quotes, and the first quotes again once its quotes have run out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { refused, placed } = await untilRefused(() => quote(), 200);
    expect(placed).toBe(SHARE);
    expect(refused?.statusCode).toBe(429);
    expect(refused?.json()).toMatchObject({ error: "near_share_full" });
    expect(String(refused?.json().message)).toContain("for one caller");
    expect(String(refused?.json().message)).not.toContain("TEST_key_a");
    caller = "TEST_key_b";
    expect((await quote()).statusCode).toBe(200);
    caller = "TEST_key_a";
    vi.setSystemTime(Date.now() + 6 * 60 * 1000); // a mock quote lives five minutes
    expect((await quote()).statusCode).toBe(200);
  }, 60_000);

  it("an unsigned caller counts for its network: one network at its share is refused, another network still quotes", async () => {
    caller = null;
    const { refused, placed } = await untilRefused(() => quote("127.0.0.2"), 200);
    expect(placed).toBe(SHARE);
    expect(refused?.json()).toMatchObject({ error: "near_share_full" });
    expect((await quote("127.0.0.3")).statusCode).toBe(200);
  }, 60_000);
});

describe("NEAR intents", () => {
  const intent = () => app.inject({ method: "POST", url: "/api/near/intent", payload: { quoteId: "TEST_quote", workflowId: "TEST_wf" } });

  it("one caller at its share of the intent owners gets 429 near_share_full before anything is submitted; another still submits; the first again a day later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { refused, placed } = await untilRefused(() => intent(), 200);
    expect(placed).toBe(SHARE);
    expect(refused?.statusCode).toBe(429);
    expect(refused?.json()).toMatchObject({ error: "near_share_full" });
    caller = "TEST_key_b";
    expect((await intent()).statusCode).toBe(200);
    caller = "TEST_key_a";
    vi.setSystemTime(Date.now() + DAY_MS + 60_000);
    expect((await intent()).statusCode).toBe(200);
  }, 60_000);

  it("the mock intent store holds an own share for each owner the route names", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const req = { quoteId: "TEST_quote_direct", workflowId: "TEST_wf" };
    for (let i = 0; i < SHARE; i++) await submitOneClickIntent(req, "TEST_owner_a");
    await expect(submitOneClickIntent(req, "TEST_owner_a")).rejects.toBeInstanceOf(OwnerShareFullError);
    await expect(submitOneClickIntent(req, "TEST_owner_b")).resolves.toMatchObject({ status: "submitted" });
    vi.setSystemTime(Date.now() + DAY_MS + 60_000);
    await expect(submitOneClickIntent(req, "TEST_owner_a")).resolves.toMatchObject({ status: "submitted" });
  }, 60_000);
});

describe("shared skills", () => {
  const share = (i: number, remoteAddress = "127.0.0.1") => app.inject({
    method: "POST", url: "/api/unbrowse/skills/share", remoteAddress,
    payload: { skillId: `TEST_${caller ?? remoteAddress}_${i}`, domain: "TEST.example", intent: "TEST intent" },
  });

  it("one sharer at its share gets 429 shared_skills_share_full, another still shares, and the first again once its skills have run out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { refused, placed } = await untilRefused((i) => share(i), 201);
    expect(placed).toBe(SHARE);
    expect(refused?.statusCode).toBe(429);
    expect(refused?.json()).toMatchObject({ error: "shared_skills_share_full" });
    expect(String(refused?.json().message)).toContain("for one caller");
    expect(String(refused?.json().message)).not.toContain("TEST_key_a");
    caller = "TEST_key_b";
    expect((await share(0)).statusCode).toBe(201);
    caller = "TEST_key_a";
    vi.setSystemTime(Date.now() + DAY_MS + 60_000);
    expect((await share(SHARE + 1)).statusCode).toBe(201);
  }, 60_000);

  it("an unsigned sharer counts for its network", async () => {
    caller = null;
    const { refused, placed } = await untilRefused((i) => share(i, "127.0.0.2"), 201);
    expect(placed).toBe(SHARE);
    expect(refused?.json()).toMatchObject({ error: "shared_skills_share_full" });
    expect((await share(0, "127.0.0.3")).statusCode).toBe(201);
  }, 60_000);
});
