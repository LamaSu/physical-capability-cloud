/**
 * SWF governance, walked with a stranger's wallet and with nobody signed in: a participant is
 * registered to the caller's proven wallet, a vote is cast only by that wallet, and only the
 * admin sets a vote's weight.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { swfRoutes } from "../routes/swf.js";

const TEST_ADMIN_KEY = "TEST_swf_admin_key";
const TEST_VOTER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; // local chain 31337, account 0
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1

/** Sets what apiGate would set for a signed-in wallet named by the test header. */
function STAND_IN_apiGate(req: FastifyRequest): void {
  const wallet = req.headers["x-test-wallet"];
  if (typeof wallet !== "string") return;
  Object.assign(req, { provenWallet: wallet, provenWalletVia: "siwe-session", provenWalletCarrier: "bearer-session", userId: wallet });
}

let app: FastifyInstance;
const ADMIN = { "x-admin-key": TEST_ADMIN_KEY };

beforeAll(async () => {
  process.env.PCC_ADMIN_KEY = TEST_ADMIN_KEY;
  app = Fastify({ logger: false });
  for (const field of ["provenWallet", "provenWalletVia", "provenWalletCarrier", "userId", "operatorId", "apiKeyId"]) {
    app.decorateRequest(field, null);
  }
  app.addHook("onRequest", async (req) => STAND_IN_apiGate(req));
  await app.register(swfRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  delete process.env.PCC_ADMIN_KEY;
});

async function participantAndProposal(): Promise<{ participantId: string; proposalId: string }> {
  // A proposer needs 30 days of tenure: register the participant 31 days ago.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() - 31 * 86_400_000);
  const reg = await app.inject({ method: "POST", url: "/api/swf/participants", headers: { "x-test-wallet": TEST_VOTER }, payload: { did: "did:TEST:voter", walletAddress: TEST_VOTER, role: "operator" } });
  vi.useRealTimers();
  expect(reg.statusCode, reg.body).toBe(201);
  const participantId = reg.json().participant.id as string;
  const prop = await app.inject({ method: "POST", url: "/api/swf/proposals", headers: ADMIN, payload: { proposer: participantId, title: "TEST", description: "TEST", proposedStrategy: { dividendPercent: 40, infrastructurePercent: 30, grantsPercent: 20, reservePercent: 10 } } });
  expect(prop.statusCode, prop.body).toBe(201);
  return { participantId, proposalId: prop.json().proposal.id as string };
}

const callers: Array<[string, Record<string, string>]> = [
  ["a stranger's wallet", { "x-test-wallet": TEST_STRANGER }],
  ["nobody signed in", {}],
];

describe("SWF participants and votes belong to the caller", () => {
  for (const [who, headers] of callers) {
    it(`refuses ${who} registering a participant under another wallet`, async () => {
      const res = await app.inject({ method: "POST", url: "/api/swf/participants", headers, payload: { did: "did:TEST:x", walletAddress: TEST_VOTER, role: "operator" } });
      expect(res.statusCode).toBe(403);
      expect(res.json().reason).toBe("participant_wallet_not_proven");
    });

    it(`refuses ${who} voting as another wallet's participant, and records no vote`, async () => {
      const { participantId, proposalId } = await participantAndProposal();
      const res = await app.inject({ method: "POST", url: `/api/swf/proposals/${proposalId}/vote`, headers, payload: { participantId, vote: "yes", weight: 1000 } });
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain(TEST_VOTER);
      const read = await app.inject({ method: "GET", url: `/api/swf/proposals/${proposalId}`, headers });
      expect(read.json().voteCount).toBe(0);
    });
  }

  it("lets the participant's own wallet vote, with weight 1 whatever the body says", async () => {
    const { participantId, proposalId } = await participantAndProposal();
    const res = await app.inject({ method: "POST", url: `/api/swf/proposals/${proposalId}/vote`, headers: { "x-test-wallet": TEST_VOTER }, payload: { participantId, vote: "yes", weight: 1000 } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().vote.weight).toBe(1);
  });

  it("keeps one participant per wallet: a second did under the same wallet is refused and adds no participant", async () => {
    const wallet = "0x90f79bf6eb2c4f870365e785982e1f101e93b906"; // local chain 31337, account 3
    const headers = { "x-test-wallet": wallet };
    const first = await app.inject({ method: "POST", url: "/api/swf/participants", headers, payload: { did: "did:TEST:one", walletAddress: wallet, role: "operator" } });
    expect(first.statusCode, first.body).toBe(201);
    const count = (await app.inject({ method: "GET", url: "/api/swf/participants" })).json().total as number;
    const again = await app.inject({ method: "POST", url: "/api/swf/participants", headers, payload: { did: "did:TEST:one", walletAddress: wallet, role: "operator" } });
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json().participant.id).toBe(first.json().participant.id);
    const second = await app.inject({ method: "POST", url: "/api/swf/participants", headers, payload: { did: "did:TEST:two", walletAddress: wallet, role: "operator" } });
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().reason).toBe("participant_exists_for_wallet");
    expect(second.body).not.toContain(wallet);
    expect((await app.inject({ method: "GET", url: "/api/swf/participants" })).json().total).toBe(count);
  });
});
