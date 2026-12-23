/**
 * Tests for the /api/onboard/registrations/:id/prove endpoint.
 *
 * Covers:
 *   - bundleHash format validation (valid/invalid/short)
 *   - event timestamp validation (future, stale, valid)
 *   - assurance tier classification (0, 1, 2)
 *   - auditService.log called on prove
 *   - rejected registration cannot be proved
 *   - already-active registration returns error
 *
 * ALL external calls (PostHog, pipelineTelemetry, auditService) are mocked.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { onboardRoutes } from "../routes/onboard.js";
import { initStore, closeStore, getRepos } from "../db.js";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("../services/posthog-service.js", () => ({
  trackServerEvent: vi.fn(),
}));

vi.mock("../services/audit-service.js", () => ({
  auditService: {
    log: vi.fn(),
    query: vi.fn().mockReturnValue([]),
    stats: vi.fn().mockReturnValue([]),
  },
}));

vi.mock("../telemetry.js", () => ({
  pipelineTelemetry: {
    emit: vi.fn(),
    getTimeline: vi.fn().mockReturnValue([]),
    getStats: vi.fn().mockReturnValue({}),
  },
}));

// ---------------------------------------------------------------------------
// App builder
// ---------------------------------------------------------------------------

async function buildApp(): Promise<FastifyInstance> {
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: true });

  const app = Fastify({ logger: false });
  await app.register(onboardRoutes);
  await app.ready();
  return app;
}

// ---------------------------------------------------------------------------
// Helper: create a registration and return its ID
// ---------------------------------------------------------------------------

async function registerMachine(app: FastifyInstance, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/onboard/register",
    payload: {
      name: "Test Printer",
      category: "fdm",
      manufacturer: "Test Co",
      model: "TestBot 9000",
      ...overrides,
    },
  });
  expect(res.statusCode).toBe(200);
  return res.json().registration.id;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ADMIN_SECRET = "synthetic-n345-prove-admin";
const VALID_BUNDLE_HASH = "sha256:abc123def456abc123def456abc123def456abc123";
const VALID_DEVICE_HEALTH = { status: "idle", model: "TestBot 9000", firmware: "1.0" };
const EVIDENCE_RECORDED_MESSAGE = "Evidence recorded for review. It does not approve, activate or verify the registration: an admin approves and activates it, and readiness counts as verified only after a completed run whose evidence verifies against the kernel's registered signing key.";
// Large enough base64 to exceed 1KB threshold (need >1365 chars of base64 for ~1024 bytes)
const VALID_PHOTO = "A".repeat(2000);

function makeRecentTimestamp(): string {
  return new Date(Date.now() - 5 * 60 * 1000).toISOString(); // 5 minutes ago
}

function makeFutureTimestamp(): string {
  return new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes in future
}

function makeStaleTimestamp(): string {
  return new Date(Date.now() - 90 * 60 * 1000).toISOString(); // 90 minutes ago
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Prove Endpoint", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("PCC_ADMIN_KEY", ADMIN_SECRET);
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    closeStore();
    vi.unstubAllEnvs();
  });

  // ── bundleHash validation ─────────────────────────────────────────────────

  describe("bundleHash validation", () => {
    it("accepts a valid bundleHash (starts with sha256: and 40+ chars)", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: VALID_BUNDLE_HASH,
            events: [
              { type: "execution_completed", timestamp: makeRecentTimestamp(), payload: { jobType: "test" } },
            ],
            deviceHealth: VALID_DEVICE_HEALTH,
          },
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.autoApproved).toBe(false);
    });

    it("rejects a bundleHash that does not start with 'sha256:'", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: "md5:abc123def456abc123def456abc123def456abc123",
          },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("invalid_bundle_hash");
    });

    it("rejects a bundleHash that is too short (< 40 chars)", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: "sha256:short",
          },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("invalid_bundle_hash");
    });

    it("rejects an obviously fake/short bundleHash", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: "fake",
          },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("invalid_bundle_hash");
    });
  });

  // ── event timestamp validation ─────────────────────────────────────────────

  describe("event timestamp validation", () => {
    it("rejects events with timestamps in the future", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: VALID_BUNDLE_HASH,
            events: [
              { type: "execution_completed", timestamp: makeFutureTimestamp(), payload: {} },
            ],
          },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("future_event_timestamp");
    });

    it("rejects events with timestamps older than 1 hour", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: VALID_BUNDLE_HASH,
            events: [
              { type: "execution_completed", timestamp: makeStaleTimestamp(), payload: {} },
            ],
          },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("stale_event_timestamp");
    });

    it("accepts events with recent valid timestamps", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: VALID_BUNDLE_HASH,
            events: [
              { type: "execution_completed", timestamp: makeRecentTimestamp(), payload: {} },
            ],
            deviceHealth: VALID_DEVICE_HEALTH,
          },
        },
      });

      // Should not fail on timestamps
      expect(res.statusCode).not.toBe(400);
    });

    it("rejects events with invalid ISO timestamp strings", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: VALID_BUNDLE_HASH,
            events: [
              { type: "execution_completed", timestamp: "not-a-timestamp", payload: {} },
            ],
          },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("invalid_event_timestamp");
    });
  });

  // ── assurance tier classification ─────────────────────────────────────────

  describe("assurance tier classification", () => {
    it("assigns tier 0 for deviceHealth only (no bundleHash, no photo)", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            deviceHealth: VALID_DEVICE_HEALTH,
          },
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.assuranceTier).toBe(0);
      // Should have a tier warning
      expect(body.warning).toContain("Self-attested only");
    });

    it("assigns tier 1 for bundleHash + events with execution_completed", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: VALID_BUNDLE_HASH,
            events: [
              { type: "execution_completed", timestamp: makeRecentTimestamp(), payload: { jobType: "test" } },
            ],
          },
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.assuranceTier).toBe(1);
    });

    it("assigns tier 1 for bundleHash + events with camera_snapshot", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: VALID_BUNDLE_HASH,
            events: [
              { type: "camera_snapshot", timestamp: makeRecentTimestamp(), payload: { description: "test" } },
            ],
          },
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.assuranceTier).toBe(1);
    });

    it("assigns tier 2 for photo + deviceHealth + events", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            photoBase64: VALID_PHOTO,
            deviceHealth: VALID_DEVICE_HEALTH,
            events: [
              { type: "execution_completed", timestamp: makeRecentTimestamp(), payload: {} },
            ],
          },
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.assuranceTier).toBe(2);
    });

    it("prefers tier 2 over tier 1 when all evidence is present", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            photoBase64: VALID_PHOTO,
            deviceHealth: VALID_DEVICE_HEALTH,
            bundleHash: VALID_BUNDLE_HASH,
            events: [
              { type: "execution_completed", timestamp: makeRecentTimestamp(), payload: {} },
            ],
          },
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.assuranceTier).toBe(2);
    });
  });

  // ── audit logging ─────────────────────────────────────────────────────────

  describe("audit logging", () => {
    it("calls auditService.log on successful prove", async () => {
      const { auditService } = await import("../services/audit-service.js");
      const regId = await registerMachine(app);

      await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            deviceHealth: VALID_DEVICE_HEALTH,
          },
        },
      });

      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "operator.proved",
          action: "prove",
          resourceType: "registration",
          resourceId: regId,
        }),
      );
    });

    it("includes evidence and assurance tier in audit metadata", async () => {
      const { auditService } = await import("../services/audit-service.js");
      const regId = await registerMachine(app);
      vi.clearAllMocks();

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: VALID_BUNDLE_HASH,
            ipfsCid: "bafy-test-evidence",
            events: [
              { type: "execution_completed", timestamp: makeRecentTimestamp(), payload: {} },
            ],
          },
        },
      });

      expect(res.statusCode).toBe(200);
      expect(auditService.log).toHaveBeenCalledTimes(1);
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "operator.proved",
          metadata: {
            autoApproved: false,
            assuranceTier: 1,
            evidenceBundleHash: VALID_BUNDLE_HASH,
            evidenceIpfsCid: "bafy-test-evidence",
            proofs: res.json().proofs,
            proofCount: 2,
            provedAt: expect.any(String),
          },
        }),
      );
    });
  });

  // ── status guards ─────────────────────────────────────────────────────────

  describe("status guards", () => {
    it("returns 400 for a registration in 'rejected' status", async () => {
      const regId = await registerMachine(app);

      // Force the registration into 'rejected' status. The /reject route
      // requires admin auth (requireAdmin middleware), which this isolated
      // test deliberately does not configure — we go straight through the
      // repo so the test stays decoupled from the admin key wiring.
      getRepos().registrations.updateStatus(regId, "rejected", {
        description: "REJECTED: Policy violation",
      });

      // Now try to prove it
      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: { deviceHealth: VALID_DEVICE_HEALTH },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("rejected");
    });

    it("returns 400 for an already 'active' registration", async () => {
      const regId = await registerMachine(app);

      getRepos().registrations.updateStatus(regId, "active");

      // Active registrations still refuse evidence recording.
      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: { deviceHealth: VALID_DEVICE_HEALTH },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("already_active");
    });

    it("returns 404 for an unknown registration ID", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/onboard/registrations/nonexistent-reg-id/prove",
        payload: {
          evidence: { deviceHealth: VALID_DEVICE_HEALTH },
        },
      });

      expect(res.statusCode).toBe(404);
    });
  });

  // ── insufficient evidence ─────────────────────────────────────────────────

  describe("evidence requirements", () => {
    it("returns 400 when no evidence body is provided", async () => {
      const regId = await registerMachine(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {},
      });

      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("evidence_required");
    });

    it("returns 422 when evidence doesn't meet minimum requirements", async () => {
      const regId = await registerMachine(app);

      // bundleHash without events and no deviceHealth/photo → insufficient
      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: {
          evidence: {
            bundleHash: VALID_BUNDLE_HASH,
            // no events, no deviceHealth, no photo
          },
        },
      });

      expect(res.statusCode).toBe(422);
      const body = res.json();
      expect(body.error).toBe("insufficient_evidence");
      expect(body.message).toBe("Evidence did not meet the minimum requirements to be recorded.");
    });

    it("records evidence without activating", async () => {
      const { auditService } = await import("../services/audit-service.js");
      const { pipelineTelemetry } = await import("../telemetry.js");
      const { trackServerEvent } = await import("../services/posthog-service.js");
      const regId = await registerMachine(app, { description: "The operator's original description" });
      getRepos().registrations.updateStatus(regId, "submitted");
      const before = getRepos().registrations.findById(regId)!;
      vi.clearAllMocks();

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: { evidence: { deviceHealth: VALID_DEVICE_HEALTH } },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.registration.status).toBe("submitted");
      expect(body).toMatchObject({ evidenceRecorded: true, activated: false, autoApproved: false, verified: false });
      expect(body.message).toBe(EVIDENCE_RECORDED_MESSAGE);
      const stored = getRepos().registrations.findById(regId);
      expect(stored).toStrictEqual(before);
      expect(stored).toStrictEqual(body.registration);
      expect(auditService.log).toHaveBeenCalledTimes(1);
      expect(auditService.log).toHaveBeenCalledWith(expect.objectContaining({
        eventType: "operator.proved",
        metadata: {
          autoApproved: false,
          assuranceTier: 0,
          evidenceBundleHash: null,
          evidenceIpfsCid: null,
          proofs: body.proofs,
          proofCount: 1,
          provedAt: expect.any(String),
        },
      }));
      expect(pipelineTelemetry.emit).not.toHaveBeenCalled();
      expect(trackServerEvent).toHaveBeenCalledWith("operator_proved", {
        proofCount: 1, assuranceTier: 0, autoApproved: false,
      });
    });

    it("preserves an approved registration and its approval timestamp", async () => {
      const regId = await registerMachine(app, { description: "Approved machine description" });
      getRepos().registrations.updateStatus(regId, "approved", { approvedAt: "2025-01-01T00:00:00.000Z" });
      const before = getRepos().registrations.findById(regId)!;

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: { evidence: { deviceHealth: VALID_DEVICE_HEALTH } },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().registration).toStrictEqual(before);
      expect(getRepos().registrations.findById(regId)).toStrictEqual(before);
      expect(res.json().registration.status).toBe("approved");
      expect(res.json().registration.approvedAt).toBe("2025-01-01T00:00:00.000Z");
    });

    it.each(["draft", "reviewing", "suspended"])("preserves a %s registration", async (status) => {
      const regId = await registerMachine(app, { description: `${status} machine description` });
      getRepos().registrations.updateStatus(regId, status);
      const before = getRepos().registrations.findById(regId)!;

      const res = await app.inject({
        method: "POST",
        url: `/api/onboard/registrations/${regId}/prove`,
        headers: { "x-admin-key": ADMIN_SECRET },
        payload: { evidence: { deviceHealth: VALID_DEVICE_HEALTH } },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().registration.status).toBe(status);
      expect(res.json().registration).toStrictEqual(before);
      expect(getRepos().registrations.findById(regId)).toStrictEqual(before);
    });

    it("records a separate audit entry for each call without changing the registration", async () => {
      const { auditService } = await import("../services/audit-service.js");
      const { pipelineTelemetry } = await import("../telemetry.js");
      const regId = await registerMachine(app, { description: "Original description for both calls" });
      getRepos().registrations.updateStatus(regId, "submitted");
      const before = getRepos().registrations.findById(regId)!;
      vi.clearAllMocks();

      for (const [index, status] of ["idle", "busy"].entries()) {
        const res = await app.inject({
          method: "POST",
          url: `/api/onboard/registrations/${regId}/prove`,
          headers: { "x-admin-key": ADMIN_SECRET },
          payload: { evidence: { deviceHealth: { ...VALID_DEVICE_HEALTH, status } } },
        });

        expect(res.statusCode).toBe(200);
        expect(res.json().registration).toStrictEqual(before);
        expect(getRepos().registrations.findById(regId)).toStrictEqual(before);
        expect(auditService.log).toHaveBeenNthCalledWith(index + 1, expect.objectContaining({
          eventType: "operator.proved",
          resourceId: regId,
          metadata: {
            autoApproved: false,
            assuranceTier: 0,
            evidenceBundleHash: null,
            evidenceIpfsCid: null,
            proofs: res.json().proofs,
            proofCount: 1,
            provedAt: expect.any(String),
          },
        }));
      }
      expect(auditService.log).toHaveBeenCalledTimes(2);
      expect(pipelineTelemetry.emit).not.toHaveBeenCalled();
    });
  });
});
