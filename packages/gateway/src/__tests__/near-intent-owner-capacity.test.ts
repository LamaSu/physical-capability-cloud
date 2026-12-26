/**
 * A full NEAR intent owner store refuses before the intent is sent to 1Click,
 * so no intent is ever created upstream without an owner who can read it.
 * The 1Click client is a stand-in that counts the intents it was asked to create.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const STAND_IN_oneClick = vi.hoisted(() => ({ submitted: 0, failNext: false }));

vi.mock("../contracts/near-client.js", async (importActual) => {
  const actual = await importActual<typeof import("../contracts/near-client.js")>();
  return {
    ...actual,
    submitOneClickIntent: async (req: { quoteId: string }) => {
      STAND_IN_oneClick.submitted += 1;
      if (STAND_IN_oneClick.failNext) {
        STAND_IN_oneClick.failNext = false;
        throw new Error("1Click /intent failed 500: TEST_upstream");
      }
      return { intentId: `TEST_intent_${STAND_IN_oneClick.submitted}`, quoteId: req.quoteId, status: "pending", createdAt: new Date(0).toISOString() };
    },
    getOneClickIntentStatus: async (intentId: string) => ({
      intentId, status: "pending", fromChain: "near", toChain: "base", fromAmount: "0", toAmount: "0", updatedAt: new Date(0).toISOString(),
    }),
  };
});

const { nearRoutes, __resetNearIntentOwners } = await import("../routes/near.js");

let app: FastifyInstance;
let caller = "TEST_key_a";

beforeEach(async () => {
  STAND_IN_oneClick.submitted = 0;
  STAND_IN_oneClick.failNext = false;
  __resetNearIntentOwners();
  caller = "TEST_key_a";
  app = Fastify({ logger: false });
  app.decorateRequest("apiKeyId", null);
  app.addHook("onRequest", async (req) => { (req as unknown as { apiKeyId: string }).apiKeyId = caller; });
  await app.register(nearRoutes);
  await app.ready();
});
afterEach(async () => { await app.close(); });

const submit = () => app.inject({ method: "POST", url: "/api/near/intent", payload: { quoteId: "TEST_quote", workflowId: "TEST_wf" } });

describe("NEAR intent owners", () => {
  it("a full owner store refuses before 1Click is asked, and the first owner still reads its intent", async () => {
    const first = (await submit()).json().intent.intentId as string;
    let refused: { statusCode: number; json(): Record<string, unknown> } | null = null;
    for (let i = 0; i <= 10_000 && !refused; i++) {
      const res = await submit();
      if (res.statusCode !== 200) refused = res;
    }
    expect(refused?.statusCode).toBe(503);
    expect(refused?.json().error).toBe("near_store_full");
    expect(STAND_IN_oneClick.submitted).toBe(10_000);
    expect((await app.inject({ method: "GET", url: `/api/near/intent/${first}` })).statusCode).toBe(200);
  }, 30_000);

  it("a failed submission gives its place back", async () => {
    STAND_IN_oneClick.failNext = true;
    expect((await submit()).statusCode).toBe(502);
    for (let i = 0; i < 10_000; i++) expect((await submit()).statusCode).toBe(200);
    expect((await submit()).json().error).toBe("near_store_full");
    expect(STAND_IN_oneClick.submitted).toBe(10_001);
  }, 30_000);
});
