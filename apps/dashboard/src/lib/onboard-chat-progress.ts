export interface ToolCallTrace {
  name: string;
  args: Record<string, unknown>;
  status: number;
  result: unknown;
  durationMs: number;
}

function isRegisterCall(call: ToolCallTrace): boolean {
  return call.name.includes("register-device") || call.name.includes("register_device");
}

function isSuccessful(call: ToolCallTrace): boolean {
  return call.status >= 200 && call.status < 300;
}

export function registerHighlight(call: ToolCallTrace): "created" | "moved" | "same-kernel" | null {
  if (!isRegisterCall(call) || !isSuccessful(call)) return null;
  const result = call.result as { action?: unknown } | null | undefined;
  if (result?.action === "created") return "created";
  if (result?.action === "updated" && call.status === 201) return "moved";
  if (result?.action === "updated" && call.status === 200) return "same-kernel";
  return null;
}

export function testJobHighlight(call: ToolCallTrace): {
  ran: boolean | null;
  passed: boolean | null;
  status: string | null;
} | null {
  if (!call.name.includes("test-job") && !call.name.includes("test_job")) return null;
  if (!call.result || typeof call.result !== "object") return null;
  const result = call.result as Record<string, unknown>;
  return {
    ran: typeof result.ran === "boolean" ? result.ran : null,
    passed: typeof result.passed === "boolean" ? result.passed : null,
    status: typeof result.status === "string" ? result.status : null,
  };
}

export function onboardingProgress(calls: ToolCallTrace[]): { register: boolean; verifiedRun: boolean } {
  let register = false;
  let verifiedRun = false;
  for (const call of calls) {
    if (!isSuccessful(call)) continue;
    if (isRegisterCall(call) || call.name.includes("/api/kernels")) register = true;
    if (call.name.includes("operator_status") || call.name.includes("operator-status")) {
      const result = call.result as { readiness?: { verifiedRun?: unknown } | null } | null | undefined;
      verifiedRun = result?.readiness?.verifiedRun === true;
    }
  }
  return { register, verifiedRun };
}
