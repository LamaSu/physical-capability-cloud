import { afterEach, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { promises as fsp } from "node:fs";
import { FsRegistrySnapshotStore } from "../services/registry-snapshot-store.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fsp.rm(d, { recursive: true, force: true });
});

function digestOf(i: number): { digest: string; hex: string; bytes: Uint8Array } {
  const bytes = new TextEncoder().encode(JSON.stringify({ TEST_snapshot: i }));
  const hex = crypto.createHash("sha256").update(bytes).digest("hex");
  return { digest: `sha256:${hex}`, hex, bytes };
}

async function layFiles(dir: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const { hex, bytes } = digestOf(i);
    await fsp.mkdir(path.join(dir, hex.slice(0, 2)), { recursive: true });
    await fsp.writeFile(path.join(dir, hex.slice(0, 2), `${hex}.json`), bytes);
  }
}

async function countFiles(dir: string): Promise<number> {
  let n = 0;
  for (const shard of await fsp.readdir(dir)) n += (await fsp.readdir(path.join(dir, shard))).filter((f) => f.endsWith(".json")).length;
  return n;
}

describe("registry snapshot store: how many files it keeps", () => {
  it("without PCC_REGISTRY_SNAPSHOT_KEEP keeps every file, beyond 500 too", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "pcc-snapkeep-"));
    dirs.push(dir);
    await layFiles(dir, 501);
    const prev = process.env.PCC_REGISTRY_SNAPSHOT_KEEP;
    delete process.env.PCC_REGISTRY_SNAPSHOT_KEEP;
    try {
      const store = new FsRegistrySnapshotStore(dir);
      const extra = digestOf(501);
      expect((await store.put(extra.digest, extra.bytes)).created).toBe(true);
    } finally {
      if (prev !== undefined) process.env.PCC_REGISTRY_SNAPSHOT_KEEP = prev;
    }
    expect(await countFiles(dir)).toBe(502);
    expect(await new FsRegistrySnapshotStore(dir, { keep: null }).get(digestOf(0).digest)).not.toBeNull();
  });

  it("with a number deletes the oldest beyond it, and their digests are gone", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "pcc-snapkeep-"));
    dirs.push(dir);
    const store = new FsRegistrySnapshotStore(dir, { keep: 2 });
    for (let i = 0; i < 3; i++) {
      const d = digestOf(i);
      await store.put(d.digest, d.bytes);
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await countFiles(dir)).toBe(2);
    expect(await store.get(digestOf(0).digest)).toBeNull();
    expect(await store.get(digestOf(2).digest)).not.toBeNull();
  });
});
