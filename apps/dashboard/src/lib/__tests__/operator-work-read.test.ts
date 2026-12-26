import { describe, expect, it, vi } from "vitest";
import { forgetOperatorWork, pendingApprovalsOf, readOperatorWork, staleOperatorWork } from "../operator-work-read.js";

const answer = (body: unknown, status = 200) => ({ status, json: async () => body });

describe("the shared operator-work read", () => {
  it("serves the Inbox and the Approvals tab with one call while a read is in flight", async () => {
    let finish!: () => void;
    const fetcher = vi.fn(() => new Promise<ReturnType<typeof answer>>((resolve) => { finish = () => resolve(answer({ TEST: 1 })); }));
    const inbox = readOperatorWork(fetcher);
    const approvals = readOperatorWork(fetcher);
    finish();
    expect(await (await inbox).json()).toEqual({ TEST: 1 });
    expect(await (await approvals).json()).toEqual({ TEST: 1 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("/api/operator/work?limit=200", expect.objectContaining({ cache: "no-store" }));
  });

  it("asks again once the read has ended, and after a decision", async () => {
    const fetcher = vi.fn(async () => answer({}));
    await readOperatorWork(fetcher);
    await readOperatorWork(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const pending = readOperatorWork(fetcher);
    staleOperatorWork();
    await readOperatorWork(fetcher);
    await pending;
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("aborts a read in flight when the identity changes", async () => {
    let signal: AbortSignal | undefined;
    const fetcher = vi.fn((_p: string, init?: RequestInit) => { signal = init?.signal ?? undefined; return new Promise<ReturnType<typeof answer>>(() => {}); });
    void readOperatorWork(fetcher);
    forgetOperatorWork();
    expect(signal?.aborted).toBe(true);
  });
});

describe("pending approvals in an operator-work answer", () => {
  const item = (path: string, capabilityType: string) => ({
    phase: "awaiting_me", kernelId: "TEST_kernel", capabilityType, postedAt: null,
    actions: [{ op: "approve", route: { method: "POST", path } }],
  });
  it("skips an approve route whose id is not valid percent-encoding and keeps the others", () => {
    const body = { schemaId: "pcc.operator-work/v1", items: [
      item("/api/operator/approvals/TEST_%E0%A4%A/approve", "TEST bad"),
      item("/api/operator/approvals/TEST_a%2Fb/approve", "TEST good"),
    ] };
    expect(pendingApprovalsOf(body)).toEqual([
      { id: "TEST_a/b", kernelId: "TEST_kernel", capabilityType: "TEST good", submittedAt: null },
    ]);
  });
});
