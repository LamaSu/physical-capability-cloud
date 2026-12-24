import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compareFreeze, recordFreeze } from "../../challenge/freeze.mjs";

let treeDir: string;
const roots: string[] = [];

function git(dir: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
}

function write(dir: string, name: string, bytes: string) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

function commit(dir: string) {
  git(dir, "add", "--all");
  git(dir, "-c", "user.name=challenge-test", "-c", "user.email=challenge-test",
    "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "challenge-freeze-"));
  roots.push(dir);
  git(dir, "init");
  for (const name of ["gateway", "spec", "kernel"]) {
    write(dir, `packages/${name}/package.json`, JSON.stringify({ version: "1.2.3" }) + "\n");
  }
  write(dir, "packages/pcc-node/pyproject.toml", '[tool.fixture]\nversion = "ignored"\n[project]\nname = "fixture"\nversion = "4.5.6" # release\n[tool.other]\nversion = "ignored-too"\n');
  write(dir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write(dir, ".gitignore", "ignored/\n");
  commit(dir);
  return dir;
}

beforeEach(() => { treeDir = fixture(); });
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("challenge freeze", () => {
  it("a. two unchanged records are valid", () => {
    const before = recordFreeze(treeDir);
    const after = recordFreeze(treeDir);
    expect(compareFreeze(before, after)).toEqual({ void: false, reasons: [] });
    expect(before.commit).toBe(git(treeDir, "rev-parse", "HEAD").trim());
    expect(before.versions).toEqual({ gateway: "1.2.3", node: "4.5.6", spec: "1.2.3", kernel: "1.2.3" });
    expect(before.lockfileSha256).toBe(createHash("sha256").update(fs.readFileSync(path.join(treeDir, "pnpm-lock.yaml"))).digest("hex"));
    expect(before.changes).toEqual([]);
  });

  it("b. a tracked edit voids the freeze", () => {
    const before = recordFreeze(treeDir);
    write(treeDir, "packages/gateway/package.json", '{"version":"9.9.9"}\n');
    const after = recordFreeze(treeDir);
    expect(compareFreeze(before, after)).toEqual({ void: true, reasons: ["changes-after"] });
    expect(after.changes).toEqual(["packages/gateway/package.json"]);
    expect(after.versions.gateway).toBe("1.2.3");
  });

  it("c. an untracked file voids the freeze", () => {
    const before = recordFreeze(treeDir);
    write(treeDir, "new/nested file.txt", "untracked\n");
    const after = recordFreeze(treeDir);
    expect(compareFreeze(before, after)).toEqual({ void: true, reasons: ["changes-after"] });
    expect(after.changes).toEqual(["new/nested file.txt"]);
  });

  it("d. a committed lockfile change voids the freeze", () => {
    const before = recordFreeze(treeDir);
    write(treeDir, "pnpm-lock.yaml", "lockfileVersion: '9.1'\n");
    commit(treeDir);
    const after = recordFreeze(treeDir);
    expect(compareFreeze(before, after)).toEqual({ void: true, reasons: ["commit", "lockfile"] });
    expect(after.changes).toEqual([]);
  });

  it("e. a committed spec version change voids the freeze", () => {
    const before = recordFreeze(treeDir);
    write(treeDir, "packages/spec/package.json", '{"version":"2.0.0"}\n');
    commit(treeDir);
    expect(compareFreeze(before, recordFreeze(treeDir))).toEqual({ void: true, reasons: ["commit", "version:spec"] });
  });

  it("f. inherited GIT_DIR cannot redirect the record", () => {
    write(treeDir, "untracked.txt", "untracked\n");
    const before = recordFreeze(treeDir);
    const other = fixture();
    write(other, "packages/spec/package.json", '{"version":"8.0.0"}\n');
    commit(other);
    for (const [name, value] of [
      ["GIT_DIR", path.join(other, ".git")],
      ["GIT_WORK_TREE", other],
      ["GIT_INDEX_FILE", path.join(other, ".git/index")],
    ]) {
      const saved = process.env[name];
      let after;
      try {
        process.env[name] = value;
        after = recordFreeze(treeDir);
      } finally {
        if (saved === undefined) delete process.env[name];
        else process.env[name] = saved;
      }
      expect(after).toEqual(before);
    }
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "challenge-freeze-config-"));
    roots.push(configDir);
    const excludes = path.join(configDir, "excludes");
    fs.writeFileSync(excludes, "*\n");
    const names = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"];
    const saved = names.map((name) => process.env[name]);
    try {
      process.env.GIT_CONFIG_COUNT = "1";
      process.env.GIT_CONFIG_KEY_0 = "core.excludesFile";
      process.env.GIT_CONFIG_VALUE_0 = excludes;
      expect(recordFreeze(treeDir)).toEqual(before);
    } finally {
      names.forEach((name, index) => {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
      });
    }
  });

  it("g. ignored untracked files do not void the freeze", () => {
    const before = recordFreeze(treeDir);
    write(treeDir, "ignored/private.txt", "ignored\n");
    expect(compareFreeze(before, recordFreeze(treeDir))).toEqual({ void: false, reasons: [] });
  });

  it("h. reads the project version outside multiline strings and subtables", () => {
    const variants = [
      ['[project]', 'name = "fixture"', 'description = """', 'version = "6.6.6"', '"""', 'version = "4.5.6"'],
      ['[project]', 'name = "fixture"', "description = '''", 'version = "6.6.6"', "'''", 'version = "4.5.6"'],
      ['[tool.x]', 'notes = """', '[project]', 'version = "6.6.6"', '"""', '[project]', 'name = "fixture"', 'version = "4.5.6"'],
      ['[tool.x]', 'notes = """', '[project]', '"""', 'version = "6.6.6"', '[project]', 'name = "fixture"', 'version = "4.5.6"'],
      ['[project.urls]', 'version = "sub-table"', '[project]', 'name = "fixture"', 'version = "4.5.6"'],
    ];
    for (const lines of variants) {
      write(treeDir, "packages/pcc-node/pyproject.toml", lines.join("\n") + "\n");
      commit(treeDir);
      expect(recordFreeze(treeDir).versions.node).toBe("4.5.6");
    }
  });

  it("i. records both paths of an intent-to-add work-tree rename", () => {
    fs.renameSync(path.join(treeDir, ".gitignore"), path.join(treeDir, "renamed.txt"));
    git(treeDir, "add", "-N", "renamed.txt");
    expect(recordFreeze(treeDir).changes).toEqual([".gitignore", "renamed.txt"]);
  });

  it("j. accepts a symlink to the top and rejects a symlink to a subdirectory", () => {
    const sub = path.join(treeDir, "packages");
    write(sub, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    commit(treeDir);
    const links = fs.mkdtempSync(path.join(os.tmpdir(), "challenge-freeze-links-"));
    roots.push(links);
    const topLink = path.join(links, "top");
    const subLink = path.join(links, "packages");
    fs.symlinkSync(treeDir, topLink, "dir");
    fs.symlinkSync(sub, subLink, "dir");
    expect(recordFreeze(topLink)).toEqual(recordFreeze(treeDir));
    expect(() => recordFreeze(subLink)).toThrow(subLink);
  });

  it("k. records every untracked path when status output exceeds 1 MiB", () => {
    const folder = Array.from({ length: 12 }, (_, index) => `${index}-${"x".repeat(198)}`).join("/");
    const names = Array.from({ length: 450 }, (_, index) => `${folder}/file-${String(index).padStart(3, "0")}.txt`);
    expect(path.join(treeDir, names[0]).length).toBeLessThan(4_000);
    for (const name of names) write(treeDir, name, "untracked\n");
    const record = recordFreeze(treeDir);
    expect(record.changes).toEqual(names);
    expect(record.changes.reduce((sum, name) => sum + name.length + 4, 0)).toBeGreaterThan(1_048_576);
  }, 60_000);

  it("records both rename paths and sorts unique paths without quoting", () => {
    git(treeDir, "mv", ".gitignore", "ignore renamed\nfile");
    write(treeDir, "a.txt", "new\n");
    const record = recordFreeze(treeDir);
    expect(record.changes).toEqual([".gitignore", "a.txt", "ignore renamed\nfile"]);
    expect(compareFreeze(record, record)).toEqual({ void: true, reasons: ["changes-before", "changes-after"] });
  });

  it("orders all comparison reasons", () => {
    const before = recordFreeze(treeDir);
    before.changes = ["before"];
    const after = {
      commit: "different", versions: { gateway: "g", node: "n", spec: "s", kernel: "k" },
      lockfileSha256: "different", changes: ["after"],
    };
    expect(compareFreeze(before, after)).toEqual({ void: true, reasons: [
      "commit", "version:gateway", "version:node", "version:spec", "version:kernel",
      "lockfile", "changes-before", "changes-after",
    ] });
  });

  it("rejects a subdirectory and a directory outside a git work tree", () => {
    const sub = path.join(treeDir, "packages");
    write(sub, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    expect(() => recordFreeze(sub)).toThrow(sub);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "challenge-freeze-outside-"));
    roots.push(outside);
    expect(() => recordFreeze(outside)).toThrow(outside);
    const missing = path.join(outside, "missing");
    expect(() => recordFreeze(missing)).toThrow(missing);
  });

  it("names every missing version file and field from HEAD", () => {
    for (const file of ["packages/gateway/package.json", "packages/pcc-node/pyproject.toml",
      "packages/spec/package.json", "packages/kernel/package.json"]) {
      const original = fs.readFileSync(path.join(treeDir, file));
      write(treeDir, file, file.endsWith("toml") ? '[project]\nname = "no-version"\n[tool.other]\nversion = "not-project"\n' : "{}\n");
      commit(treeDir);
      expect(() => recordFreeze(treeDir)).toThrow(file);
      fs.rmSync(path.join(treeDir, file));
      commit(treeDir);
      expect(() => recordFreeze(treeDir)).toThrow(file);
      fs.writeFileSync(path.join(treeDir, file), original);
      commit(treeDir);
    }
  });
});
