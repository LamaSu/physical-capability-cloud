import { afterEach, describe, expect, it } from "vitest";
import { createPrivateKey, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LABELS, deriveSigner, newSeed, signersRecord, writeCallerSecret, writeSeed } from "../../challenge/signers.mjs";

const roots: string[] = [];
function tempFile(name: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "challenge-signers-"));
  roots.push(dir);
  return path.join(dir, name);
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("challenge signers", () => {
  it("a. separates labels and seeds while reproducing each signer", () => {
    const seed = newSeed();
    expect(Buffer.isBuffer(seed)).toBe(true);
    expect(seed).toHaveLength(32);
    expect(LABELS).toEqual(["operator/A", "operator/B", "operator/C", "recipient/C"]);
    expect(Object.isFrozen(LABELS)).toBe(true);
    const first = deriveSigner(seed, "operator/A");
    expect(deriveSigner(seed, "operator/A").publicKeyHex).toBe(first.publicKeyHex);
    expect(new Set(LABELS.map((label) => deriveSigner(seed, label).publicKeyHex)).size).toBe(4);
    expect(deriveSigner(newSeed(), "operator/A").publicKeyHex).not.toBe(first.publicKeyHex);
    expect(first.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
    const labels = [...LABELS].reverse();
    expect(signersRecord(seed, labels).map(({ label, algorithm, publicKeyHex }) => ({ label, algorithm, publicKeyHex }))).toEqual(labels.map((label) => ({
      label, algorithm: "ed25519", publicKeyHex: deriveSigner(seed, label).publicKeyHex,
    })));
    expect(deriveSigner(new Uint8Array(seed), "operator/A").publicKeyHex).toBe(first.publicKeyHex);
  });

  it("b. agrees with an independently derived HKDF and Ed25519 key", () => {
    const seed = newSeed();
    const bytes = Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), "pcc-challenge/v1 signer operator/A", 32));
    const privateKey = createPrivateKey({ key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"), bytes,
    ]), format: "der", type: "pkcs8" });
    const publicDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    expect(deriveSigner(seed, "operator/A").publicKeyHex).toBe(publicDer.subarray(-32).toString("hex"));
  });

  it("c. verifies a signature and rejects a changed message", () => {
    const signer = deriveSigner(newSeed(), "operator/A");
    const publicKey = createPublicKey({ key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(signer.publicKeyHex, "hex"),
    ]), format: "der", type: "spki" });
    const message = Buffer.from("challenge evidence\n");
    const signature = signer.sign(message);
    expect(Buffer.isBuffer(signature)).toBe(true);
    expect(signature).toHaveLength(64);
    expect(verify(null, message, publicKey, signature)).toBe(true);
    message[0] ^= 1;
    expect(verify(null, message, publicKey, signature)).toBe(false);
  });

  it("d. writes a private caller secret once without exposing its value", () => {
    const seed = newSeed();
    const file = tempFile("caller");
    const result = writeCallerSecret(seed, "node-1", file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toMatch(/^[0-9a-f]{64}\n$/);
    const secretHex = text.trim();
    const expected = Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), "pcc-challenge/v1 caller node-1", 32));
    expect(secretHex === expected.toString("hex")).toBe(true);
    expect(result).toEqual({ path: file });
    expect(JSON.stringify(result).includes(secretHex)).toBe(false);
    const record = signersRecord(seed, LABELS);
    expect(JSON.stringify(record).includes(secretHex)).toBe(false);
    for (const entry of record) expect(Object.keys(entry).sort()).toEqual(["algorithm", "label", "publicKeyHex"]);
    let failure: unknown;
    try {
      writeCallerSecret(seed, "node-1", file);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message.includes(secretHex)).toBe(false);
    expect(fs.readFileSync(file, "utf8") === text).toBe(true);
  });

  it("e. writes the seed privately and refuses to overwrite it", () => {
    const seed = newSeed();
    const file = tempFile("seed");
    expect(writeSeed(seed, file)).toBeUndefined();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const text = fs.readFileSync(file, "utf8");
    expect(text === seed.toString("hex") + "\n").toBe(true);
    expect(() => writeSeed(newSeed(), file)).toThrow();
    expect(fs.readFileSync(file, "utf8") === text).toBe(true);
  });

  it("f. refuses invalid seeds, signer labels, and node labels", () => {
    const seed = newSeed();
    const file = tempFile("invalid");
    for (const invalid of [randomBytes(31), Array.from(seed), new DataView(seed.buffer, seed.byteOffset, seed.byteLength)]) {
      expect(() => deriveSigner(invalid, "operator/A")).toThrow();
      expect(() => signersRecord(invalid, LABELS)).toThrow();
      expect(() => writeCallerSecret(invalid, "node-1", file)).toThrow();
      expect(() => writeSeed(invalid, file)).toThrow();
    }
    expect(() => deriveSigner(seed, "operator/D")).toThrow();
    for (const invalid of ["Node_1", "", "a".repeat(65), "node/1", "node-1\n"]) {
      expect(() => writeCallerSecret(seed, invalid, file)).toThrow();
    }
    expect(fs.existsSync(file)).toBe(false);
  });
});
