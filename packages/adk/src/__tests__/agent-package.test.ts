import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  AGENT_PACKAGE_DOCS,
  AGENT_PACKAGE_PIN,
  AGENT_TOOLS,
  AdkToolError,
  checkAgentPackage,
  resolveToolRequest,
} from "../agent-package.js";
// The generator is plain ESM; vitest imports it directly.
import { renderPin, SOURCE, TARGET } from "../../scripts/generate-agent-pin.mjs";

const GW = "https://capability.network";

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof AdkToolError ? e.code : `not-AdkToolError: ${String(e)}`;
  }
  return undefined;
}

async function withPinnedTools(
  tools: Record<string, { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string; required: string[] }>,
  check: (fresh: typeof import("../agent-package.js")) => void | Promise<void>,
): Promise<void> {
  vi.resetModules();
  vi.doMock("../generated/agent-pin.js", () => ({
    AGENT_PACKAGE_DOCS: { instructions: "Fixture instructions", tools: {} },
    AGENT_TOOLS: tools,
    AGENT_PACKAGE_PIN: {
      schema: null,
      version: "fixture",
      toolCount: Object.keys(tools).length,
      sha256: `sha256:${"0".repeat(64)}`,
    },
  }));
  try {
    await check(await import("../agent-package.js"));
  } finally {
    vi.doUnmock("../generated/agent-pin.js");
    vi.resetModules();
  }
}

describe("the pinned agent package", () => {
  it("is generated from the package the dashboard serves, byte for byte", () => {
    expect(readFileSync(TARGET, "utf8")).toBe(renderPin(readFileSync(SOURCE)));
  });

  it("pins every tool once", () => {
    expect(Object.keys(AGENT_TOOLS)).toHaveLength(AGENT_PACKAGE_PIN.toolCount);
    expect(AGENT_PACKAGE_PIN.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("ships the served instructions and complete documentation for every tool", () => {
    const served = JSON.parse(readFileSync(SOURCE, "utf8")) as {
      system_prompt: string;
      tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>;
    };
    const tools = Object.fromEntries(
      [...served.tools]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map(({ name, description, input_schema }) => [name, { description, input_schema }]),
    );
    expect(AGENT_PACKAGE_DOCS).toEqual({ instructions: served.system_prompt, tools });
    expect(Object.keys(AGENT_PACKAGE_DOCS.tools)).toEqual(Object.keys(AGENT_TOOLS));
  });

  it("preserves nested schemas, optional keywords and the schema's required-field ordering", () => {
    const schema = AGENT_PACKAGE_DOCS.tools.pcc_report_attempt.input_schema;
    expect(schema.required).toEqual(["kind", "sessionId", "seq", "phase", "outcome"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.durationMs).toMatchObject({ type: ["integer", "null"], minimum: 0, maximum: 86400000 });
    expect(schema.properties.phase.anyOf[0].enum).toContain("session");
    expect(schema.properties.logs.items).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: { step: { type: ["integer", "null"], minimum: 0 } },
    });
    expect(schema.properties.phases.items.required).toEqual(["phase", "outcome"]);
    expect(schema.if).toEqual({ properties: { phase: { not: { const: "session" } } } });
    expect(schema.then).toEqual({ not: { required: ["phases"] } });
  });

  it.each(["instructions", "description", "schema"] as const)(
    "makes a %s change stale beyond the package hash alone",
    (field) => {
      const pkg = {
        schema: "pcc-agent-package/2.0",
        version: "fixture",
        system_prompt: "Fixture instructions",
        tools: [{
          name: "fixture_tool",
          description: "Fixture description",
          input_schema: { type: "object", properties: { config: { type: "object" } }, required: ["config"] },
          endpoint: { method: "POST", path: "/api/fixture" },
        }],
      };
      const render = () => renderPin(Buffer.from(JSON.stringify(pkg)));
      // The old generator changed only the hash for these edits. Removing that
      // line proves the generated documentation itself participates in --check.
      const withoutHash = (text: string) => text.replace(/  sha256: "sha256:[0-9a-f]{64}",/, "");
      const before = withoutHash(render());
      if (field === "instructions") pkg.system_prompt = "Changed instructions";
      if (field === "description") pkg.tools[0].description = "Changed description";
      if (field === "schema") pkg.tools[0].input_schema.properties.config.type = "string";
      expect(withoutHash(render())).not.toBe(before);
    },
  );

  it("matches the live bytes, and notices any change", async () => {
    const text = readFileSync(SOURCE, "utf8");
    const same = await checkAgentPackage(text);
    expect(same.matches).toBe(true);
    expect(same.live.version).toBe(AGENT_PACKAGE_PIN.version);
    expect(same.live.toolCount).toBe(AGENT_PACKAGE_PIN.toolCount);

    const changed = await checkAgentPackage(text.replace('"tools"', '"tools" ').trimEnd() + "\n ");
    expect(changed.matches).toBe(false);

    const garbage = await checkAgentPackage("<html>not json</html>");
    expect(garbage).toMatchObject({ matches: false, live: { version: null, toolCount: null } });
  });
});

describe("resolveToolRequest", () => {
  it("sends a POST tool's input as a JSON body", () => {
    expect(resolveToolRequest("setup_validate", { config: { kernelId: "k" } }, { baseUrl: GW })).toEqual({
      method: "POST",
      url: "https://capability.network/api/setup/validate",
      body: '{"config":{"kernelId":"k"}}',
    });
  });

  it("fills path parameters and sends the rest of a GET as a sorted query", () => {
    expect(resolveToolRequest("get_kernel_jobs", { kernelId: "kernel-1", status: "queued", limit: 5 }, { baseUrl: `${GW}/` })).toEqual({
      method: "GET",
      url: "https://capability.network/api/kernels/kernel-1/jobs?limit=5&status=queued",
    });
  });

  it("refuses a path parameter that could change the route", () => {
    // 101b: refused outright, not encoded, so no intermediary that decodes the path can change the route.
    expect(errorCode(() => resolveToolRequest("get_kernel", { kernelId: "a/b?c#d" }, { baseUrl: GW }))).toBe("bad_path_param");
    for (const kernelId of ["..", ".", ""]) {
      expect(errorCode(() => resolveToolRequest("get_kernel_jobs", { kernelId }, { baseUrl: GW }))).toBe("bad_path_param");
    }
  });

  it("refuses a tool whose endpoint is not a gateway path (the localhost class, N50)", () => {
    return withPinnedTools(
      {
        local_ui: { method: "POST", path: "http://localhost:3200/api/generate", required: [] },
        remote_ui: { method: "GET", path: "https://tools.example.test/api/generate", required: [] },
      },
      (fresh) => {
        for (const name of ["local_ui", "remote_ui"]) {
          let failure: unknown;
          try {
            fresh.resolveToolRequest(name, {}, { baseUrl: GW });
          } catch (e) {
            failure = e;
          }
          expect(failure, name).toBeInstanceOf(fresh.AdkToolError);
          expect((failure as InstanceType<typeof fresh.AdkToolError>).code, name).toBe("not_a_gateway_path");
        }
      },
    );
  });

  it("refuses unknown tools and missing required input", () => {
    expect(errorCode(() => resolveToolRequest("no_such_tool", {}, { baseUrl: GW }))).toBe("unknown_tool");
    expect(errorCode(() => resolveToolRequest("setup_validate", {}, { baseUrl: GW }))).toBe("missing_input");
    expect(errorCode(() => resolveToolRequest("get_kernel", {}, { baseUrl: GW }))).toBe("missing_input");
  });

  it("treats names inherited from Object as unknown tools", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(errorCode(() => resolveToolRequest(name, {}, { baseUrl: GW }))).toBe("unknown_tool");
    }
  });

  it("accepts only a plain http(s) gateway base URL", () => {
    for (const baseUrl of ["javascript:alert(1)", "ftp://gw", "not a url", "https://u:p@gw", "https://gw/?x=1"]) {
      expect(errorCode(() => resolveToolRequest("list_capability_types", {}, { baseUrl }))).toBe("bad_base_url");
    }
    expect(resolveToolRequest("list_capability_types", {}, { baseUrl: "http://localhost:3000/pcc/" }).url).toBe(
      "http://localhost:3000/pcc/api/capabilities/types",
    );
  });

  it("never attaches credentials", () => {
    const req = resolveToolRequest("setup_validate", { config: {} }, { baseUrl: GW });
    expect(Object.keys(req).sort()).toEqual(["body", "method", "url"]);
  });
});
