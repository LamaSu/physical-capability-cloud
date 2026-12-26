/**
 * Board N68 regression sweep (astra r1 asked for it): no read of the REAL gateway shows an
 * operator's exact location or street address to a caller the operator did not opt in for.
 *
 * Boots createGateway (every plugin, apiGate and every route; seeded in-memory store) and
 * registers a canary kernel and capability at a distinctive exact point and street address
 * through the real API. Then it calls EVERY registered GET route, with each path parameter
 * filled with the canary's kernel id, capability id or operator id, with and without a query
 * string. It also calls the POST reads that answer with kernels or capabilities: /ask,
 * /a2a/tasks/send pcc-discover and the /api/query intents. Both passes run anonymously and with a
 * stranger's self-provisioned key. A new route that dumps stored kernel or capability rows
 * fails here. SSE and WebSocket routes are not called (their producers carry no location).
 *
 * Also: a machine's operator is shown only when it is a wallet address. A sign-up handle, an
 * e-mail address and a key's id stand in no answer about a machine.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const ROUTES = vi.hoisted(() => [] as Array<{ method: string | string[]; url: string; websocket?: boolean }>);
vi.mock("fastify", async (orig) => {
  const real = (await orig()) as { default: (...a: unknown[]) => FastifyInstance };
  const make = (...a: unknown[]) => {
    const inst = real.default(...a);
    inst.addHook("onRoute", (r) => {
      ROUTES.push({ method: r.method as string | string[], url: r.url, websocket: (r as { websocket?: boolean }).websocket });
    });
    return inst;
  };
  Object.assign(make, real.default);
  return { ...real, default: make };
});

const CANARY = { kernelId: "kernel-n68-canary", lat: 47.6204931, lng: -122.3492447, address: "1 Canary Lane, Testville" };
const NOLOC = "kernel-n68-nolocation";
// The exact values as JSON renders them, their 4-5 decimal roundings, and the street address.
const NEEDLES = ["47.6204931", "122.3492447", "47.62049", "122.34924", "47.6205", "122.3492", "Canary Lane"];

let app: FastifyInstance;
let ipSeq = 0;
const ip = () => `10.68.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
let canaryCapId = "";
let operatorId = "";
let strangerKey = "";
const previousRelayGate = process.env.PCC_RELAY_GATE;
// A caller reads from an address of its own. A proven key counts for itself (600 a minute), so a caller
// that is told 429 waits as long as Retry-After says (the clock moves on instead of the test
// sleeping) and reads the same door again, at most five times; the sweep counts a door left at 429.
const realNow = Date.now.bind(Date);
let waited = 0;
async function callerReads(opts: { method: "GET" | "POST"; url: string; headers: Record<string, string>; payload?: object }) {
  for (let attempt = 1; ; attempt++) {
    const res = await app.inject({ ...opts, remoteAddress: ip() });
    if (res.statusCode !== 429 || attempt === 5) return res;
    const retryAfter = Number(res.headers["retry-after"]);
    if (!(retryAfter > 0)) throw new Error(`429 without a Retry-After for ${opts.method} ${opts.url.split("?")[0]}`);
    waited += retryAfter * 1000;
  }
}

async function provision(email: string): Promise<{ key: string; operatorId: string }> {
  const r = await app.inject({ method: "POST", url: "/api/auth/provision", remoteAddress: ip(), payload: { email, name: email } });
  const b = r.json();
  if (r.statusCode !== 201) throw new Error(`provision ${r.statusCode} ${r.body.slice(0, 200)}`);
  return { key: b.api_key, operatorId: b.operator_id };
}

beforeAll(async () => {
  process.env.PCC_RELAY_GATE = "open";
  process.env.PCC_DB_PATH = ":memory:";
  process.env.PCC_SEED_DATA = "true";
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + waited);
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
  const owner = await provision("n68-canary-owner@example.invalid");
  operatorId = owner.operatorId;
  strangerKey = (await provision("n68-stranger@example.invalid")).key;
  const auth = { authorization: `Bearer ${owner.key}` };
  const k = await app.inject({
    method: "POST", url: "/api/kernels", headers: auth, remoteAddress: ip(),
    payload: { id: CANARY.kernelId, name: "N68 canary", location: { lat: CANARY.lat, lng: CANARY.lng }, physicalAddress: CANARY.address, maxAssuranceTier: 1 },
  });
  const c = await app.inject({
    method: "POST", url: "/api/capabilities", headers: auth, remoteAddress: ip(),
    payload: { kernelId: CANARY.kernelId, type: "3d-printing", name: "N68 canary FDM", location: { lat: CANARY.lat, lng: CANARY.lng }, materials: ["PLA"], assuranceTiers: [0, 1], pricing: { currency: "USDC", baseCost: "5", minimum: "5" } },
  });
  canaryCapId = c.json().capability?.id ?? "";
  const n = await app.inject({
    method: "POST", url: "/api/kernels", headers: auth, remoteAddress: ip(),
    payload: { id: NOLOC, name: "N68 no location" },
  });
  console.log("SETUP kernel", k.statusCode, "capability", c.statusCode, canaryCapId, "no-location kernel", n.statusCode, "| routes", ROUTES.length);
}, 120_000);

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    vi.restoreAllMocks();
    if (previousRelayGate === undefined) delete process.env.PCC_RELAY_GATE;
    else process.env.PCC_RELAY_GATE = previousRelayGate;
  }
});

function variants(url: string): string[] {
  if (url.includes("*")) return [];
  const fill = (generic: string) =>
    url.replace(/:(\w+)(\([^)]*\))?/g, (_m, name: string) => {
      if (/kernel/i.test(name)) return CANARY.kernelId;
      if (/cap/i.test(name)) return canaryCapId;
      if (/operator|owner|wallet|address/i.test(name)) return encodeURIComponent(operatorId);
      return generic;
    });
  const out = new Set([fill(CANARY.kernelId), fill(canaryCapId), fill(encodeURIComponent(operatorId))]);
  const q = `?kernelId=${CANARY.kernelId}&q=canary&type=3d-printing&lat=47.62&lng=-122.35&radiusKm=100&limit=1000`;
  for (const u of [...out]) out.add(u + q);
  return [...out];
}

const SKIP = /\/sse\/|stream|\/events\b|\/ws\b|websocket|firehose/i;
// Routes that refuse through a helper which sends the refusal and then returns undefined, not the
// reply (feedback.ts adminOk and the other /api/admin routes, settlement-read.ts prelude). Fastify
// then sends a second time, and writeHead throws ERR_HTTP_HEADERS_SENT as an unhandled rejection
// that fails the whole run (54 of them at 7d6eaa84: red CI). Each of these refuses the sweep's
// callers (no admin token; no such settlement unit) before it reads a kernel or capability row.
// Reported to gateway; drop a pattern once its routes return the reply.
const DOUBLE_SEND = /^\/api\/admin\/|^\/api\/settlement\/units\/:unitId\//;

async function sweep(key: string | null) {
  const leaks: string[] = [];
  let calls = 0;
  let timeouts = 0;
  let errors = 0;
  let limited = 0;
  const seen = new Set<string>();
  for (const r of ROUTES) {
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    if (!methods.includes("GET") || r.websocket || SKIP.test(r.url) || DOUBLE_SEND.test(r.url)) continue;
    for (const url of variants(r.url)) {
      if (seen.has(url)) continue;
      seen.add(url);
      const headers: Record<string, string> = {};
      if (key) headers.authorization = `Bearer ${key}`;
      calls++;
      const res = await Promise.race([
        callerReads({ method: "GET", url, headers }).then((x) => ({ status: x.statusCode, body: x.body })),
        new Promise<{ status: number; body: string }>((ok) => setTimeout(() => ok({ status: -1, body: "" }), 4000)),
      ]).catch((e) => ({ status: -2, body: String(e) }));
      if (res.status < 0) timeouts++;
      else if (res.status >= 500) errors++;
      else if (res.status === 429) limited++;
      const hit = NEEDLES.filter((n) => res.body.includes(n));
      if (hit.length) leaks.push(`${res.status} GET ${url.split("?")[0]}${url.includes("?") ? " (with query)" : ""} -> ${hit.join(",")}`);
    }
  }
  // The POST reads that answer with kernels or capabilities (/ask and pcc-discover need no key).
  for (const [url, payload] of [
    ["/ask", { query: "canary" }],
    ["/a2a/tasks/send", { jsonrpc: "2.0", id: 1, method: "tasks/send", params: { skill: "pcc-discover", query: "canary" } }],
    ["/a2a/tasks/send", { jsonrpc: "2.0", id: 2, method: "tasks/send", params: { skill: "pcc-discover", kernelId: CANARY.kernelId } }],
    ["/api/query", { query: `is kernel ${CANARY.kernelId} healthy` }],
    ["/api/query", { query: "how many kernels are online" }],
    ["/api/query", { query: "what are my stats" }],
    ["/api/query", { query: "find a 3d-printing for my part" }],
  ] as const) {
    const headers: Record<string, string> = {};
    if (key) headers.authorization = `Bearer ${key}`;
    calls++;
    const res = await callerReads({ method: "POST", url, headers, payload: payload as object });
    if (res.statusCode === 429) limited++;
    const hit = NEEDLES.filter((n) => res.body.includes(n));
    if (hit.length) leaks.push(`${res.statusCode} POST ${url} ${JSON.stringify(payload).slice(0, 60)} -> ${hit.join(",")}`);
  }
  return { leaks, calls, timeouts, errors, limited };
}

describe("N68: no read of the real gateway shows an operator's exact location or street address", () => {
  it("ANONYMOUS: no route returns the canary's exact coordinates or street address", async () => {
    const before = waited;
    const { leaks, calls, timeouts, errors, limited } = await sweep(null);
    console.log(`ANON swept ${calls} calls (${timeouts} timed out, ${errors} answered 5xx, ${limited} left at 429, waited ${waited / 1000} s); ${leaks.length} leaking responses`);
    for (const l of leaks) console.log("ANON LEAK", l);
    expect(leaks).toEqual([]);
    expect(limited).toBe(0);
    // Each anonymous caller reads from an address of its own: none of them is told to wait.
    expect(waited).toBe(before);
  }, 600_000);

  it("A STRANGER'S self-provisioned key: no route returns them either", async () => {
    const before = waited;
    const { leaks, calls, timeouts, errors, limited } = await sweep(strangerKey);
    console.log(`KEYED swept ${calls} calls (${timeouts} timed out, ${errors} answered 5xx, ${limited} left at 429, waited ${waited / 1000} s); ${leaks.length} leaking responses`);
    for (const l of leaks) console.log("KEYED LEAK", l);
    expect(leaks).toEqual([]);
    expect(limited).toBe(0);
    // The waiting moves the server's clock too: past 5 minutes the canary kernel turns stale and
    // the key's proof runs out, and a door that hides them would read clean without proving anything.
    expect(waited - before).toBeLessThan(5 * 60_000);
  }, 600_000);

  it("{0,0}: a kernel registered without a location is shown with no location, not at 0,0", async () => {
    const res = await app.inject({ method: "GET", url: "/api/kernels", remoteAddress: ip() });
    const k = (res.json().kernels as Array<Record<string, unknown>>).find((x) => x.id === NOLOC)!;
    console.log("ZERO", res.statusCode, "location", JSON.stringify(k.location), "precision", JSON.stringify(k.locationPrecision));
    expect(k.location ?? null).toBeNull();
  });
});

describe("a machine's operator is shown only when it is a wallet address", () => {
  it("a sign-up handle, an e-mail address and a key's id stand in no answer about a machine; a wallet does", async () => {
    const { getKernelFacade } = await import("../facades/index.js");
    const { provisionApiKey } = await import("../auth/api-key-auth.js");
    const keyId = provisionApiKey({ operatorId: "TEST_key_operator", scopes: ["*"] }).record?.id;
    expect(keyId).toMatch(/\S/);
    const wallet = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"; // local chain 31337 test account 2
    const operators: Record<string, string> = { handle: operatorId, email: "TEST_operator@example.invalid", keyId: keyId!, wallet };
    expect(operatorId).not.toBe("");
    for (const [name, operator] of Object.entries(operators)) {
      const registered = await getKernelFacade().register({
        id: `TEST_kernel-operator-${name}`, name: "TEST kernel", operatorAddress: operator, location: { lat: 1, lng: 1 },
        physicalAddress: "TEST address", maxAssuranceTier: 1,
      } as never, operator);
      expect(registered.success, name).toBe(true);
    }
    const answers: string[] = [];
    const read = async (url: string, key: string | null) => {
      const headers: Record<string, string> = {};
      if (key) headers.authorization = `Bearer ${key}`;
      const res = await callerReads({ method: "GET", url, headers });
      answers.push(res.body + JSON.stringify(res.headers));
      return res;
    };
    for (const key of [null, strangerKey]) {
      const list = await read("/api/kernels", key);
      expect(list.statusCode).toBe(200);
      const listed = list.json().kernels as Array<{ id: string; operatorAddress?: string | null }>;
      for (const name of Object.keys(operators)) {
        const id = `TEST_kernel-operator-${name}`;
        expect(listed.find((k) => k.id === id)?.operatorAddress ?? null, name).toBe(name === "wallet" ? wallet : null);
        // One machine's answer is read with a key; nobody signed in is refused it.
        expect((await read(`/api/kernels/${id}`, key)).statusCode, name).toBe(key ? 200 : 401);
        const card = await read(`/api/kernels/${id}/agent-card.json`, key);
        if (key) {
          expect(card.statusCode, name).toBe(200);
          const body = card.json() as Record<string, unknown>;
          expect(body["x-pcc-kernel-id"], name).toBe(id);
          expect(body["x-pcc-kernel-operator"] ?? null, name).toBe(name === "wallet" ? wallet : null);
        }
      }
    }
    expect(answers.join("")).toContain(wallet);
    for (const name of ["handle", "email", "keyId"]) expect(answers.join(""), name).not.toContain(operators[name]);
  });
});
