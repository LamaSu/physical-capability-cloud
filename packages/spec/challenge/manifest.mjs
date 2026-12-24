import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

function git(treeDir, args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  return execFileSync("git", args, { cwd: treeDir, env, maxBuffer: Infinity });
}

export function publicListAt(treeDir, commit, prefixes, excludedNames) {
  const excluded = new Set(excludedNames);
  const result = new Map();
  const tree = git(treeDir, ["ls-tree", "-r", "-z", "--full-tree", commit])
    .toString("utf8").split("\0");
  for (const entry of tree) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [, type, oid] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (type !== "blob") continue;
    if (!prefixes.some((prefix) => prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix)) continue;
    if (path.split("/").some((segment) => excluded.has(segment))) continue;
    const bytes = git(treeDir, ["cat-file", "blob", oid]);
    result.set(path, createHash("sha256").update(bytes).digest("hex"));
  }
  return result;
}

export function checkManifest({ given, loaded, publicList, startList }) {
  const reasons = new Set();
  for (const [name, list] of [["given", given], ["loaded", loaded], ["startList", startList]]) {
    const seen = new Set();
    for (const { path } of list) {
      if (seen.has(path)) reasons.add(`duplicate ${name} ${path}`);
      seen.add(path);
    }
  }
  for (const { path, sha256 } of given) {
    if (!publicList.has(path) || publicList.get(path) !== sha256) {
      reasons.add(`not-public ${path}`);
    }
  }
  for (const { path, sha256 } of loaded) {
    const matches = startList.some((start) => start.path === path && (
      start.sha256 === null || (sha256 != null && start.sha256 === sha256)
    ));
    if (!matches) reasons.add(`beyond-list ${path}`);
  }
  const sorted = [...reasons].sort();
  return { void: sorted.length > 0, reasons: sorted };
}
