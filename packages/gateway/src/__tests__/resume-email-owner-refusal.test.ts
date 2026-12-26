/**
 * A machine registered with an e-mail address (an older key whose operator id is that address) has no wallet. When it is stopped, its own key may
 * not start it again; the refusal must name what that person can really do (ask the administrator
 * of this server), without internal names. The administrator's secret together with an API key
 * starts it again.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { schema, eq } from "@pcc/store";
import { apiGate } from "../middleware/api-gate.js";
import { kernelRoutes } from "../routes/kernels.js";
import { operatorRoutes } from "../routes/operator.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { initStore, closeStore, getStore } from "../db.js";

const PREV_DB = process.env.PCC_DB_PATH;
const PREV_ADMIN = process.env.PCC_ADMIN_KEY;
const ADMIN = "TEST_resume-admin-secret";
const KERNEL = "TEST_kernel-email-owner";

let app: FastifyInstance;
let ownerKey = "";

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const stopped = () => {
  const row = getStore().db.select().from(schema.operatorPolicies).where(eq(schema.operatorPolicies.kernelId, KERNEL)).get();
  return (row?.policy as { emergencyStop?: boolean } | undefined)?.emergencyStop;
};
const post = (url: string, headers: Record<string, string>) =>
  app.inject({ method: "POST", url, headers, payload: { kernelId: KERNEL } });

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  process.env.PCC_ADMIN_KEY = ADMIN;
  closeStore();
  initStore({ seed: true });
  app = Fastify({ logger: false });
  await app.register(apiGate);
  await app.register(kernelRoutes);
  await app.register(operatorRoutes);
  await app.ready();
  // An older key registered with an e-mail address: its operator id is that address, never a wallet.
  ownerKey = provisionApiKey({ operatorId: "TEST_workshop@example.test", name: "TEST_email-owner", scopes: ["*"] }).rawKey;
  const reg = await app.inject({
    method: "POST", url: "/api/kernels", headers: bearer(ownerKey),
    payload: { id: KERNEL, name: "TEST e-mail machine", location: { lat: 1, lng: 1 }, physicalAddress: "TEST_1 Street" },
  });
  expect(reg.statusCode).toBe(201);
}, 60_000);

afterAll(async () => {
  await app.close();
  closeStore();
  if (PREV_DB === undefined) delete process.env.PCC_DB_PATH;
  else process.env.PCC_DB_PATH = PREV_DB;
  if (PREV_ADMIN === undefined) delete process.env.PCC_ADMIN_KEY;
  else process.env.PCC_ADMIN_KEY = PREV_ADMIN;
});

describe("starting a stopped machine that was registered with an e-mail address", () => {
  it("its own key is refused with words that name the administrator and no internal name", async () => {
    expect((await post("/api/operator/emergency-stop", bearer(ownerKey))).statusCode).toBe(200);
    expect(stopped()).toBe(true);
    const res = await post("/api/operator/emergency-resume", bearer(ownerKey));
    expect(res.statusCode).toBe(403);
    const message = String(res.json().message);
    expect(message).toContain("ask the administrator of this server");
    expect(message).toContain("the admin secret together with an API key");
    expect(message).not.toContain("WP-A");
    expect(stopped()).toBe(true);
  });

  it("the administrator's secret together with an API key starts it again", async () => {
    expect(stopped()).toBe(true);
    const res = await post("/api/operator/emergency-resume", { ...bearer(ownerKey), "x-admin-key": ADMIN });
    expect(res.statusCode).toBe(200);
    expect(stopped()).toBe(false);
  });
});
