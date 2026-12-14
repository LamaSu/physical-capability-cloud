export const SPEC_CATALOG_SCHEMA = "pcc.spec-catalog.v0" as const;
export const SPEC_CATALOG_SOURCES_SCHEMA = "pcc.spec-catalog-sources.v0" as const;
export const SPEC_CATALOG_SOURCES_PATH = "docs/spec-catalog/sources.json" as const;
export const SPEC_CATALOG_PATH = "docs/spec-catalog/catalog.json" as const;
export const SPEC_ARTIFACT_KINDS = [
  "document", "interface-source", "reference-source", "test-vectors", "manifest",
] as const;
export const DOCUMENT_STATUSES = [
  "draft", "experimental", "accepted-normative", "deprecated", "withdrawn", "superseded", "unknown",
] as const;
export const IMPLEMENTATION_STATUSES = [
  "not-implemented", "implemented-in-library", "integrated", "deployed", "demonstrated", "repeated", "unknown",
] as const;
export const TEST_EVIDENCE_STATUSES = ["not-run", "passed", "failed", "stale", "unknown"] as const;
export const REVIEW_STATES = ["unreviewed", "reviewed", "changed-since-review"] as const;
export const REVIEWED_FIELDS = [
  "version", "documentStatus", "implementationStatus", "testEvidence", "dependsOn",
] as const;
export const SOURCE_ENTRY_KEYS = [
  "id", "title", "kind", "path", "disclosure", "version", "documentStatus",
  "implementationStatus", "testEvidence", "dependsOn", "reviewedSha256",
] as const;
export const MEDIA_TYPES = {
  ".md": "text/markdown",
  ".json": "application/json",
  ".ts": "text/x-typescript",
  ".py": "text/x-python",
} as const;
export const PUBLIC_PATHS = [
  "docs/EVIDENCE_SIGNING_PREIMAGE_MIGRATION.md",
  "docs/STANDARDS.md",
  "docs/CAPABILITY_PROFILES.md",
  "docs/rfcs/",
  "packages/kernel/src/adapters/types.ts",
  "packages/kernel/src/adapter-factory.ts",
  "packages/kernel/src/testing/",
  "packages/kernel/package.json",
  "packages/spec/src/util/canonical.ts",
  "packages/spec/src/evidence/vectors/",
  "packages/pcc-node/tests/goldens.json",
] as const;

export type SpecArtifactKind = typeof SPEC_ARTIFACT_KINDS[number];
export type DocumentStatus = typeof DOCUMENT_STATUSES[number];
export type ImplementationStatus = typeof IMPLEMENTATION_STATUSES[number];
export type TestEvidenceStatus = typeof TEST_EVIDENCE_STATUSES[number];
export type ReviewState = typeof REVIEW_STATES[number];
export type ReviewedField = typeof REVIEWED_FIELDS[number];

export interface SpecSourceEntry {
  id: string;
  title: string;
  kind: SpecArtifactKind;
  path: string;
  disclosure: "public";
  version: string;
  documentStatus: DocumentStatus;
  implementationStatus: ImplementationStatus;
  testEvidence: TestEvidenceStatus;
  dependsOn: "unknown" | string[];
  reviewedSha256: string;
}

export interface SpecCatalogSources {
  schema: typeof SPEC_CATALOG_SOURCES_SCHEMA;
  entries: SpecSourceEntry[];
}

export interface SpecCatalogRecord {
  id: string;
  title: string;
  kind: SpecArtifactKind;
  path: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  version: string;
  documentStatus: DocumentStatus;
  implementationStatus: ImplementationStatus;
  testEvidence: TestEvidenceStatus;
  dependsOn: "unknown" | string[];
  review: ReviewState;
  disclosure: "public";
  incomplete: Array<ReviewedField | "review">;
}

export interface SpecCatalog {
  schema: typeof SPEC_CATALOG_SCHEMA;
  sources: typeof SPEC_CATALOG_SOURCES_PATH;
  records: SpecCatalogRecord[];
}

export type ArtifactRead =
  | { kind: "file"; bytes: Uint8Array }
  | { kind: "missing" }
  | { kind: "not-regular" };

export type SpecCatalogErrorCode =
  | "bad-shape" | "missing-field" | "unknown-field" | "bad-id" | "bad-title"
  | "bad-kind" | "not-public" | "bad-path" | "path-denied" | "path-not-public"
  | "media-type" | "bad-version" | "bad-status" | "bad-reference"
  | "bad-review-digest" | "status-without-review" | "duplicate-id" | "duplicate-path"
  | "missing-file" | "not-regular-file" | "not-utf8" | "not-json" | "write-under-ci";

export class SpecCatalogError extends Error {
  public readonly subject: string;

  constructor(public readonly code: SpecCatalogErrorCode, subject: string) {
    const escaped = subject.replace(/[\u0000-\u001f\u007f-\u009f]/g,
      (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const safeSubject = escaped.length > 120 ? escaped.slice(0, 120) + "..." : escaped;
    super(`${code}: ${safeSubject}`);
    this.name = "SpecCatalogError";
    this.subject = safeSubject;
  }
}

function refuse(code: SpecCatalogErrorCode, subject: string): never {
  throw new SpecCatalogError(code, subject);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && values.includes(value as T);
}

function pathProblem(path: unknown): SpecCatalogErrorCode | undefined {
  if (typeof path !== "string" || path.length < 1 || path.length > 200
    || !/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(path)
    || path.split("/").some((segment) => segment === "." || segment === "..")) {
    return "bad-path";
  }
  const segments = path.toLowerCase().split("/");
  const last = segments[segments.length - 1];
  if (segments.some((segment) => segment === "private" || segment === "secret" || segment === "secrets"
    || segment.startsWith(".env") || ["node_modules", "dist", "coverage"].includes(segment))
    || last.endsWith("keys.json") || last.endsWith("key.json")
    || [".pem", ".key", ".p12", ".pfx"].some((extension) => last.endsWith(extension))) {
    return "path-denied";
  }
  if (!PUBLIC_PATHS.some((allowed) => allowed.endsWith("/") ? path.startsWith(allowed) : path === allowed)) {
    return "path-not-public";
  }
  return undefined;
}

export function isPublicSpecPath(path: string): boolean {
  return pathProblem(path) === undefined;
}

function mediaType(path: string): string {
  const last = path.split("/").at(-1)!;
  const extension = last.slice(last.lastIndexOf("."));
  if (!Object.hasOwn(MEDIA_TYPES, extension)) refuse("media-type", path);
  return MEDIA_TYPES[extension as keyof typeof MEDIA_TYPES];
}

export function parseSpecCatalogSources(value: unknown): SpecCatalogSources {
  if (!isPlainObject(value) || Object.getOwnPropertyNames(value).length !== 2
    || Object.getOwnPropertySymbols(value).length !== 0
    || !Object.hasOwn(value, "schema") || !Object.hasOwn(value, "entries")
    || value.schema !== SPEC_CATALOG_SOURCES_SCHEMA) {
    refuse("bad-shape", "sources");
  }
  const sourceEntries = value.entries;
  if (!Array.isArray(sourceEntries)) refuse("bad-shape", "sources");
  const entryList = Array.from(sourceEntries);
  if (entryList.length < 1 || entryList.length > 500 || !entryList.every(isPlainObject)) {
    refuse("bad-shape", "sources");
  }

  const entries = entryList.map((entry: Record<string, unknown>): SpecSourceEntry => {
    for (const key of SOURCE_ENTRY_KEYS) {
      if (!Object.hasOwn(entry, key)) refuse("missing-field", key);
    }
    for (const key of Object.getOwnPropertyNames(entry)) {
      if (!includes(SOURCE_ENTRY_KEYS, key)) refuse("unknown-field", key);
    }
    for (const symbol of Object.getOwnPropertySymbols(entry)) {
      refuse("unknown-field", String(symbol));
    }
    const { id, title, kind, path, disclosure, version, documentStatus,
      implementationStatus, testEvidence, dependsOn, reviewedSha256 } = entry;
    if (typeof id !== "string" || id.length < 1 || id.length > 80
      || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id)) refuse("bad-id", "id");
    if (typeof title !== "string" || title.length < 1 || title.length > 80
      || title !== title.trim() || /[\u0000-\u001f\u007f]/.test(title)) refuse("bad-title", "title");
    if (!includes(SPEC_ARTIFACT_KINDS, kind)) refuse("bad-kind", "kind");
    if (disclosure !== "public") refuse("not-public", "disclosure");
    const problem = pathProblem(path);
    if (problem) refuse(problem, typeof path === "string" ? path : "path");
    // The shape check above establishes a string before extension lookup.
    const publicPath = path as string;
    mediaType(publicPath);
    if (typeof version !== "string" || (version !== "unknown"
      && !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(version))) refuse("bad-version", "version");
    if (!includes(DOCUMENT_STATUSES, documentStatus)) refuse("bad-status", "documentStatus");
    if (!includes(IMPLEMENTATION_STATUSES, implementationStatus)) refuse("bad-status", "implementationStatus");
    if (!includes(TEST_EVIDENCE_STATUSES, testEvidence)) refuse("bad-status", "testEvidence");
    const references = dependsOn === "unknown" ? "unknown"
      : Array.isArray(dependsOn) ? Array.from(dependsOn) : refuse("bad-reference", id);
    if (references !== "unknown" && (!references.every((reference) => typeof reference === "string")
      || new Set(references).size !== references.length)) refuse("bad-reference", id);
    if (typeof reviewedSha256 !== "string" || (reviewedSha256 !== "unknown"
      && !/^sha256:[0-9a-f]{64}$/.test(reviewedSha256))) refuse("bad-review-digest", "reviewedSha256");
    if (reviewedSha256 === "unknown") {
      const reviewedValues = { version, documentStatus, implementationStatus, testEvidence, dependsOn };
      for (const field of REVIEWED_FIELDS) {
        if (reviewedValues[field] !== "unknown") refuse("status-without-review", field);
      }
    }
    return {
      id, title, kind, path: publicPath, disclosure, version, documentStatus,
      implementationStatus, testEvidence,
      dependsOn: references,
      reviewedSha256,
    };
  });

  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) refuse("duplicate-id", entry.id);
    ids.add(entry.id);
  }
  const paths = new Set<string>();
  for (const entry of entries) {
    if (paths.has(entry.path)) refuse("duplicate-path", entry.path);
    paths.add(entry.path);
  }
  for (const entry of entries) {
    if (entry.dependsOn !== "unknown") {
      for (const reference of entry.dependsOn) {
        if (!ids.has(reference) || reference === entry.id) refuse("bad-reference", entry.id);
      }
    }
  }
  return { schema: SPEC_CATALOG_SOURCES_SCHEMA, entries };
}

export function buildSpecCatalog(
  sources: SpecCatalogSources,
  read: (path: string) => ArtifactRead,
  sha256Hex: (bytes: Uint8Array) => string,
): SpecCatalog {
  const records = parseSpecCatalogSources(sources).entries.map((entry): SpecCatalogRecord => {
    const artifact = read(entry.path);
    if (artifact.kind === "missing") refuse("missing-file", entry.path);
    if (artifact.kind === "not-regular") refuse("not-regular-file", entry.path);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(artifact.bytes);
    } catch {
      refuse("not-utf8", entry.path);
    }
    const type = mediaType(entry.path);
    if (type === "application/json") {
      try {
        JSON.parse(text);
      } catch {
        refuse("not-json", entry.path);
      }
    }
    const sha256 = `sha256:${sha256Hex(artifact.bytes)}`;
    const review: ReviewState = entry.reviewedSha256 === "unknown" ? "unreviewed"
      : entry.reviewedSha256 === sha256 ? "reviewed" : "changed-since-review";
    const incomplete: Array<ReviewedField | "review"> = REVIEWED_FIELDS.filter((field) => entry[field] === "unknown");
    if (review !== "reviewed") incomplete.push("review");
    return {
      id: entry.id,
      title: entry.title,
      kind: entry.kind,
      path: entry.path,
      mediaType: type,
      bytes: artifact.bytes.byteLength,
      sha256,
      version: entry.version,
      documentStatus: entry.documentStatus,
      implementationStatus: entry.implementationStatus,
      testEvidence: entry.testEvidence,
      dependsOn: entry.dependsOn,
      review,
      disclosure: entry.disclosure,
      incomplete,
    };
  });
  return { schema: SPEC_CATALOG_SCHEMA, sources: SPEC_CATALOG_SOURCES_PATH, records };
}

export function serializeSpecJson(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

export function specCatalogMode(env: Readonly<Record<string, string | undefined>>): "check" | "write" {
  if (env.SPEC_CATALOG_WRITE === "1") {
    if (env.CI) refuse("write-under-ci", "CI");
    return "write";
  }
  return "check";
}

export const SPEC_REPO_BLOB = "https://github.com/LamaSu/physical-capability-cloud/blob/";

export function pinnedSpecLink(
  record: Pick<SpecCatalogRecord, "review" | "path" | "mediaType" | "sha256">,
  commit: string | null,
): string | null {
  if (record.review !== "reviewed") return null;
  if (commit === null || !/^[0-9a-f]{40}$/.test(commit)) return null;
  if (!isPublicSpecPath(record.path)) return null;
  const last = record.path.split("/").at(-1)!;
  const dot = last.lastIndexOf(".");
  const extension = last.slice(dot);
  if (dot < 0 || dot === last.length - 1 || !Object.hasOwn(MEDIA_TYPES, extension)
    || MEDIA_TYPES[extension as keyof typeof MEDIA_TYPES] !== record.mediaType) return null;
  if (!/^sha256:[0-9a-f]{64}$/.test(record.sha256)) return null;
  return SPEC_REPO_BLOB + commit + "/" + record.path.split("/").map(encodeURIComponent).join("/");
}
