/**
 * Rule b through the REAL gateway (createGateway, with apiGate): an attempt report stores
 * the principal the gate proved, never one the caller only claimed. The body claims an
 * identity in every field a caller could use for that (principal, principalHash, apiKeyId,
 * userId, operatorId, walletAddress, email, agentId). Sent with no credential, with a
 * made-up bearer and with a real key: the stored record names none of the claims.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLAIMS = {
  principal: "apiKey",
  principalHash: "f".repeat(64),
  apiKeyId: "TEST_claimed_key",
  userId: "TEST_claimed_user",
  operatorId: "TEST_claimed_operator",
  walletAddress: "0x" + "c".repeat(40),
  email: "claimed-person@example.invalid",
  agentId: "TEST_claimed_agent",
};
const CLAIM_VALUES = Object.values(CLAIMS).filter((v) => v !== "apiKey");
const claimedHashes = [
  ["apiKey", CLAIMS.apiKeyId],
  ["user", CLAIMS.userId],
  ["user", CLAIMS.operatorId],
  ["user", CLAIMS.walletAddress],
].map((p) => createHash("sha256").update(JSON.stringify(p)).digest("hex"));

let app: FastifyInstance;
let dir = "";
let file = "";
let seq = 0;
const SID = "7a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
const env = { db: process.env.PCC_DB_PATH, seed: process.env.PCC_SEED_DATA };

function records(): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === "attempt");
}

async function report(headers: Record<string, string>) {
  return app.inject({
    method: "POST",
    url: "/api/feedback",
    headers: { "x-forwarded-for": `10.77.0.${++seq}`, ...headers },
    payload: { kind: "attempt", sessionId: SID, seq, phase: "install", outcome: "failure", summary: "gate test", ...CLAIMS },
  });
}

function expectNoClaims(rec: Record<string, unknown>) {
  const text = JSON.stringify(rec);
  for (const v of CLAIM_VALUES) expect(text).not.toContain(v);
  for (const h of claimedHashes) expect(text).not.toContain(h);
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "pcc-attempt-gate-"));
  file = join(dir, "feedback.jsonl");
  process.env.PCC_DB_PATH = join(dir, "pcc.sqlite");
  process.env.PCC_SEED_DATA = "false";
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
}, 120_000);

afterAll(async () => {
  await app?.close();
  if (env.db === undefined) delete process.env.PCC_DB_PATH; else process.env.PCC_DB_PATH = env.db;
  if (env.seed === undefined) delete process.env.PCC_SEED_DATA; else process.env.PCC_SEED_DATA = env.seed;
  rmSync(dir, { recursive: true, force: true });
});

describe("attempt reports behind the real gate", () => {
  it("store a caller who is not signed in as anonymous, whatever the body claims", async () => {
    const res = await report({});
    expect(res.statusCode).toBe(201);
    const rec = records().at(-1)!;
    expect(rec.principal).toBe("anonymous");
    expect("principalHash" in rec).toBe(false);
    expectNoClaims(rec);
  });

  it("store a made-up bearer as anonymous or refuse it, and never store the claims", async () => {
    const before = records().length;
    const res = await report({ authorization: "Bearer made-up-token-77" });
    if (res.statusCode === 201) {
      const rec = records().at(-1)!;
      expect(rec.principal).toBe("anonymous");
      expect("principalHash" in rec).toBe(false);
      expectNoClaims(rec);
      expect(JSON.stringify(rec)).not.toContain("made-up-token-77");
    } else {
      expect(res.statusCode).toBe(401);
      expect(records().length).toBe(before);
    }
  });

  // POST /api/feedback is a public route: apiGate returns before it resolves a key
  // (middleware/api-gate.ts:317), so even a real key proves nothing here and the
  // report is stored as anonymous. Should that change, the stored principal must be
  // the proved key, never the claimed one.
  it("store a signed-in caller without any claimed identity", async () => {
    const p = await app.inject({ method: "POST", url: "/api/auth/provision", headers: { "x-forwarded-for": "10.77.1.1" }, payload: { email: "gate-reporter@example.invalid", name: "gate reporter" } });
    expect(p.statusCode).toBe(201);
    const key = p.json().api_key as string;
    const res = await report({ authorization: `Bearer ${key}` });
    expect(res.statusCode).toBe(201);
    const rec = records().at(-1)!;
    expect(["anonymous", "apiKey"]).toContain(rec.principal);
    if (rec.principal === "apiKey") expect(rec.principalHash).toMatch(/^[0-9a-f]{64}$/);
    else expect("principalHash" in rec).toBe(false);
    expectNoClaims(rec);
    expect(JSON.stringify(rec)).not.toContain(key);
  });
});
