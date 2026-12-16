import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ADK_CONTEXT, contextFile } from "../index.js";
import { pinContext, readContextFiles, renderContext, SOURCE, TARGET } from "../../scripts/generate-context.mjs";

const starter = fileURLToPath(new URL("../../../../starter/", import.meta.url));
const digest = (bytes: string | Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

// Discover the source set independently of the generator, including new files.
function sourceFiles() {
  const paths = [
    "AGENTS.md",
    "CLAUDE.md",
    ...readdirSync(join(starter, "runbook"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(?:json|md)$/.test(entry.name))
      .map((entry) => `runbook/${entry.name}`),
  ].sort();
  return paths.map((path) => ({ path, bytes: readFileSync(join(starter, path)) }));
}

describe("the pinned onboarding context", () => {
  it("contains every source file with its exact text, byte hash and aggregate hash", () => {
    const sources = sourceFiles();
    const expected = sources.map(({ path, bytes }) => ({ path, sha256: digest(bytes), text: bytes.toString("utf8") }));
    expect(readContextFiles(SOURCE)).toEqual(sources);
    expect(ADK_CONTEXT.files).toEqual(expected);
    expect(ADK_CONTEXT.sha256).toBe(digest(JSON.stringify(expected)));
    for (const entry of expected) expect(contextFile(entry.path)).toEqual(entry);
  });

  it("is regenerated from the current starter files, byte for byte", () => {
    expect(readFileSync(TARGET, "utf8"), "run pnpm --filter @pcc/adk generate").toBe(renderContext(sourceFiles()));
  });

  it("changes both hashes when one byte of a copied source changes", () => {
    const sources = sourceFiles();
    const original = pinContext(sources);
    const changed = sources.map(({ path, bytes }) => ({ path, bytes: Buffer.from(bytes) }));
    changed[0].bytes[0] ^= 1;
    const next = pinContext(changed);
    expect(next.files[0].sha256).not.toBe(original.files[0].sha256);
    expect(next.files[0].text).not.toBe(original.files[0].text);
    expect(next.sha256).not.toBe(original.sha256);
    expect(pinContext(sources)).toEqual(original);
    expect(next.files.slice(1)).toEqual(original.files.slice(1));
  });

  it("is independent of input order and leaves caller paths and bytes unchanged", () => {
    const sources = Object.freeze([
      Object.freeze({ path: "runbook/b.md", bytes: Buffer.from("B\r\n") }),
      Object.freeze({ path: "runbook/a.md", bytes: Buffer.from("A\n") }),
    ]);
    const before = sources.map(({ path, bytes }) => ({ path, bytes: Buffer.from(bytes) }));
    const reversed = [...sources].reverse();
    expect(pinContext(sources)).toEqual(pinContext(reversed));
    expect(renderContext(sources)).toBe(renderContext(reversed));
    expect(sources).toEqual(before);
    expect(pinContext(sources).files.map((entry: { path: string }) => entry.path)).toEqual([
      "runbook/a.md", "runbook/b.md",
    ]);
  });

  it("includes additions, removals and relative path changes in the aggregate hash", () => {
    const a = { path: "runbook/a.md", bytes: Buffer.from("same bytes\n") };
    const b = { path: "runbook/b.md", bytes: Buffer.from("other bytes\n") };
    const original = pinContext([a, b]);
    for (const changed of [
      [a, b, { path: "runbook/c.md", bytes: Buffer.from("new\n") }],
      [a],
      [{ ...a, path: "runbook/renamed.md" }, b],
    ]) {
      expect(pinContext(changed).sha256).not.toBe(original.sha256);
    }
    expect(pinContext([{ ...a, path: "runbook/renamed.md" }]).files[0].sha256).toBe(pinContext([a]).files[0].sha256);
  });

  it("deeply freezes the module, its list and every entry", () => {
    expect(Object.isFrozen(ADK_CONTEXT)).toBe(true);
    expect(Object.isFrozen(ADK_CONTEXT.files)).toBe(true);
    for (const entry of ADK_CONTEXT.files) expect(Object.isFrozen(entry), entry.path).toBe(true);
    expect(() => { (ADK_CONTEXT as { sha256: string }).sha256 = "changed"; }).toThrow(TypeError);
    expect(() => { (ADK_CONTEXT.files as unknown as unknown[]).pop(); }).toThrow(TypeError);
    expect(() => { (ADK_CONTEXT.files[0] as { text: string }).text = "changed"; }).toThrow(TypeError);
  });

  it("returns mutable isolated copies and refuses paths outside the list", () => {
    const path = ADK_CONTEXT.files[0].path;
    const first = contextFile(path);
    const second = contextFile(path);
    expect(first).not.toBe(second);
    expect(first).not.toBe(ADK_CONTEXT.files[0]);
    first.path = "changed";
    first.sha256 = "changed";
    first.text = "changed";
    expect(contextFile(path)).toEqual(second);
    expect(ADK_CONTEXT.files[0]).toEqual(second);
    for (const unknown of ["", "missing.md", `starter/${path}`, `./${path}`, "../AGENTS.md", "constructor", "toString", "__proto__"]) {
      expect(() => contextFile(unknown), unknown).toThrow();
    }
  });

  it("lets a consumer follow the runbook and failure index through the public helper", () => {
    const runbook = JSON.parse(contextFile("runbook/runbook.json").text);
    const index = JSON.parse(contextFile(`runbook/${runbook.index}`).text);
    expect(runbook.schema).toBe("pcc-adk/runbook@1");
    expect(index.schema).toBe("pcc-adk/runbook-index@1");
    expect(runbook.phases.length).toBeGreaterThan(0);
    expect(Object.keys(index.events).length).toBeGreaterThan(0);
    for (const entry of [...runbook.phases, ...Object.values(index.events)] as Array<{ file: string }>) {
      expect(contextFile(`runbook/${entry.file}`).text.length, entry.file).toBeGreaterThan(0);
    }
    for (const path of ["AGENTS.md", "CLAUDE.md"]) expect(contextFile(path).text.length).toBeGreaterThan(0);
  });
});
