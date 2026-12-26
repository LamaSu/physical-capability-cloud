/**
 * The server names itself from one place (services/public-origin.ts): started with
 * another public address, the agent card, the A2A answers, a capability's links and
 * an operator's status name that address and no other one, read when they answer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { actAsAdmin } from "./helpers/act-as-admin.js";
import { initStore, closeStore, getStore, getRepos } from "../db.js";
import { schema } from "@pcc/store";
import { wellKnownRoutes } from "../routes/well-known.js";
import { a2aTasksRoutes, __resetA2ATasksForTest } from "../routes/a2a-tasks.js";
import { capabilityRoutes } from "../routes/capabilities.js";
import { operatorStatusRoutes } from "../routes/operator-status.js";

const { shopKernels, capabilities } = schema;

const TEST_PUBLIC_URL = "http://127.0.0.2:4599";
const TEST_OPERATOR = "0xtest-public-origin";
const TEST_KERNEL = "kernel-test-public-origin";
const TEST_CAPABILITY = "cap-test-public-origin";
/**
 * Vocabulary names, not addresses of this server: the TD context, the PCC TD namespace, the
 * ERC-8004 registration type, and the ActivityStreams and A2A contexts of the agent descriptions.
 */
const VOCABULARY = [
  "https://www.w3.org/2022/wot/td/v1.1",
  "https://capability.network/ns/td#",
  "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
  "https://www.w3.org/ns/activitystreams",
  "https://google.github.io/A2A/ns#agentCard",
];
/** Hosts of others that an answer may load from (the button's script library), never this server. */
const OTHERS = new Set(["https://unpkg.com"]);

let app: FastifyInstance;

/** Every scheme://host[:port] an answer names, apart from the vocabulary names. */
function originsIn(body: string): Set<string> {
  let text = body;
  for (const v of VOCABULARY) text = text.split(v).join("");
  return new Set(text.match(/https?:\/\/[A-Za-z0-9.\-]+(?::\d+)?/g) ?? []);
}

function expectOnlyPublicOrigin(what: string, body: string): void {
  const origins = [...originsIn(body)].filter((o) => !OTHERS.has(o));
  expect(origins, what).toEqual([TEST_PUBLIC_URL]);
}

beforeAll(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_A2A_AUTH_DISABLED", "true");
  vi.stubEnv("PCC_PUBLIC_URL", "");
  vi.stubEnv("PCC_GATEWAY_URL", "");
  initStore({ seed: false });
  const { db } = getStore();
  const now = new Date().toISOString();
  db.insert(shopKernels).values({
    id: TEST_KERNEL, name: "TEST kernel", operatorAddress: TEST_OPERATOR, location: { lat: 0, lng: 0 },
    physicalAddress: "test", maxAssuranceTier: 2, publicKey: "TEST_key", reputation: 0, totalJobsCompleted: 0,
    status: "online", registeredAt: now, lastHeartbeat: now, version: "1.0.0",
  } as any).run();
  db.insert(capabilities).values({
    id: TEST_CAPABILITY, kernelId: TEST_KERNEL, type: "fdm", name: "TEST FDM", description: "TEST capability",
    materials: ["PLA"], assuranceTiers: [0, 1], pricing: { currency: "USDC", baseCost: "10", minimum: "5" },
    location: { lat: 0, lng: 0 }, queueDepth: 0, availability: {}, sla: null,
  } as any).run();
  __resetA2ATasksForTest();
  app = Fastify({ logger: false });
  actAsAdmin(app);
  await app.register(wellKnownRoutes);
  await app.register(a2aTasksRoutes);
  await app.register(capabilityRoutes);
  await app.register(operatorStatusRoutes);
  await app.ready();
  // Set after the routes are loaded and registered: each answer reads it when it answers.
  vi.stubEnv("PCC_PUBLIC_URL", TEST_PUBLIC_URL);
}, 120000);

afterAll(async () => {
  await app?.close();
  closeStore();
  vi.unstubAllEnvs();
});

describe("answers name the configured public address only", () => {
  it("the agent card and a kernel's agent card", async () => {
    for (const url of ["/.well-known/agent-card.json", `/api/kernels/${TEST_KERNEL}/agent-card.json`]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(200);
      expect(res.body).toContain(`${TEST_PUBLIC_URL}/a2a/tasks/send`);
      expectOnlyPublicOrigin(url, res.body);
    }
  });

  it("the registration file and the agent descriptions", async () => {
    for (const url of ["/.well-known/agent-registration.json", "/.well-known/agent-descriptions"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toContain(TEST_PUBLIC_URL);
      expectOnlyPublicOrigin(url, res.body);
    }
  });

  it("an A2A answer: the published integration's agent card", async () => {
    const wallet = `0x${"a7".repeat(20)}`;
    const token = randomUUID();
    const now = new Date();
    getRepos().sessions.insert({
      id: randomUUID(), walletAddress: wallet, token, createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 3_600_000).toISOString(), lastActiveAt: now.toISOString(),
    });
    const res = await app.inject({
      method: "POST", url: "/a2a/tasks/send",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      payload: {
        jsonrpc: "2.0", id: "TEST_rpc", method: "tasks/send",
        params: { skill: "pcc-author-integration", params: { lane: "human", name: "TEST Diner", type: "make_test_origin", description: "TEST", operatorAddress: TEST_OPERATOR } },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.result?.state).toBe("COMPLETED");
    expect(res.body).toContain(`${TEST_PUBLIC_URL}/api/kernels/`);
    expectOnlyPublicOrigin("a2a tasks/send", res.body);
  });

  it("a capability's links: its button and its Thing Description", async () => {
    for (const url of [`/api/capabilities/${TEST_CAPABILITY}/button?format=json`, `/api/capabilities/${TEST_CAPABILITY}/td`]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(200);
      expect(res.body).toContain(TEST_PUBLIC_URL);
      expectOnlyPublicOrigin(url, res.body);
    }
  });

  it("an operator's status", async () => {
    const res = await app.inject({ method: "GET", url: `/api/operators/${TEST_OPERATOR}/status` });
    expect(res.statusCode).toBe(200);
    expect(res.json().agentCardUrls).toContain(`${TEST_PUBLIC_URL}/api/kernels/${TEST_KERNEL}/agent-card.json`);
    expectOnlyPublicOrigin("operator status", res.body);
  });
});

describe("through createGateway", () => {
  it("the OpenAPI document names the public address as its server and payment discovery", async () => {
    const { createGateway } = await import("../server.js");
    const gateway = (await createGateway(0)).app as unknown as FastifyInstance;
    try {
      await gateway.ready();
      const res = await gateway.inject({ method: "GET", url: "/openapi.json" });
      expect(res.statusCode).toBe(200);
      const spec = res.json();
      expect(spec.servers).toEqual([{ url: TEST_PUBLIC_URL }]);
      expect(spec["x-payment-info"].discovery).toBe(`${TEST_PUBLIC_URL}/api/x402/routes`);
    } finally {
      await gateway.close();
    }
  }, 180000);
});
