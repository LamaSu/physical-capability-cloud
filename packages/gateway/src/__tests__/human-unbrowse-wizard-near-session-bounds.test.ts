/**
 * Lists in memory (verifications, shared skills, wizard steps, NEAR quotes and
 * intents, sessions per request): entries, bytes and time are bounded, and a
 * full list refuses the new entry instead of dropping somebody's old one. The
 * wizard sessions instead give a newcomer the place of the fullest network's
 * least recently used session (services/fair-place.ts); a session that is being
 * completed never gives its place, and with nothing else to give the newcomer is refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { BoundedStore, OWNER_SHARE_OF, OwnerShareFullError, StoreFullError } from "../services/bounded-store.js";
import {
  humanVerificationRoutes, __resetHumanVerificationStores, __humanVerificationStoreSizes,
} from "../routes/human-verification.js";
import { unbrowseRoutes, __resetSharedSkills, __sharedSkillStoreSize } from "../routes/unbrowse.js";
import { wizardRoutes, _clearSessionsForTesting, _getDataBytesForTesting, _getSessionCountForTesting, _setCompletionOverrideForTesting } from "../routes/wizard.js";
import { nearRoutes } from "../routes/near.js";
import { fetchOneClickQuote, resetNearMockState, submitOneClickIntent } from "../contracts/near-client.js";
import { __clearSessions, __storedSessionCount, createSession, getOrCreateSession, getSession, SessionStoreFullError } from "../session.js";

process.env.NEAR_MOCK = "true";

let app: FastifyInstance;
let caller = "TEST_key_a";

beforeEach(async () => {
  caller = "TEST_key_a";
  app = Fastify({ logger: false });
  app.decorateRequest("apiKeyId", null);
  app.addHook("onRequest", async (req) => { (req as unknown as { apiKeyId: string }).apiKeyId = caller; });
  await app.register(humanVerificationRoutes);
  await app.register(unbrowseRoutes);
  await app.register(wizardRoutes);
  await app.register(nearRoutes);
  await app.ready();
  __resetHumanVerificationStores();
  __resetSharedSkills();
  _clearSessionsForTesting();
  resetNearMockState();
  __clearSessions();
});
afterEach(async () => { await app.close(); });

const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url, payload });

describe("the bounded store", () => {
  it("refuses a new entry when full and keeps the old ones; an expired entry frees its place", () => {
    let now = 1_000;
    const store = new BoundedStore<string, string>("TEST_store", { maxEntries: 2, maxBytes: 1_000, ttlMs: 100 }, () => now);
    store.set("a", "1").set("b", "2");
    expect(() => store.set("c", "3")).toThrow(StoreFullError);
    expect([...store.keys()]).toEqual(["a", "b"]);
    store.set("a", "replaced"); // replacing a key takes no new place
    now += 101;
    store.set("c", "3");
    expect([...store.keys()]).toEqual(["c"]);
  });

  it("bounds bytes as well as entries", () => {
    const store = new BoundedStore<string, string>("TEST_store", { maxEntries: 100, maxBytes: 50, ttlMs: 60_000 });
    store.set("a", "x".repeat(30));
    expect(() => store.set("b", "y".repeat(30))).toThrow(/TEST_store is full/);
    expect(store.heldBytes).toBe(32);
  });

  it("holds an own share for each owner: past it the owner is refused, another owner still stores, and a removed entry gives the share back", () => {
    let now = 1_000;
    const store = new BoundedStore<string, string>("TEST_store", { maxEntries: 8, maxBytes: 1_000, ttlMs: 100, ownerShare: OWNER_SHARE_OF({ maxEntries: 8, maxBytes: 1_000 }) }, () => now);
    store.set("a1", "1", { owner: "TEST_a" }).set("a2", "2", { owner: "TEST_a" });
    expect(() => store.set("a3", "3", { owner: "TEST_a" })).toThrow(OwnerShareFullError);
    expect(() => store.set("a3", "3", { owner: "TEST_a" })).toThrow(/holds as much as it keeps for one caller/);
    expect(store.has("a3")).toBe(false);
    store.set("a1", "replaced", { owner: "TEST_a" }); // replacing an own entry takes no new share
    store.set("b1", "1", { owner: "TEST_b" });
    expect(store.heldBy("TEST_a").entries).toBe(2);
    store.delete("a2");
    store.set("a3", "3", { owner: "TEST_a" });
    now += 101;
    expect(store.heldBy("TEST_a")).toEqual({ entries: 0, bytes: 0 });
    store.set("a4", "4", { owner: "TEST_a" });
  });

  it("an owner's share bounds its bytes too", () => {
    const store = new BoundedStore<string, string>("TEST_store", { maxEntries: 100, maxBytes: 400, ttlMs: 60_000, ownerShare: OWNER_SHARE_OF({ maxEntries: 100, maxBytes: 400 }) });
    store.set("a", "x".repeat(60), { owner: "TEST_a" });
    expect(() => store.set("b", "y".repeat(60), { owner: "TEST_a" })).toThrow(OwnerShareFullError);
    store.set("b", "y".repeat(60), { owner: "TEST_b" });
  });

  it("an entry may stand for bytes held elsewhere, and counts those toward the store and its owner", () => {
    const store = new BoundedStore<string, number>("TEST_store", { maxEntries: 100, maxBytes: 400, ttlMs: 60_000, ownerShare: OWNER_SHARE_OF({ maxEntries: 100, maxBytes: 400 }) });
    store.set("TEST_a", 90, { owner: "TEST_a", bytes: 90 });
    expect(store.heldBy("TEST_a")).toEqual({ entries: 1, bytes: 90 });
    expect(() => store.set("TEST_a", 101, { owner: "TEST_a", bytes: 101 })).toThrow(OwnerShareFullError);
    expect(store.heldBytes).toBe(90);
    store.set("TEST_a", 100, { owner: "TEST_a", bytes: 100 });
    expect(store.heldBytes).toBe(100);
  });
});

describe("human verification store", () => {
  const submit = (i: number, ref = `ipfs://TEST_photo_${i}`) =>
    post("/api/verification/submit", { bundleHash: `TEST_bundle_${i}`, photoRef: ref, referenceRef: `ipfs://TEST_ref_${i}` });

  it("refuses an oversized ref and a verifier count outside the pool", async () => {
    const big = await submit(1, "x".repeat(100_000));
    expect(big.statusCode).toBe(400);
    expect(big.json()).toMatchObject({ error: "invalid_field", field: "photoRef" });
    const count = await post("/api/verification/submit", { bundleHash: "b", photoRef: "p", referenceRef: "r", verifierCount: 1000 });
    expect(count.json()).toMatchObject({ error: "invalid_field", field: "verifierCount" });
    expect(__humanVerificationStoreSizes().entries).toBe(0);
  });

  it("one submitter is refused past its own share, by name, and another submitter still submits", async () => {
    let refused: { statusCode: number; json(): Record<string, unknown> } | null = null;
    for (let i = 0; i <= 2_500 && !refused; i++) {
      const res = await submit(i);
      if (res.statusCode !== 200) refused = res;
    }
    expect(refused?.statusCode).toBe(429);
    expect(refused?.json()).toMatchObject({ error: "verification_share_full", store: "verification requests" });
    expect(String(refused?.json().message)).toContain("for one caller");
    expect(String(refused?.json().message)).not.toContain("TEST_key_a");
    caller = "TEST_key_b";
    expect((await submit(9_999)).statusCode).toBe(200);
  });

  it("a full store refuses the next request and the first one stays readable", async () => {
    const first = (await submit(0)).json().requestId as string;
    let refused: { statusCode: number; json(): Record<string, unknown> } | null = null;
    for (let i = 1; i <= 10_001 && !refused; i++) {
      caller = `TEST_key_${Math.floor(i / 500)}`; // the store is filled by several submitters, each within its share
      const res = await submit(i, `ipfs://${"p".repeat(2000)}`);
      if (res.statusCode !== 200) refused = res;
    }
    expect(refused?.statusCode).toBe(503);
    expect(refused?.json().error).toBe("verification_store_full");
    expect(__humanVerificationStoreSizes().bytes).toBeLessThanOrEqual(3 * 16 * 1024 * 1024);
    caller = "TEST_key_a";
    expect((await app.inject({ method: "GET", url: `/api/verification/${first}` })).statusCode).toBe(200);
  });
});

describe("shared skill registry", () => {
  const share = (skillId: string, extra: Record<string, unknown> = {}) =>
    post("/api/unbrowse/skills/share", { skillId, domain: "TEST.example", intent: "TEST intent", ...extra });

  it("refuses an oversized field and keeps another caller's skill", async () => {
    expect((await share("TEST_s", { domain: "d".repeat(100_000) })).json()).toMatchObject({ field: "domain" });
    expect((await share("TEST_s")).statusCode).toBe(201);
    caller = "TEST_key_b";
    const other = await share("TEST_s", { intent: "TEST replaced" });
    expect(other.statusCode).toBe(409);
    expect(other.json().error).toBe("skill_already_shared");
    const list = (await app.inject({ method: "GET", url: "/api/unbrowse/skills" })).json();
    expect(list.skills[0].intent).toBe("TEST intent");
    expect(JSON.stringify(list)).not.toContain("TEST_key_a");
  });

  it("a full registry refuses the next share and keeps the first", async () => {
    expect((await share("TEST_first")).statusCode).toBe(201);
    let refused: { statusCode: number; json(): Record<string, unknown> } | null = null;
    for (let i = 0; i <= 10_000 && !refused; i++) {
      caller = `TEST_key_${Math.floor(i / 2_000)}`; // the registry is filled by several sharers, each within its share
      const res = await share(`TEST_${i}`, { intent: "i".repeat(500) });
      if (res.statusCode !== 201) refused = res;
    }
    expect(refused?.statusCode).toBe(503);
    expect(refused?.json().error).toBe("shared_skills_full");
    expect(__sharedSkillStoreSize().bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    const list = (await app.inject({ method: "GET", url: "/api/unbrowse/skills" })).json();
    expect(list.skills.some((s: { skillId: string }) => s.skillId === "TEST_first")).toBe(true);
  });
});

describe("wizard sessions", () => {
  const create = () => post("/api/wizard/sessions", { track: "platform-setup" });
  const save = (id: string, data: Record<string, unknown>) =>
    app.inject({ method: "PUT", url: `/api/wizard/sessions/${id}/steps/0`, payload: { data } });

  it("bounds what one session's steps hold, however many keys are merged in", async () => {
    const id = (await create()).json().session.id as string;
    let last = 200;
    for (let i = 0; i < 100 && last === 200; i++) last = (await save(id, { [`TEST_k${i}`]: "v".repeat(1000) })).statusCode;
    expect(last).toBe(413);
    const session = (await app.inject({ method: "GET", url: `/api/wizard/sessions/${id}` })).json().session;
    expect(JSON.stringify(session.steps).length).toBeLessThan(40 * 1024);
  });

  // Two networks, from the ranges set aside for documentation.
  const NET_A = "192.0.2.10";
  const NET_B = "198.51.100.20";
  const at = (remoteAddress: string) => ({
    create: async () => (await app.inject({ method: "POST", url: "/api/wizard/sessions", payload: { track: "platform-setup" }, remoteAddress })).json().session.id as string,
    save: (id: string, step: number, data: Record<string, unknown>) =>
      app.inject({ method: "PUT", url: `/api/wizard/sessions/${id}/steps/${step}`, payload: { data }, remoteAddress }),
    get: (id: string) => app.inject({ method: "GET", url: `/api/wizard/sessions/${id}`, remoteAddress }),
  });
  /** A session of NET_A whose completion is in flight until the returned function is called. */
  const sessionBeingCompleted = async () => {
    const a = at(NET_A);
    const id = await a.create();
    for (let step = 0; step < 5; step++) expect((await a.save(id, step, { TEST_s: step })).statusCode).toBe(200);
    let release: (r: { success: boolean; executedSteps: [] }) => void = () => {};
    let started = false;
    _setCompletionOverrideForTesting(() => { started = true; return new Promise((r) => { release = r; }); });
    const done = app.inject({ method: "POST", url: `/api/wizard/sessions/${id}/complete`, remoteAddress: NET_A });
    while (!started) await new Promise((r) => setImmediate(r));
    return { id, finish: async () => { release({ success: true, executedSteps: [] }); return done; } };
  };
  afterEach(() => _setCompletionOverrideForTesting(null));

  it("a full store gives a newcomer of another network a place: the fullest network's least recently used session ends, the one being completed stays", async () => {
    const a = at(NET_A);
    const b = at(NET_B);
    const ownFirst = await b.create();
    const completing = await sessionBeingCompleted();
    const oldest = await a.create();
    const next = await a.create();
    while (_getSessionCountForTesting() < 10_000) await a.create();

    const res = await app.inject({ method: "POST", url: "/api/wizard/sessions", payload: { track: "platform-setup" }, remoteAddress: NET_B });
    expect(res.statusCode).toBe(201);
    expect(_getSessionCountForTesting()).toBe(10_000);
    expect((await b.get(ownFirst)).statusCode).toBe(200);
    expect((await a.get(completing.id)).statusCode).toBe(200);
    expect((await a.get(next)).statusCode).toBe(200);
    const ended = await a.get(oldest);
    expect(ended.statusCode).toBe(404);
    expect(ended.json().error).toBe("session_ended");
    expect(ended.json().message).toMatch(/start a new one/);
    expect(JSON.stringify(ended.json())).not.toContain(NET_A);
    expect((await completing.finish()).statusCode).toBe(200);
  });

  it("full room for step data: a newcomer of another network saves, the fullest network's least recently used session ends, the one being completed stays", async () => {
    const TOTAL = 64 * 1024 * 1024;
    const a = at(NET_A);
    const b = at(NET_B);
    const ownFirst = await b.create();
    expect((await b.save(ownFirst, 0, { TEST_b: 1 })).statusCode).toBe(200);
    const completing = await sessionBeingCompleted();
    const big = { TEST_d: "v".repeat(30_000) };
    const filled: string[] = [];
    while (_getDataBytesForTesting() + 30_100 <= TOTAL) {
      const id = await a.create();
      expect((await a.save(id, 0, big)).statusCode).toBe(200);
      filled.push(id);
    }
    const before = _getDataBytesForTesting();

    const newcomer = await b.create();
    expect((await b.save(newcomer, 0, big)).statusCode).toBe(200);
    expect(_getDataBytesForTesting()).toBeLessThanOrEqual(TOTAL);
    expect(_getDataBytesForTesting()).toBe(before);
    expect((await b.get(ownFirst)).json().session.steps[0].data).toEqual({ TEST_b: 1 });
    expect((await a.get(completing.id)).statusCode).toBe(200);
    expect((await a.get(filled[1])).statusCode).toBe(200);
    const ended = await a.get(filled[0]);
    expect(ended.statusCode).toBe(404);
    expect(ended.json().error).toBe("session_ended");
    expect((await completing.finish()).statusCode).toBe(200);
  });

  it("a caller who is not the owner does not keep a session in its place by reading it", async () => {
    const owned = Fastify({ logger: false });
    owned.decorateRequest("operatorId", null);
    owned.addHook("onRequest", async (req) => { (req as unknown as { operatorId: unknown }).operatorId = req.headers["x-test-op"] ?? null; });
    await owned.register(wizardRoutes);
    await owned.ready();
    try {
      const as = (op: string, remoteAddress: string) => ({
        create: async () => (await owned.inject({ method: "POST", url: "/api/wizard/sessions", payload: { track: "platform-setup" }, remoteAddress, headers: { "x-test-op": op } })).json().session.id as string,
        get: (id: string) => owned.inject({ method: "GET", url: `/api/wizard/sessions/${id}`, remoteAddress, headers: { "x-test-op": op } }),
      });
      const owner = as("TEST_owner", NET_A);
      const oldest = await owner.create();
      const next = await owner.create();
      while (_getSessionCountForTesting() < 10_000) await owner.create();
      await new Promise((r) => setTimeout(r, 5));
      expect((await as("TEST_other", NET_A).get(oldest)).json().error).toBe("session_not_found");

      expect((await owned.inject({ method: "POST", url: "/api/wizard/sessions", payload: { track: "platform-setup" }, remoteAddress: NET_B, headers: { "x-test-op": "TEST_newcomer" } })).statusCode).toBe(201);
      expect((await owner.get(oldest)).json().error).toBe("session_ended");
      expect((await owner.get(next)).statusCode).toBe(200);
    } finally {
      await owned.close();
    }
  });

  /** The n-th network of the IPv6 range set aside for documentation: one address each. */
  const netOf = (n: number) => `2001:db8:${(n >> 16).toString(16)}:${(n & 0xffff).toString(16)}::1`;
  /** Completions of many sessions held in flight together until `finish` is called. */
  const heldCompletions = () => {
    let release: (r: { success: boolean; executedSteps: [] }) => void = () => {};
    const gate = new Promise<{ success: boolean; executedSteps: [] }>((r) => { release = r; });
    let started = 0;
    const done: Promise<unknown>[] = [];
    _setCompletionOverrideForTesting(() => { started++; return gate; });
    return {
      begin: async (id: string, remoteAddress: string) => {
        const before = started;
        done.push(app.inject({ method: "POST", url: `/api/wizard/sessions/${id}/complete`, remoteAddress }));
        while (started === before) await new Promise((r) => setImmediate(r));
      },
      finish: async () => { release({ success: true, executedSteps: [] }); await Promise.all(done); },
    };
  };
  /** A session of `remoteAddress` with every step saved, `first` in step 0. */
  const readySession = async (remoteAddress: string, first: Record<string, unknown> = { TEST_s: 0 }) => {
    const c = at(remoteAddress);
    const id = await c.create();
    for (let step = 0; step < 5; step++) expect((await c.save(id, step, step === 0 ? first : { TEST_s: step })).statusCode).toBe(200);
    return id;
  };

  it("every network holds one session and the least recently used one is being completed: a newcomer takes another one's place", async () => {
    const held = heldCompletions();
    const completing = await readySession(netOf(0));
    await held.begin(completing, netOf(0));
    const second = await at(netOf(1)).create();
    const third = await at(netOf(2)).create();
    for (let n = 3; _getSessionCountForTesting() < 10_000; n++) await at(netOf(n)).create();

    const res = await app.inject({ method: "POST", url: "/api/wizard/sessions", payload: { track: "platform-setup" }, remoteAddress: NET_B });
    expect(res.statusCode, res.body).toBe(201);
    expect(_getSessionCountForTesting()).toBe(10_000);
    expect((await at(netOf(0)).get(completing)).statusCode).toBe(200);
    expect((await at(netOf(1)).get(second)).json().error).toBe("session_ended");
    expect((await at(netOf(2)).get(third)).statusCode).toBe(200);
    await held.finish();
  }, 120_000);

  it("every session is being completed: a newcomer is refused by name and none ends", async () => {
    const held = heldCompletions();
    const ids: string[] = [];
    while (_getSessionCountForTesting() < 10_000) {
      const id = await readySession(NET_A);
      await held.begin(id, NET_A);
      ids.push(id);
    }
    const res = await app.inject({ method: "POST", url: "/api/wizard/sessions", payload: { track: "platform-setup" }, remoteAddress: NET_B });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("wizard_sessions_full");
    expect(_getSessionCountForTesting()).toBe(10_000);
    expect((await at(NET_A).get(ids[0]!)).statusCode).toBe(200);
    expect((await at(NET_A).get(ids[ids.length - 1]!)).statusCode).toBe(200);
    await held.finish();
  }, 300_000);

  it("room for step data, every network holds one session and the least recently used one is being completed: a newcomer's data takes another one's place", async () => {
    const TOTAL = 64 * 1024 * 1024;
    const big = { TEST_d: "v".repeat(30_000) };
    const held = heldCompletions();
    const completing = await readySession(netOf(0), big);
    await held.begin(completing, netOf(0));
    const filled: string[] = [];
    for (let n = 1; _getDataBytesForTesting() + 30_100 <= TOTAL; n++) {
      const id = await at(netOf(n)).create();
      expect((await at(netOf(n)).save(id, 0, big)).statusCode).toBe(200);
      filled.push(id);
    }
    const b = at(NET_B);
    const newcomer = await b.create();
    const saved = await b.save(newcomer, 0, big);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(_getDataBytesForTesting()).toBeLessThanOrEqual(TOTAL);
    expect((await at(netOf(0)).get(completing)).statusCode).toBe(200);
    expect((await at(netOf(1)).get(filled[0]!)).json().error).toBe("session_ended");
    expect((await at(netOf(2)).get(filled[1]!)).statusCode).toBe(200);
    await held.finish();
  }, 120_000);

  it("room for step data, every session with data is being completed: a newcomer's data is refused by name and none ends", async () => {
    const TOTAL = 64 * 1024 * 1024;
    const big = { TEST_d: "v".repeat(30_000) };
    const held = heldCompletions();
    const ids: string[] = [];
    while (_getDataBytesForTesting() + 30_200 <= TOTAL) {
      const id = await readySession(NET_A, big);
      await held.begin(id, NET_A);
      ids.push(id);
    }
    const count = _getSessionCountForTesting();
    const before = _getDataBytesForTesting();
    const b = at(NET_B);
    const newcomer = await b.create();
    const res = await b.save(newcomer, 0, big);
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("wizard_store_full");
    expect(_getDataBytesForTesting()).toBe(before);
    expect(_getSessionCountForTesting()).toBe(count + 1);
    expect((await at(NET_A).get(ids[0]!)).statusCode).toBe(200);
    await held.finish();
  }, 120_000);

  it("an id that never was reads as not found, not as ended", async () => {
    expect((await at(NET_A).get("TEST_unknown")).json().error).toBe("session_not_found");
  });
});

describe("NEAR quotes and intents", () => {
  const quote = (extra: Record<string, unknown> = {}) =>
    post("/api/near/quote", { fromChain: "near", fromAsset: "USDC", toChain: "base", toAsset: "USDC", amount: "1000", ...extra });

  it("refuses oversized and mistyped fields", async () => {
    expect((await quote({ recipient: "r".repeat(100_000) })).json()).toMatchObject({ error: "invalid_field", field: "recipient" });
    expect((await quote({ toAsset: { a: 1 } })).json()).toMatchObject({ error: "invalid_field", field: "toAsset" });
    expect((await post("/api/near/intent", { quoteId: "q".repeat(10_000), workflowId: "TEST_wf" })).json()).toMatchObject({ field: "quoteId" });
  });

  it("a full quote store refuses the next quote and keeps the first", async () => {
    const first = (await quote()).json().quote.quoteId as string;
    let refused: { statusCode: number; json(): Record<string, unknown> } | null = null;
    for (let i = 0; i <= 10_000 && !refused; i++) {
      caller = `TEST_key_${Math.floor(i / 2_000)}`; // the store is filled by several callers, each within its share
      const res = await quote();
      if (res.statusCode !== 200) refused = res;
    }
    expect(refused?.statusCode).toBe(503);
    expect(refused?.json().error).toBe("near_store_full");
    caller = "TEST_key_a";
    const intent = await post("/api/near/intent", { quoteId: first, workflowId: "TEST_wf" });
    expect(intent.statusCode).toBe(200);
  });
});

describe("NEAR quote lifetime", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    process.env.NEAR_MOCK = "true";
    process.env.NODE_ENV = "test";
  });

  it("a quote is held until its own validUntil, not a fixed five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    process.env.NEAR_MOCK = "false";
    process.env.NODE_ENV = "development";
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(String(url));
      const body = String(url).endsWith("/quote")
        ? { quoteHash: "TEST_quote_hash", deadline: "2026-01-01T01:00:00Z" }
        : { intentHash: "TEST_intent_hash", status: "pending" };
      return { ok: true, json: async () => body, text: async () => "" };
    });
    await fetchOneClickQuote({ fromChain: "near", fromAsset: "USDC", toChain: "base", toAsset: "USDC", amount: "1000" });
    vi.setSystemTime(new Date("2026-01-01T00:10:00Z"));
    await expect(submitOneClickIntent({ quoteId: "TEST_quote_hash", workflowId: "TEST_wf" })).resolves.toMatchObject({ intentId: "TEST_intent_hash" });
    vi.setSystemTime(new Date("2026-01-01T01:00:01Z"));
    await expect(submitOneClickIntent({ quoteId: "TEST_quote_hash", workflowId: "TEST_wf" })).rejects.toThrow(/fetch a quote first/);
    expect(calls.filter((u) => u.endsWith("/intent"))).toHaveLength(1);
  });
});

describe("NEAR intents in real mode", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    process.env.NEAR_MOCK = "true";
    process.env.NODE_ENV = "test";
  });

  it("an intent that 1Click created is always answered: nothing local can refuse it afterwards", async () => {
    process.env.NEAR_MOCK = "false";
    process.env.NODE_ENV = "development";
    let n = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      const body = String(url).endsWith("/quote")
        ? { quoteHash: "TEST_quote_real" }
        : { intentHash: `TEST_intent_${++n}`, status: "pending", txHash: "t".repeat(2 * 1024 * 1024) };
      return { ok: true, json: async () => body, text: async () => "" };
    });
    await fetchOneClickQuote({ fromChain: "near", fromAsset: "USDC", toChain: "base", toAsset: "USDC", amount: "1000" });
    for (let i = 0; i < 12; i++) {
      await expect(submitOneClickIntent({ quoteId: "TEST_quote_real", workflowId: "TEST_wf" })).resolves.toMatchObject({ intentId: `TEST_intent_${i + 1}` });
    }
  });
});

describe("the bounded store, per entry", () => {
  it("an entry may live shorter than the store's bound, never longer, and expires in any order", () => {
    let now = 0;
    const store = new BoundedStore<string, string>("TEST_store", { maxEntries: 2, maxBytes: 1_000, ttlMs: 100 }, () => now);
    store.set("long", "1", 1_000).set("short", "2", 10);
    now = 11;
    store.set("next", "3"); // "short" expired behind a live "long", so there is room
    expect([...store.keys()]).toEqual(["long", "next"]);
    now = 101;
    expect(store.has("long")).toBe(false);
  });
});

describe("sessions per request", () => {
  it("a request without a known session id stores nothing", () => {
    for (let i = 0; i < 1000; i++) getOrCreateSession(i % 2 ? undefined : `TEST_unknown_${i}`);
    expect(__storedSessionCount()).toBe(0);
  });

  it("a full store refuses a new session and keeps the existing ones", () => {
    const first = createSession();
    for (let i = 1; i < 10_000; i++) createSession();
    expect(() => createSession()).toThrow(SessionStoreFullError);
    expect(getSession(first.id)?.id).toBe(first.id);
    expect(getOrCreateSession(first.id).id).toBe(first.id);
  });
});
