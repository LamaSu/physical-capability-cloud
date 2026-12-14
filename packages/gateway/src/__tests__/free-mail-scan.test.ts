import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

const FREE_MAIL_DOMAINS = [
  "gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com",
  "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com",
  "ymail.com", "msn.com", "mac.com", "pm.me", "gmx.com", "gmx.net", "mail.com",
  "zoho.com", "yandex.com", "fastmail.com",
];

const FREE_MAIL_PATTERN = new RegExp(
  "[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:" +
    FREE_MAIL_DOMAINS.map((domain) => domain.replace(/\./g, "\\.")).join("|") +
    ")\\b",
  "i",
);

function trackedFiles(): string[] {
  let output: string;
  try {
    output = execFileSync("git", ["ls-files", "-z"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error("Unable to list tracked files");
  }

  return output.split("\0").filter((name) => {
    if (!name) return false;
    try {
      return lstatSync(join(ROOT, name)).isFile();
    } catch {
      return false;
    }
  });
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

function freeMailLines(name: string, text: string): string[] {
  return text.split("\n").flatMap((line, index) =>
    FREE_MAIL_PATTERN.test(line) ? [`${name}:${index + 1}`] : [],
  );
}

describe("free-mail addresses", () => {
  it("FM1: no tracked file holds an address at a free-mail domain", () => {
    const files = trackedFiles();
    expect(files.length > 1000).toBe(true);
    expect(files.includes("NOTIFICATION-NOTES.md")).toBe(true);
    expect(files.includes("packages/gateway/src/__tests__/email-delivery.test.ts")).toBe(true);

    const hits: string[] = [];
    for (const file of files) {
      const buf = readFileSync(join(ROOT, file));
      if (!isBinary(buf)) hits.push(...freeMailLines(file, buf.toString("utf8")));
    }
    expect(hits).toEqual([]);
  }, 120000);

  it("FM2: the scan names a free-mail line by file and line only, in any letter case", () => {
    const address = ["someone", FREE_MAIL_DOMAINS[0]].join("@");
    const hits = freeMailLines("x.md", `first line\nwrite to ${address} today\n${address.toUpperCase()}\n`);
    expect(hits).toEqual(["x.md:2", "x.md:3"]);
    expect(JSON.stringify(hits).includes("@")).toBe(false);
  });

  it("FM3: the scan passes reserved and look-alike domains", () => {
    const lookAlikes = [
      ["x", "not" + FREE_MAIL_DOMAINS[0]].join("@"),
      ["x", FREE_MAIL_DOMAINS[0] + "munity"].join("@"),
    ];
    const text = ["owner@example.com", "a@b.test", "c@d.invalid", ...lookAlikes].join("\n");
    expect(freeMailLines("y.md", text)).toEqual([]);
  });
});
