import { describe, expect, it } from "vitest";
import {
  onboardingProgress,
  registerHighlight,
  testJobHighlight,
} from "../onboard-chat-progress.js";
import type { ToolCallTrace } from "../onboard-chat-progress.js";

const trace = (
  name: string,
  status: number,
  result: unknown,
): ToolCallTrace => ({ name, args: {}, status, result, durationMs: 1 });

const operatorStatus = (verifiedRun: unknown, status = 200): ToolCallTrace =>
  trace("get_operator_status", status, { readiness: { verifiedRun } });

describe("registerHighlight", () => {
  it.each(["setup_register_device", "POST /api/setup/register-device"])(
    "recognizes confirmed create and update replies from %s",
    (name) => {
      expect(registerHighlight(trace(name, 201, { action: "created" }))).toBe("created");
      expect(registerHighlight(trace(name, 201, { action: "updated" }))).toBe("moved");
      expect(registerHighlight(trace(name, 200, { action: "updated" }))).toBe("same-kernel");
    },
  );

  it("requires a successful register call and an explicit known action", () => {
    expect(registerHighlight(trace("setup_register_device", 403, { action: "updated" }))).toBeNull();
    expect(registerHighlight(trace("setup_test_job", 201, { action: "created" }))).toBeNull();
    expect(registerHighlight(trace("setup_register_device", 200, { registered: true }))).toBeNull();
    expect(registerHighlight(trace("setup_register_device", 200, { action: "unknown" }))).toBeNull();
    expect(registerHighlight(trace("setup_register_device", 202, { action: "updated" }))).toBeNull();
  });

  it("uses the full 2xx range for created and rejects malformed results", () => {
    expect(registerHighlight(trace("setup_register_device", 299, { action: "created" }))).toBe("created");
    for (const status of [199, 300, 500]) {
      expect(registerHighlight(trace("setup_register_device", status, { action: "created" }))).toBeNull();
    }
    for (const result of [null, undefined, "created", true, 1]) {
      expect(registerHighlight(trace("setup_register_device", 201, result))).toBeNull();
    }
  });
});

describe("testJobHighlight", () => {
  it.each(["setup_test_job", "POST /api/setup/test-job"])(
    "reports only the fields returned by %s",
    (name) => {
      expect(testJobHighlight(trace(name, 200, {
        status: "completed",
        ran: true,
        passed: true,
        evidenceBundleId: "x",
      }))).toEqual({ ran: true, passed: true, status: "completed" });
    },
  );

  it("retains explicit false while leaving missing or non-boolean fields unknown", () => {
    expect(testJobHighlight(trace("setup_test_job", 200, {
      status: "failed", ran: true, passed: false,
    }))).toEqual({ ran: true, passed: false, status: "failed" });
    expect(testJobHighlight(trace("setup_test_job", 200, {}))).toEqual({
      ran: null, passed: null, status: null,
    });
    expect(testJobHighlight(trace("setup_test_job", 200, {
      status: 200, ran: "true", passed: 1,
    }))).toEqual({ ran: null, passed: null, status: null });
  });

  it("reports a failed test-job reply without inferring a run or pass", () => {
    expect(testJobHighlight(trace("setup_test_job", 403, {
      status: "forbidden", ran: false, passed: false,
    }))).toEqual({ ran: false, passed: false, status: "forbidden" });
  });

  it("does not highlight another tool or a malformed result", () => {
    expect(testJobHighlight(trace("get_operator_status", 200, {
      status: "completed", ran: true, passed: true,
    }))).toBeNull();
    for (const result of [null, undefined, "completed", true, 1]) {
      expect(testJobHighlight(trace("setup_test_job", 200, result))).toBeNull();
    }
  });
});

describe("onboardingProgress", () => {
  it("starts without register or verified-run confirmation", () => {
    expect(onboardingProgress([])).toEqual({ register: false, verifiedRun: false });
  });

  it("never treats a completed test job or evidence ID as a verified run", () => {
    expect(onboardingProgress([trace("setup_test_job", 200, {
      status: "completed", ran: true, passed: true, evidenceBundleId: "x",
    })])).toEqual({ register: false, verifiedRun: false });
  });

  it.each(["get_operator_status", "GET /api/operator-status"])(
    "accepts strict gateway readiness from %s",
    (name) => {
      expect(onboardingProgress([trace(name, 200, {
        readiness: { verifiedRun: true },
      })]).verifiedRun).toBe(true);
    },
  );

  it("does not coerce readiness and requires a successful operator-status reply", () => {
    for (const verifiedRun of ["true", 1, false, null, undefined]) {
      expect(onboardingProgress([operatorStatus(verifiedRun)]).verifiedRun).toBe(false);
    }
    for (const result of [{}, { readiness: {} }, { readiness: null }, null, "true"]) {
      expect(onboardingProgress([trace("get_operator_status", 200, result)]).verifiedRun).toBe(false);
    }
    expect(onboardingProgress([operatorStatus(true, 500)]).verifiedRun).toBe(false);
    expect(onboardingProgress([trace("get_operator", 200, {
      readiness: { verifiedRun: true },
    })]).verifiedRun).toBe(false);
  });

  it("uses the most recent confirmed readiness in either order", () => {
    expect(onboardingProgress([operatorStatus(true), operatorStatus(false)]).verifiedRun).toBe(false);
    expect(onboardingProgress([operatorStatus(false), operatorStatus(true)]).verifiedRun).toBe(true);
    expect(onboardingProgress([
      operatorStatus(true),
      trace("get_operator_status", 200, {}),
    ]).verifiedRun).toBe(false);
  });

  it("keeps a confirmed run independent of later test-job results", () => {
    expect(onboardingProgress([
      operatorStatus(true),
      trace("setup_test_job", 200, { status: "failed", ran: true, passed: false }),
    ]).verifiedRun).toBe(true);
  });

  it.each(["setup_register_device", "POST /api/setup/register-device", "POST /api/kernels"])(
    "keeps registration progress based on any successful %s call",
    (name) => {
      expect(onboardingProgress([trace(name, 200, {})]).register).toBe(true);
      expect(onboardingProgress([trace(name, 299, {})]).register).toBe(true);
      expect(onboardingProgress([trace(name, 403, { action: "created" })]).register).toBe(false);
    },
  );

  it("does not count registration calls outside the 2xx range", () => {
    for (const status of [199, 300, 500]) {
      expect(onboardingProgress([trace("setup_register_device", status, {})]).register).toBe(false);
    }
  });
});
