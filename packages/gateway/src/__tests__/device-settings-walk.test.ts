/**
 * A machine's settings (adapterConfig: address, key, password) belong to its operator and stay
 * in the store. Every answer that carries a device row, to the operator, a stranger or nobody
 * signed in, carries no value of a settings field that can hold a secret, and the two
 * registrations say only that settings are stored.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ADMIN, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp } from "./helpers/caller-walk.js";
import { jobSubmitRoutes } from "../routes/job-submit.js";
import { setupRoutes } from "../routes/setup.js";
import { kernelRoutes } from "../routes/kernels.js";
import { getRepos } from "../db.js";

const K = "TEST-k-settings";
const SECRETS = {
  apiKey: "TEST_secret_api_key_value",
  password: "TEST_secret_password_value",
  username: "TEST_secret_username_value",
  token: "TEST_secret_token_value",
  url: "http://TEST_url_user:TEST_secret_password_in_url@127.0.0.1:5000/api",
};
const SECRET_TEXTS = ["TEST_secret_api_key_value", "TEST_secret_password_value", "TEST_secret_username_value", "TEST_secret_token_value", "TEST_secret_password_in_url", "TEST_url_user"];
const settings = { host: "127.0.0.1", port: 5000, ...SECRETS, auth: { password: SECRETS.password, token: SECRETS.token } };

let app: FastifyInstance;
beforeEach(async () => {
  app = await walkApp(jobSubmitRoutes, setupRoutes, kernelRoutes);
  seedKernel(K, OWNER);
});
afterEach(async () => { await closeWalkApp(app); });

const expectNoSecret = (what: string, body: string) => {
  for (const s of SECRET_TEXTS) expect(body, `${what} carries ${s}`).not.toContain(s);
};

describe("a device's settings never leave the store in an answer", () => {
  it("both registrations answer without the settings, and say that they are stored", async () => {
    const viaDevices = await app.inject({
      method: "POST", url: "/api/devices/register", headers: PROVEN(OWNER),
      payload: { kernelId: K, id: "TEST-dev-a", type: "machine", model: "TEST_model", adapterType: "octoprint", adapterConfig: settings },
    });
    expect(viaDevices.statusCode, viaDevices.body).toBeLessThan(300);
    expectNoSecret("POST /api/devices/register", viaDevices.body);
    expect(viaDevices.json().device.adapterConfigStored).toBe(true);

    const viaSetup = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: PROVEN(OWNER),
      payload: { kernelId: K, deviceId: "TEST-dev-b", type: "machine", model: "TEST_model", adapterType: "octoprint", adapterConfig: settings },
    });
    expect(viaSetup.statusCode, viaSetup.body).toBeLessThan(300);
    expectNoSecret("POST /api/setup/register-device", viaSetup.body);
    expect(viaSetup.json().device.adapterConfigStored).toBe(true);

    // A re-registration (the update path) answers the same way.
    const again = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: PROVEN(OWNER),
      payload: { kernelId: K, deviceId: "TEST-dev-b", type: "machine", model: "TEST_model", adapterType: "octoprint" },
    });
    expect(again.statusCode, again.body).toBe(200);
    expectNoSecret("POST /api/setup/register-device (update)", again.body);

    // The settings are stored for the machine's own runner.
    const stored = getRepos().kernels.findDeviceById("TEST-dev-a") as { adapterConfig?: string };
    expect(JSON.parse(String(stored.adapterConfig)).apiKey).toBe(SECRETS.apiKey);
  });

  it("the device lists answer the same fields to everybody, and no settings", async () => {
    await app.inject({
      method: "POST", url: "/api/devices/register", headers: ADMIN,
      payload: { kernelId: K, id: "TEST-dev-a", type: "machine", model: "TEST_model", adapterType: "octoprint", adapterConfig: settings },
    });
    for (const headers of [PROVEN(OWNER), PROVEN(STRANGER), ADMIN, NOBODY]) {
      for (const url of [`/api/devices/${K}`, `/api/kernels/${K}/devices`, `/api/kernels/${K}`]) {
        const res = await app.inject({ method: "GET", url, headers });
        expectNoSecret(`GET ${url}`, res.body);
        expect(res.body, `GET ${url}`).not.toContain("adapterConfig\"");
      }
    }
    const legacy = await app.inject({ method: "GET", url: `/api/devices/${K}`, headers: PROVEN(STRANGER) });
    const listed = await app.inject({ method: "GET", url: `/api/kernels/${K}/devices`, headers: PROVEN(STRANGER) });
    expect(legacy.json()).toEqual(listed.json());
  });
});

describe("a health check's error text carries no settings", () => {
  it("drops credentials inside an address and every stored settings value", async () => {
    const { withoutDeviceSettings } = await import("../facades/populators/kernel.populator.js");
    // The adapter's own error text, as Node's fetch writes it for an address with credentials.
    const text = `Request cannot be constructed from a URL that includes credentials: ${SECRETS.url} (token ${SECRETS.token})`;
    const clean = withoutDeviceSettings(text, JSON.stringify(settings));
    expectNoSecret("health details", String(clean));
    expect(clean).toContain("Request cannot be constructed");
    expect(withoutDeviceSettings("offline", null)).toBe("offline");
    expect(withoutDeviceSettings(null, JSON.stringify(settings))).toBeNull();
  });
});
