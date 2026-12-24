import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

function git(treeDir, args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  return execFileSync("git", args, { cwd: treeDir, env, maxBuffer: Infinity });
}

function versionAt(treeDir, commit, path, toml = false) {
  try {
    const text = git(treeDir, ["show", `${commit}:${path}`]).toString("utf8");
    let version;
    if (toml) {
      let inProject = false;
      let multiline = null;
      for (const line of text.split(/\r?\n/)) {
        if (multiline) {
          if ((line.split(multiline).length - 1) % 2 === 1) multiline = null;
          continue;
        }
        for (const delimiter of ['"""', "'''"]) {
          if ((line.split(delimiter).length - 1) % 2 === 1) {
            multiline = delimiter;
            break;
          }
        }
        if (multiline) continue;
        if (/^\s*\[/.test(line)) {
          inProject = /^\s*\[\s*project\s*\]\s*(?:#.*)?$/.test(line);
        } else if (inProject) {
          const match = /^\s*version\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
          if (match) {
            version = match[1].startsWith('"')
              ? JSON.parse(match[1])
              : match[1].slice(1, -1);
            break;
          }
        }
      }
    } else {
      version = JSON.parse(text).version;
    }
    if (typeof version !== "string" || version.length === 0) {
      throw new Error("Missing version");
    }
    return version;
  } catch {
    throw new Error(`Cannot read version from ${path}`);
  }
}

export function recordFreeze(treeDir) {
  let top;
  try {
    top = git(treeDir, ["rev-parse", "--show-toplevel"]).toString("utf8").trimEnd();
  } catch {
    throw new Error(`Not the top of a git work tree: ${treeDir}`);
  }
  if (realpathSync(treeDir) !== realpathSync(top)) {
    throw new Error(`Not the top of a git work tree: ${treeDir}`);
  }
  const commit = git(treeDir, ["rev-parse", "--verify", "HEAD"]).toString("utf8").trim();
  const versions = {
    gateway: versionAt(treeDir, commit, "packages/gateway/package.json"),
    node: versionAt(treeDir, commit, "packages/pcc-node/pyproject.toml", true),
    spec: versionAt(treeDir, commit, "packages/spec/package.json"),
    kernel: versionAt(treeDir, commit, "packages/kernel/package.json"),
  };
  const lockfileSha256 = createHash("sha256")
    .update(readFileSync(join(treeDir, "pnpm-lock.yaml")))
    .digest("hex");
  const entries = git(treeDir, [
    "status", "--porcelain=v1", "-z", "--untracked-files=all",
  ]).toString("utf8").split("\0");
  const paths = new Set();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    paths.add(entry.slice(3));
    // With -z, rename/copy destinations come first, followed by the old path.
    if (/[RC]/.test(entry.slice(0, 2))) paths.add(entries[++i]);
  }
  return { commit, versions, lockfileSha256, changes: [...paths].sort() };
}

export function compareFreeze(before, after) {
  const reasons = [];
  if (before.commit !== after.commit) reasons.push("commit");
  for (const name of ["gateway", "node", "spec", "kernel"]) {
    if (before.versions[name] !== after.versions[name]) reasons.push(`version:${name}`);
  }
  if (before.lockfileSha256 !== after.lockfileSha256) reasons.push("lockfile");
  if (before.changes.length > 0) reasons.push("changes-before");
  if (after.changes.length > 0) reasons.push("changes-after");
  return { void: reasons.length > 0, reasons };
}
