import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appsHttpMcpRoutes,
  dispatchToolCall,
  httpMcpRoutes,
  loadAgentPackage,
  withoutMcpAppViewLink,
  type AgentPackageTool,
} from "../mcp/http-mcp-server.js";
import {
  MCP_APP_GALLERY_URI,
  MCP_APP_RENDER_URI,
  MCP_APP_SAVED_URI,
} from "../mcp/mcp-app-view.js";
import { jobCancelPolicy, typedOperationToolFor } from "../mcp/operation-policy.js";

// The server-enforced READ-ONLY /mcp/apps surface (the read-only gen-UI launch
// piece). These tests assert the read-only guarantee at BOTH tools/list AND the
// CallTool dispatch, the prod domain gate, and that the full /mcp is unchanged.

const JSON_HEADERS = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};

interface McpSession {
  sessionId: string;
  protocolVersion: string;
  serverInfo: any;
}

// Production names its public address, as the real server must before it starts; a made-up host.
const TEST_PUBLIC_URL = "https://TEST_gateway.example";

/** Run the MCP initialize handshake for a mount path and return its session. */
async function initSession(app: FastifyInstance, mountPath: string): Promise<McpSession> {
  const res = await app.inject({
    method: "POST",
    url: mountPath,
    headers: JSON_HEADERS,
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "readonly-surface-test", version: "1.0.0" },
      },
    },
  });
  const sessionId = String(res.headers["mcp-session-id"]);
  const protocolVersion = res.json().result.protocolVersion as string;
  const serverInfo = res.json().result.serverInfo;
  await app.inject({
    method: "POST",
    url: mountPath,
    headers: { ...JSON_HEADERS, "mcp-session-id": sessionId, "mcp-protocol-version": protocolVersion },
    payload: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  return { sessionId, protocolVersion, serverInfo };
}

/** Send one JSON-RPC request over an initialized session; return the parsed body. */
async function rpc(
  app: FastifyInstance,
  mountPath: string,
  session: McpSession,
  payload: Record<string, unknown>,
): Promise<{ statusCode: number; body: any }> {
  const res = await app.inject({
    method: "POST",
    url: mountPath,
    headers: {
      ...JSON_HEADERS,
      "mcp-session-id": session.sessionId,
      "mcp-protocol-version": session.protocolVersion,
    },
    payload: { jsonrpc: "2.0", ...payload },
  });
  return { statusCode: res.statusCode, body: res.json() };
}

async function listTools(app: FastifyInstance, mountPath: string, session: McpSession): Promise<any[]> {
  const { body } = await rpc(app, mountPath, session, { id: 2, method: "tools/list", params: {} });
  return body.result.tools as any[];
}

const toolNames = (tools: any[]): string[] => tools.map((t) => t.name);

describe("read-only /mcp/apps surface (non-prod: surface active)", () => {
  // Register BOTH surfaces on one app — exactly as server.ts does — proving they
  // coexist (the fixed HTTP-mirror route registers only once, no collision).
  const app = Fastify({ logger: false });

  beforeAll(async () => {
    await app.register(httpMcpRoutes);
    await app.register(appsHttpMcpRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("advertises ONLY the read-only set on /mcp/apps tools/list", async () => {
    const session = await initSession(app, "/mcp/apps");
    const tools = await listTools(app, "/mcp/apps", session);
    const names = toolNames(tools);

    // The read-only tools that MUST be present.
    expect(names).toContain("render_pcc_dashboard");
    expect(names).toContain("get_dashboard"); // GET /api/artifacts/{idOrSlug}
    expect(names).toContain("search_dashboards"); // GET /api/artifacts
    expect(names).toContain("pcc.op.capability.request_quote"); // read-only typed op
    // At least one plain GET discovery/recall proxy tool.
    expect(names).toContain("list_kernels");

    // Mutating dashboard tools MUST be absent (POST/POST/PUT).
    expect(names).not.toContain("save_dashboard");
    expect(names).not.toContain("fork_dashboard");
    expect(names).not.toContain("update_dashboard");
    // job.cancel / its typed op MUST be absent (not registered anyway).
    expect(names).not.toContain("job.cancel");
    expect(names).not.toContain("pcc.op.job.cancel");

    // GET alone no longer admits — a GET proxy tool NOT in the reviewed
    // allowlist is EXCLUDED (on-chain reads, polls/leases, IPFS fetches deny).
    expect(names).not.toContain("get_escrow_events"); // GET, on-chain RPC read
    expect(names).not.toContain("operator_poll_jobs"); // GET, poll/lease effect
    expect(names).not.toContain("retrieve_ipfs"); // GET, external IPFS fetch

    // EXACT reviewed surface = the effect-classified READONLY_APP_PROXY_TOOLS +
    // render + the read-only typed op. A snapshot: a newly-added GET proxy tool
    // can NOT enter the app surface automatically — it must be individually
    // reviewed into READONLY_APP_PROXY_TOOLS, which changes this expected set.
    const EXPECTED_APP_SURFACE = [
      "get_dashboard",
      "get_job",
      "get_kernel",
      "get_kernel_devices",
      "get_kernel_jobs",
      "list_capability_types",
      "list_jobs",
      "list_kernels",
      "pcc.op.capability.request_quote",
      "render_pcc_dashboard",
      "render_pcc_dashboard_ir", // closed-IR render: effect review (1b) in http-mcp-server.ts
      "search_capabilities",
      "search_dashboards",
    ];
    expect([...names].sort()).toEqual(EXPECTED_APP_SURFACE);

    // Comprehensive invariant: EVERY advertised tool is read-only, none destructive.
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, `${tool.name} readOnlyHint`).toBe(true);
      expect(tool.annotations?.destructiveHint, `${tool.name} destructiveHint`).not.toBe(true);
    }
  });

  it("dispatch REFUSES a non-allowlisted (mutating) tool — server-enforced, not just list-hidden", async () => {
    const session = await initSession(app, "/mcp/apps");
    // save_dashboard is a POST proxy tool (POST /api/artifacts). Even though it is
    // NOT advertised, calling its name by hand must error and NEVER proxy.
    const { statusCode, body } = await rpc(app, "/mcp/apps", session, {
      id: 3,
      method: "tools/call",
      params: { name: "save_dashboard", arguments: { manifest: {} } },
    });
    expect(statusCode).toBe(200);
    expect(body.error).toBeUndefined(); // tool-level isError, not a protocol error
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("read-only PCC app surface");
  });

  it("dispatch REFUSES the unregistered job.cancel typed op on the app surface", async () => {
    const session = await initSession(app, "/mcp/apps");
    const { body } = await rpc(app, "/mcp/apps", session, {
      id: 4,
      method: "tools/call",
      params: { name: "pcc.op.job.cancel", arguments: { jobId: "job-1" } },
    });
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("read-only PCC app surface");
  });

  it("ALLOWS a read-only tool (render_pcc_dashboard) on the app surface", async () => {
    const session = await initSession(app, "/mcp/apps");
    const manifest = {
      csd: "pcc://artifacts/dashboard/v1",
      title: "Read-only view",
      sections: [{ windows: [{ kind: "note", text: "Live status." }] }],
    };
    const { body } = await rpc(app, "/mcp/apps", session, {
      id: 5,
      method: "tools/call",
      params: { name: "render_pcc_dashboard", arguments: manifest },
    });
    expect(body.result.isError).not.toBe(true);
    expect(body.result.structuredContent.manifest.title).toBe("Read-only view");
  });

  it("REGRESSION: the full /mcp surface still advertises the full set incl. mutating tools", async () => {
    const session = await initSession(app, "/mcp");
    const tools = await listTools(app, "/mcp", session);
    const names = toolNames(tools);

    // Full surface is unchanged — every tool in the served pack, plus render and the typed tools.
    const packNames = loadAgentPackage().tools.map((t) => t.name);
    expect(packNames.length).toBeGreaterThan(170);
    expect(names).toEqual(expect.arrayContaining(packNames));
    expect(tools.length).toBeGreaterThan(packNames.length);
    expect(names).toContain("render_pcc_dashboard");
    expect(names).toContain("list_kernels");
    // The writes the app surface hides ARE present on the full surface.
    expect(names).toContain("save_dashboard");
    expect(names).toContain("update_dashboard");
    // And the full surface genuinely carries non-read-only (mutating) tools.
    expect(tools.some((t) => t.annotations?.readOnlyHint === false)).toBe(true);

    // The read-only set is a strict subset of the full set.
    const appsSession = await initSession(app, "/mcp/apps");
    const appsTools = await listTools(app, "/mcp/apps", appsSession);
    expect(appsTools.length).toBeLessThan(tools.length);
  });
});

describe("read-only /mcp/apps prod domain gate (gates 5/6)", () => {
  const OLD: Record<string, string | undefined> = {
    NODE_ENV: process.env.NODE_ENV,
    PCC_PUBLIC_URL: process.env.PCC_PUBLIC_URL,
    PCC_MCP_APP_DOMAIN: process.env.PCC_MCP_APP_DOMAIN,
    PCC_API_BASE_URL: process.env.PCC_API_BASE_URL,
    PCC_DEPLOYMENT_ENV: process.env.PCC_DEPLOYMENT_ENV,
  };

  // The proxy base gate runs BEFORE the domain gate; give it a valid, isolated
  // base so these tests exercise the DOMAIN gate specifically (not the base gate).
  beforeEach(() => {
    process.env.PCC_PUBLIC_URL = TEST_PUBLIC_URL;
    process.env.PCC_DEPLOYMENT_ENV = "staging";
    process.env.PCC_API_BASE_URL = "https://pcc-gateway-staging.up.railway.app";
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(OLD)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("prod + placeholder domain → tools/list AND ui:// reads return a clear error", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.PCC_MCP_APP_DOMAIN; // resolveMcpAppDomain → .invalid placeholder

    const app = Fastify({ logger: false });
    await app.register(appsHttpMcpRoutes); // gateway still BOOTS (#262 stands)
    await app.ready();
    try {
      const session = await initSession(app, "/mcp/apps"); // init is not gated
      const list = await rpc(app, "/mcp/apps", session, { id: 2, method: "tools/list", params: {} });
      expect(list.body.result).toBeUndefined();
      expect(list.body.error.message).toContain("MCP App surface unavailable");

      const read = await rpc(app, "/mcp/apps", session, {
        id: 3,
        method: "resources/read",
        params: { uri: "ui://pcc/dashboard/render" },
      });
      expect(read.body.result).toBeUndefined();
      expect(read.body.error.message).toContain("MCP App surface unavailable");
    } finally {
      await app.close();
    }
  });

  it("prod + a real configured domain → the app surface WORKS", async () => {
    process.env.NODE_ENV = "production";
    process.env.PCC_MCP_APP_DOMAIN = "https://pcc-apps.example";

    const app = Fastify({ logger: false });
    await app.register(appsHttpMcpRoutes);
    await app.ready();
    try {
      const session = await initSession(app, "/mcp/apps");
      const tools = await listTools(app, "/mcp/apps", session);
      expect(toolNames(tools)).toContain("render_pcc_dashboard");
      // Still read-only even in prod.
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
    } finally {
      await app.close();
    }
  });
});

describe("full /mcp prod domain gate on MCP App views (D14)", () => {
  // The full surface serves the same ui:// views as /mcp/apps, so it obeys the same prod
  // domain gate for them. Unlike /mcp/apps, its DATA tools stay up while the gate is closed.
  const OLD: Record<string, string | undefined> = {
    NODE_ENV: process.env.NODE_ENV,
    PCC_PUBLIC_URL: process.env.PCC_PUBLIC_URL,
    PCC_MCP_APP_DOMAIN: process.env.PCC_MCP_APP_DOMAIN,
    PCC_API_BASE_URL: process.env.PCC_API_BASE_URL,
    PCC_DEPLOYMENT_ENV: process.env.PCC_DEPLOYMENT_ENV,
  };

  // A valid, isolated proxy base, so these tests exercise the DOMAIN gate (not the base gate).
  beforeEach(() => {
    process.env.PCC_PUBLIC_URL = TEST_PUBLIC_URL;
    process.env.PCC_DEPLOYMENT_ENV = "staging";
    process.env.PCC_API_BASE_URL = "https://pcc-gateway-staging.up.railway.app";
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(OLD)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const RENDER_ARGS = {
    csd: "pcc://artifacts/dashboard/v1",
    title: "Gated view",
    sections: [{ windows: [{ kind: "note", text: "Live status." }] }],
  };

  /** The view link a host would follow: the nested `ui.resourceUri` or the deprecated flat key. */
  const viewLink = (meta: any): unknown => meta?.ui?.resourceUri ?? meta?.["ui/resourceUri"];

  async function fullSurfaceApp(): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    await app.register(httpMcpRoutes);
    await app.ready();
    return app;
  }

  async function listedTools(): Promise<any[]> {
    const app = await fullSurfaceApp();
    try {
      return await listTools(app, "/mcp", await initSession(app, "/mcp"));
    } finally {
      await app.close();
    }
  }

  it("prod + placeholder domain: tools/list drops ONLY the render tool and every view link", async () => {
    process.env.NODE_ENV = "production";
    process.env.PCC_MCP_APP_DOMAIN = "https://pcc-apps.example";
    const open = await listedTools();
    delete process.env.PCC_MCP_APP_DOMAIN; // resolveMcpAppDomain -> the .invalid placeholder
    const gated = await listedTools();

    // The data surface is otherwise exactly the same: writes and On-Ramp tools included.
    // The view-only tools: render_pcc_dashboard, and #344's render_pcc_dashboard_ir (#344 x #495 merge-up).
    const VIEW_ONLY = ["render_pcc_dashboard", "render_pcc_dashboard_ir"];
    expect(toolNames(gated)).toEqual(toolNames(open).filter((n) => !VIEW_ONLY.includes(n)));
    expect(toolNames(open)).toContain("render_pcc_dashboard");
    expect(toolNames(gated)).toContain("save_dashboard");
    // No descriptor links a ui:// view any more (the two render tools and the 5 On-Ramp tools did).
    expect(toolNames(open.filter((t) => viewLink(t._meta) !== undefined)).sort()).toEqual([
      "fork_dashboard",
      "get_dashboard",
      "render_pcc_dashboard",
      "render_pcc_dashboard_ir",
      "save_dashboard",
      "search_dashboards",
      "update_dashboard",
    ]);
    for (const tool of gated) expect(viewLink(tool._meta), tool.name).toBeUndefined();
    // The On-Ramp data contract (outputSchema) is kept.
    const gatedGet = gated.find((t) => t.name === "get_dashboard");
    expect(gatedGet.outputSchema).toEqual(open.find((t) => t.name === "get_dashboard").outputSchema);
  });

  it("prod + placeholder domain: every ui:// read and the render tool are refused", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.PCC_MCP_APP_DOMAIN;

    const app = await fullSurfaceApp();
    try {
      const session = await initSession(app, "/mcp");
      const uris = [MCP_APP_RENDER_URI, MCP_APP_SAVED_URI, MCP_APP_GALLERY_URI, "ui://pcc/dashboard/a-dash-1111"];
      for (const [i, uri] of uris.entries()) {
        const read = await rpc(app, "/mcp", session, { id: 10 + i, method: "resources/read", params: { uri } });
        expect(read.body.result, uri).toBeUndefined();
        expect(read.body.error.message, uri).toContain("MCP App surface unavailable");
      }

      // A direct render call is a tool-level error (directive 8), never a view.
      const call = await rpc(app, "/mcp", session, {
        id: 20,
        method: "tools/call",
        params: { name: "render_pcc_dashboard", arguments: RENDER_ARGS },
      });
      expect(call.body.result.isError).toBe(true);
      expect(call.body.result.content[0].text).toContain("MCP App surface unavailable");
      expect(call.body.result.structuredContent).toBeUndefined();
      expect(viewLink(call.body.result._meta)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("prod + placeholder domain: an On-Ramp result keeps its data and links no view", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.PCC_MCP_APP_DOMAIN;
    const payload = { entries: [{ slug: "a-dash-1111", name: "Alpha" }], total: 1 };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const app = await fullSurfaceApp();
    try {
      const session = await initSession(app, "/mcp");
      const call = await rpc(app, "/mcp", session, {
        id: 30,
        method: "tools/call",
        params: { name: "search_dashboards", arguments: {} },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(call.body.result.isError).not.toBe(true);
      expect(call.body.result.structuredContent).toEqual({
        entries: [{ slug: "a-dash-1111", name: "Alpha", title: "Alpha" }],
        total: 1,
      });
      expect(call.body.result.content[0].text).toContain("a-dash-1111");
      expect(call.body.result._meta).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      await app.close();
    }
  });

  it("prod + a configured unique domain: /mcp is unchanged (render listed and callable, views served, links kept)", async () => {
    process.env.NODE_ENV = "production";
    process.env.PCC_MCP_APP_DOMAIN = "https://pcc-apps.example";
    const payload = { entries: [{ slug: "a-dash-1111", name: "Alpha" }], total: 1 };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const app = await fullSurfaceApp();
    try {
      const session = await initSession(app, "/mcp");
      // The handshake's icon is this installation's own, under its configured address.
      expect(session.serverInfo.icons).toEqual([{ src: "https://test_gateway.example/pcc-icon.svg", mimeType: "image/svg+xml" }]);
      const tools = await listTools(app, "/mcp", session);
      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.has("render_pcc_dashboard")).toBe(true);
      expect(viewLink(byName.get("get_dashboard")._meta)).toBe(MCP_APP_SAVED_URI);
      expect(viewLink(byName.get("search_dashboards")._meta)).toBe(MCP_APP_GALLERY_URI);

      const read = await rpc(app, "/mcp", session, {
        id: 3,
        method: "resources/read",
        params: { uri: MCP_APP_RENDER_URI },
      });
      expect(read.body.error).toBeUndefined();
      expect(read.body.result.contents[0].uri).toBe(MCP_APP_RENDER_URI);

      const render = await rpc(app, "/mcp", session, {
        id: 4,
        method: "tools/call",
        params: { name: "render_pcc_dashboard", arguments: RENDER_ARGS },
      });
      expect(render.body.result.isError).not.toBe(true);
      expect(render.body.result.structuredContent.manifest.title).toBe("Gated view");
      expect(viewLink(render.body.result._meta)).toBe(MCP_APP_RENDER_URI);

      const search = await rpc(app, "/mcp", session, {
        id: 5,
        method: "tools/call",
        params: { name: "search_dashboards", arguments: {} },
      });
      expect(viewLink(search.body.result._meta)).toBe(MCP_APP_GALLERY_URI);
    } finally {
      fetchSpy.mockRestore();
      await app.close();
    }
  });

  // astra r1 on #495 (HIGH): the plain HTTP mirror, registered with /mcp, served the view HTML with no
  // domain gate. In production it may serve only on the configured app domain's own host.
  const MIRROR = "/mcp-apps/ui/dashboard";

  it("prod + placeholder domain: the plain HTTP mirror serves no view HTML", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.PCC_MCP_APP_DOMAIN;
    const app = await fullSurfaceApp();
    try {
      const res = await app.inject({ method: "GET", url: MIRROR, headers: { host: "capability.network" } });
      expect(res.statusCode).toBe(503);
      expect(res.body).toContain("MCP App surface unavailable");
      expect(res.body).not.toMatch(/<html|<script/i);
      expect(res.headers["content-security-policy"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("prod + a configured domain: the mirror serves only on that domain's host, never on a shared origin", async () => {
    process.env.NODE_ENV = "production";
    process.env.PCC_MCP_APP_DOMAIN = "https://pcc-apps.example";
    const app = await fullSurfaceApp();
    try {
      for (const host of ["capability.network", "pcc-apps.example.evil", "PCC-APPS.EXAMPLE:444"]) {
        const shared = await app.inject({ method: "GET", url: MIRROR, headers: { host } });
        expect(shared.statusCode, host).toBe(404);
        expect(shared.body, host).not.toMatch(/<html|<script/i);
      }
      const own = await app.inject({ method: "GET", url: MIRROR, headers: { host: "pcc-apps.example" } });
      expect(own.statusCode).toBe(200);
      expect(String(own.headers["content-type"])).toContain("text/html");
      expect(String(own.headers["content-security-policy"])).toContain("frame-ancestors");
    } finally {
      await app.close();
    }
  });

  it("prod + placeholder domain: every view resources/list names is unreadable (listing alone serves nothing)", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.PCC_MCP_APP_DOMAIN;
    const app = await fullSurfaceApp();
    try {
      const session = await initSession(app, "/mcp");
      const listed = await rpc(app, "/mcp", session, { id: 40, method: "resources/list", params: {} });
      const templates = await rpc(app, "/mcp", session, { id: 41, method: "resources/templates/list", params: {} });
      const uris: string[] = listed.body.result.resources.map((r: { uri: string }) => r.uri);
      for (const t of templates.body.result.resourceTemplates as { uriTemplate: string }[]) {
        uris.push(t.uriTemplate.replace("{slug}", "a-dash-1111"));
      }
      expect(uris.length).toBeGreaterThanOrEqual(4);
      for (const [i, uri] of uris.entries()) {
        const read = await rpc(app, "/mcp", session, { id: 50 + i, method: "resources/read", params: { uri } });
        expect(read.body.result, uri).toBeUndefined();
        expect(read.body.error.message, uri).toContain("MCP App surface unavailable");
      }
    } finally {
      await app.close();
    }
  });

  it("prod + placeholder domain: the IR render tool (render_pcc_dashboard_ir) is view-only too, and its view is unreadable", async () => {
    // #344 x #495 merge-up: #344 adds render_pcc_dashboard_ir and its ui://pcc/dashboard/render-ir view.
    process.env.NODE_ENV = "production";
    delete process.env.PCC_MCP_APP_DOMAIN;
    const app = await fullSurfaceApp();
    try {
      const session = await initSession(app, "/mcp");
      const tools = await listTools(app, "/mcp", session);
      expect(toolNames(tools)).not.toContain("render_pcc_dashboard_ir");
      for (const tool of tools) expect(viewLink(tool._meta), tool.name).toBeUndefined();
      const call = await rpc(app, "/mcp", session, {
        id: 60,
        method: "tools/call",
        params: { name: "render_pcc_dashboard_ir", arguments: RENDER_ARGS },
      });
      expect(call.body.result.isError).toBe(true);
      expect(call.body.result.content[0].text).toContain("MCP App surface unavailable");
      const read = await rpc(app, "/mcp", session, { id: 61, method: "resources/read", params: { uri: "ui://pcc/dashboard/render-ir" } });
      expect(read.body.result).toBeUndefined();
      expect(read.body.error.message).toContain("MCP App surface unavailable");
    } finally {
      await app.close();
    }
  });

  it("withoutMcpAppViewLink drops ONLY the view link: app-only visibility survives", () => {
    // job.cancel is state-changing, so its descriptor is app-only (hidden from the model).
    // Stripping must never make such an op model-visible.
    const appOnly = typedOperationToolFor(jobCancelPolicy);
    expect(appOnly._meta).toEqual({ ui: { visibility: ["app"] } });
    expect(withoutMcpAppViewLink(appOnly)._meta).toEqual({ ui: { visibility: ["app"] } });

    const linked = {
      ...appOnly,
      _meta: {
        ui: { resourceUri: MCP_APP_SAVED_URI, visibility: ["app"] },
        "ui/resourceUri": MCP_APP_SAVED_URI,
        other: 1,
      },
    };
    expect(withoutMcpAppViewLink(linked)._meta).toEqual({ ui: { visibility: ["app"] }, other: 1 });

    // A link-only _meta disappears; the input is never mutated; no _meta -> the same object.
    const linkOnly = { name: "x", _meta: { ui: { resourceUri: MCP_APP_SAVED_URI } } };
    expect("_meta" in withoutMcpAppViewLink(linkOnly)).toBe(false);
    expect(linkOnly._meta.ui.resourceUri).toBe(MCP_APP_SAVED_URI);
    const bare = { name: "y" };
    expect(withoutMcpAppViewLink(bare)).toBe(bare);
  });
});

// ── MCP proxy environment isolation (the data-plane base gate) ────────────────
describe("MCP proxy environment isolation (base gate)", () => {
  const KEYS = [
    "NODE_ENV", "PCC_API_BASE_URL", "PCC_DEPLOYMENT_ENV", "PCC_MCP_APP_DOMAIN", "RAILWAY_ENVIRONMENT_NAME", "PCC_PUBLIC_URL",
  ] as const;
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = {};
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.PCC_PUBLIC_URL = TEST_PUBLIC_URL;
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const getTool = (name: string, path: string): AgentPackageTool =>
    ({ name, description: "", input_schema: {}, endpoint: { method: "GET", path } }) as AgentPackageTool;

  it("missing deployed base DISABLES both /mcp and /mcp/apps tools/list (fail closed, no prod fallback)", async () => {
    process.env.NODE_ENV = "production";
    process.env.PCC_DEPLOYMENT_ENV = "staging";
    // PCC_API_BASE_URL intentionally unset → deployed + no base → proxy disabled.

    const app = Fastify({ logger: false });
    await app.register(httpMcpRoutes);
    await app.register(appsHttpMcpRoutes);
    await app.ready();
    try {
      for (const path of ["/mcp", "/mcp/apps"]) {
        const session = await initSession(app, path); // initialize is not gated
        const list = await rpc(app, path, session, { id: 2, method: "tools/list", params: {} });
        expect(list.body.result, `${path} tools/list should be disabled`).toBeUndefined();
        // The BASE gate fires first (before the app-surface domain gate).
        expect(list.body.error.message).toMatch(/PCC_API_BASE_URL is not set|MCP proxy is disabled/i);
      }
    } finally {
      await app.close();
    }
  });

  it("forwards the bearer ONLY to the configured origin; full + read-only surfaces use the SAME base", async () => {
    process.env.NODE_ENV = "production";
    process.env.PCC_DEPLOYMENT_ENV = "staging";
    process.env.PCC_API_BASE_URL = "https://pcc-gateway-staging.up.railway.app";

    const tools = new Map([["list_kernels", getTool("list_kernels", "/api/kernels")]]);
    const seen: { origin: string; auth: string | null; readonly: string | null }[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers as HeadersInit);
      seen.push({
        origin: new URL(String(input)).origin,
        auth: headers.get("authorization"),
        readonly: headers.get("x-pcc-mcp-readonly"),
      });
      return new Response(JSON.stringify({ kernels: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const ctrl = new AbortController();
      await dispatchToolCall(tools, "list_kernels", {}, "test-bearer", ctrl.signal, false); // full surface
      await dispatchToolCall(tools, "list_kernels", {}, "test-bearer", ctrl.signal, true); //  read-only surface
    } finally {
      fetchSpy.mockRestore();
    }

    expect(seen.length).toBe(2);
    for (const s of seen) {
      expect(s.origin).toBe("https://pcc-gateway-staging.up.railway.app"); // same env-local base
      expect(s.auth).toBe("Bearer test-bearer"); // bearer forwarded
    }
    expect(seen.some((s) => s.origin === "https://capability.network")).toBe(false); // never prod
    expect(seen[1].readonly).toBe("1"); // read-only surface marks the call passive
  });

  it("an endpoint path cannot escape the configured origin (never reaches the network)", async () => {
    process.env.NODE_ENV = "production";
    process.env.PCC_DEPLOYMENT_ENV = "staging";
    process.env.PCC_API_BASE_URL = "https://pcc-gateway-staging.up.railway.app";

    // Protocol-relative path resolves to a FOREIGN origin against the base.
    const evil = new Map([["escaper", getTool("escaper", "//evil.example/api/kernels")]]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    try {
      const ctrl = new AbortController();
      const res = (await dispatchToolCall(evil, "escaper", {}, "t", ctrl.signal, false)) as {
        isError?: boolean; content: { text: string }[];
      };
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/escaped the configured API origin/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
