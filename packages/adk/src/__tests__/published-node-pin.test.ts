import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Every published pcc-node install line pins one master commit. That commit's
// packages/pcc-node must already contain what HEAD's pyproject names: the
// console-script module, the packages.find include, and the package-data files.
const PIN = "62a64c0c7eb478c22629045c4935be09914ae58d";
// The previous pin: older than pcc_node/_entry.py and [tool.setuptools.packages.find].
const OLD_PIN = "700dcfe9581bb75dad9206b8db49ae6f68ebe6e6";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const NODE = "packages/pcc-node";

// Non-test files that print the pin (the two generated adk files included).
const PRINTED = [
  "apps/dashboard/public/install.sh",
  "apps/dashboard/public/agent-package.json",
  "apps/dashboard/public/llms.txt",
  "apps/dashboard/public/skills/pcc.md",
  "skills/pcc/SKILL.md",
  ".claude/skills/pcc/SKILL.md",
  "CLAUDE.md",
  "starter/runbook/00-prerequisites.md",
  "packages/adk/src/generated/agent-pin.ts",
  "packages/adk/src/generated/context.ts",
];

export type Tree = { pyproject: string | null; files: string[] };

type Value = string | string[];
type Sections = Map<string, Map<string, Value>>;

/** Drop a `#` comment that is not inside a quoted string. */
function stripComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

const strings = (raw: string) => [...raw.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
const unquote = (key: string) => key.trim().replace(/^"(.*)"$|^'(.*)'$/, (_, a, b) => a ?? b);

/** Minimal TOML reader: section headers, `key = "string"` and `key = ["array", ...]` (arrays may span lines). */
function parseToml(text: string): Sections {
  const sections: Sections = new Map();
  let current = new Map<string, Value>();
  sections.set("", current);
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]).trim();
    if (!line) continue;
    const header = /^\[([^\[\]]+)\]$/.exec(line);
    if (header) {
      const name = header[1].split(".").map(unquote).join(".");
      current = sections.get(name) ?? new Map();
      sections.set(name, current);
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = unquote(line.slice(0, eq));
    let raw = line.slice(eq + 1).trim();
    if (raw.startsWith("[")) {
      while (!stripComment(raw).trimEnd().endsWith("]") && i + 1 < lines.length) raw += " " + stripComment(lines[++i]).trim();
      current.set(key, strings(raw));
    } else {
      const s = strings(raw);
      current.set(key, s.length ? s[0] : raw);
    }
  }
  return sections;
}

const asList = (v: Value | undefined) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * What the pinned tree lacks, measured against HEAD's pyproject:
 *  - the module of HEAD's [project.scripts] pcc-node entry,
 *  - HEAD's [tool.setuptools.packages.find] include,
 *  - every HEAD file that HEAD's [tool.setuptools.package-data] globs match.
 * Paths are relative to packages/pcc-node. An empty result means no gaps.
 */
export function pinGaps(head: { pyproject: string; files: string[] }, pin: Tree): string[] {
  const gaps: string[] = [];
  const want = parseToml(head.pyproject);
  const have = pin.pyproject === null ? null : parseToml(pin.pyproject);
  const pinFiles = new Set(pin.files);
  if (have === null) gaps.push("pyproject.toml is missing at the pinned commit");

  const entry = want.get("project.scripts")?.get("pcc-node");
  if (typeof entry === "string") {
    const module = entry.split(":")[0].trim();
    const base = module.split(".").join("/");
    if (!pinFiles.has(`${base}.py`) && !pinFiles.has(`${base}/__init__.py`)) {
      gaps.push(`console-script module ${module} (${base}.py) is missing at the pinned commit`);
    }
  }

  const include = asList(want.get("tool.setuptools.packages.find")?.get("include"));
  if (include) {
    const got = have ? asList(have.get("tool.setuptools.packages.find")?.get("include")) : undefined;
    if (!have?.has("tool.setuptools.packages.find")) {
      gaps.push(`[tool.setuptools.packages.find] is missing at the pinned commit (HEAD include = ${JSON.stringify(include)})`);
    } else if (JSON.stringify(got) !== JSON.stringify(include)) {
      gaps.push(`[tool.setuptools.packages.find] include is ${JSON.stringify(got ?? null)} at the pinned commit, HEAD has ${JSON.stringify(include)}`);
    }
  }

  const data = want.get("tool.setuptools.package-data");
  for (const [pkg, globs] of data ?? []) {
    for (const glob of asList(globs) ?? []) {
      const pattern = globToRegExp(pkg === "*" ? glob : `${pkg.split(".").join("/")}/${glob}`);
      for (const file of head.files.filter((f) => pattern.test(f))) {
        if (!pinFiles.has(file)) gaps.push(`package-data file ${file} (${pkg} = "${glob}") is missing at the pinned commit`);
      }
    }
  }
  return gaps;
}

// --- git, read from the repository root, no network --------------------------

const git = (...args: string[]) => execFileSync("git", args, { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const gitOk = (...args: string[]) => {
  try {
    execFileSync("git", args, { cwd: REPO, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

function treeAt(rev: string): Tree {
  let pyproject: string | null = null;
  try {
    pyproject = execFileSync("git", ["show", `${rev}:${NODE}/pyproject.toml`], { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    pyproject = null;
  }
  const files = git("ls-tree", "-r", "--name-only", rev, "--", `${NODE}/pcc_node`)
    .split("\n")
    .filter(Boolean)
    .map((p) => p.slice(NODE.length + 1));
  return { pyproject, files };
}

function headTree(): { pyproject: string; files: string[] } {
  const t = treeAt("HEAD");
  if (t.pyproject === null) throw new Error(`HEAD has no ${NODE}/pyproject.toml`);
  return { pyproject: t.pyproject, files: t.files };
}

const shallow = git("rev-parse", "--is-shallow-repository").trim() === "true";

// --- synthetic trees for the pure cases ----------------------------------------

const HEAD_PYPROJECT = `[project]
name = "pcc-node"

[project.scripts]
pcc-node = "pcc_node._entry:run"  # console script

[tool.setuptools]
include-package-data = true

[tool.setuptools.packages.find]
include = [
    "pcc_node",
    "pcc_node.*",
]

[tool.setuptools.package-data]
pcc_node = ["ui_templates/*.html"]
`;
const HEAD_FILES = [
  "pcc_node/__init__.py",
  "pcc_node/_entry.py",
  "pcc_node/cli.py",
  "pcc_node/ui_templates/__init__.py",
  "pcc_node/ui_templates/device-config.html",
  "pcc_node/ui_templates/job-status.html",
];

describe("published pcc-node pin", () => {
  it("A every non-test file prints the same 40-hex pin, the generated ones included", () => {
    const out = git(
      "grep", "-I", "-o", "-E",
      "-e", "physical-capability-cloud(\\.git)?@[0-9a-f]{7,40}",
      // install.sh prints the pin through a variable: `...cloud.git@${PCC_NODE_COMMIT}`.
      "-e", "PCC_NODE_COMMIT=[\"']?[0-9a-f]{7,40}",
      "--", ".",
      ":(exclude,glob)**/__tests__/**",
      ":(exclude,glob)**/tests/**",
      ":(exclude,glob)**/test_*.py",
      ":(exclude,glob)**/*.test.*",
    );
    const hits = out.split("\n").filter(Boolean).map((line) => {
      const colon = line.indexOf(":");
      const match = line.slice(colon + 1);
      return { file: line.slice(0, colon), pin: /([0-9a-f]{7,40})$/.exec(match)![1] };
    });
    const files = new Set(hits.map((h) => h.file));
    for (const file of PRINTED) expect(files.has(file), `${file} prints no pcc-node pin`).toBe(true);
    expect(files.size).toBeGreaterThanOrEqual(PRINTED.length);
    expect([...new Set(hits.map((h) => h.pin))].sort()).toEqual([PIN]);
    expect(PIN).toMatch(/^[0-9a-f]{40}$/);
  });

  it("B pinGaps names each missing item and returns [] for an identical pair", () => {
    const head = { pyproject: HEAD_PYPROJECT, files: HEAD_FILES };

    const noEntry = pinGaps(head, { pyproject: HEAD_PYPROJECT, files: HEAD_FILES.filter((f) => f !== "pcc_node/_entry.py") });
    expect(noEntry).toHaveLength(1);
    expect(noEntry[0]).toContain("pcc_node/_entry.py");

    const noFind = pinGaps(head, {
      pyproject: HEAD_PYPROJECT.replace(/\[tool\.setuptools\.packages\.find\][^[]*include = \[[^\]]*\]\n/, ""),
      files: HEAD_FILES,
    });
    expect(noFind).toHaveLength(1);
    expect(noFind[0]).toContain("[tool.setuptools.packages.find]");

    const noTemplate = pinGaps(head, { pyproject: HEAD_PYPROJECT, files: HEAD_FILES.filter((f) => !f.endsWith("job-status.html")) });
    expect(noTemplate).toHaveLength(1);
    expect(noTemplate[0]).toContain("pcc_node/ui_templates/job-status.html");

    expect(pinGaps(head, { pyproject: HEAD_PYPROJECT, files: [...HEAD_FILES] })).toEqual([]);
  });

  it.skipIf(shallow)("C the pin is an ancestor of HEAD and has everything HEAD's pyproject names (skipped in a shallow clone: the pinned commit's tree is not there)", () => {
    expect(gitOk("cat-file", "-e", `${PIN}^{commit}`), `${PIN} is not a commit in this clone`).toBe(true);
    expect(gitOk("merge-base", "--is-ancestor", PIN, "HEAD"), `${PIN} is not an ancestor of HEAD`).toBe(true);
    const head = headTree();
    // The HEAD pyproject really names the three things (so [] below is not vacuous).
    const all = pinGaps(head, { pyproject: null, files: [] }).join("\n");
    expect(all).toContain("pcc_node/_entry.py");
    expect(all).toContain("[tool.setuptools.packages.find]");
    expect(all).toContain("pcc_node/ui_templates/job-status.html");
    expect(pinGaps(head, treeAt(PIN))).toEqual([]);
  });

  it.skipIf(shallow)("D the previous pin 700dcfe9 would have been caught (skipped in a shallow clone: that commit's tree is not there)", () => {
    const gaps = pinGaps(headTree(), treeAt(OLD_PIN));
    expect(gaps).not.toEqual([]);
    expect(gaps.join("\n")).toContain("pcc_node/_entry.py");
  });
});
