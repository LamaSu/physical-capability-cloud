import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const { createEvidenceStorage, StorachaStorageService } = vi.hoisted(() => {
  process.env.PCC_DB_PATH = ":memory:";
  process.env.DATABASE_URL = ":memory:";
  return {
    createEvidenceStorage: vi.fn(),
    StorachaStorageService: vi.fn(),
  };
});

vi.mock("@pcc/kernel/evidence-storage-factory", () => ({ createEvidenceStorage }));
vi.mock("@pcc/kernel/storacha-storage", () => ({ StorachaStorageService }));
vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: vi.fn() }));

// Archiving needs the operator of the evidence's job machine or the admin. These cases check
// storage failure, not authority, so the admin key stands in for the operator.
const ARCHIVE_ADMIN = "TEST_archive_admin";
const PREV_ADMIN_KEY = process.env.PCC_ADMIN_KEY;
process.env.PCC_ADMIN_KEY = ARCHIVE_ADMIN;
afterAll(() => {
  if (PREV_ADMIN_KEY === undefined) delete process.env.PCC_ADMIN_KEY;
  else process.env.PCC_ADMIN_KEY = PREV_ADMIN_KEY;
});

let services: typeof import("../services.js");
let db: typeof import("../db.js");
let app: FastifyInstance;

function fakeBackend() {
  return {
    init: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    archiveBundle: vi.fn(),
    archiveEncryptedBundle: vi.fn(),
  };
}

beforeAll(async () => {
  services = await import("../services.js");
  db = await import("../db.js");
  const { evidenceEncryptedRoutes } = await import("../routes/evidence-encrypted.js");
  db.initStore({ seed: false });
  app = Fastify({ logger: false });
  await app.register(evidenceEncryptedRoutes);
  await app.ready();
}, 120000);

beforeEach(() => {
  createEvidenceStorage.mockReset();
  StorachaStorageService.mockClear();
});

afterEach(async () => {
  await services.stopEvidenceStorage();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  db?.closeStore();
});

describe("evidence storage without a mock fallback", () => {
  it("stops a backend whose init fails and rejects without constructing mock storage", async () => {
    const backend = fakeBackend();
    backend.init.mockRejectedValue(new Error("helia down"));
    createEvidenceStorage.mockResolvedValue(backend);

    await expect(services.getEvidenceStorage()).rejects.toThrow(/^evidence_storage_unavailable:.*helia down/);

    expect(backend.stop).toHaveBeenCalledTimes(1);
    expect(StorachaStorageService).not.toHaveBeenCalled();
  });

  it("wraps factory failures without constructing mock storage", async () => {
    createEvidenceStorage.mockRejectedValue(new Error("factory down"));

    await expect(services.getEvidenceStorage()).rejects.toThrow(/^evidence_storage_unavailable:.*factory down/);

    expect(StorachaStorageService).not.toHaveBeenCalled();
  });

  it("retries after failed init and caches only the working backend", async () => {
    const failed = fakeBackend();
    failed.init.mockRejectedValue(new Error("helia down"));
    const working = fakeBackend();
    createEvidenceStorage.mockResolvedValueOnce(failed).mockResolvedValueOnce(working);

    await expect(services.getEvidenceStorage()).rejects.toThrow(/^evidence_storage_unavailable:.*helia down/);
    await expect(services.getEvidenceStorage()).resolves.toBe(working);
    await expect(services.getEvidenceStorage()).resolves.toBe(working);

    expect(createEvidenceStorage).toHaveBeenCalledTimes(2);
    expect(working.init).toHaveBeenCalledTimes(1);
    expect(failed.stop).toHaveBeenCalledTimes(1);
    expect(StorachaStorageService).not.toHaveBeenCalled();
  });

  it("preserves the init error when stopping the failed backend also rejects", async () => {
    const backend = fakeBackend();
    backend.init.mockRejectedValue(new Error("helia down"));
    backend.stop.mockRejectedValue(new Error("stop failed"));
    createEvidenceStorage.mockResolvedValue(backend);

    const error = await services.getEvidenceStorage().catch((err: Error) => err);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/^evidence_storage_unavailable:.*helia down/);
    expect(error.message).not.toContain("stop failed");
    expect(backend.stop).toHaveBeenCalledTimes(1);
    expect(StorachaStorageService).not.toHaveBeenCalled();
  });

  it("returns archive_failed for a bundle when storage init fails", async () => {
    const backend = fakeBackend();
    backend.init.mockRejectedValue(new Error("helia down"));
    createEvidenceStorage.mockResolvedValue(backend);
    // The archive is the stored copy of the named bundle.
    vi.spyOn(db.getRepos().evidence, "findById").mockReturnValue({ id: "b1", jobId: "j1", kernelId: "k1" } as never);

    const response = await app.inject({
      method: "POST",
      url: "/api/evidence/archive",
      headers: { "x-admin-key": ARCHIVE_ADMIN },
      payload: { bundle: { id: "b1", jobId: "j1" } },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: "archive_failed" });
    expect(response.json()).not.toHaveProperty("archived", true);
    expect(response.json().message).toMatch(/^evidence_storage_unavailable:.*helia down/);
    expect(backend.archiveBundle).not.toHaveBeenCalled();
    expect(StorachaStorageService).not.toHaveBeenCalled();
  });

  it("does not update an encrypted bundle when storage init fails", async () => {
    const backend = fakeBackend();
    backend.init.mockRejectedValue(new Error("helia down"));
    createEvidenceStorage.mockResolvedValue(backend);
    const repos = db.getRepos();
    vi.spyOn(repos.encryption, "findEncryptedByBundleId").mockReturnValue({
      id: "enc-b1",
      bundleId: "b1",
      bundleHash: "bundle-hash",
      ciphertext: "ciphertext",
      iv: "iv",
      authTag: "auth-tag",
      encryptedAt: "2026-01-01T00:00:00.000Z",
      ipfsCid: null,
      ipfsMetadataCid: null,
      filecoinDealId: null,
      litCiphertext: null,
      litDataToEncryptHash: null,
      litAccessConditions: null,
      litNetwork: null,
    });
    vi.spyOn(repos.encryption, "findCapsulesForBundle").mockReturnValue([]);
    const updateEncryptedBundle = vi.spyOn(repos.encryption, "updateEncryptedBundle");

    vi.spyOn(repos.evidence, "findById").mockReturnValue({ id: "b1", jobId: "j1", kernelId: "k1" } as never);

    const response = await app.inject({ method: "POST", url: "/api/evidence/b1/archive", headers: { "x-admin-key": ARCHIVE_ADMIN } });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: "archive_failed" });
    expect(response.json()).not.toHaveProperty("archived", true);
    expect(response.json().message).toMatch(/^evidence_storage_unavailable:.*helia down/);
    expect(updateEncryptedBundle).not.toHaveBeenCalled();
    expect(backend.archiveEncryptedBundle).not.toHaveBeenCalled();
    expect(StorachaStorageService).not.toHaveBeenCalled();
  });
});
