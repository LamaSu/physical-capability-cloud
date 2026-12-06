import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkManifest, publicListAt } from "../../challenge/manifest.mjs";

let treeDir: string;
let commit: string;
let publicList: Map<string, string>;
const prefixes = ["public/", "docs/"];
const excludedNames = ["CLAUDE.md", "private"];
const files = new Map([
  ["public/a.txt", Buffer.from("alpha\n")],
  ["public/sub/b.bin", Buffer.from([0, 255, 10, 13, 128])],
  ["docs/readme.txt", Buffer.from("documentation\n")],
  ["docs/CLAUDE.md.notes", Buffer.from("exact segments only\n")],
  ["outside.txt", Buffer.from("outside\n")],
  ["publicity/no.txt", Buffer.from("wrong prefix\n")],
  ["public/CLAUDE.md", Buffer.from("excluded\n")],
  ["docs/private/hidden.txt", Buffer.from("excluded directory\n")],
]);
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function git(...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return execFileSync("git", args, { cwd: treeDir, env, encoding: "utf8" });
}

beforeEach(() => {
  treeDir = fs.mkdtempSync(path.join(os.tmpdir(), "challenge-manifest-"));
  git("init");
  for (const [name, bytes] of files) {
    const file = path.join(treeDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  git("add", "--all");
  git("-c", "user.name=challenge-test", "-c", "user.email=challenge-test",
    "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
  commit = git("rev-parse", "HEAD").trim();
  publicList = publicListAt(treeDir, commit, prefixes, excludedNames);
});

afterEach(() => { fs.rmSync(treeDir, { recursive: true, force: true }); });

describe("challenge manifest", () => {
  it("a. hashes exactly the selected committed blobs, ignoring working tree edits", () => {
    const expected = new Map(["public/a.txt", "public/sub/b.bin", "docs/readme.txt", "docs/CLAUDE.md.notes"]
      .map((name) => [name, hash(files.get(name)!)]));
    expect(publicList).toEqual(expected);
    fs.writeFileSync(path.join(treeDir, "public/a.txt"), "changed on disk\n");
    fs.rmSync(path.join(treeDir, "docs/readme.txt"));
    fs.writeFileSync(path.join(treeDir, "public/new.txt"), "uncommitted\n");
    expect(publicListAt(treeDir, commit, prefixes, excludedNames)).toEqual(expected);
    expect(publicListAt(treeDir, commit, ["public/a.txt"], [])).toEqual(new Map([
      ["public/a.txt", hash(files.get("public/a.txt")!)],
    ]));
    expect(publicListAt(treeDir, commit, ["public/a"], [])).toEqual(new Map());
  });

  it("b. rejects a given path outside the public list", () => {
    expect(checkManifest({ given: [{ path: "outside.txt", sha256: hash(files.get("outside.txt")!) }],
      loaded: [], publicList, startList: [] })).toEqual({ void: true, reasons: ["not-public outside.txt"] });
  });

  it("c. rejects different bytes on a public path", () => {
    expect(checkManifest({ given: [{ path: "public/a.txt", sha256: hash("other bytes") }],
      loaded: [], publicList, startList: [] })).toEqual({ void: true, reasons: ["not-public public/a.txt"] });
  });

  it("d. rejects a loaded path outside the start list", () => {
    expect(checkManifest({ given: [], loaded: [{ path: "outside.txt", sha256: hash("outside") }],
      publicList, startList: [] })).toEqual({ void: true, reasons: ["beyond-list outside.txt"] });
  });

  it("e. only a null start hash accepts an unhashed loaded entry", () => {
    const startList = [{ path: "login", sha256: null }];
    for (const loaded of [[{ path: "login" }], [{ path: "login", sha256: null }],
      [{ path: "login", sha256: hash("loaded") }]]) {
      expect(checkManifest({ given: [], loaded, publicList, startList })).toEqual({ void: false, reasons: [] });
    }
    for (const sha256 of [undefined, null, hash("wrong")]) {
      expect(checkManifest({ given: [], loaded: [{ path: "login", sha256 }], publicList,
        startList: [{ path: "login", sha256: hash("recorded") }] }))
        .toEqual({ void: true, reasons: ["beyond-list login"] });
    }
  });

  it("f. rejects duplicate paths in each list with sorted unique reasons", () => {
    const entry = { path: "public/a.txt", sha256: publicList.get("public/a.txt")! };
    expect(checkManifest({ given: [entry, entry, entry], loaded: [entry, entry, entry], publicList,
      startList: [entry, entry, entry] })).toEqual({ void: true, reasons: [
      "duplicate given public/a.txt", "duplicate loaded public/a.txt", "duplicate startList public/a.txt",
    ] });
    expect(checkManifest({ given: [{ path: "z", sha256: "wrong" }, { path: "z", sha256: "wrong" }],
      loaded: [{ path: "A", sha256: "wrong" }, { path: "A", sha256: "wrong" }], publicList, startList: [] }))
      .toEqual({ void: true, reasons: ["beyond-list A", "duplicate given z", "duplicate loaded A", "not-public z"] });
  });

  it("g. accepts matching entries in any list order", () => {
    const entries = [...publicList].map(([path, sha256]) => ({ path, sha256 }));
    expect(checkManifest({ given: entries, loaded: [...entries].reverse(), publicList, startList: entries }))
      .toEqual({ void: false, reasons: [] });
    expect(checkManifest({ given: [], loaded: [], publicList: new Map(), startList: [] }))
      .toEqual({ void: false, reasons: [] });
  });

  it("h. hashes a committed public blob larger than 1 MiB", () => {
    const bytes = Buffer.alloc(1_048_577);
    fs.writeFileSync(path.join(treeDir, "public/large.bin"), bytes);
    git("add", "public/large.bin");
    git("-c", "user.name=challenge-test", "-c", "user.email=challenge-test",
      "-c", "commit.gpgsign=false", "commit", "-m", "large blob");
    const largeCommit = git("rev-parse", "HEAD").trim();
    expect(publicListAt(treeDir, largeCommit, prefixes, excludedNames)).toEqual(new Map([
      ...publicList, ["public/large.bin", hash(bytes)],
    ]));
  });

  it("i. skips a gitlink under a public prefix", () => {
    const head = git("rev-parse", "HEAD").trim();
    git("update-index", "--add", "--cacheinfo", `160000,${head},public/link`);
    git("-c", "user.name=challenge-test", "-c", "user.email=challenge-test",
      "-c", "commit.gpgsign=false", "commit", "-m", "gitlink");
    const linkCommit = git("rev-parse", "HEAD").trim();
    const listed = publicListAt(treeDir, linkCommit, prefixes, excludedNames);
    expect(listed.has("public/link")).toBe(false);
    expect(listed).toEqual(publicList);
  });

  it("j. rejects missing hashes unless the start hash is explicitly null", () => {
    expect(checkManifest({ given: [], loaded: [{ path: "login" }], publicList,
      startList: [{ path: "login" }] })).toEqual({ void: true, reasons: ["beyond-list login"] });
  });

  it("k. inherited git directory and object directory cannot redirect the list", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "challenge-manifest-other-"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    const otherGit = (...args: string[]) => execFileSync("git", args, { cwd: other, env, encoding: "utf8" });
    try {
      otherGit("init");
      fs.writeFileSync(path.join(other, "other.txt"), "other repository\n");
      otherGit("add", "--all");
      otherGit("-c", "user.name=challenge-test", "-c", "user.email=challenge-test",
        "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
      for (const [name, value] of [
        ["GIT_DIR", path.join(other, ".git")],
        ["GIT_OBJECT_DIRECTORY", path.join(other, ".git/objects")],
      ]) {
        const saved = process.env[name];
        try {
          process.env[name] = value;
          expect(publicListAt(treeDir, commit, prefixes, excludedNames)).toEqual(publicList);
        } finally {
          if (saved === undefined) delete process.env[name];
          else process.env[name] = saved;
        }
      }
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});
