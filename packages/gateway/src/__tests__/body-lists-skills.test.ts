/**
 * A skill's certifications are measured before the schema reads the registration: at most 64,
 * refused by the list's name, and the caller is asked first.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { skillsRoutes, _clearSkillsForTests } from "../routes/skills.js";

// Local chain 31337 public test account.
const TEST_OWNER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

function STAND_IN_apiGate(req: { headers: Record<string, unknown> }): void {
  const wallet = req.headers["x-test-wallet"];
  if (typeof wallet !== "string") return;
  Object.assign(req, { provenWallet: wallet, provenWalletVia: "siwe-session", provenWalletCarrier: "bearer-session", userId: wallet });
}

describe("a skill's certifications", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    for (const field of ["provenWallet", "provenWalletVia", "provenWalletCarrier", "userId", "operatorId", "apiKeyId"]) app.decorateRequest(field, null);
    app.addHook("onRequest", async (req) => STAND_IN_apiGate(req));
    await app.register(skillsRoutes);
    await app.ready();
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => { _clearSkillsForTests(); });

  const register = (certifications: unknown[], signedIn = true) => app.inject({
    method: "POST", url: "/api/skills/register", headers: signedIn ? { "x-test-wallet": TEST_OWNER } : {},
    payload: { name: "TEST_skill", description: "TEST_description", skillType: "TEST_type", hourlyRateUSD: 50,
      location: { lat: 37.7749, lng: -122.4194 }, weeklyAvailableHours: 40, certifications },
  });

  it("refuses 65 certifications, and 100,000, by the list's name in under 1 KB", async () => {
    for (const n of [65, 100_000]) {
      const res = await register(Array.from({ length: n }, () => 0));
      expect(res.statusCode).toBe(400);
      expect(res.body.length).toBeLessThan(1024);
      expect(res.json()).toMatchObject({ error: "invalid_body", field: "certifications", max: 64 });
      expect(res.json().message).toContain(`holds at most 64 entries; this one holds ${n}`);
    }
  });

  it("asks who the caller is before it reads the body", async () => {
    const res = await register(Array.from({ length: 100_000 }, () => 0), false);
    expect(res.statusCode).toBe(401);
  });

  it("reads 64 certifications", async () => {
    const res = await register(Array.from({ length: 64 }, (_, i) => `TEST_cert_${i}`));
    expect(res.statusCode).toBe(201);
    expect(res.json().certifications).toHaveLength(64);
  });
});
