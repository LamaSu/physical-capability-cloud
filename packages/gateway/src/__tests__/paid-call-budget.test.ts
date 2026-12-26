/**
 * One budget for every paid call (services/paid-call-budget.ts): counted before the call, for
 * the caller and for the process; a caller gets at most a quarter of a place's hour; a refusal
 * says when to come again. The last block finds every place in the gateway that calls a paid
 * service and runs each one with its budget full: a place that calls around the budget, or a
 * new place this block does not run, fails it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { schema, sql } from "@pcc/store";
import {
  PAID_CALL_LIMITS,
  PAID_CALL_WINDOW_MS,
  __resetPaidCallBudgetForTest,
  paidCallCallerLimit,
  reservePaidCall,
  type PaidCallScope,
} from "../services/paid-call-budget.js";

const STAND_IN_PAID = vi.hoisted(() => ({
  create: vi.fn(),
  stream: vi.fn(),
  compare: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class STAND_IN_Anthropic {
    messages = { create: STAND_IN_PAID.create, stream: STAND_IN_PAID.stream };
  },
}));
vi.mock("@pcc/kernel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@pcc/kernel")>()),
  GeminiComparisonService: class STAND_IN_GeminiComparisonService {
    compare = STAND_IN_PAID.compare;
  },
}));
vi.setConfig({ testTimeout: 30_000 });

const SRC = fileURLToPath(new URL("../", import.meta.url));
const T0 = Date.UTC(2026, 11, 1);

/** Fills a place's whole hour, so its next call must be refused. */
function fill(scope: PaidCallScope): void {
  for (let i = 0; reservePaidCall(scope, `TEST_filler_${Math.floor(i / paidCallCallerLimit(scope))}`).ok; i++);
}

beforeEach(() => {
  __resetPaidCallBudgetForTest();
  for (const f of Object.values(STAND_IN_PAID)) f.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the paid-call budget", () => {
  it("keeps the existing limits and gives the smallest one to places that had none", () => {
    expect(PAID_CALL_WINDOW_MS).toBe(3_600_000);
    expect(PAID_CALL_LIMITS.onboard_chat).toBe(60);
    expect(PAID_CALL_LIMITS.identify_device).toBe(120);
    for (const scope of ["onboard_analysis", "commentary", "photo_compare", "embeddings", "request_planner", "lit_decrypt"] as const) {
      expect(PAID_CALL_LIMITS[scope]).toBe(60);
    }
    expect(paidCallCallerLimit("identify_device")).toBe(30);
    expect(paidCallCallerLimit("onboard_chat")).toBe(15);
  });

  it("one caller gets at most a quarter of the hour, and others still get theirs", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    for (let i = 0; i < 15; i++) expect(reservePaidCall("onboard_chat", "TEST_a").ok).toBe(true);
    expect(reservePaidCall("onboard_chat", "TEST_a")).toEqual({ ok: false, scope: "onboard_chat", full: "caller", retryAfterSeconds: 3600 });
    expect(reservePaidCall("onboard_chat", "TEST_b").ok).toBe(true);
  });

  it("a clock set back before the window's start keeps the window shut, for the server and for the caller", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    fill("onboard_chat");
    expect(reservePaidCall("onboard_chat", "TEST_new").ok).toBe(false);
    vi.setSystemTime(T0 - 60 * 60 * 1000);
    expect(reservePaidCall("onboard_chat", "TEST_new")).toMatchObject({ ok: false, full: "server" });
    // The caller's own share stays used as well, while the server still has room.
    __resetPaidCallBudgetForTest("identify_device");
    vi.setSystemTime(T0);
    for (let i = 0; i < paidCallCallerLimit("identify_device"); i++) expect(reservePaidCall("identify_device", "TEST_one").ok).toBe(true);
    vi.setSystemTime(T0 - 60 * 60 * 1000);
    expect(reservePaidCall("identify_device", "TEST_one")).toMatchObject({ ok: false, full: "caller" });
    expect(reservePaidCall("identify_device", "TEST_other").ok).toBe(true);
  });

  it("past the server's limit every caller is refused, and the refusal counts nothing", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    fill("onboard_chat");
    vi.setSystemTime(T0 + 600_000);
    expect(reservePaidCall("onboard_chat", "TEST_new")).toEqual({ ok: false, scope: "onboard_chat", full: "server", retryAfterSeconds: 3000 });
    vi.setSystemTime(T0 + PAID_CALL_WINDOW_MS);
    expect(reservePaidCall("onboard_chat", "TEST_new")).toMatchObject({ ok: false, retryAfterSeconds: 1 });
    vi.setSystemTime(T0 + PAID_CALL_WINDOW_MS + 1);
    expect(reservePaidCall("onboard_chat", "TEST_new").ok).toBe(true);
  });

  it("places count apart: a full place leaves the others open", () => {
    fill("onboard_chat");
    expect(reservePaidCall("onboard_chat", "TEST_x").ok).toBe(false);
    expect(reservePaidCall("identify_device", "TEST_x").ok).toBe(true);
  });

  it("counts an IPv6 caller by its /64, so one network's addresses share one quarter", async () => {
    const { paidCallCallerOf } = await import("../services/paid-call-budget.js");
    const of = (ip: string) => paidCallCallerOf({ ip, headers: {}, raw: { headers: {} } } as any);
    expect(of("2001:db8:1:2::1")).toBe(of("2001:0db8:0001:0002:ffff:ffff:ffff:fffe"));
    expect(of("2001:db8:1:2::1")).not.toBe(of("2001:db8:1:3::1"));
    expect(of("::ffff:192.0.2.7")).toBe(of("192.0.2.7"));
    expect(of("192.0.2.7")).not.toBe(of("192.0.2.8"));
  });

  it("remembers a bounded number of callers", () => {
    for (let i = 0; i < 20_050; i++) reservePaidCall("identify_device", `TEST_caller_${i}`);
    // Past the server limit nothing more is counted, whoever asks.
    expect(reservePaidCall("identify_device", "TEST_caller_last").ok).toBe(false);
  });
});

// ── Every place that calls a paid service ─────────────────────────────────────

const MARKERS: RegExp[] = [
  /\.messages\.(create|stream)\(/,
  /geminiService\.compare\(|\.generateContent\(/,
  /embeddingBackend\.embed\(|provider\.embed\(/,
  /\.index\.search\(|\.hybrid\.rank\(/,
  // A paid client reached through an import, whatever shape its call has.
  /executeDecryptAction\(/,
  /from "@anthropic-ai\/sdk"|import\("@anthropic-ai\/sdk"\)|selectEmbeddingProvider\(|GeminiComparisonService|from "@pcc\/evidence-embeddings"/,
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")) {
      out.push(path);
    }
  }
  return out;
}

async function bareApp(register: (app: FastifyInstance) => Promise<void>, principal: string | null = null): Promise<FastifyInstance> {
  const { actAsJobParty } = await import("./helpers/job-read-party.js");
  const app = Fastify({ logger: false });
  actAsJobParty(app, principal);
  await register(app);
  await app.ready();
  return app;
}

/** Each place, run with its budget full: the paid service must not be called. */
const PLACES: Record<string, () => Promise<void>> = {
  "routes/identify-device.ts": async () => {
    const { identifyDeviceRoutes } = await import("../routes/identify-device.js");
    const app = await bareApp(async (a) => { await a.register(identifyDeviceRoutes); });
    fill("identify_device");
    const res = await app.inject({ method: "POST", url: "/api/onboard/identify-device", payload: { text: "TEST device" } });
    expect(res.statusCode).toBe(429);
    expect(res.json().retry_after_seconds).toBeGreaterThan(0);
    expect(STAND_IN_PAID.create).not.toHaveBeenCalled();
    await app.close();
  },
  "routes/onboard-chat.ts": async () => {
    const { onboardChatRoutes } = await import("../routes/onboard-chat.js");
    const app = await bareApp(async (a) => { await a.register(onboardChatRoutes); });
    fill("onboard_chat");
    const res = await app.inject({ method: "POST", url: "/api/onboard/chat", payload: { message: "TEST help" }, remoteAddress: "198.51.100.90" });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe("chat_busy");
    expect(STAND_IN_PAID.create).not.toHaveBeenCalled();
    await app.close();
  },
  "routes/onboard-analysis.ts": async () => {
    const { onboardRoutes } = await import("../routes/onboard.js");
    const app = await bareApp(async (a) => { await a.register(onboardRoutes); }, "0x1111111111111111111111111111111111111111");
    fill("onboard_analysis");
    const res = await app.inject({ method: "POST", url: "/api/onboard/analyze", payload: { text: "TEST a desktop 3D printer" } });
    expect(res.statusCode, res.body).toBe(429);
    expect(res.json()).toMatchObject({ error: "paid_call_budget", scope: "onboard_analysis" });
    expect(res.headers["retry-after"]).toBe(String(res.json().retry_after_seconds));
    expect(STAND_IN_PAID.create).not.toHaveBeenCalled();
    await app.close();
  },
  "services/commentary-narrator.ts": async () => {
    const narrator = await import("../services/commentary-narrator.js");
    const { streamHub } = await import("../sse/stream-hub.js");
    narrator._resetAnthropicCache();
    fill("commentary");
    const chunks: Array<{ type: string }> = [];
    const session = narrator.startCommentarySession({ keep: () => true, caller: "TEST_narration_caller" }, (c) => { chunks.push(c); });
    await new Promise((r) => setTimeout(r, 50));
    streamHub.publish([{ type: "global", id: "*" }], {
      id: "TEST_budget_event", type: "job.started", timestamp: new Date().toISOString(),
      topic: { type: "global", id: "*" }, payload: {},
    });
    await new Promise((r) => setTimeout(r, narrator.COMMENTARY_MIN_WINDOW_MS + 300));
    session.stop();
    await session.done;
    expect(chunks.map((c) => c.type)).toContain("budget");
    expect(STAND_IN_PAID.stream).not.toHaveBeenCalled();
  },
  "services/agentic-decomposer.ts": async () => {
    const { decomposeAgentic } = await import("../services/agentic-decomposer.js");
    const { PaidCallRefused } = await import("../services/paid-call-budget.js");
    const planSteps = vi.fn(async () => []);
    fill("request_planner");
    // A full budget refuses with the time to come again; it does not fall back to the offline plan.
    const refused = await decomposeAgentic(
      { id: "TEST_req", title: "TEST print a part", description: "TEST print a part", status: "draft" } as any,
      { llm: { planSteps }, matcher: { match: async () => null }, caller: "TEST_planner_caller" },
    ).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(PaidCallRefused);
    expect((refused as InstanceType<typeof PaidCallRefused>).decision.retryAfterSeconds).toBeGreaterThan(0);
    expect(planSteps).not.toHaveBeenCalled();

    // Both request routes that plan answer 429 with Retry-After and write nothing.
    const { requestRoutes, _setLLMClientForTests } = await import("../routes/requests.js");
    const db = await import("../db.js");
    const llmPlan = vi.fn(async () => [{ name: "TEST step", description: "TEST step", searchQuery: "TEST fdm", kind: "make" as const }]);
    _setLLMClientForTests({ planSteps: llmPlan } as any);
    vi.stubEnv("PCC_ADMIN_KEY", "TEST_budget_admin_key");
    const app = await bareApp(async (a) => { await a.register(requestRoutes); }, "0x1111111111111111111111111111111111111111");
    const body = { title: "TEST HPLC purity analysis", description: "TEST HPLC analysis of compound X, purity assay.", budget: 500, deadline: "2027-01-01T00:00:00.000Z" };
    __resetPaidCallBudgetForTest();
    const created = await app.inject({ method: "POST", url: "/api/requests", payload: body });
    expect(created.statusCode, created.body).toBe(201);
    expect(llmPlan).toHaveBeenCalledTimes(1);
    const id = created.json().request.id;
    const rows = () => db.getStore().db.all(sql`SELECT * FROM capability_requests ORDER BY id`);
    const before = JSON.stringify(rows());
    fill("request_planner");
    for (const [url, payload] of [["/api/requests", body], [`/api/requests/${id}/decompose`, undefined]] as const) {
      // Decomposing a stored request is the admin's.
      const res = await app.inject({ method: "POST", url, ...(payload ? { payload } : { headers: { "x-admin-key": "TEST_budget_admin_key" } }) });
      expect(res.statusCode, `${url} ${res.body}`).toBe(429);
      expect(res.json()).toMatchObject({ error: "paid_call_budget", scope: "request_planner" });
      expect(res.headers["retry-after"]).toBe(String(res.json().retry_after_seconds));
    }
    expect(JSON.stringify(rows())).toBe(before);
    expect(llmPlan).toHaveBeenCalledTimes(1);
    _setLLMClientForTests(undefined);
    await app.close();
  },
  "routes/photo-verification.ts": async () => {
    vi.stubEnv("GEMINI_API_KEY", "TEST_gemini_key");
    const { photoVerificationRoutes } = await import("../routes/photo-verification.js");
    const app = await bareApp(async (a) => { await a.register(photoVerificationRoutes); }, "0x1111111111111111111111111111111111111111");
    fill("photo_compare");
    const img = Buffer.from("TEST image bytes").toString("base64");
    const res = await app.inject({ method: "POST", url: "/api/photo/compare", payload: { capturedImageBase64: img, referenceImageBase64: img } });
    expect(res.statusCode).toBe(429);
    expect(res.json().scope).toBe("photo_compare");
    expect(STAND_IN_PAID.compare).not.toHaveBeenCalled();
    await app.close();
  },
  "routes/tool-search.ts": async () => {
    vi.stubEnv("PCC_EMBEDDING_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "TEST_openai_key");
    vi.stubGlobal("fetch", STAND_IN_PAID.fetch);
    const { toolSearchRoutes, _testResetToolIndex } = await import("../routes/tool-search.js");
    _testResetToolIndex();
    const app = await bareApp(async (a) => { await a.register(toolSearchRoutes); }, "0x1111111111111111111111111111111111111111");
    fill("embeddings");
    const res = await app.inject({ method: "POST", url: "/api/tools/search", payload: { query: "TEST print" } });
    expect(res.statusCode, res.body).toBe(429);
    expect(STAND_IN_PAID.fetch).not.toHaveBeenCalled();

    // Every embedding request counts by itself, the first search's embedding of the whole tool
    // index included: what the caller has left is its share less the requests that were made.
    __resetPaidCallBudgetForTest();
    STAND_IN_PAID.fetch.mockImplementation(async (_url: string, init: { body: string }) => {
      const { input } = JSON.parse(init.body) as { input: string[] };
      return new Response(JSON.stringify({ data: input.map(() => ({ embedding: new Array(1536).fill(0.01) })) }), { status: 200 });
    });
    const first = await app.inject({ method: "POST", url: "/api/tools/search", payload: { query: "TEST print a part" } });
    expect(first.statusCode, first.body).toBe(200);
    const made = STAND_IN_PAID.fetch.mock.calls.length;
    expect(made).toBeGreaterThanOrEqual(2);
    const caller = "wallet:0x1111111111111111111111111111111111111111";
    let left = 0;
    while (reservePaidCall("embeddings", caller).ok) left++;
    expect(left).toBe(paidCallCallerLimit("embeddings") - made);

    // With one call left, a fresh index spends it on the tool embedding and the query is refused.
    __resetPaidCallBudgetForTest();
    _testResetToolIndex();
    for (let i = 0; i < paidCallCallerLimit("embeddings") - 1; i++) reservePaidCall("embeddings", caller);
    STAND_IN_PAID.fetch.mockClear();
    const short = await app.inject({ method: "POST", url: "/api/tools/search", payload: { query: "TEST print a part" } });
    expect(short.statusCode, short.body).toBe(429);
    expect(short.json()).toMatchObject({ error: "paid_call_budget", scope: "embeddings" });
    expect(short.headers["retry-after"]).toBe(String(short.json().retry_after_seconds));
    expect(STAND_IN_PAID.fetch).toHaveBeenCalledTimes(1);
    STAND_IN_PAID.fetch.mockClear();
    __resetPaidCallBudgetForTest();
    const long = await app.inject({ method: "POST", url: "/api/tools/search", payload: { query: "x".repeat(8_001) } });
    expect(long.statusCode).toBe(400);
    expect(STAND_IN_PAID.fetch).not.toHaveBeenCalled();
    await app.close();
  },
  "routes/evidence-search.ts": async () => {
    vi.stubEnv("CLIP_ENDPOINT", "http://127.0.0.1:9/TEST_clip");
    vi.stubGlobal("fetch", STAND_IN_PAID.fetch);
    vi.resetModules();
    const { evidenceSearchRoutes } = await import("../routes/evidence-search.js");
    const app = await bareApp(async (a) => { await a.register(evidenceSearchRoutes); }, "0x1111111111111111111111111111111111111111");
    const budget = await import("../services/paid-call-budget.js");
    for (let i = 0; budget.reservePaidCall("embeddings", `TEST_filler_${Math.floor(i / 15)}`).ok; i++);
    const embed = await app.inject({ method: "POST", url: "/api/evidence/embed", payload: { cid: "TEST_cid", jobId: "TEST_job", type: "text", data: "TEST" } });
    expect(embed.statusCode, embed.body).toBe(429);
    const search = await app.inject({ method: "POST", url: "/api/evidence/search", payload: { query: { text: "TEST" } } });
    expect(search.statusCode, search.body).toBe(429);
    expect(STAND_IN_PAID.fetch).not.toHaveBeenCalled();
    await app.close();
  },
  "routes/evidence-encrypted.ts": async () => {
    const bundleId = await seedLitBundle();
    vi.stubEnv("LIT_PROTOCOL_REAL", "true");
    vi.stubEnv("LIT_API_URL", "http://127.0.0.1:9/TEST_lit");
    vi.stubEnv("LIT_API_KEY", "TEST_lit_key");
    vi.stubGlobal("fetch", STAND_IN_PAID.fetch);
    const { evidenceEncryptedRoutes } = await import("../routes/evidence-encrypted.js");
    const app = await bareApp(async (a) => { await a.register(evidenceEncryptedRoutes); }, LIT_OWNER);
    const budget = await import("../services/paid-call-budget.js");
    budget.__resetPaidCallBudgetForTest("lit_decrypt");
    for (let i = 0; budget.reservePaidCall("lit_decrypt", `TEST_filler_${Math.floor(i / 15)}`).ok; i++);
    const res = await app.inject({ method: "POST", url: `/api/evidence/${bundleId}/lit-decrypt`, payload: { authSig: LIT_AUTH_SIG } });
    expect(res.statusCode, res.body).toBe(429);
    expect(res.json()).toMatchObject({ error: "paid_call_budget", scope: "lit_decrypt" });
    // The real Lit service checks its account when it starts; the decryption itself is never sent.
    expect(STAND_IN_PAID.fetch.mock.calls.map((c) => String(c[0])).filter((url) => url.endsWith("/lit_action"))).toEqual([]);
    await app.close();
  },
};

const LIT_OWNER = "0x1111111111111111111111111111111111111111";
const LIT_AUTH_SIG = { sig: "TEST_sig", derivedVia: "TEST", signedMessage: "TEST", address: LIT_OWNER };
let litSeq = 0;
/** A job of LIT_OWNER's kernel with one Lit-encrypted evidence bundle; returns the bundle id. */
async function seedLitBundle(): Promise<string> {
  const n = ++litSeq;
  // Fresh modules, so the route, the budget and the store imported after this are one set.
  vi.resetModules();
  process.env.PCC_DB_PATH = ":memory:";
  const store = await import("../db.js");
  store.initStore({ seed: false });
  const { db, repos } = store.getStore();
  const now = new Date().toISOString();
  const [kernel, job, bundle] = [`TEST_lit_kernel_${n}`, `TEST_lit_job_${n}`, `TEST_lit_bundle_${n}`];
  repos.kernels.insert({
    id: kernel, name: "TEST kernel", operatorAddress: LIT_OWNER, location: { lat: 0, lng: 0 }, physicalAddress: "TEST",
    maxAssuranceTier: 0, publicKey: "TEST_key", status: "online", registeredAt: now, lastHeartbeat: now, validUntil: now, version: "1.0.0",
  } as never);
  db.insert(schema.jobs).values({ id: job, stepId: "step-1", cwmId: `TEST_cwm_${n}`, capabilityId: "cap-1", kernelId: kernel, status: "running", assignedDevices: [], progress: 0 } as never).run();
  repos.evidence.insert({
    id: bundle, jobId: job, stepId: "step-1", kernelId: kernel, assuranceTier: 0, bundleHash: "sha256:" + "0".repeat(64),
    kernelSignature: { signer: LIT_OWNER, algorithm: "secp256k1", value: "TEST_sig" }, createdAt: now,
  } as never);
  repos.encryption.insertEncryptedBundle({
    id: `TEST_enc_${n}`, bundleId: bundle, bundleHash: "TEST_hash", ciphertext: "TEST_ct", iv: "TEST_iv", authTag: "TEST_tag", encryptedAt: now,
    litCiphertext: "TEST_lit_ct", litDataToEncryptHash: "TEST_lit_hash",
  } as never);
  return bundle;
}

describe("every place that calls a paid service goes through the budget", () => {
  beforeAll(async () => {
    process.env.PCC_DB_PATH = ":memory:";
    const db = await import("../db.js");
    db.initStore({ seed: true });
    const store = db.getStore();
    store.db.run(sql`CREATE TABLE IF NOT EXISTS feature_switches (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT)`);
    for (const name of ["onboard_chat", "device_identify", "onboard_analysis", "commentary", "request_planner"]) {
      store.db.run(sql`INSERT OR REPLACE INTO feature_switches VALUES (${name}, 1, ${"2026-12-01T00:00:00.000Z"}, NULL)`);
    }
  });
  beforeEach(() => { vi.stubEnv("ANTHROPIC_API_KEY", "TEST_anthropic_key"); });

  it("the places found in the source are exactly the places run below", () => {
    const found = sourceFiles(SRC)
      .filter((file) => MARKERS.some((marker) => marker.test(readFileSync(file, "utf8"))))
      .map((file) => relative(SRC, file).split("\\").join("/"))
      // The budget itself: its counted embedding provider calls the provider it wraps.
      .filter((file) => file !== "services/paid-call-budget.ts")
      .sort();
    expect(found).toEqual(Object.keys(PLACES).sort());
  });

  it.each(Object.keys(PLACES))("%s calls nothing when its budget is full", async (place) => {
    await PLACES[place]();
  });
});

describe("a call that does not go to the paid service counts nothing", () => {
  beforeAll(async () => {
    process.env.PCC_DB_PATH = ":memory:";
    const db = await import("../db.js");
    db.initStore({ seed: true });
  });

  it("evidence embedding and search without CLIP_ENDPOINT leave the embeddings budget as it was", async () => {
    vi.stubEnv("CLIP_ENDPOINT", "");
    delete process.env.CLIP_ENDPOINT;
    vi.resetModules();
    const { evidenceSearchRoutes } = await import("../routes/evidence-search.js");
    const app = await bareApp(async (a) => { await a.register(evidenceSearchRoutes); }, LIT_OWNER);
    const budget = await import("../services/paid-call-budget.js");
    budget.__resetPaidCallBudgetForTest();
    for (let i = 0; budget.reservePaidCall("embeddings", `TEST_filler_${Math.floor(i / 15)}`).ok; i++);
    const embed = await app.inject({ method: "POST", url: "/api/evidence/embed", payload: { cid: "TEST_cid", jobId: "TEST_job", type: "text", data: "TEST" } });
    expect(embed.statusCode, embed.body).not.toBe(429);
    const search = await app.inject({ method: "POST", url: "/api/evidence/search", payload: { query: { text: "TEST" } } });
    expect(search.statusCode, search.body).not.toBe(429);
    await app.close();
  });

  it("a decryption without Lit leaves the lit_decrypt budget as it was", async () => {
    vi.stubEnv("LIT_PROTOCOL_REAL", "");
    delete process.env.LIT_PROTOCOL_REAL;
    vi.stubGlobal("fetch", STAND_IN_PAID.fetch);
    const bundleId = await seedLitBundle();
    const { evidenceEncryptedRoutes } = await import("../routes/evidence-encrypted.js");
    const app = await bareApp(async (a) => { await a.register(evidenceEncryptedRoutes); }, LIT_OWNER);
    const budget = await import("../services/paid-call-budget.js");
    budget.__resetPaidCallBudgetForTest();
    for (let i = 0; budget.reservePaidCall("lit_decrypt", `TEST_filler_${Math.floor(i / 15)}`).ok; i++);
    const res = await app.inject({ method: "POST", url: `/api/evidence/${bundleId}/lit-decrypt`, payload: { authSig: LIT_AUTH_SIG } });
    expect(res.statusCode, res.body).not.toBe(429);
    expect(STAND_IN_PAID.fetch).not.toHaveBeenCalled();
    await app.close();
  });
});
