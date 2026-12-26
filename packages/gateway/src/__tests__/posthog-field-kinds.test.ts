/**
 * Every declared analytics field has a kind (services/posthog-service.ts EVENT_KINDS), and a value
 * leaves the gateway only when it fits that kind: an id in a form this server makes, a whole
 * number within bounds, a yes or no, or a word of a fixed list. A text is never sent; where it
 * mattered, only whether it was given or its length class is. Without a key nothing is sent and
 * the client package is not even loaded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const STAND_IN_sdk = vi.hoisted(() => ({ loaded: vi.fn(), constructed: vi.fn(), capture: vi.fn(), identify: vi.fn() }));
vi.mock("posthog-node", () => {
  STAND_IN_sdk.loaded();
  return {
    PostHog: class STAND_IN_PostHog {
      capture = STAND_IN_sdk.capture;
      identify = STAND_IN_sdk.identify;
      constructor() { STAND_IN_sdk.constructed(); }
    },
  };
});

const TEST_WALLET = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // local chain 31337 test account 1
const TEST_FREE_TEXT = "TEST_I could not find the button, please call me";
const BASE = { source: "gateway", environment: process.env.NODE_ENV };

type Service = typeof import("../services/posthog-service.js");

async function serviceWithKey(): Promise<Service> {
  vi.resetModules();
  vi.stubEnv("POSTHOG_API_KEY", "TEST_posthog_key");
  const service = await import("../services/posthog-service.js");
  service.initPostHog();
  await vi.waitFor(() => expect(STAND_IN_sdk.constructed).toHaveBeenCalled());
  return service;
}

const lastProps = () => (STAND_IN_sdk.capture.mock.calls.at(-1)?.[0] as { properties: Record<string, unknown> }).properties;
const lastId = () => (STAND_IN_sdk.capture.mock.calls.at(-1)?.[0] as { distinctId: string }).distinctId;

beforeEach(() => { for (const f of Object.values(STAND_IN_sdk)) f.mockClear(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("analytics field kinds", () => {
  it("without a key sends nothing and does not load the client package", async () => {
    vi.resetModules();
    vi.stubEnv("POSTHOG_API_KEY", "");
    vi.stubEnv("VITE_POSTHOG_KEY", "");
    const { initPostHog, trackServerEvent, identifyAgent } = await import("../services/posthog-service.js");
    initPostHog();
    await new Promise((resolve) => setTimeout(resolve, 200));
    trackServerEvent("feedback_filed", { http_status: 404 });
    identifyAgent("tr_0123456789abcdef", { first_stage: "provision" });
    // First in this file, so the package has not been loaded by an earlier test.
    expect(STAND_IN_sdk.loaded).not.toHaveBeenCalled();
    expect(STAND_IN_sdk.constructed).not.toHaveBeenCalled();
    expect(STAND_IN_sdk.capture).not.toHaveBeenCalled();
    expect(STAND_IN_sdk.identify).not.toHaveBeenCalled();
  });
  it("sends an ordinary number, a count and a word of the list unchanged", async () => {
    const { trackServerEvent } = await serviceWithKey();
    trackServerEvent("feedback_filed", { http_status: 404, log_count: 3, severity: "high", feedback_id: "fb-test1-abc123" });
    expect(lastProps()).toEqual({ http_status: 404, log_count: 3, severity: "high", feedback_id: "fb-test1-abc123", ...BASE });
  });

  it("does not send a further property, a word outside the list, a number out of bounds or a text", async () => {
    const { trackServerEvent } = await serviceWithKey();
    trackServerEvent("feedback_filed", {
      TEST_further: "TEST_value", severity: "TEST_urgent", http_status: 700, log_count: 2.5, feedback_id: TEST_FREE_TEXT,
    });
    expect(lastProps()).toEqual(BASE);
    trackServerEvent("attempt_reported", { duration_ms: -1, has_proposal: "TEST_yes", session_id: "TEST_Session 1" });
    expect(lastProps()).toEqual(BASE);
    trackServerEvent("operator_proved", { assuranceTier: 4, proofCount: "3" });
    expect(lastProps()).toEqual(BASE);
    expect(JSON.stringify(STAND_IN_sdk.capture.mock.calls)).not.toMatch(/TEST_(value|urgent|yes|Session|I could)/);
  });

  it("counts an unlisted word as other where the field allows it", async () => {
    const { trackServerEvent } = await serviceWithKey();
    trackServerEvent("feedback_filed", { type: "TEST_kind" });
    expect(lastProps()).toEqual({ type: "other", ...BASE });
  });

  it("sends whether a text was given and its length class, never the text", async () => {
    const { trackServerEvent } = await serviceWithKey();
    trackServerEvent("agent_report_filed", { confused_about: TEST_FREE_TEXT.repeat(20), last_error_code: "TEST_code", agent_kind: "" });
    expect(lastProps()).toEqual({ confused_about: "long", last_error_code: true, agent_kind: false, ...BASE });
    expect(JSON.stringify(STAND_IN_sdk.capture.mock.calls)).not.toContain("TEST_");
  });

  it("keeps the address filter as a second net behind the kinds", async () => {
    const { trackServerEvent, identifyAgent } = await serviceWithKey();
    trackServerEvent("request_fingerprint", { path: `/api/${TEST_WALLET}`, statusCode: 200 }); // fits the route kind
    expect(lastProps()).toEqual({ statusCode: 200, ...BASE });
    identifyAgent("tr_0123456789abcdef", { first_stage: "provision", first_route: "/api/203.0.113.7" });
    expect(STAND_IN_sdk.identify.mock.calls.at(-1)![0].properties).toEqual({ first_stage: "provision", kind: "agent_journey", ...BASE });
    expect(JSON.stringify([STAND_IN_sdk.capture.mock.calls, STAND_IN_sdk.identify.mock.calls])).not.toMatch(/0x70997970|203\.0\.113\.7/i);
  });

  it("sets a person property only when it fits its kind", async () => {
    const { identifyAgent } = await serviceWithKey();
    identifyAgent("tr_0123456789abcdef", { first_stage: "TEST_stage", first_route: "TEST route" });
    expect(STAND_IN_sdk.identify.mock.calls.at(-1)![0].properties).toEqual({ kind: "agent_journey", ...BASE });
  });

  it("does not send a caller's slug as an id, nor a caller's word as a hash", async () => {
    const { trackServerEvent } = await serviceWithKey();
    const slug = "jane-doe_5551234567";
    trackServerEvent("feedback_filed", { trace_id: slug, feedback_id: slug });
    expect(lastProps()).toEqual(BASE);
    trackServerEvent("job_submitted", { capabilityType: slug, kernelId: slug });
    expect(lastProps()).toEqual({ capabilityType: true, ...BASE });
    trackServerEvent("zk_proof_anchored", { proofId: slug, merkleRoot: "bobsmithlivesonoakstreet", txHash: TEST_WALLET.slice(2) });
    expect(lastProps()).toEqual({ proofId: true, ...BASE });
    trackServerEvent("operator_kernel_created", { kernel_id: slug }, slug);
    expect(lastProps()).toEqual(BASE);
    expect(lastId()).toBe("pcc-gateway");
    expect(JSON.stringify(STAND_IN_sdk.capture.mock.calls)).not.toMatch(/jane|bobsmith|70997970/i);
  });

  it("sends an id in the form this server makes it", async () => {
    const { trackServerEvent } = await serviceWithKey();
    trackServerEvent("feedback_filed", { trace_id: "tr_0123456789abcdef", feedback_id: "fb-mj3k2x1a-q8z4w0" });
    expect(lastProps()).toEqual({ trace_id: "tr_0123456789abcdef", feedback_id: "fb-mj3k2x1a-q8z4w0", ...BASE });
    const root = `0x${"ab".repeat(32)}`;
    trackServerEvent("zk_proof_anchored", { merkleRoot: root, txHash: root });
    expect(lastProps()).toEqual({ merkleRoot: root, txHash: root, ...BASE });
    trackServerEvent("evidence_archived", { cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi" });
    expect(lastProps()).toEqual({ cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi", ...BASE });
  });

  it("keeps a pseudonymous event's distinct id only in a form this server makes", async () => {
    const { trackServerEvent } = await serviceWithKey();
    trackServerEvent("request_fingerprint", { statusCode: 200 }, "security:0123456789abcdef");
    expect(lastId()).toBe("security:0123456789abcdef");
    trackServerEvent("onboarding_provision", {}, "tr_0123456789abcdef");
    expect(lastId()).toBe("tr_0123456789abcdef");
    trackServerEvent("onboarding_provision", {}, "TEST_Person Name");
    expect(lastId()).toBe("pcc-gateway");
    trackServerEvent("request_fingerprint", {}, "security:TEST_raw_address");
    expect(lastId()).toBe("pcc-gateway");
  });

});
