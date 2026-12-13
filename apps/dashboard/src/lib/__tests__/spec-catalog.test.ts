// @vitest-environment node

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { PUBLISHED_SURFACES, UNCHECKED_SURFACES } from "../public-claims.js";
import {
  MEDIA_TYPES,
  PUBLIC_PATHS,
  REVIEWED_FIELDS,
  SOURCE_ENTRY_KEYS,
  SPEC_CATALOG_PATH,
  SPEC_CATALOG_SOURCES_PATH,
  SPEC_CATALOG_SOURCES_SCHEMA,
  SpecCatalogError,
  buildSpecCatalog,
  isPublicSpecPath,
  parseSpecCatalogSources,
  serializeSpecJson,
  specCatalogMode,
  type ArtifactRead,
  type SpecCatalog,
  type SpecCatalogErrorCode,
  type SpecSourceEntry,
} from "../spec-catalog.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const REGENERATE = "SPEC_CATALOG_WRITE=1 pnpm --filter @pcc/dashboard exec vitest run src/lib/__tests__/spec-catalog.test.ts";
const FILE_BYTES = new TextEncoder().encode("{}\n");

function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const REVIEW_DIGEST = `sha256:${hash(FILE_BYTES)}`;

function readText(path: string): string {
  return readFileSync(join(REPO_ROOT, path), "utf8");
}

function readArtifact(root: string, path: string): ArtifactRead {
  try {
    const fullPath = join(root, path);
    if (!lstatSync(fullPath).isFile()) return { kind: "not-regular" };
    if (realpathSync(fullPath) !== join(realpathSync(root), path)) return { kind: "not-regular" };
    return { kind: "file", bytes: readFileSync(fullPath) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw error;
  }
}

function validEntry(changes: Partial<SpecSourceEntry> = {}): SpecSourceEntry {
  return {
    id: "example.spec",
    title: "Example specification",
    kind: "document",
    path: "docs/rfcs/example.md",
    disclosure: "public",
    version: "unknown",
    documentStatus: "unknown",
    implementationStatus: "unknown",
    testEvidence: "unknown",
    dependsOn: "unknown",
    reviewedSha256: "unknown",
    ...changes,
  };
}

function parseEntries(entries: unknown[]) {
  return parseSpecCatalogSources({ schema: SPEC_CATALOG_SOURCES_SCHEMA, entries });
}

function memoryCatalog(
  entries: SpecSourceEntry[] = [validEntry()],
  files: ReadonlyMap<string, ArtifactRead> = new Map(entries.map(({ path }) => [path, { kind: "file", bytes: FILE_BYTES }])),
): SpecCatalog {
  return buildSpecCatalog(parseEntries(entries), (path) => files.get(path) ?? { kind: "missing" }, hash);
}

function refusal(run: () => unknown, code: SpecCatalogErrorCode, subject?: string): SpecCatalogError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SpecCatalogError);
  const error = caught as SpecCatalogError;
  expect(error.code).toBe(code);
  if (subject !== undefined) expect(error.subject).toBe(subject);
  expect(error.message).toBe(`${error.code}: ${error.subject}`);
  return error;
}

function readCatalog(): SpecCatalog {
  return JSON.parse(readText(SPEC_CATALOG_PATH)) as SpecCatalog;
}

function differingRecords(built: SpecCatalog, committedText: string): string[] {
  try {
    const committed = JSON.parse(committedText) as SpecCatalog;
    if (committed === null || typeof committed !== "object" || !Array.isArray(committed.records)
      || committed.records.some((record) => !record || typeof record.id !== "string")
      || JSON.stringify({ ...committed, records: [] }) !== JSON.stringify({ ...built, records: [] })) return ["catalog"];
    const ids = [...new Set([
      ...built.records.filter((record, index) => JSON.stringify(record)
        !== JSON.stringify(committed.records[index])).map((record) => record.id),
      ...committed.records.filter((record, index) => JSON.stringify(record)
        !== JSON.stringify(built.records[index])).map((record) => record.id),
    ])];
    return ids.length ? ids : ["catalog"];
  } catch {
    return ["catalog"];
  }
}

const committedEntries = parseSpecCatalogSources(JSON.parse(readText(SPEC_CATALOG_SOURCES_PATH))).entries;

const knownValues = {
  version: "1.0.0",
  documentStatus: "draft",
  implementationStatus: "not-implemented",
  testEvidence: "not-run",
  dependsOn: [],
} as const;

const deniedParts = [
  [["pri", "vate"].join(""), "notes.md"],
  [["sec", "ret"].join(""), "notes.md"],
  [["sec", "rets"].join(""), "notes.md"],
  [[".", "env"].join(""), "notes.md"],
  [[".", "env", ".local"].join(""), "notes.md"],
  [["node", "_modules"].join(""), "notes.md"],
  [["di", "st"].join(""), "notes.md"],
  [["cover", "age"].join(""), "notes.md"],
  [["test-", "keys", ".json"].join("")],
  [["test-", "key", ".json"].join("")],
  [["test", ".", "pem"].join("")],
  [["test", ".", "key"].join("")],
  [["test", ".", "p12"].join("")],
  [["test", ".", "pfx"].join("")],
];
const deniedCases = deniedParts.flatMap((parts, index) => {
  const upperParts = parts.length > 1 ? [parts[0].toUpperCase(), ...parts.slice(1)]
    : parts[0].endsWith(".json") ? [parts[0].slice(0, -5).toUpperCase() + ".json"]
      : [parts[0].replace(/\.[^.]+$/, (extension) => extension.toUpperCase())];
  return [
    { name: `rule ${index + 1} lower case`, path: ["docs", "rfcs", ...parts].join("/") },
    { name: `rule ${index + 1} upper case`, path: ["docs", "rfcs", ...upperParts].join("/") },
  ];
});

describe("specification catalog", () => {
  it("C1 the committed catalog is the build of its sources", () => {
    const sources = parseSpecCatalogSources(JSON.parse(readText(SPEC_CATALOG_SOURCES_PATH)));
    const built = buildSpecCatalog(sources, (path) => readArtifact(REPO_ROOT, path), hash);
    const serialized = serializeSpecJson(built);
    const mode = specCatalogMode(process.env);
    if (mode === "write") writeFileSync(join(REPO_ROOT, SPEC_CATALOG_PATH), serialized);
    const committed = readText(SPEC_CATALOG_PATH);
    if (committed !== serialized) {
      throw new Error(`Catalog differs: ${differingRecords(built, committed).join(", ")}. Regenerate: ${REGENERATE}`);
    }
  });

  it("C2 both files are in canonical form", () => {
    const sources = readText(SPEC_CATALOG_SOURCES_PATH);
    const catalog = readText(SPEC_CATALOG_PATH);
    expect(sources).toBe(serializeSpecJson(parseSpecCatalogSources(JSON.parse(sources))));
    expect(catalog).toBe(serializeSpecJson(JSON.parse(catalog)));
    for (const text of [sources, catalog]) {
      expect(/^[\x00-\x7f]*$/.test(text)).toBe(true);
      expect(text.endsWith("\n")).toBe(true);
      expect(text.endsWith("\n\n")).toBe(false);
    }
    const original = validEntry({ reviewedSha256: REVIEW_DIGEST, dependsOn: [] });
    const reversed = Object.fromEntries(Object.entries(original).reverse());
    const parsed = parseEntries([reversed]).entries[0];
    expect(Object.keys(parsed)).toEqual(SOURCE_ENTRY_KEYS);
    expect(parsed).not.toBe(reversed);
    expect(parsed.dependsOn).not.toBe(original.dependsOn);
  });

  it.each(committedEntries)("C3 every record matches its file: $id", ({ id, path }) => {
    const record = readCatalog().records.find((item) => item.id === id);
    expect(record).toBeDefined();
    expect(record!.path).toBe(path);
    const artifact = readArtifact(REPO_ROOT, path);
    expect(artifact.kind).toBe("file");
    if (artifact.kind !== "file") throw new Error(`Not a regular file: ${path}`);
    expect(artifact.bytes.byteLength).toBe(record!.bytes);
    expect(`sha256:${hash(artifact.bytes)}`).toBe(record!.sha256);
    expect(record!.mediaType).toBe(MEDIA_TYPES[extname(path) as keyof typeof MEDIA_TYPES]);
  });

  it.each(SOURCE_ENTRY_KEYS.map((key) => ({ name: key, key })))("C4 a missing field is refused, never defaulted: $name", ({ key }) => {
    const entry: Record<string, unknown> = { ...validEntry() };
    delete entry[key];
    refusal(() => parseEntries([entry]), "missing-field", key);
  });

  it.each([
    ...["notes", "owner"].map((key) => ({ name: key, key, enumerable: true })),
    { name: "symbol", key: Symbol("extra"), enumerable: true },
    { name: "non-enumerable", key: "hidden", enumerable: false },
  ])("C5 an extra field is refused: $name", ({ key, enumerable }) => {
    const entry = validEntry();
    Object.defineProperty(entry, key, { value: "example", enumerable });
    refusal(() => parseEntries([entry]), "unknown-field", String(key));
  });

  it("C6 incomplete lists every unknown field", () => {
    expect(memoryCatalog().records[0].incomplete).toEqual([...REVIEWED_FIELDS, "review"]);
    const entry = validEntry({ ...knownValues, dependsOn: [], reviewedSha256: REVIEW_DIGEST });
    expect(memoryCatalog([entry]).records[0].incomplete).toEqual([]);
    expect(memoryCatalog([{ ...entry, testEvidence: "unknown" }]).records[0].incomplete).toEqual(["testEvidence"]);
  });

  it.each([
    ...REVIEWED_FIELDS.map((field) => ({ name: field, field, accessor: false })),
    { name: "version accessor", field: "version" as const, accessor: true },
    { name: "every field an accessor", field: "version" as const, accessor: true },
  ])("C7 a reviewed field needs a review digest: $name", ({ name, field, accessor }) => {
    if (name === "every field an accessor") {
      const original = validEntry({ ...knownValues, dependsOn: [], reviewedSha256: REVIEW_DIGEST });
      const reads = new Map<string, number>();
      const entry: Record<string, unknown> = {};
      for (const key of SOURCE_ENTRY_KEYS) {
        Object.defineProperty(entry, key, {
          enumerable: true,
          get() {
            const count = (reads.get(key) ?? 0) + 1;
            reads.set(key, count);
            if (count > 1 && key === "id") return "example.other";
            if (count > 1 && key === "path") return "apps/dashboard/src/App.tsx";
            return original[key];
          },
        });
      }
      expect(parseEntries([entry]).entries[0]).toEqual(original);
      for (const key of SOURCE_ENTRY_KEYS) expect(reads.get(key), key).toBe(1);
      return;
    }
    const entry = { ...validEntry(), [field]: knownValues[field] };
    let reads = 0;
    if (accessor) {
      Object.defineProperty(entry, "version", {
        enumerable: true,
        get() {
          reads += 1;
          return reads === 1 ? "1.0.0" : "unknown";
        },
      });
    }
    refusal(() => parseEntries([entry]), "status-without-review", field);
    if (accessor) expect(reads).toBe(1);
  });

  it("C8 review state follows the digest", () => {
    expect(memoryCatalog([validEntry({ reviewedSha256: REVIEW_DIGEST })]).records[0].review).toBe("reviewed");
    const changed = memoryCatalog([validEntry({ reviewedSha256: `sha256:${"0".repeat(64)}` })]).records[0];
    expect(changed.review).toBe("changed-since-review");
    expect(changed.incomplete.at(-1)).toBe("review");
    expect(memoryCatalog().records[0].review).toBe("unreviewed");
  });

  it.each(["internal", "restricted", ""].map((value) => ({ name: value || "empty", value })))("C9 disclosure must be public: $name", ({ value }) => {
    refusal(() => parseEntries([{ ...validEntry(), disclosure: value }]), "not-public", "disclosure");
  });

  it.each([
    "apps/dashboard/src/App.tsx", "docs/SETUP_AGENT_SPEC.md",
    "packages/spec/src/economics/index.ts", "docs/rfcs",
  ].map((path) => ({ name: path, path })))("C10 paths outside the allowlist are refused: $name", ({ path }) => {
    refusal(() => parseEntries([validEntry({ path })]), "path-not-public", path);
    expect(isPublicSpecPath(path)).toBe(false);
    for (const record of readCatalog().records) expect(isPublicSpecPath(record.path)).toBe(true);
  });

  it.each(deniedCases)("C11 deny rules win inside allowed folders: $name", ({ path }) => {
    refusal(() => parseEntries([validEntry({ path })]), "path-denied", path);
    expect(isPublicSpecPath(path)).toBe(false);
  });

  it.each([
    "/docs/rfcs/example.md", "docs/rfcs/../example.md", "docs/rfcs/./example.md",
    "docs/rfcs\\example.md", "docs/rfcs//example.md", "./docs/rfcs/example.md", "docs/rfcs/example.md ",
    ["docs", "rfcs", ["%", "2e", "%", "2e"].join(""), "example.md"].join("/"),
    ["docs", "rfcs", ["priv", String.fromCodePoint(0x0430), "te"].join(""), "notes.md"].join("/"),
  ].map((path, index) => ({ name: `shape ${index + 1}`, path })))("C12 path shapes are checked: $name", ({ path }) => {
    refusal(() => parseEntries([validEntry({ path })]), "bad-path", path);
    expect(isPublicSpecPath(path)).toBe(false);
  });

  it.each(["docs/rfcs/notes.txt", "docs/rfcs/README"].map((path) => ({ name: path, path })))("C13 only listed media types: $name", ({ path }) => {
    refusal(() => parseEntries([validEntry({ path })]), "media-type", path);
    expect(isPublicSpecPath(path)).toBe(true);
  });

  it.each<{
    name: string; path: string; artifact: ArtifactRead; code: SpecCatalogErrorCode;
  }>([
    { name: "invalid UTF-8", path: "docs/rfcs/example.md", artifact: { kind: "file", bytes: new Uint8Array([0xff, 0xfe]) }, code: "not-utf8" },
    { name: "invalid JSON", path: "docs/rfcs/example.json", artifact: { kind: "file", bytes: new TextEncoder().encode("{") }, code: "not-json" },
    { name: "missing file", path: "docs/rfcs/example.md", artifact: { kind: "missing" }, code: "missing-file" },
    { name: "nonregular file", path: "docs/rfcs/example.md", artifact: { kind: "not-regular" }, code: "not-regular-file" },
  ])("C14 file content is checked: $name", ({ path, artifact, code }) => {
    refusal(() => memoryCatalog([validEntry({ path })], new Map([[path, artifact]])), code, path);
  });

  it("C15 dependsOn names other entries only", () => {
    const entry = validEntry({ reviewedSha256: REVIEW_DIGEST });
    const other = validEntry({ id: "example.other", path: "docs/rfcs/other.md" });
    for (const dependsOn of [["unknown.id"], [entry.id], [other.id, other.id], [42], null, "other"]) {
      refusal(() => parseEntries([{ ...entry, dependsOn }, other]), "bad-reference", entry.id);
    }
    expect(parseEntries([{ ...entry, dependsOn: [] }]).entries[0].dependsOn).toEqual([]);
    expect(parseEntries([{ ...entry, dependsOn: [other.id] }, other]).entries[0].dependsOn).toEqual([other.id]);
  });

  it("C16 ids and paths are unique", () => {
    const entry = validEntry();
    refusal(() => parseEntries([entry, validEntry({ path: "docs/rfcs/other.md" })]), "duplicate-id", entry.id);
    refusal(() => parseEntries([entry, validEntry({ id: "example.other" })]), "duplicate-path", entry.path);
  });

  it("C17 field formats are checked", () => {
    for (const id of ["Kernel.X", "a..b", "-lead", "", "a".repeat(81), 1]) {
      refusal(() => parseEntries([{ ...validEntry(), id }]), "bad-id", "id");
    }
    for (const title of ["", "x".repeat(81), " padded", "two\nlines", "trailing ", "control\u007f", 1]) {
      refusal(() => parseEntries([{ ...validEntry(), title }]), "bad-title", "title");
    }
    refusal(() => parseEntries([{ ...validEntry(), kind: "spec" }]), "bad-kind", "kind");
    refusal(() => parseEntries([{ ...validEntry(), version: "v 1" }]), "bad-version", "version");
    for (const field of ["documentStatus", "implementationStatus", "testEvidence"]) {
      refusal(() => parseEntries([{ ...validEntry(), [field]: "final" }]), "bad-status", field);
    }
    for (const reviewedSha256 of [`sha256:${"A".repeat(64)}`, "a".repeat(64)]) {
      refusal(() => parseEntries([{ ...validEntry(), reviewedSha256 }]), "bad-review-digest", "reviewedSha256");
    }
    const sources = { schema: SPEC_CATALOG_SOURCES_SCHEMA, entries: [validEntry()] };
    for (const value of [
      { ...sources, notes: "extra" }, { ...sources, schema: "wrong" },
      { ...sources, entries: [] }, { ...sources, entries: Array(501).fill(validEntry()) },
      null, [], { ...sources, entries: [null] }, { ...sources, entries: [new Date(0)] },
      { ...sources, entries: new Array(1) },
      JSON.parse(JSON.stringify({ ...sources, entries: { "0": validEntry(), length: 1 } })),
      { ...sources, [Symbol("extra")]: true },
      Object.defineProperty({ ...sources }, "hidden", { value: true, enumerable: false }),
    ]) refusal(() => parseSpecCatalogSources(value), "bad-shape", "sources");
  });

  it("C18 write mode never runs under CI", () => {
    expect(specCatalogMode({})).toBe("check");
    expect(specCatalogMode({ SPEC_CATALOG_WRITE: "1" })).toBe("write");
    refusal(() => specCatalogMode({ SPEC_CATALOG_WRITE: "1", CI: "true" }), "write-under-ci", "CI");
    expect(specCatalogMode({ SPEC_CATALOG_WRITE: "1", CI: "" })).toBe("write");
    expect(specCatalogMode({ SPEC_CATALOG_WRITE: "true" })).toBe("check");
    expect(specCatalogMode({ CI: "1" })).toBe("check");
    refusal(() => specCatalogMode({ SPEC_CATALOG_WRITE: "1", CI: "0" }), "write-under-ci", "CI");
  });

  it("C19 both files are published surfaces", () => {
    for (const path of [SPEC_CATALOG_SOURCES_PATH, SPEC_CATALOG_PATH]) {
      expect(PUBLISHED_SURFACES).toContain(path);
      expect(Object.hasOwn(UNCHECKED_SURFACES, path)).toBe(false);
    }
  });

  it("C20 the library is browser-safe", () => {
    const source = ts.createSourceFile("spec-catalog.ts", readText("apps/dashboard/src/lib/spec-catalog.ts"), ts.ScriptTarget.Latest, true);
    const violations: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)
        || (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)
        || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
        || (ts.isIdentifier(node) && (node.text === "require" || node.text === "process"))) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push(`line ${line + 1}: ${node.getText(source)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(violations).toEqual([]);
  });

  it.each([
    {
      name: "file content",
      check: () => {
        const path = "docs/rfcs/example.json";
        const files = new Map<string, ArtifactRead>([[path, { kind: "file", bytes: new TextEncoder().encode("{ zzq marker") }]]);
        const error = refusal(() => memoryCatalog([validEntry({ path })], files), "not-json", path);
        expect(error.message).not.toContain("zzq");
        expect(error.subject).not.toContain("zzq");
      },
    },
    {
      name: "long key with controls",
      check: () => {
        const key = "\u001b[2J\u009b" + "x".repeat(5000);
        const error = refusal(() => parseEntries([{ ...validEntry(), [key]: true }]), "unknown-field");
        expect(error.subject.length).toBeLessThanOrEqual(123);
        expect(error.subject.startsWith("\\u001b")).toBe(true);
        expect(error.subject).toBe(("\\u001b[2J\\u009b" + "x".repeat(5000)).slice(0, 120) + "...");
        for (const text of [error.subject, error.message]) expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      },
    },
    {
      name: "line feed in a path",
      check: () => {
        const path = "docs/rfcs/a" + "\n" + "b.md";
        const error = refusal(() => parseEntries([validEntry({ path })]), "bad-path", "docs/rfcs/a\\u000ab.md");
        expect(error.message).not.toContain("\n");
      },
    },
  ])("C21 errors carry no file content or unsafe subjects: $name", ({ check }) => {
    check();
  });

  it.each(PUBLIC_PATHS.filter((path) => !path.endsWith("/")).flatMap((path) => [
    { name: `${path}.json`, path: `${path}.json` },
    { name: `${path}/x.md`, path: `${path}/x.md` },
  ]))("C22 a file entry admits only itself: $name", ({ path }) => {
    expect(isPublicSpecPath(path)).toBe(false);
    refusal(() => parseEntries([validEntry({ path })]), "path-not-public", path);
  });

  it("C23 the file reader refuses links anywhere on the path", () => {
    const root = mkdtempSync(join(tmpdir(), "spec-catalog-"));
    try {
      mkdirSync(join(root, "docs/rfcs"), { recursive: true });
      mkdirSync(join(root, "outside"));
      writeFileSync(join(root, "docs/rfcs/real.md"), FILE_BYTES);
      writeFileSync(join(root, "outside/inner.md"), FILE_BYTES);
      symlinkSync(join(root, "docs/rfcs/real.md"), join(root, "docs/rfcs/link.md"));
      symlinkSync(join(root, "outside"), join(root, "docs/rfcs/linked"), "dir");
      expect(readArtifact(root, "docs/rfcs/real.md")).toEqual({ kind: "file", bytes: Buffer.from(FILE_BYTES) });
      expect(readArtifact(root, "docs/rfcs")).toEqual({ kind: "not-regular" });
      expect(readArtifact(root, "docs/rfcs/link.md")).toEqual({ kind: "not-regular" });
      const path = "docs/rfcs/linked/inner.md";
      expect(readArtifact(root, path)).toEqual({ kind: "not-regular" });
      const sources = parseEntries([validEntry({ path })]);
      refusal(() => buildSpecCatalog(sources, (artifactPath) => readArtifact(root, artifactPath), hash), "not-regular-file", path);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("C24 the parse reads each list once", () => {
    let entryReads = 0;
    const sources = {
      schema: SPEC_CATALOG_SOURCES_SCHEMA,
      get entries() {
        entryReads += 1;
        return [validEntry()];
      },
    };
    expect(parseSpecCatalogSources(sources)).toEqual(parseEntries([validEntry()]));
    expect(entryReads).toBe(1);

    const expandedEntries = [validEntry()];
    Object.defineProperty(expandedEntries, Symbol.iterator, {
      value: function* () {
        for (let index = 0; index < 501; index += 1) {
          yield validEntry({ id: `example.entry-${index}`, path: `docs/rfcs/entry-${index}.md` });
        }
      },
    });
    refusal(() => parseEntries(expandedEntries), "bad-shape", "sources");

    const emptyEntries = [validEntry()];
    Object.defineProperty(emptyEntries, Symbol.iterator, {
      value: function* () {},
    });
    refusal(() => parseEntries(emptyEntries), "bad-shape", "sources");

    let mapCalls = 0;
    const nonPublicEntry = validEntry({ path: "apps/dashboard/src/App.tsx" });
    const ownMapEntries = [validEntry()];
    Object.defineProperty(ownMapEntries, "map", {
      enumerable: false,
      value: () => {
        mapCalls += 1;
        return [nonPublicEntry];
      },
    });
    class MappedEntries extends Array<SpecSourceEntry> {
      override map<U>(
        _callback: (value: SpecSourceEntry, index: number, array: SpecSourceEntry[]) => U,
        _thisArg?: unknown,
      ): U[] {
        mapCalls += 1;
        return [nonPublicEntry] as unknown as U[];
      }
    }
    for (const entries of [ownMapEntries, new MappedEntries(validEntry())]) {
      const input = { schema: SPEC_CATALOG_SOURCES_SCHEMA, entries };
      expect(parseSpecCatalogSources(input)).toEqual(parseEntries(Array.from(entries)));
      const paths: string[] = [];
      buildSpecCatalog(input, (path) => {
        paths.push(path);
        return { kind: "file", bytes: FILE_BYTES };
      }, hash);
      expect(paths).toEqual([validEntry().path]);
      expect(paths.every(isPublicSpecPath)).toBe(true);
      expect(mapCalls).toBe(0);
    }

    const other = validEntry({ id: "example.other", path: "docs/rfcs/other.md" });
    const later = validEntry({ id: "example.later", path: "docs/rfcs/later.md" });
    const dependsOn = [other.id];
    let iterations = 0;
    Object.defineProperty(dependsOn, Symbol.iterator, {
      value: function* () {
        iterations += 1;
        yield iterations === 1 ? other.id : later.id;
      },
    });
    const entry = validEntry({ dependsOn, reviewedSha256: REVIEW_DIGEST });
    expect(parseEntries([entry, other, later]).entries[0].dependsOn).toEqual([other.id]);
    expect(iterations).toBe(1);

    const repeatedDependsOn = [other.id];
    Object.defineProperty(repeatedDependsOn, Symbol.iterator, {
      value: function* () {
        yield other.id;
        yield other.id;
      },
    });
    const duplicateReferences = validEntry({ dependsOn: repeatedDependsOn, reviewedSha256: REVIEW_DIGEST });
    refusal(() => parseEntries([duplicateReferences, other]), "bad-reference", duplicateReferences.id);
  });
});
