import {
  createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign,
} from "node:crypto";
import { writeFileSync } from "node:fs";

export const LABELS = Object.freeze(["operator/A", "operator/B", "operator/C", "recipient/C"]);

function validateSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.byteLength !== 32) {
    throw new TypeError("Seed must be a 32-byte Buffer or Uint8Array");
  }
}

function derive(seed, info) {
  validateSeed(seed);
  return Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), info, 32));
}

export function newSeed() {
  return randomBytes(32);
}

export function deriveSigner(seed, label) {
  if (!LABELS.includes(label)) throw new TypeError("Unknown signer label");
  const bytes = derive(seed, "pcc-challenge/v1 signer " + label);
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes]),
    format: "der",
    type: "pkcs8",
  });
  const publicDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const publicKeyHex = publicDer.subarray(-32).toString("hex");
  return {
    label,
    algorithm: "ed25519",
    publicKeyHex,
    sign(message) {
      return sign(null, message, privateKey);
    },
  };
}

export function signersRecord(seed, labels) {
  validateSeed(seed);
  return labels.map((label) => {
    const { algorithm, publicKeyHex } = deriveSigner(seed, label);
    return { label, algorithm, publicKeyHex };
  });
}

export function writeCallerSecret(seed, nodeLabel, filePath) {
  if (typeof nodeLabel !== "string" || !/^[a-z0-9-]{1,64}$/.test(nodeLabel)) {
    throw new TypeError("Invalid node label");
  }
  const secret = derive(seed, "pcc-challenge/v1 caller " + nodeLabel);
  writeFileSync(filePath, secret.toString("hex") + "\n", { flag: "wx", mode: 0o600 });
  return { path: filePath };
}

export function writeSeed(seed, filePath) {
  validateSeed(seed);
  writeFileSync(filePath, Buffer.from(seed).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
}
