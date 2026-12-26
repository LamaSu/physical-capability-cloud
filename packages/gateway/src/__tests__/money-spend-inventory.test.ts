/**
 * Every place in the gateway that signs, sends a transaction, or orders at a paid service on
 * somebody's call has an entry in SERVER_SPEND_INVENTORY with its rule, and the scope checker
 * refuses an administrator's spend to everybody else before any handler runs.
 *
 * The write sites come from the reviewed write scanner (helpers/negative-proof-scan.ts, scanWrites);
 * the paid-service sites are the gateway's reads of a paid account key. A new site without an
 * entry fails here, and so does an entry whose site is gone.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { listRepoFiles, isTestPath, scanWrites } from "./helpers/negative-proof-scan.js";
import {
  PAID_SERVICE_ACCOUNT_KEYS, NOT_PAID_ACCOUNT_KEYS, SERVER_SPEND_INVENTORY, SERVER_SPEND_MONEY_PATHS,
} from "../services/server-spend.js";
import { PAID_CALL_LIMITS } from "../services/paid-call-budget.js";
import { apiGate } from "../middleware/api-gate.js";
import * as sc from "../middleware/scope-checker.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { generateApiKey } from "../auth/api-key-auth.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const GATEWAY_SRC = "packages/gateway/src/";
const TIMEOUT = 120_000;

const sitesOf = (kind: "write" | "env") =>
  new Set(SERVER_SPEND_INVENTORY.flatMap((e) => e.sites).filter((s) => (kind === "env") === s.includes("#env:")));

let runtimeFiles: string[];
let writeSites: Set<string>;
let envSites: Set<string>;
/** Every key the gateway reads whose name says it is an account's secret. */
let secretKeysRead: Set<string>;
/** The spend ids the gateway's code takes from the server-spend limits, by a literal id. */
let spendIdsTaken: Set<string>;
/** The paid-call budget places the gateway's code takes from, by a literal place. */
let budgetPlacesTaken: Set<string>;
const TAKE_SPEND = /\btakeServerSpend\(\s*"([a-z_]+)"/g;
const TAKE_BUDGET = /\b(?:reservePaidCall|reservePaidCallOrThrow|spendPaidCall|refusePaidEmbedding|countPaidEmbeddings)\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;
const SECRET_NAME = /process\.env\.([A-Z0-9_]*(?:API_KEY|API_KEY_ID|API_TOKEN|SECRET_KEY|PRIVATE_KEY|ORACLE_KEY))\b/g;

beforeAll(() => {
  runtimeFiles = listRepoFiles(REPO).filter((f) => f.startsWith(GATEWAY_SRC) && f.endsWith(".ts") && !isTestPath(f) && !f.endsWith(".d.ts"));
  writeSites = new Set(scanWrites(REPO, runtimeFiles).records.map((r) => `${r.file.slice(GATEWAY_SRC.length)}#${r.enclosing}`));
  envSites = new Set<string>();
  secretKeysRead = new Set<string>();
  spendIdsTaken = new Set<string>();
  budgetPlacesTaken = new Set<string>();
  for (const file of runtimeFiles) {
    const text = readFileSync(`${REPO}${file}`, "utf8");
    for (const m of text.matchAll(SECRET_NAME)) secretKeysRead.add(m[1]!);
    for (const m of text.matchAll(TAKE_SPEND)) spendIdsTaken.add(m[1]!);
    for (const m of text.matchAll(TAKE_BUDGET)) {
      // The embedding helpers count under "embeddings" without naming it at the call; the place is
      // reservePaidCall's first argument and spendPaidCall's last.
      if (/^(?:refusePaidEmbedding|countPaidEmbeddings)\(/.test(m[0])) budgetPlacesTaken.add("embeddings");
      const place = /^spendPaidCall\(/.test(m[0]) ? /"([a-z_]+)"\s*$/.exec(m[1]!) : /^\s*"([a-z_]+)"/.exec(m[1]!);
      if (place) budgetPlacesTaken.add(place[1]!);
    }
    for (const key of PAID_SERVICE_ACCOUNT_KEYS) {
      if (text.includes(`process.env.${key}`)) envSites.add(`${file.slice(GATEWAY_SRC.length)}#env:${key}`);
    }
  }
}, TIMEOUT);

describe("every server spend has a rule", () => {
  it("each signing site the write scanner finds in the gateway is named by an entry", () => {
    const named = sitesOf("write");
    expect([...writeSites].filter((site) => !named.has(site))).toEqual([]);
  });

  it("each read of a paid service's account key is named by an entry", () => {
    const named = sitesOf("env");
    expect([...envSites].filter((site) => !named.has(site))).toEqual([]);
  });

  it("each account secret the gateway reads is a paid service's key above, or one named as paying for nothing", () => {
    const known = new Set<string>([...PAID_SERVICE_ACCOUNT_KEYS, ...Object.keys(NOT_PAID_ACCOUNT_KEYS)]);
    expect([...secretKeysRead].filter((key) => !known.has(key)).sort()).toEqual([]);
    expect(PAID_SERVICE_ACCOUNT_KEYS.filter((key) => key in NOT_PAID_ACCOUNT_KEYS)).toEqual([]);
  });

  it("no entry names a site that no longer exists", () => {
    expect([...sitesOf("write")].filter((site) => !writeSites.has(site))).toEqual([]);
    expect([...sitesOf("env")].filter((site) => !envSites.has(site))).toEqual([]);
  });

  it("every entry names its rule, and only the listed places do not follow the one rule yet", () => {
    for (const entry of SERVER_SPEND_INVENTORY) {
      expect(["admin", "own_order", "worker", "settlement", "open"]).toContain(entry.rule);
      if (entry.rule === "worker") expect(entry.routes).toEqual([]);
      if (entry.refusedBy === "route") expect(entry.rule).toBe("admin");
    }
    expect(SERVER_SPEND_INVENTORY.filter((e) => e.rule === "open").map((e) => e.id).sort())
      .toEqual(["aggregator_cdp", "evidence_lit_decrypt", "evidence_search_embedding", "model_calls"]);
    // The money-ramp orders need the right to settle, which the scope checker alone grants.
    expect(SERVER_SPEND_INVENTORY.filter((e) => e.rule === "settlement").map((e) => [e.id, e.refusedBy]))
      .toEqual([["fiat_provider", "scope"]]);
    expect(new Set(SERVER_SPEND_INVENTORY.map((e) => e.id)).size).toBe(SERVER_SPEND_INVENTORY.length);
  });

  it("every entry that names an account key or a send is limited, the administrator's, a worker's or behind the right to settle; any other says why it costs nothing", () => {
    const unexplained = SERVER_SPEND_INVENTORY.filter((e) =>
      e.sites.length > 0 && !e.limited && !["admin", "worker", "settlement"].includes(e.rule)
      && !(typeof e.costsNothingBecause === "string" && e.costsNothingBecause.trim().length > 0));
    expect(unexplained.map((e) => e.id)).toEqual([]);
    // Nothing open stays without a limit.
    expect(SERVER_SPEND_INVENTORY.filter((e) => e.rule === "open" && !e.limited && !e.costsNothingBecause).map((e) => e.id)).toEqual([]);
    // A reason is only for an entry that needs one.
    expect(SERVER_SPEND_INVENTORY.filter((e) => e.costsNothingBecause !== undefined && (e.limited || e.rule !== "own_order" && e.rule !== "open")).map((e) => e.id)).toEqual([]);
  });

  it("each entry that says it is limited has a place in the code that takes from the limit under its id, or from the budget under its places", () => {
    expect(spendIdsTaken.size).toBeGreaterThan(0);
    expect(budgetPlacesTaken.size).toBeGreaterThan(0);
    const missing: string[] = [];
    for (const e of SERVER_SPEND_INVENTORY.filter((x) => x.limited)) {
      if (e.paidCallPlaces) {
        expect(e.paidCallPlaces.length).toBeGreaterThan(0);
        for (const place of e.paidCallPlaces) {
          expect(Object.keys(PAID_CALL_LIMITS)).toContain(place);
          if (!budgetPlacesTaken.has(place)) missing.push(`${e.id}:${place}`);
        }
      } else if (!spendIdsTaken.has(e.id)) missing.push(e.id);
    }
    expect(missing).toEqual([]);
  });

  it("each place in the code that takes from the limit or the budget belongs to an entry that says it is limited", () => {
    const limitedIds = new Set(SERVER_SPEND_INVENTORY.filter((e) => e.limited && !e.paidCallPlaces).map((e) => e.id));
    const limitedPlaces = new Set(SERVER_SPEND_INVENTORY.filter((e) => e.limited).flatMap((e) => e.paidCallPlaces ?? []));
    expect([...spendIdsTaken].filter((id) => !limitedIds.has(id)).sort()).toEqual([]);
    expect([...budgetPlacesTaken].filter((place) => !limitedPlaces.has(place)).sort()).toEqual([]);
    // Every budget place is some entry's, so none is spent without the inventory knowing.
    expect(Object.keys(PAID_CALL_LIMITS).filter((place) => !limitedPlaces.has(place)).sort()).toEqual([]);
  });
});

describe("the scope checker refuses an administrator's spend to everybody else", () => {
  let app: FastifyInstance;
  const reached: string[] = [];
  const adminRoutes = SERVER_SPEND_INVENTORY.filter((e) => e.rule === "admin" && e.refusedBy !== "route").flatMap((e) => e.routes);
  const UNLISTED = SERVER_SPEND_MONEY_PATHS.map((prefix) => `${prefix}TEST_unlisted`);

  function key(scopes: string[]): string {
    const k = generateApiKey();
    getRepos().apiKeys.insert({
      id: randomUUID(), keyHash: k.keyHash, keyPrefix: k.keyPrefix, operatorId: "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8F",
      name: "TEST_spend_key", description: null, scopes: JSON.stringify(scopes), rateLimit: "1000/hour",
      usageCount: "0", createdAt: new Date().toISOString(), expiresAt: null, metadata: null, publicKey: null,
    });
    return k.rawKey;
  }
  function session(): string {
    const token = randomUUID();
    const now = new Date().toISOString();
    getRepos().sessions.insert({
      id: randomUUID(), walletAddress: "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720", token, createdAt: now,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lastActiveAt: now,
    });
    return token;
  }
  const concrete = (path: string) => path.replace(/:[A-Za-z]+/g, "TEST_id").replace("/**", "/TEST_any");

  beforeAll(async () => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    initStore({ seed: true });
    sc.__resetScopeCacheForTests();
    app = Fastify({ logger: false });
    app.decorateRequest("userId", null);
    app.decorateRequest("apiKeyId", null);
    app.decorateRequest("operatorId", null);
    await app.register(apiGate);
    await app.register(sc.scopeChecker);
    const seen = new Set<string>();
    for (const route of [...adminRoutes, ...UNLISTED.map((path) => ({ method: "POST", path }))]) {
      const id = `${route.method} ${concrete(route.path)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      app.route({ method: route.method as "POST", url: concrete(route.path), handler: async () => { reached.push(id); return { reached: true }; } });
    }
    await app.ready();
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
    closeStore();
    sc.__resetScopeCacheForTests();
    vi.unstubAllEnvs();
  });

  it("a stranger's wallet session, a self-service key and an operator key never reach an administrator's spend; nobody signed in gets 401", async () => {
    const callers = {
      session: { authorization: `Bearer ${session()}` },
      selfService: { authorization: `Bearer ${key([...sc.SELF_SERVICE_KEY_SCOPES])}` },
      operator: { authorization: `Bearer ${key(["operator", "requestor", "agent"])}` },
    };
    for (const route of adminRoutes) {
      for (const [who, headers] of Object.entries(callers)) {
        const res = await app.inject({ method: route.method as "POST", url: concrete(route.path), headers, payload: {} });
        expect({ who, route: route.path, status: res.statusCode }).toEqual({ who, route: route.path, status: 403 });
      }
      const nobody = await app.inject({ method: route.method as "POST", url: concrete(route.path), payload: {} });
      expect({ route: route.path, status: nobody.statusCode }).toEqual({ route: route.path, status: 401 });
    }
    expect(reached).toEqual([]);
  });

  it("an administrator's key passes the scope checker to every administrator's spend", async () => {
    const headers = { authorization: `Bearer ${key(["admin"])}` };
    for (const route of adminRoutes) {
      const res = await app.inject({ method: route.method as "POST", url: concrete(route.path), headers, payload: {} });
      expect({ route: route.path, status: res.statusCode }).toEqual({ route: route.path, status: 200 });
    }
  });

  it("a write under a spend's money path that has no rule is refused, even to an operator key", async () => {
    const headers = { authorization: `Bearer ${key(["operator", "requestor", "agent"])}` };
    reached.length = 0;
    for (const url of UNLISTED) {
      const res = await app.inject({ method: "POST", url, headers, payload: {} });
      expect({ url, status: res.statusCode }).toEqual({ url, status: 403 });
    }
    expect(reached).toEqual([]);
  });
});
