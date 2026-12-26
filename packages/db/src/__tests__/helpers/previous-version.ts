/**
 * A database made and seeded by an earlier version of this package, taken from git history.
 *
 * The earlier `packages/db` is extracted with `git archive` into a fresh temporary directory, given
 * this package's node_modules, and run with tsx: its own migration and its own seed write the file.
 * The ref is named by PCC_PREVIOUS_VERSION_REF (a branch, tag or commit of the version whose databases
 * run today). Without it, or where the git history does not hold the ref (a shallow clone, an archive),
 * `previousVersionAvailable` is false and the caller skips by name.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The public version whose databases run today, as a git ref; empty when the setting is missing. */
export const PREVIOUS_VERSION_REF = process.env.PCC_PREVIOUS_VERSION_REF?.trim() ?? "";

const here = dirname(fileURLToPath(import.meta.url));
const dbPackage = resolve(here, "../../..");
const repoRoot = resolve(dbPackage, "../..");
const tsx = join(repoRoot, "node_modules/.bin/tsx");

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

export function previousVersionAvailable(ref = PREVIOUS_VERSION_REF): boolean {
  if (!ref) return false;
  try {
    git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return existsSync(tsx);
  } catch {
    return false;
  }
}

/**
 * Writes `dbPath` with the earlier version's createStore({ seed: true }). Returns the temporary
 * directory that holds the extracted source; the caller removes it with removePreviousVersion.
 */
export function makePreviousVersionDatabase(dbPath: string, ref = PREVIOUS_VERSION_REF): string {
  const dir = mkdtempSync(join(tmpdir(), "pcc-previous-store-"));
  const archive = execFileSync("git", ["archive", "--format=tar", ref, "packages/db"], { cwd: repoRoot, maxBuffer: 256 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", dir], { input: archive });
  symlinkSync(join(dbPackage, "node_modules"), join(dir, "packages/db/node_modules"), "dir");
  const script = join(dir, "make-database.mts");
  writeFileSync(script, [
    'import { createStore } from "./packages/db/src/index.ts";',
    "const store = createStore({ dbPath: process.argv[2], seed: true });",
    "store.close();",
  ].join("\n"));
  execFileSync(tsx, [script, dbPath], { cwd: dir, stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 });
  return dir;
}

export function removePreviousVersion(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
