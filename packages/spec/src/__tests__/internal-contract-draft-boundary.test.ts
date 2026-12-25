import { execFileSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";

type ExportTarget = string | { [condition: string]: ExportTarget };
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  exports: Record<string, ExportTarget>;
  files: string[];
  scripts: Record<string, string>;
};
const packageRoot = new URL("../../", import.meta.url);
const distRoot = new URL("dist/", packageRoot);
const privateNames = new Set([
  "draftContractTerms",
  "checkContractDraftClosed",
  "confirmationHolds",
  "authenticatedSubject",
]);

function runtimeTarget(target: ExportTarget): string {
  if (typeof target === "string") return target;
  const runtime = target.import ?? target.default;
  if (runtime === undefined) throw new Error("Public export has no runtime target");
  return runtimeTarget(runtime);
}

function allTargets(target: ExportTarget): string[] {
  return typeof target === "string" ? [target] : Object.values(target).flatMap(allTargets);
}

function distFiles(directory: URL): URL[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
    return entry.isDirectory() ? distFiles(path) : [path];
  });
}

function internalModuleSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const parsed = ts.createSourceFile("packed-module.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  function visit(node: ts.Node): void {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      specifier = node.arguments[0];
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    }
    if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.includes("internal/")) {
      specifiers.push(specifier.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return specifiers;
}

describe("packed module specifier scan", () => {
  it("finds internal static imports, export-from, dynamic imports, and declaration imports", () => {
    const source = `import "../internal/side-effect.js";
import { draft } from "../internal/contract-draft.js";
export { draft } from "../internal/export.js";
const load = () => import("../internal/lazy.js");
type Draft = import("../internal/types.js").Draft;
import DraftModule = require("../internal/equal.js");`;
    expect(internalModuleSpecifiers(source)).toEqual([
      "../internal/side-effect.js",
      "../internal/contract-draft.js",
      "../internal/export.js",
      "../internal/lazy.js",
      "../internal/types.js",
      "../internal/equal.js",
    ]);
  });

  it("ignores public specifiers, comments, and ordinary strings", () => {
    const source = `import { publicValue } from "./public.js";
export { publicValue } from "./public.js";
const load = () => import("./public.js");
// import "../internal/comment.js";
const text = "internal/ is ordinary text";`;
    expect(internalModuleSpecifiers(source)).toEqual([]);
  });
});

function parsedConfig(name: string): ts.ParsedCommandLine {
  const path = fileURLToPath(new URL(name, packageRoot));
  const read = ts.readConfigFile(path, ts.sys.readFile);
  if (read.error) throw new Error(`cannot read ${name}`);
  return ts.parseJsonConfigFileContent(read.config, ts.sys, fileURLToPath(packageRoot), undefined, path);
}

describe("the build never compiles the private contract draft", () => {
  it("tsconfig.build.json extends tsconfig.json and excludes src/internal", () => {
    const raw = JSON.parse(readFileSync(new URL("tsconfig.build.json", packageRoot), "utf8")) as { extends: string; exclude: string[] };
    expect(raw.extends).toBe("./tsconfig.json");
    expect(raw.exclude).toContain("src/internal/**");
    const internal = (files: string[]) => files.filter((file) => file.includes("/src/internal/"));
    expect(internal(parsedConfig("tsconfig.build.json").fileNames)).toEqual([]);
    // Typecheck still covers the private draft.
    expect(internal(parsedConfig("tsconfig.json").fileNames).map((file) => file.slice(file.indexOf("/src/") + 1)))
      .toContain("src/internal/contract-draft.ts");
  });

  it("the build script removes dist/internal and compiles with tsconfig.build.json; typecheck keeps tsconfig.json", () => {
    expect(pkg.scripts.build).toBe(
      `node -e "require('fs').rmSync('dist/internal',{recursive:true,force:true})" && tsc -p tsconfig.build.json`,
    );
    expect(pkg.scripts.typecheck).toBe("tsc --noEmit");
  });

  it("the build script uses no shell 'rm ' (it must also run on Windows shells)", () => {
    expect(pkg.scripts.build).not.toContain("rm ");
  });
});

describe("the private contract draft stays outside the published package", () => {
  it("the build left no dist/internal", () => {
    expect(existsSync(new URL("index.js", distRoot))).toBe(true);
    expect(existsSync(new URL("internal/", distRoot))).toBe(false);
  });

  it.each(Object.entries(pkg.exports))("built export %s exposes no private draft or confirmation check", async (_key, target) => {
    const builtModule = await import(/* @vite-ignore */ new URL(runtimeTarget(target), packageRoot).href);
    expect(Object.keys(builtModule).filter((name) => privateNames.has(name) || /contractdraft/i.test(name))).toEqual([]);
  }, 30_000);

  it("the built root re-exports the two confirmation schemas and none of the check functions", async () => {
    const root = await import(/* @vite-ignore */ new URL("index.js", distRoot).href) as Record<string, unknown>;
    expect(typeof root.IntakeConfirmationEventSchema).toBe("object");
    expect(typeof root.IntakeSubjectSchema).toBe("object");
    expect(root).not.toHaveProperty("confirmationHolds");
    expect(root).not.toHaveProperty("authenticatedSubject");
  }, 30_000);

  it("no built file contains the private schema name", () => {
    const distPath = fileURLToPath(distRoot);
    const leaks = distFiles(distRoot)
      .filter((path) => readFileSync(path, "utf8").includes("pcc.internal.contract-draft.v1"))
      .map((path) => fileURLToPath(path).slice(distPath.length));
    expect(leaks).toEqual([]);
  });

  it("the publish file list excludes dist/internal", () => {
    expect(pkg.files).toContain("!dist/internal");
  });

  it("the packed package contains no internal draft files, schema name, or imports", () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "pcc-spec-pack-"));
    try {
      execFileSync("pnpm", ["pack", "--pack-destination", temporaryRoot], {
        cwd: fileURLToPath(packageRoot),
        stdio: "ignore",
        timeout: 120_000,
      });
      const archives = readdirSync(temporaryRoot).filter((name) => name.endsWith(".tgz"));
      expect(archives).toHaveLength(1);
      const archive = join(temporaryRoot, archives[0]!);
      const listingPath = join(temporaryRoot, "entries.txt");
      const listingFile = openSync(listingPath, "w");
      try {
        execFileSync("tar", ["-tzf", archive], {
          stdio: ["ignore", listingFile, "ignore"],
          timeout: 120_000,
        });
      } finally {
        closeSync(listingFile);
      }
      const entries = readFileSync(listingPath, "utf8").trim().split("\n");
      expect(entries.filter((entry) => entry.startsWith("package/dist/internal/"))).toEqual([]);

      const extractedRoot = join(temporaryRoot, "extracted");
      mkdirSync(extractedRoot);
      execFileSync("tar", ["-xzf", archive, "-C", extractedRoot], { stdio: "ignore", timeout: 120_000 });
      const extractedUrl = pathToFileURL(`${extractedRoot}/`);
      const packedFiles = distFiles(extractedUrl);
      const leaks = packedFiles
        .filter((path) => readFileSync(path, "utf8").includes("pcc.internal.contract-draft.v1"))
        .map((path) => fileURLToPath(path).slice(extractedRoot.length + 1));
      expect(leaks).toEqual([]);
      const importLeaks = packedFiles
        .filter((path) => /\.(?:js|d\.ts)$/.test(path.pathname))
        .flatMap((path) => internalModuleSpecifiers(readFileSync(path, "utf8"))
          .map((specifier) => ({ path: fileURLToPath(path).slice(extractedRoot.length + 1), specifier })));
      expect(importLeaks).toEqual([]);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  }, 180_000);

  it("the publish file list drops a planted dist/internal file from the packed tarball", () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "pcc-spec-planted-"));
    try {
      const copyRoot = join(temporaryRoot, "package");
      mkdirSync(copyRoot);
      const sourceRoot = fileURLToPath(packageRoot);
      for (const name of ["package.json", "README.md", "LICENSE"]) {
        if (existsSync(join(sourceRoot, name))) cpSync(join(sourceRoot, name), join(copyRoot, name));
      }
      cpSync(join(sourceRoot, "dist"), join(copyRoot, "dist"), { recursive: true });
      mkdirSync(join(copyRoot, "dist", "internal"), { recursive: true });
      writeFileSync(join(copyRoot, "dist", "internal", "x.js"), "export const planted = true;\n");
      const destination = join(temporaryRoot, "out");
      mkdirSync(destination);
      execFileSync("pnpm", ["pack", "--pack-destination", destination], {
        cwd: copyRoot,
        stdio: "ignore",
        timeout: 120_000,
      });
      const archives = readdirSync(destination).filter((name) => name.endsWith(".tgz"));
      expect(archives).toHaveLength(1);
      const entries = execFileSync("tar", ["-tzf", join(destination, archives[0]!)], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 120_000,
      }).trim().split("\n");
      expect(entries).toContain("package/dist/index.js");
      expect(entries.filter((entry) => entry.includes("dist/internal"))).toEqual([]);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  }, 180_000);

  it("no public export target points into internal", () => {
    expect(Object.values(pkg.exports).flatMap(allTargets).filter((path) => /(?:^|\/)internal(?:\/|$)/.test(path))).toEqual([]);
  });
});
