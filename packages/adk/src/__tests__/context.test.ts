import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ADK_CONTEXT, AGENT_TOOLS, contextFile } from "../index.js";
import { GUIDE_SOURCE, pinContext, readContextFiles, renderContext, SOURCE, TARGET } from "../../scripts/generate-context.mjs";

const starter = fileURLToPath(new URL("../../../../starter/", import.meta.url));
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const guides = fileURLToPath(new URL("../../context/", import.meta.url));
const guideNames = ["adapters.md", "index.md", "native-files.md", "users.md"];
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
  return [
    ...paths.map((path) => ({ path, bytes: readFileSync(join(starter, path)) })),
    ...readdirSync(guides, { recursive: true })
      .filter((path) => statSync(join(guides, path)).isFile())
      .map((path) => ({ path: `context/${path}`, bytes: readFileSync(join(guides, path)) })),
  ].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

// Read the source module surface, including type exports. A second hand-written
// list would let a deleted export and its documentation agree by accident.
const publicEntrypoints = new Map([
  ["@pcc/adk", fileURLToPath(new URL("../index.ts", import.meta.url))],
  ["@pcc/adk/templates", fileURLToPath(new URL("../templates/index.ts", import.meta.url))],
]);
const publicProgram = ts.createProgram([...publicEntrypoints.values()], {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  skipLibCheck: true,
});
const publicChecker = publicProgram.getTypeChecker();
const publicExports = new Map([...publicEntrypoints].map(([name, path]) => {
  const source = publicProgram.getSourceFile(path)!;
  return [name, new Set(publicChecker.getExportsOfModule(publicChecker.getSymbolAtLocation(source)!).map(symbol => symbol.name))];
}));

/**
 * Guides name prose exports as @pcc/adk#name (or @pcc/adk/templates#name)
 * and tool names in inline code. Fenced examples use normal imports. These
 * references are checked against the package, not a documentation allowlist.
 */
function guideReferenceProblems(text: string, guidePath = join(guides, "index.md")): string[] {
  const problems = new Set<string>();
  // Tool verbs come from the actual pin. Evidence event names and response
  // statuses also use underscores, so spelling alone cannot make them tools.
  const toolPrefixes = new Set(Object.keys(AGENT_TOOLS).map(name => name.split("_")[0]));
  const checkTool = (name: string) => {
    if (!Object.hasOwn(AGENT_TOOLS, name)) problems.add(`unknown agent tool: ${name}`);
  };
  const checkExport = (module: string, name: string) => {
    if (!publicExports.get(module)?.has(name)) problems.add(`unknown ADK export: ${module}#${name}`);
  };
  const checkPath = (reference: string, link = false) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference)) return;
    const path = decodeURIComponent(reference.replace(/[?#].*$/, ""));
    if (!path) return;
    const rootPath = /^(?:packages|apps|starter|docs|scripts|ops|ai|skills|vendor|returns)\//.test(path);
    const target = rootPath || path.startsWith("/")
      ? resolve(repository, path.replace(/^\/+/, ""))
      : resolve(dirname(guidePath), path);
    const fromRoot = relative(repository, target);
    if (isAbsolute(fromRoot) || fromRoot.startsWith("..") || !existsSync(target)) {
      problems.add(`missing repository ${link ? "link" : "path"}: ${reference}`);
    }
  };

  for (const match of text.matchAll(/\bpcc_[a-z][a-z0-9_]*\b/g)) checkTool(match[0]);
  for (const match of text.matchAll(/(@pcc\/adk(?:\/[a-z][a-z0-9/-]*)?)#([A-Za-z_$][\w$]*)/g)) {
    checkExport(match[1], match[2]);
  }
  for (const match of text.matchAll(/\bADK\s+exports?\s*:?\s*`([A-Za-z_$][\w$]*)`/g)) checkExport("@pcc/adk", match[1]);
  for (const match of text.matchAll(/`([A-Za-z_$][\w$]*)`\s+from\s+`(@pcc\/adk(?:\/templates)?)`/g)) checkExport(match[2], match[1]);
  const prose = text.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, "");
  for (const match of prose.matchAll(/`([^`\n]+)`/g)) {
    const preceding = prose.slice(Math.max(0, match.index! - 40), match.index);
    const explicitTool = /^[A-Za-z_][\w]*$/.test(match[1]) && /\b(?:call|tool|tools)\s*$/i.test(preceding);
    const toolShaped = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(match[1]) && toolPrefixes.has(match[1].split("_")[0]);
    if (explicitTool || toolShaped) checkTool(match[1]);
    if (/^(?:\.\.?\/)+[^\s]+$/.test(match[1])) checkPath(match[1]);
  }
  for (const match of text.matchAll(/\[[^\]\n]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\)/g)) {
    checkPath(match[1] ?? match[2], true);
  }
  // Covers paths in prose, shell examples and source comments, not only links.
  for (const match of text.matchAll(/\b(?:packages|apps|starter|docs|scripts|ops|ai|skills|vendor|returns)\/[A-Za-z0-9_.@+/-]+/g)) {
    checkPath(match[0].replace(/[.,;:]+$/, ""));
  }
  for (const match of text.matchAll(/^```(?:[cm]?[jt]sx?|typescript|javascript)\s*\n([\s\S]*?)^```\s*$/gm)) {
    const code = ts.createSourceFile("guide-example.ts", match[1], ts.ScriptTarget.Latest, true);
    const namespaces = new Map<string, string>();
    const toolResolvers = new Set(["resolveToolRequest"]);
    const toolTables = new Set(["AGENT_TOOLS"]);
    for (const statement of code.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const module = statement.moduleSpecifier.text;
      if (module.startsWith(".")) checkPath(module);
      if (!module.startsWith("@pcc/adk")) continue;
      const clause = statement.importClause;
      if (clause?.name) checkExport(module, "default");
      if (!clause?.namedBindings) continue;
      if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaces.set(clause.namedBindings.name.text, module);
      } else {
        for (const imported of clause.namedBindings.elements) {
          const original = (imported.propertyName ?? imported.name).text;
          checkExport(module, original);
          if (original === "resolveToolRequest") toolResolvers.add(imported.name.text);
          if (original === "AGENT_TOOLS") toolTables.add(imported.name.text);
        }
      }
    }
    const isToolTable = (expression: ts.Expression) => ts.isIdentifier(expression) && toolTables.has(expression.text)
      || ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)
      && namespaces.get(expression.expression.text) === "@pcc/adk" && expression.name.text === "AGENT_TOOLS";
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node)) {
        const module = ts.isIdentifier(node.expression) ? namespaces.get(node.expression.text) : undefined;
        if (module) checkExport(module, node.name.text);
        if (isToolTable(node.expression)) checkTool(node.name.text);
      }
      if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteral(node.argumentExpression)) {
        const module = ts.isIdentifier(node.expression) ? namespaces.get(node.expression.text) : undefined;
        if (module) checkExport(module, node.argumentExpression.text);
        if (isToolTable(node.expression)) checkTool(node.argumentExpression.text);
      }
      if (ts.isCallExpression(node)) {
        const isResolver = ts.isIdentifier(node.expression) && toolResolvers.has(node.expression.text)
          || ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
          && namespaces.get(node.expression.expression.text) === "@pcc/adk" && node.expression.name.text === "resolveToolRequest";
        if (isResolver && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) checkTool(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(code);
  }
  return [...problems].sort();
}

describe("the pinned onboarding context", () => {
  it("contains every source file with its exact text, byte hash and aggregate hash", () => {
    const sources = sourceFiles();
    const expected = sources.map(({ path, bytes }) => ({ path, sha256: digest(bytes), text: bytes.toString("utf8") }));
    expect(readContextFiles(SOURCE, GUIDE_SOURCE)).toEqual(sources);
    expect(ADK_CONTEXT.files).toEqual(expected);
    expect(ADK_CONTEXT.sha256).toBe(digest(JSON.stringify(expected)));
    for (const entry of expected) expect(contextFile(entry.path)).toEqual(entry);
  });

  it("is regenerated from the current guides and starter files, byte for byte", () => {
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
    for (const path of guideNames.map(name => `context/${name}`)) {
      expect(contextFile(path).text.length, path).toBeGreaterThan(0);
    }
  });
});

describe("ADK guide references", () => {
  it("states in the HTTP example paragraph that idle needs a live observation first", () => {
    const paragraph = readFileSync(join(guides, "adapters.md"), "utf8")
      .split(/\r?\n\s*\r?\n/)
      .find(text => text.startsWith("The HTTP example reads status on every poll"));
    expect(paragraph).toBeDefined();
    expect(paragraph).not.toContain("idle completes the run only if its last reported progress reached 100");
    expect(paragraph).toContain("seen busy");
    expect(paragraph).toContain("previous job");
    expect(paragraph).toMatch(/failed or unmapped status read is not a live observation/i);
    expect(paragraph).toContain("error");
    expect(paragraph).toContain("accepted stop");
  });

  it("requires a fresh live observation before idle completes an adapter run", () => {
    const adapters = contextFile("context/adapters.md").text;
    const index = contextFile("context/index.md").text;
    expect(adapters).toContain("seen busy");
    expect(adapters).toContain("previous job");
    expect(index).not.toContain("seen busy");
    expect(index).not.toContain("previous job");
  });

  it("carries all four guides and resolves their tools, public exports and repository paths", () => {
    expect(readdirSync(guides).filter(path => path.endsWith(".md")).sort()).toEqual(guideNames);
    for (const name of guideNames) {
      expect(guideReferenceProblems(readFileSync(join(guides, name), "utf8"), join(guides, name)), name).toEqual([]);
    }
  });

  it("keeps identification, key creation and physical execution boundaries visible in every guide", () => {
    for (const name of guideNames) {
      const text = readFileSync(join(guides, name), "utf8");
      expect(text, name).toMatch(/\bown\s+model\b/i);
      expect(text, name).toMatch(/\bPCC\s+calls\s+no\s+model\b/i);
      expect(text, name).toMatch(/\bkey\s+creation\s+is\s+paused\b/i);
      expect(text, name).not.toMatch(/\/api\/[^\s`"<>)]*identify\b/i);
      expect(text, name).not.toMatch(/(?:[$€£]\s*\d|\b\d+(?:\.\d+)?\s*(?:USD|USDC|USDT)\b)/);
      for (const code of text.matchAll(/^```[^\n]*\n([\s\S]*?)^```\s*$/gm)) {
        expect(code[1], name).not.toMatch(/\bnew\s+JobRunner\b|\bacceptRun\s*\(/);
        expect(code[1], name).not.toMatch(/https?:\/\/(?:[^/\s]*\.)?capability\.network\b/i);
      }
    }
  });

  it("rejects unknown tools in prose, inline references and routed examples", () => {
    for (const example of [
      "Call pcc_nonexistent_guide_tool.",
      "Call `search_nonexistent_capabilities`.",
      "Use tool `totally_invented_tool`.",
      "Use tool `nonexistent`.",
      "Use tool `search_capabilties`.",
      '```ts\nimport { resolveToolRequest as route } from "@pcc/adk";\nroute("unknown_tool", {}, { baseUrl: "http://gateway.test" });\n```',
      '```ts\nimport * as adk from "@pcc/adk";\nadk.AGENT_TOOLS.unknown_tool;\n```',
    ]) expect(guideReferenceProblems(example), example).toEqual(expect.arrayContaining([expect.stringMatching(/unknown agent tool/)]));
  });

  it("rejects nonexistent exports in prose, aliased type imports and namespace examples", () => {
    for (const example of [
      "Use `@pcc/adk#inventedTool`.",
      "Use the ADK export `inventedTool`.",
      "Use `inventedTool` from `@pcc/adk`.",
      '```ts\nimport { inventedTool } from "@pcc/adk";\n```',
      '```typescript\nimport type { MissingConfig as Config } from "@pcc/adk/templates";\n```',
      '```js\nimport * as adk from "@pcc/adk";\nadk.inventedTool();\n```',
    ]) expect(guideReferenceProblems(example), example).toEqual(expect.arrayContaining([expect.stringMatching(/unknown ADK export/)]));
  });

  it("rejects missing repository paths in Markdown links, inline code and commands", () => {
    for (const example of [
      "Read [the next guide](missing-guide.md).",
      "Read [the source](../../../adk/nonexistent-source.ts).",
      "Read `packages/adk/src/missing-file.ts`.",
      "```sh\nnode scripts/nonexistent-guide-script.mjs\n```",
      '```ts\nimport { anything } from "../src/missing-module.ts";\n```',
    ]) expect(guideReferenceProblems(example), example).toEqual(expect.arrayContaining([expect.stringMatching(/missing repository (?:link|path)/)]));
  });

  it("accepts real aliased values and types, tool calls and links without treating gateway paths as files", () => {
    expect(guideReferenceProblems([
      "Use `@pcc/adk#checkListing` and `@pcc/adk/templates#GenericHttpAdapterConfig`.",
      "Call `search_capabilities` or pcc_report_attempt.",
      "[the README](../README.md) and [public source](packages/adk/src/index.ts)",
      "[external docs](https://docs.example.test/start) and [this section](#start)",
      "```ts",
      'import { checkListing as inspect, resolveToolRequest as route } from "@pcc/adk";',
      'import type { GenericHttpAdapterConfig as Config } from "@pcc/adk/templates";',
      'route("search_capabilities", {}, { baseUrl: "http://gateway.test" });',
      'const devicePath = "/api/status";',
      "```",
    ].join("\n"))).toEqual([]);
  });
});
