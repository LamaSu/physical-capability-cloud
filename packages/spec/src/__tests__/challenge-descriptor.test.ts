import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as root from "../index.js";
import {
  CHALLENGE_DESCRIPTOR_SCHEMA,
  CHALLENGE_FUNDING_STATUSES,
  CHALLENGE_TITLE_PROBLEMS,
  CHALLENGE_TRACKS,
  CHALLENGE_VARIANTS,
  ChallengeDescriptorSchema,
  challengeTitleProblem,
  parseChallengeDescriptor,
} from "../types/challenge-descriptor.js";

const validInput = {
  schema: "pcc.challenge-descriptor.v0",
  id: "synthetic-plate-reader",
  version: "0.1.0",
  title: "Synthetic plate reader adapter",
  track: "analytical-instrument",
  variant: "clean-room",
  specs: [{ id: "kernel.device-adapter-contract", version: "0.0.0-test", digest: "sha256:" + "a".repeat(64) }],
  fixtures: [{ id: "fixture.synthetic-plate", version: "0.0.0-test", digest: "sha256:" + "b".repeat(64) }],
  runner: { id: "runner.conformance", version: "0.0.0-test", digest: "sha256:" + "c".repeat(64) },
  environment: { device: "synthetic", network: "none" },
  submission: { form: "source-archive" },
  acceptance: { rule: "all-pass", clauses: ["clause-1"], negativeControls: ["control-1"] },
  evaluation: { method: "pinned-runner-result", reviewer: "independent" },
  disclosure: { materials: "public-only", results: "unpublished" },
};

function freshInput() {
  return structuredClone(validInput);
}

function refuses(input: unknown, field: string) {
  const result = ChallengeDescriptorSchema.safeParse(input);
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.some((issue) => issue.path[0] === field)).toBe(true);
  }
}

function refusesKey(input: unknown, key: string) {
  const result = ChallengeDescriptorSchema.safeParse(input);
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.some((issue) => issue.code === "unrecognized_keys" && issue.keys.includes(key))).toBe(true);
  }
}

describe("ChallengeDescriptor v0", () => {
  it("D1 a complete descriptor parses, and absent funding reads unfunded", () => {
    const input = freshInput();
    const parsed = parseChallengeDescriptor(input);
    expect(parsed).toEqual({ ...input, funding: { status: "unfunded" } });
    expect(parsed.funding).toEqual({ status: "unfunded" });
    expect(parsed.schema).toBe(CHALLENGE_DESCRIPTOR_SCHEMA);
    for (const track of CHALLENGE_TRACKS) {
      for (const variant of CHALLENGE_VARIANTS) {
        expect(ChallengeDescriptorSchema.safeParse({ ...freshInput(), track, variant }).success).toBe(true);
      }
    }
  });

  it("D2 no deadline is invented", () => {
    expect(parseChallengeDescriptor(freshInput())).not.toHaveProperty("deadline");
    for (const closesAt of ["2027-01-31T00:00:00Z", "2027-01-31T00:00:00+02:00"]) {
      const deadline = { closesAt };
      expect(parseChallengeDescriptor({ ...freshInput(), deadline }).deadline).toEqual(deadline);
    }
    for (const closesAt of ["next month", "2027-01-31T00:00:00"]) {
      refuses({ ...freshInput(), deadline: { closesAt } }, "deadline");
    }
    refusesKey({ ...freshInput(), deadline: { closesAt: "2027-01-31T00:00:00Z", extra: true } }, "extra");
  });

  it("D3 funded names an opportunity and unfunded names none", () => {
    const funding = { status: "funded", opportunityId: "opp-1" };
    expect(parseChallengeDescriptor({ ...freshInput(), funding }).funding).toEqual(funding);
    expect(parseChallengeDescriptor({ ...freshInput(), funding: { status: "unfunded" } }).funding)
      .toEqual({ status: "unfunded" });
    for (const funding of [
      { status: "funded" },
      { status: "pending" },
      { status: "funded", opportunityId: "" },
      { status: "funded", opportunityId: "x".repeat(201) },
      null,
    ]) {
      refuses({ ...freshInput(), funding }, "funding");
    }
    refusesKey({ ...freshInput(), funding: { status: "unfunded", opportunityId: "opp-1" } }, "opportunityId");
  });

  it("D4 funding carries no amount, currency, reward or payout key", () => {
    for (const funding of [{ status: "funded", opportunityId: "opp-1" }, { status: "unfunded" }]) {
      for (const key of ["amount", "currency", "reward", "payout"]) {
        refusesKey({ ...freshInput(), funding: { ...funding, [key]: "extra" } }, key);
      }
    }
  });

  it("D5 no verifier, attester, reward, prize, amount or payout key", () => {
    for (const key of ["verifier", "attester", "reward", "prize", "amount", "payout"]) {
      refusesKey({ ...freshInput(), [key]: "extra" }, key);
    }
  });

  it("D6 the environment is synthetic with no network", () => {
    for (const environment of [
      { device: "physical", network: "none" },
      { device: "synthetic", network: "local" },
    ]) {
      refuses({ ...freshInput(), environment }, "environment");
    }
    const input = freshInput();
    refusesKey({ ...input, environment: { ...input.environment, extra: true } }, "extra");
  });

  it("D7 submission, evaluation and disclosure admit only their v0 values", () => {
    refuses({ ...freshInput(), submission: { form: "package" } }, "submission");
    for (const change of [{ reviewer: "author" }, { method: "self-report" }]) {
      const input = freshInput();
      refuses({ ...input, evaluation: { ...input.evaluation, ...change } }, "evaluation");
    }
    for (const change of [{ results: "published" }, { materials: "restricted" }]) {
      const input = freshInput();
      refuses({ ...input, disclosure: { ...input.disclosure, ...change } }, "disclosure");
    }
    for (const field of ["submission", "evaluation", "disclosure"] as const) {
      const input = freshInput();
      refusesKey({ ...input, [field]: { ...input[field], extra: true } }, "extra");
    }
  });

  it("D8 acceptance needs a clause and a negative control, unique and disjoint", () => {
    for (const change of [
      { clauses: [] },
      { negativeControls: [] },
      { clauses: ["clause-1", "clause-1"] },
      { negativeControls: ["control-1", "control-1"] },
      { negativeControls: ["clause-1"] },
      { rule: "any-pass" },
      { clauses: Array.from({ length: 257 }, (_, i) => `clause-${i}`) },
      { negativeControls: Array.from({ length: 65 }, (_, i) => `control-${i}`) },
    ]) {
      const input = freshInput();
      refuses({ ...input, acceptance: { ...input.acceptance, ...change } }, "acceptance");
    }
    for (const field of ["clauses", "negativeControls"] as const) {
      for (const id of ["", "-lead", "bad id", "a".repeat(65)]) {
        const input = freshInput();
        input.acceptance[field] = [id];
        refuses(input, "acceptance");
      }
    }
    const input = freshInput();
    refusesKey({ ...input, acceptance: { ...input.acceptance, extra: true } }, "extra");
  });

  it.each([
    { name: "specs", field: "specs" },
    { name: "fixtures", field: "fixtures" },
    { name: "runner", field: "runner" },
  ] as const)("D9 pinned refs need an exact version and a lowercase sha256 digest: $name", ({ field }) => {
    for (const change of [
      { version: "unknown" },
      { version: "Unknown" },
      { version: "" },
      { version: "-1" },
      { version: "a".repeat(65) },
      { digest: "sha256:" + "A".repeat(64) },
      { digest: "a".repeat(64) },
      { digest: "sha256:" + "a".repeat(63) },
    ]) {
      const input = freshInput();
      Object.assign(field === "runner" ? input.runner : input[field][0], change);
      refuses(input, field);
    }
    const input = freshInput();
    Object.assign(field === "runner" ? input.runner : input[field][0], { extra: true });
    refusesKey(input, "extra");
  });

  it("D10 pinned ids are unique within specs and within fixtures", () => {
    for (const field of ["specs", "fixtures"] as const) {
      const input = freshInput();
      input[field].push({ ...input[field][0], version: "1.0.0" });
      refuses(input, field);
      const shared = freshInput();
      shared.fixtures[0].id = shared.specs[0].id;
      expect(ChallengeDescriptorSchema.safeParse(shared).success).toBe(true);
      for (const length of [0, 33]) {
        const bounded = freshInput();
        bounded[field] = Array.from({ length }, (_, i) => ({ ...bounded.runner, id: `ref-${i}` }));
        refuses(bounded, field);
      }
    }
  });

  it.each([
    { name: "reward", title: "Adapter reward", second: "Adapter bounty",
      words: ["reward", "rewards", "prize", "prizes", "award", "awards", "bounty", "bounties"] },
    { name: "payout", title: "Adapter payout", second: "Earn by adapting",
      words: ["payout", "payouts", "pay out", "paid", "earn", "earns", "earned", "earning", "earnings", "compensation", "compensated"] },
    { name: "guarantee", title: "Guaranteed adapter", second: "Guarantees included",
      words: ["guarantee", "guarantees", "guaranteed"] },
    { name: "certification", title: "Certified adapter", second: "Eligibility check",
      words: ["certif", "certified", "certification", "eligib", "eligible", "eligibility"] },
  ])("D11 title wording: each class is refused and a plain title passes: $name", ({ name, title, second, words }) => {
    expect(CHALLENGE_TITLE_PROBLEMS).toContain(name);
    for (const wording of [title, second, ...words.map((word) => `Adapter ${word.toUpperCase()}`)]) {
      const input = { ...freshInput(), title: wording };
      refuses(input, "title");
      const result = ChallengeDescriptorSchema.safeParse(input);
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.path.length === 1 && issue.path[0] === "title"
          && issue.message.includes(name))).toBe(true);
      }
      expect(challengeTitleProblem(wording)).toBe(name);
    }
    for (const title of ["Synthetic plate reader adapter", "Earnest adapter", "Bountiful plate reader"]) {
      expect(challengeTitleProblem(title)).toBeNull();
      expect(ChallengeDescriptorSchema.safeParse({ ...freshInput(), title }).success).toBe(true);
    }
    expect(challengeTitleProblem("Certified guaranteed payout reward")).toBe("reward");
    expect(challengeTitleProblem("Certified guaranteed payout")).toBe("payout");
    expect(challengeTitleProblem("Certified guaranteed")).toBe("guarantee");
  });

  it("D12 title shape is checked", () => {
    for (const title of ["", "x".repeat(121), " padded", "padded ", "two\nlines", "tab\tinside", "null\u0000inside", "del\u007finside"]) {
      refuses({ ...freshInput(), title }, "title");
    }
  });

  it("D13 ids and versions follow their patterns", () => {
    for (const id of ["Synthetic", "-lead", "a--b", "", "a".repeat(65)]) {
      refuses({ ...freshInput(), id }, "id");
    }
    for (const version of ["1.0", "v1.0.0", "", "1.0.0-" + "x".repeat(59)]) {
      refuses({ ...freshInput(), version }, "version");
    }
    for (const field of ["specs", "fixtures", "runner"] as const) {
      for (const id of ["Kernel.X", "", "a".repeat(81), "a..b"]) {
        const input = freshInput();
        (field === "runner" ? input.runner : input[field][0]).id = id;
        refuses(input, field);
      }
    }
    refuses({ ...freshInput(), schema: "pcc.challenge-descriptor.v1" }, "schema");
    refuses({ ...freshInput(), track: "physical" }, "track");
    refuses({ ...freshInput(), variant: "custom" }, "variant");
  });

  it("D14 funding statuses are the opportunity contract's", () => {
    expect(CHALLENGE_FUNDING_STATUSES).toEqual(["unfunded", "funded"]);
  });

  it("D15 the root export carries the descriptor", () => {
    expect(root.ChallengeDescriptorSchema).toBe(ChallengeDescriptorSchema);
    expect(root.CHALLENGE_DESCRIPTOR_SCHEMA).toBe(CHALLENGE_DESCRIPTOR_SCHEMA);
  });

  it("D16 only this module declares ChallengeDescriptor", () => {
    const testFolder = resolve(new URL(".", import.meta.url).pathname);
    const testFile = join(testFolder, "challenge-descriptor.test.ts");
    const repoRoot = resolve(testFolder, "../../../..");
    const allowed = join(repoRoot, "packages/spec/src/types/challenge-descriptor.ts");
    const skipped = new Set(["node_modules", "dist", "build", "coverage"]);
    const declarations = [
      /\b(?:interface|type|class|enum)\s+ChallengeDescriptor\b/,
      /\bChallengeDescriptorSchema\s*[:=]/,
    ];
    const violations: string[] = [];
    const visited: string[] = [];
    function walk(folder: string) {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const file = join(folder, entry.name);
        if (entry.isDirectory() && !skipped.has(entry.name)) {
          walk(file);
        } else if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
          visited.push(relative(repoRoot, file));
          if (file === testFile || file === allowed) continue;
          const source = readFileSync(file, "utf8");
          if (declarations.some((pattern) => pattern.test(source))) violations.push(relative(repoRoot, file));
        }
      }
    }
    for (const group of ["packages", "apps"]) {
      const folder = join(repoRoot, group);
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isDirectory() || skipped.has(entry.name)) continue;
        const src = join(folder, entry.name, "src");
        if (readdirSync(join(folder, entry.name), { withFileTypes: true })
          .some((child) => child.isDirectory() && child.name === "src")) walk(src);
      }
    }
    expect(visited).toContain("packages/spec/src/types/challenge-descriptor.ts");
    expect(visited).toContain("packages/spec/src/__tests__/challenge-descriptor.test.ts");
    expect(visited.some((file) => file.startsWith("apps/"))).toBe(true);
    expect(visited.some((file) => file.startsWith("packages/") && !file.startsWith("packages/spec/"))).toBe(true);
    expect(visited.some((file) => file.endsWith(".tsx"))).toBe(true);
    function listSourceFiles(folder: string): string[] {
      return readdirSync(folder, { withFileTypes: true }).flatMap((item) => {
        const path = join(folder, item.name);
        if (item.isDirectory()) return listSourceFiles(path);
        return item.isFile() && /\.tsx?$/.test(item.name) ? [relative(repoRoot, path)] : [];
      });
    }
    const sourceGroups = ["packages", "apps"].sort();
    const listed = sourceGroups.flatMap((group) => {
      const groupFolder = join(repoRoot, group);
      return readdirSync(groupFolder, { withFileTypes: true }).flatMap((item) => {
        if (!item.isDirectory()) return [];
        const projectFolder = join(groupFolder, item.name);
        const hasSource = readdirSync(projectFolder, { withFileTypes: true })
          .some((source) => source.isDirectory() && source.name === "src");
        if (!hasSource) return [];
        const folder = `${group}/${item.name}/src`;
        return [{ folder, files: listSourceFiles(join(projectFolder, "src")) }];
      });
    });
    const visitedFolders = [...new Set(visited.map((file) => file.split("/").slice(0, 3).join("/")))].sort();
    const listedFolders = listed.filter(({ files }) => files.length > 0).map(({ folder }) => folder).sort();
    expect(visitedFolders, "per-folder coverage").toEqual(listedFolders);
    function extensions(files: string[]): string[] {
      return [...new Set(files.map((file) => file.endsWith(".tsx") ? ".tsx" : ".ts"))].sort();
    }
    const visitedExtensions = sourceGroups.map((group) => ({
      group,
      extensions: extensions(visited.filter((file) => file.startsWith(`${group}/`))),
    }));
    const listedExtensions = sourceGroups.map((group) => ({
      group,
      extensions: extensions(listed.filter(({ folder }) => folder.startsWith(`${group}/`))
        .flatMap(({ files }) => files)),
    }));
    expect(visitedExtensions, "both extensions").toEqual(listedExtensions);
    expect(violations).toEqual([]);
  });

  it.each([
    ...([
      "schema", "id", "version", "title", "track", "variant", "specs", "fixtures", "runner",
      "environment", "submission", "acceptance", "evaluation", "disclosure",
    ] as const).map((field) => ({ name: `missing ${field}`, action: "missing" as const, field, path: [field] })),
    ...([
      { field: "environment", keys: ["device", "network"] },
      { field: "submission", keys: ["form"] },
      { field: "acceptance", keys: ["rule", "clauses", "negativeControls"] },
      { field: "evaluation", keys: ["method", "reviewer"] },
      { field: "disclosure", keys: ["materials", "results"] },
      { field: "specs", keys: ["id", "version", "digest"] },
      { field: "fixtures", keys: ["id", "version", "digest"] },
      { field: "runner", keys: ["id", "version", "digest"] },
    ] as const).flatMap(({ field, keys }) => keys.map((key) => ({
      name: `missing ${field}.${key}`,
      action: "missing" as const,
      field,
      path: field === "specs" || field === "fixtures" ? [field, 0, key] : [field, key],
    }))),
    { name: "missing funding.status", action: "funding" as const },
    { name: "missing deadline.closesAt", action: "deadline" as const },
    { name: "parse empty object", action: "empty" as const },
    { name: "parse unlisted top-level key", action: "unlisted" as const },
    { name: "parse valid input", action: "valid" as const },
  ])("D17 every required key is required, and parse throws: $name", (testCase) => {
    const input = freshInput();
    switch (testCase.action) {
      case "missing": {
        let parent: object = input;
        for (const key of testCase.path.slice(0, -1)) parent = Reflect.get(parent, key);
        Reflect.deleteProperty(parent, testCase.path[testCase.path.length - 1]);
        refuses(input, testCase.field);
        break;
      }
      case "funding":
        refuses({ ...input, funding: {} }, "funding");
        break;
      case "deadline":
        refuses({ ...input, deadline: {} }, "deadline");
        break;
      case "empty":
        for (const key of Object.keys(input)) Reflect.deleteProperty(input, key);
        expect(() => parseChallengeDescriptor(input)).toThrow();
        break;
      case "unlisted":
        expect(() => parseChallengeDescriptor({ ...input, extra: true })).toThrow();
        break;
      case "valid":
        expect(parseChallengeDescriptor(input)).toEqual({ ...input, funding: { status: "unfunded" } });
        break;
    }
  });

  it.each([
    ...(["specs", "fixtures", "runner"] as const).flatMap((field) => [
      { name: "extra hex character", before: "", after: "a" },
      { name: "trailing newline", before: "", after: "\n" },
      { name: "leading x", before: "x", after: "" },
      { name: "leading space", before: " ", after: "" },
      { name: "trailing space", before: "", after: " " },
    ].map(({ name, before, after }) => ({ name: `${field} digest ${name}`, field, before, after }))),
    ...[
      { name: "trailing space", version: "1.0.0 " },
      { name: "leading space", version: " 1.0.0" },
      { name: "trailing x", version: "1.0.0 x" },
      { name: "build suffix", version: "1.0.0+build" },
      { name: "trailing newline", version: "1.0.0\n" },
    ].map(({ name, version }) => ({ name: `version ${name}`, field: "version" as const, version })),
  ])("D18 anchored patterns accept nothing before or after: $name", (testCase) => {
    const input = freshInput();
    if (testCase.field === "version") {
      input.version = testCase.version;
    } else {
      const ref = testCase.field === "runner" ? input.runner : input[testCase.field][0];
      ref.digest = testCase.before + ref.digest + testCase.after;
    }
    refuses(input, testCase.field);
  });

  it.each([
    { name: "id", field: "id" },
    { name: "specs[0].id", field: "specs" },
    { name: "specs[0].version", field: "specs" },
    { name: "acceptance.clauses[0]", field: "acceptance" },
    { name: "acceptance.negativeControls[0]", field: "acceptance" },
  ] as const)("D19 identifier and version patterns refuse a trailing newline: $name", ({ name, field }) => {
    const input = freshInput();
    switch (name) {
      case "id":
        input.id += "\n";
        break;
      case "specs[0].id":
        input.specs[0].id += "\n";
        break;
      case "specs[0].version":
        input.specs[0].version += "\n";
        break;
      case "acceptance.clauses[0]":
        input.acceptance.clauses[0] += "\n";
        break;
      case "acceptance.negativeControls[0]":
        input.acceptance.negativeControls[0] += "\n";
        break;
    }
    refuses(input, field);
  });
});
