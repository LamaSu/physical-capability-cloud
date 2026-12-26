/**
 * The server's spending limits count attempts of each kind, not money, in the memory of one process. A letter and a
 * label each count one in their own kind, whatever either costs; a fresh start of the module (a start of the server,
 * an update included) begins every count again.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const NAMES = ["PCC_SERVER_SPEND_PER_CALLER", "PCC_SERVER_SPEND_ALL", "PCC_SERVER_SPEND_WINDOW_MS"] as const;
const previous = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
const CALLER = "TEST_spend_caller";

async function freshServer() {
  vi.resetModules();
  return import("../services/server-spend.js");
}

beforeEach(() => {
  process.env.PCC_SERVER_SPEND_PER_CALLER = "2";
  process.env.PCC_SERVER_SPEND_ALL = "2";
  process.env.PCC_SERVER_SPEND_WINDOW_MS = "3600000";
});

afterEach(() => {
  for (const n of NAMES) {
    if (previous[n] === undefined) delete process.env[n];
    else process.env[n] = previous[n];
  }
});

describe("the server's spending counts", () => {
  it("count each kind by itself, one per attempt", async () => {
    const { takeServerSpend } = await freshServer();
    expect(takeServerSpend("mail_letter", CALLER)).toBeNull();
    expect(takeServerSpend("mail_letter", CALLER)).toBeNull();
    expect(takeServerSpend("mail_letter", CALLER)?.body.error).toBe("server_spend_caller_limit");
    // The other kind still has its whole allowance: 2 letters and 2 labels in one window.
    expect(takeServerSpend("carrier_label", CALLER)).toBeNull();
    expect(takeServerSpend("carrier_label", CALLER)).toBeNull();
    expect(takeServerSpend("carrier_label", CALLER)?.status).toBe(429);
  });

  it("begin again at a start of the server", async () => {
    const first = await freshServer();
    expect(first.takeServerSpend("mail_letter", CALLER)).toBeNull();
    expect(first.takeServerSpend("mail_letter", CALLER)).toBeNull();
    expect(first.takeServerSpend("mail_letter", CALLER)?.status).toBe(429);
    const restarted = await freshServer();
    expect(restarted.takeServerSpend("mail_letter", CALLER)).toBeNull();
  });
});
