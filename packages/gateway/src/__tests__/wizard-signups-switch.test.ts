/**
 * The wizard's machine onboarding writes its registration under the same sign-up switch as
 * POST /api/onboard/register: while sign-ups are paused it writes nothing.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
vi.unmock("../services/feature-switches.js");
import { wizardRoutes, _clearSessionsForTesting } from "../routes/wizard.js";
import { initStore, closeStore, getRepos } from "../db.js";
import { setFeatureSwitch } from "../services/feature-switches.js";

let app: FastifyInstance;
beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: false });
  app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => { (req as unknown as { operatorId: string }).operatorId = "TEST_operator@example.com"; });
  await app.register(wizardRoutes);
  await app.ready();
});
afterAll(async () => { await app.close(); closeStore(); });
beforeEach(() => { _clearSessionsForTesting(); });

async function completeMachineOnboarding() {
  const created = await app.inject({ method: "POST", url: "/api/wizard/sessions", payload: { track: "machine-onboarding" } });
  const id = created.json().session.id as string;
  await app.inject({ method: "PUT", url: `/api/wizard/sessions/${id}/steps/0`, payload: { data: { name: "TEST printer", category: "3d-printer", manufacturer: "TEST", model: "TEST" } } });
  for (let i = 1; i < 7; i++) await app.inject({ method: "PUT", url: `/api/wizard/sessions/${id}/steps/${i}`, payload: { data: { [`field_${i}`]: `value_${i}` } } });
  const res = await app.inject({ method: "POST", url: `/api/wizard/sessions/${id}/complete` });
  return res.json().result as { success: boolean; executedSteps: Array<{ name: string; status: string; data?: Record<string, unknown> }> };
}

describe("wizard machine onboarding and the sign-up switch", () => {
  it("writes no registration while sign-ups are paused", async () => {
    setFeatureSwitch("signups", false, "TEST_admin");
    const before = getRepos().registrations.findAll().length;
    const result = await completeMachineOnboarding();
    expect(result.success).toBe(false);
    const step = result.executedSteps.find((s) => s.name === "build-registration");
    expect(step?.status).toBe("skipped");
    expect(step?.data?.registrationSubmitted).toBe(false);
    expect(getRepos().registrations.findAll().length).toBe(before);
  });

  it("writes the registration while sign-ups are on", async () => {
    setFeatureSwitch("signups", true, "TEST_admin");
    const result = await completeMachineOnboarding();
    expect(result.success).toBe(true);
    expect(result.executedSteps.find((s) => s.name === "build-registration")?.status).toBe("success");
  });
});
