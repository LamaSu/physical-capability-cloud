import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { OperatorWorkDTO } from "@pcc/spec";
import type { JobOffer, JobOffersStore } from "../../services/job-offers-store.js";

const OPERATOR_A = "0x1111111111111111111111111111111111111111";
const OPERATOR_B = "0x2222222222222222222222222222222222222222";

const offeredItems = (dto: OperatorWorkDTO) =>
  dto.items.filter((item) => item.source === "job_offer" && item.phase === "offered");

describe("GET /api/operator/work isolates two operators' eligible open offers", () => {
  let app: FastifyInstance;
  let offersStore: JobOffersStore;
  let offerAId: string;
  let offerBId: string;
  let unmatchedOfferId: string;
  let originalOffers: JobOffer[];

  beforeAll(async () => {
    process.env.PCC_DB_PATH = ":memory:";
    const db = await import("../../db.js");
    db.initStore({ seed: true });
    const offers = await import("../../services/job-offers-store.js");
    offers._resetJobOffersStoreForTests();
    offersStore = offers.initJobOffersStore({});

    // seed/kernels.ts: A's NYC kernel offers fdm and laser-cut; B's SF kernel offers cnc-3axis.
    const validUntilIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const createOffer = async (capabilityType: string, title: string) => {
      const result = await offersStore.create({
        capabilityType,
        requirements: { title },
        pricing: { amount: 10, currency: "USDC", model: "fixed" },
        validUntilIso,
      });
      if (!result.ok) throw new Error(`Could not create ${capabilityType} fixture: ${result.reason}`);
      return result.offer;
    };
    const offerA = await createOffer("fdm", "Offer for A");
    const offerB = await createOffer("cnc-3axis", "Offer for B");
    const unmatchedOffer = await createOffer("sequencing-unused-x", "Offer for neither operator");
    offerAId = offerA.id;
    offerBId = offerB.id;
    unmatchedOfferId = unmatchedOffer.id;
    originalOffers = structuredClone([offerA, offerB, unmatchedOffer]);

    const { operatorWorkRoutes } = await import("../../routes/operator-work.js");
    app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      const principal = req.headers["x-test-principal"];
      if (typeof principal === "string") {
        (req as any).operatorId = principal;
        req.provenWallet = principal.toLowerCase();
        req.provenWalletCarrier = "key";
      }
    });
    await app.register(operatorWorkRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    (await import("../../db.js")).closeStore();
    (await import("../../services/job-offers-store.js"))._resetJobOffersStoreForTests();
  });

  const get = (principal: string, url = "/api/operator/work") =>
    app.inject({ method: "GET", url, headers: { "x-test-principal": principal } });

  it("shows A exactly the fdm offer with a claim through kernel-nyc", async () => {
    const response = await get(OPERATOR_A);
    expect(response.statusCode).toBe(200);
    const items = offeredItems(response.json<OperatorWorkDTO>());
    expect(items.map((item) => item.refs.offerId)).toEqual([offerAId]);
    expect(items[0]).toMatchObject({ capabilityType: "fdm", title: "Offer for A" });
    const claim = items[0]!.actions.find((action) => action.op === "claim");
    expect(claim?.allowed).toBe(true);
    expect(claim?.kernelIds).toEqual(["kernel-nyc"]);
    expect(response.body).not.toContain(offerBId);
    expect(response.body).not.toContain("kernel-sf");
  });

  it("shows B exactly the cnc-3axis offer with a claim through kernel-sf", async () => {
    const response = await get(OPERATOR_B);
    expect(response.statusCode).toBe(200);
    const items = offeredItems(response.json<OperatorWorkDTO>());
    expect(items.map((item) => item.refs.offerId)).toEqual([offerBId]);
    expect(items[0]).toMatchObject({ capabilityType: "cnc-3axis", title: "Offer for B" });
    const claim = items[0]!.actions.find((action) => action.op === "claim");
    expect(claim?.allowed).toBe(true);
    expect(claim?.kernelIds).toEqual(["kernel-sf"]);
    expect(response.body).not.toContain(offerAId);
    expect(response.body).not.toContain("kernel-nyc");
  });

  it("excludes the unmatched sequencing offer from both operators' lists", async () => {
    for (const principal of [OPERATOR_A, OPERATOR_B]) {
      const response = await get(principal);
      expect(response.statusCode).toBe(200);
      expect(response.json<OperatorWorkDTO>().items.map((item) => item.refs.offerId)).not.toContain(unmatchedOfferId);
      expect(response.body).not.toContain(unmatchedOfferId);
      expect(response.body).not.toContain("sequencing-unused-x");
    }
  });

  it("never exposes A's work when B presents A's snapshot on a later page", async () => {
    const firstPage = await get(OPERATOR_A, "/api/operator/work?limit=1");
    expect(firstPage.statusCode).toBe(200);
    const dto = firstPage.json<OperatorWorkDTO>();
    expect(dto.items).toHaveLength(1);
    expect(dto.snapshot).toEqual(expect.any(String));
    expect(dto.snapshot.length).toBeGreaterThan(0);
    const jobRefs = dto.items.flatMap((item) => item.refs.jobId ? [item.refs.jobId] : []);
    const response = await get(
      OPERATOR_B,
      `/api/operator/work?limit=1&offset=1&snapshot=${encodeURIComponent(dto.snapshot)}`,
    );
    expect([200, 409]).toContain(response.statusCode);
    for (const ref of [offerAId, "kernel-nyc", "job-001", ...jobRefs]) {
      expect(response.body).not.toContain(ref);
    }
    if (response.statusCode === 409) {
      expect(response.json().error).toBe("list_changed");
      expect(response.json().snapshot).toEqual(expect.any(String));
      expect(response.json().snapshot).not.toBe(dto.snapshot);
    }
  });

  it("leaves all three offers open and unchanged, and A can still claim the same fdm item", async () => {
    const before = await get(OPERATOR_A);
    expect(before.statusCode).toBe(200);
    const itemsBefore = offeredItems(before.json<OperatorWorkDTO>());
    expect(itemsBefore.map((item) => item.refs.offerId)).toEqual([offerAId]);

    const again = await get(OPERATOR_A);
    expect(again.statusCode).toBe(200);
    const itemsAgain = offeredItems(again.json<OperatorWorkDTO>());
    expect(itemsAgain).toEqual(itemsBefore);
    const claim = itemsAgain[0]!.actions.find((action) => action.op === "claim");
    expect(claim?.allowed).toBe(true);
    expect(claim?.kernelIds).toEqual(["kernel-nyc"]);

    for (const original of originalOffers) {
      const stored = offersStore.get(original.id);
      expect(stored, original.id).toMatchObject({
        status: "open",
        claimedByKernelId: null,
        claimedAt: null,
        claimSignature: null,
      });
      expect(stored, original.id).toEqual(original);
    }
  });
});
