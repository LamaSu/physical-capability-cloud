import { afterEach, describe, expect, it, vi } from "vitest";
import type { OperatorWorkDTO, OperatorWorkItem } from "@pcc/spec";
import { createOpenOffersSource } from "../open-offers-source.js";

const response = (status: number, body: unknown = {}) => ({ status, json: async () => body });
type FetchResponse = ReturnType<typeof response>;
const recorded: Array<Array<[string, RequestInit?]>> = [];
function trackedFetch(handler: (path: string, init?: RequestInit) => FetchResponse | Promise<FetchResponse>) {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => handler(path, init));
  recorded.push(fetch.mock.calls);
  return fetch;
}

function offer(patch: Partial<OperatorWorkItem> = {}): OperatorWorkItem {
  return {
    id: "job_offer:one", source: "job_offer", phase: "offered", phaseSource: "server", sourceStatus: "open",
    capabilityType: "fdm", title: "Print a fixture", executorKind: "kernel",
    pay: { amount: null, amountBaseUnits: null, currency: null, decimals: null, model: "unknown", unit: null, funding: "unknown", fundingRef: null, basis: null, chainClass: null },
    payout: null, deadline: "2026-10-12T12:00:00Z", acceptBy: "2026-10-11T12:00:00Z", postedAt: "2026-10-10T12:00:00Z",
    location: { kind: "operator_site", approximate: false, lat: null, lng: null, kernelId: "k" },
    evidence: { assuranceTier: 2, requirements: { eventsRequired: ["completed"], photosRequired: true, rawDataRequired: false, chainOfCustody: null, tierRequired: 2 }, source: "job_offer" },
    assuranceTier: 2,
    actions: [{ op: "claim", allowed: true, reasonIfNot: null, route: { method: "POST", path: "/api/operator/offers/one/claim" }, kernelIds: ["k"] }],
    mine: false, kernelId: null, refs: { offerId: "one" }, changedAt: null, ...patch,
  };
}

function dto(patch: Partial<OperatorWorkDTO> = {}): OperatorWorkDTO {
  const read = { state: "read", durability: "durable", count: 0, reason: null } as const;
  return {
    schemaId: "pcc.operator-work/v1", asOf: "2026-10-10T12:00:00Z", kernels: [{ kernelId: "k", name: "kernel" }],
    items: [offer()], total: 1, offset: 0, truncated: false, nextOffset: null, snapshot: "first snapshot",
    sources: { approval: read, kernel_job: read, skill_job: read, job_offer: read }, ...patch,
  };
}

afterEach(() => {
  for (const calls of recorded.splice(0)) {
    for (const [path, init] of calls) {
      expect(path.startsWith("/api/operator/work")).toBe(true);
      expect(init?.method === undefined || init.method === "GET").toBe(true);
      expect(path).not.toContain("/claim");
    }
  }
  vi.useRealTimers();
});

describe("read-only open offers source", () => {
  it("keeps only each operator's eligible offer ids from that operator's own response", async () => {
    const operators = [
      { kernelId: "printer-a", eligibleId: "job_offer:print", otherId: "job_offer:cut" },
      { kernelId: "router-b", eligibleId: "job_offer:cut", otherId: "job_offer:print" },
    ];
    for (const operator of operators) {
      const fetch = trackedFetch(() => response(200, dto({
        kernels: [{ kernelId: operator.kernelId, name: null }],
        items: [
          offer({ id: operator.eligibleId, actions: [{ ...offer().actions[0], kernelIds: [operator.kernelId] }] }),
          offer({ id: operator.otherId, actions: [{ ...offer().actions[0], kernelIds: [] }] }),
        ],
      })));
      const result = await createOpenOffersSource({ fetch }).load();
      expect(result.ok && result.state).toBe("listed");
      expect(result.ok && result.items.map((item) => item.id)).toEqual([operator.eligibleId]);
      expect(result.ok && result.notMatched).toBe(1);
      expect(fetch).toHaveBeenCalledWith("/api/operator/work?limit=200&offset=0", { signal: expect.any(AbortSignal) });
    }
  });

  it("ignores awaiting_me, accepted, and every source other than job_offer", async () => {
    const fetch = trackedFetch(() => response(200, dto({ items: [
      offer(), offer({ id: "awaiting", phase: "awaiting_me" }), offer({ id: "accepted", phase: "accepted" }),
      offer({ id: "other", source: "kernel_job" }),
    ] })));
    const result = await createOpenOffersSource({ fetch }).load();
    expect(result.ok && result.items.map((item) => item.id)).toEqual(["job_offer:one"]);
    expect(result.ok && result.notMatched).toBe(0);
  });

  it("requires a claim action with a non-empty kernelIds array even when claim is not allowed", async () => {
    const fetch = trackedFetch(() => response(200, dto({ items: [
      offer({ id: "no-action", actions: [] }),
      offer({ id: "not-claim", actions: [{ ...offer().actions[0], op: "approve" }] }),
      offer({ id: "no-kernels", actions: [{ ...offer().actions[0], kernelIds: undefined }] }),
      offer({ id: "empty-kernels", actions: [{ ...offer().actions[0], kernelIds: [] }] }),
      offer({ id: "blocked", actions: [{ ...offer().actions[0], allowed: false, reasonIfNot: "Kernel is busy" }] }),
    ] })));
    const result = await createOpenOffersSource({ fetch }).load();
    expect(result.ok && result.items.map((item) => [item.id, item.claimAllowed, item.claimReason])).toEqual([["blocked", false, "Kernel is busy"]]);
    expect(result.ok && result.notMatched).toBe(4);
  });

  it("restarts page 2 conflicts at offset 0 and returns only fresh items and unmatched counts", async () => {
    const fetch = trackedFetch(() => response(500));
    fetch.mockResolvedValueOnce(response(200, dto({ items: [offer({ id: "stale" }), offer({ actions: [] })], truncated: true, nextOffset: 200, snapshot: "old" })));
    fetch.mockResolvedValueOnce(response(409, { error: "list_changed", snapshot: "ignored" }));
    fetch.mockResolvedValueOnce(response(200, dto({ items: [offer({ id: "fresh" })], truncated: true, nextOffset: 200, snapshot: "fresh snapshot" })));
    fetch.mockResolvedValueOnce(response(200, dto({ items: [offer({ id: "fresh-2" })], snapshot: "must not replace first snapshot" })));
    const result = await createOpenOffersSource({ fetch }).load();
    expect(result.ok && result.items.map((item) => item.id)).toEqual(["fresh", "fresh-2"]);
    expect(result.ok && result.notMatched).toBe(0);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      "/api/operator/work?limit=200&offset=0", "/api/operator/work?limit=200&offset=200&snapshot=old",
      "/api/operator/work?limit=200&offset=0", "/api/operator/work?limit=200&offset=200&snapshot=fresh%20snapshot",
    ]);
  });

  it("returns unavailable after three list_changed responses in a row", async () => {
    const fetch = trackedFetch(() => response(409, { error: "list_changed" }));
    expect(await createOpenOffersSource({ fetch }).load()).toEqual({ ok: false, error: "unavailable" });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(Array(3).fill("/api/operator/work?limit=200&offset=0"));
  });

  it("sends the first page snapshot, encoded, on every following page", async () => {
    const fetch = trackedFetch(() => response(500));
    const snapshot = "first / &?=\u2603";
    fetch.mockResolvedValueOnce(response(200, dto({ truncated: true, nextOffset: 200, snapshot })));
    fetch.mockResolvedValueOnce(response(200, dto({ truncated: true, nextOffset: 400, snapshot: "second" })));
    fetch.mockResolvedValueOnce(response(200, dto({ snapshot: "third" })));
    await createOpenOffersSource({ fetch }).load();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      "/api/operator/work?limit=200&offset=0",
      `/api/operator/work?limit=200&offset=200&snapshot=${encodeURIComponent(snapshot)}`,
      `/api/operator/work?limit=200&offset=400&snapshot=${encodeURIComponent(snapshot)}`,
    ]);
  });

  it("reads at most 10 pages", async () => {
    const fetch = trackedFetch((path) => {
      const offset = Number(new URL(path, "https://example.test").searchParams.get("offset"));
      return response(200, dto({ items: [offer({ id: `offer:${offset}` })], truncated: true, nextOffset: offset + 200 }));
    });
    const result = await createOpenOffersSource({ fetch }).load();
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(result.ok && result.items).toHaveLength(10);
  });

  it("does not exceed the page budget when the final page needs a restart", async () => {
    let calls = 0;
    const fetch = trackedFetch(() => ++calls === 10
      ? response(409, { error: "list_changed" })
      : response(200, dto({ items: [offer({ id: `stale:${calls}` })], truncated: true, nextOffset: calls * 200 })));
    expect(await createOpenOffersSource({ fetch }).load()).toEqual({ ok: false, error: "unavailable" });
    expect(fetch).toHaveBeenCalledTimes(10);
  });

  it.each([
    ["empty", dto({ items: [] })],
    ["source_unavailable", dto({ sources: { ...dto().sources, job_offer: { ...dto().sources.job_offer, state: "unavailable" } } })],
    ["no_kernels", dto({ kernels: [] })],
  ] as const)("keeps %s distinct from the other successful states", async (state, body) => {
    const result = await createOpenOffersSource({ fetch: trackedFetch(() => response(200, body)) }).load();
    expect(result).toEqual({ ok: true, state, items: [], notMatched: 0 });
  });

  it.each(["not_attributable", "partial", undefined])("treats non-read job_offer source state %s as unavailable", async (state) => {
    const body = { ...dto(), sources: { ...dto().sources, job_offer: { ...dto().sources.job_offer, state } } };
    expect(await createOpenOffersSource({ fetch: trackedFetch(() => response(200, body)) }).load()).toEqual({ ok: true, state: "source_unavailable", items: [], notMatched: 0 });
  });

  it("discards earlier pages if a later page's job_offer source cannot be read", async () => {
    const fetch = trackedFetch(() => response(200, dto({ sources: { ...dto().sources, job_offer: { ...dto().sources.job_offer, state: "unavailable" } } })));
    fetch.mockResolvedValueOnce(response(200, dto({ truncated: true, nextOffset: 200 })));
    expect(await createOpenOffersSource({ fetch }).load()).toEqual({ ok: true, state: "source_unavailable", items: [], notMatched: 0 });
  });

  it("clamps requester text, including format and bidi characters in evidence events", async () => {
    const original = offer();
    const item = offer({
      id: "job_offer:\u202eone", capabilityType: "\u202efdm\u200b", title: " \u0000" + "t".repeat(210),
      acceptBy: " \u2066accept\u2069 ", deadline: " \u200bdeadline ",
      evidence: { ...original.evidence, requirements: { ...original.evidence.requirements!, eventsRequired: ["\u202ecompleted\u200b", "e".repeat(210)] } },
      actions: [{ ...original.actions[0], allowed: false, reasonIfNot: " \u202ebusy\u2069 " }],
    });
    const result = await createOpenOffersSource({ fetch: trackedFetch(() => response(200, dto({ items: [item] }))) }).load();
    expect(result.ok && result.items[0]).toEqual({
      id: "job_offer:one", capabilityType: "fdm", title: "t".repeat(197) + "...",
      evidence: { assuranceTier: 2, requirements: { ...original.evidence.requirements, eventsRequired: ["completed", "e".repeat(197) + "..."] } },
      assuranceTier: 2, acceptBy: "accept", deadline: "deadline", claimAllowed: false, claimReason: "busy",
    });
  });

  it("does not read or return pay, payout, location, refs, or claim route paths and has no act method", async () => {
    const item = offer();
    for (const key of ["pay", "payout", "location", "refs"] as const) {
      Object.defineProperty(item, key, { get() { throw new Error(`must not read ${key}`); } });
    }
    Object.defineProperty(item.actions[0], "route", { get() { throw new Error("must not read route"); } });
    const fetch = trackedFetch(() => response(200, dto({ items: [item] })));
    const source = createOpenOffersSource({ fetch });
    const result = await source.load();
    expect(result.ok && result.state).toBe("listed");
    expect(result.ok && result.items).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/"(?:pay|payout|location|refs|route|path)"/);
    expect(Object.keys(source)).toEqual(["load"]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, {}, "sign_in"], [403, { error: "identity_unverified" }, "sign_in_wallet"],
    [403, { error: "other" }, "failed"], [503, {}, "unavailable"], [500, {}, "failed"],
    [409, { error: "other" }, "failed"], [204, {}, "failed"],
  ])("maps HTTP %s (%j) to %s", async (status, body, error) => {
    expect(await createOpenOffersSource({ fetch: trackedFetch(() => response(status as number, body)) }).load()).toEqual({ ok: false, error });
  });

  it.each([null, { schemaId: "wrong", items: [] }, { schemaId: "pcc.operator-work/v1", items: {} }])("rejects malformed response %j", async (body) => {
    expect(await createOpenOffersSource({ fetch: trackedFetch(() => response(200, body)) }).load()).toEqual({ ok: false, error: "failed" });
  });

  it("returns unavailable for a thrown fetch or JSON read", async () => {
    for (const handler of [() => { throw new Error("network"); }, () => ({ status: 200, json: async () => { throw new Error("JSON"); } })]) {
      expect(await createOpenOffersSource({ fetch: trackedFetch(handler) }).load()).toEqual({ ok: false, error: "unavailable" });
    }
  });

  it("does not fetch if the caller has already aborted", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();
    const fetch = trackedFetch(() => response(200, dto()));
    expect(await createOpenOffersSource({ fetch }).load(controller.signal)).toEqual({ ok: false, error: "unavailable" });
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settles unavailable when the caller aborts even if fetch ignores the signal", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let fetchSignal: AbortSignal | null | undefined;
    const fetch = trackedFetch((_path, init) => { fetchSignal = init?.signal; return new Promise<FetchResponse>(() => {}); });
    const pending = createOpenOffersSource({ fetch }).load(controller.signal);
    controller.abort();
    expect(await pending).toEqual({ ok: false, error: "unavailable" });
    expect(fetchSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a stalled fetch after 20 seconds even if fetch ignores the signal", async () => {
    vi.useFakeTimers();
    let fetchSignal: AbortSignal | null | undefined;
    const fetch = trackedFetch((_path, init) => { fetchSignal = init?.signal; return new Promise<FetchResponse>(() => {}); });
    const pending = createOpenOffersSource({ fetch }).load();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await pending).toEqual({ ok: false, error: "unavailable" });
    expect(fetchSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its timeout after a successful read", async () => {
    vi.useFakeTimers();
    expect((await createOpenOffersSource({ fetch: trackedFetch(() => response(200, dto())) }).load()).ok).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
