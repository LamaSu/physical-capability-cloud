/**
 * The agent pack tells agents only true things (ADK track item 2; board N75, N76).
 *
 * The pack is apps/dashboard/public/agent-package.json plus the pcc skill in its
 * three copies. Every check here failed on master ac86a404:
 *   - the onboarding route `POST /api/onboard/session/start` does not exist
 *     (template-session serves `POST /api/onboard/start`);
 *   - three advertised packages do not exist anywhere
 *     (@pcc/operator-agent-runtime, @pcc/decompose-skill, @pcc/evidence-judge);
 *   - the dashboard skill said 249 tools, and metadata.tool_count said 254,
 *     while the package holds 253;
 *   - kernel_announce_capabilities claimed to register capabilities, but the
 *     route acknowledges and stores nothing;
 *   - `pip install pcc-node` resolves to nothing while 0.1.0 is yanked, and
 *     without the crypto extra a node cannot sign evidence at all.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const { registeredRoutes } = vi.hoisted(() => ({
  registeredRoutes: new WeakMap<object, Array<{ method: string; path: string }>>(),
}));

vi.mock("fastify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fastify")>();
  const factory = actual.default as unknown as (...args: unknown[]) => import("fastify").FastifyInstance;
  const wrapped = (...args: unknown[]) => {
    const instance = factory(...args);
    const routes: Array<{ method: string; path: string }> = [];
    registeredRoutes.set(instance, routes);
    instance.addHook("onRoute", (route) => {
      if ((route as { websocket?: boolean }).websocket) return;
      for (const method of Array.isArray(route.method) ? route.method : [route.method]) {
        routes.push({ method: method.toUpperCase(), path: route.url });
      }
    });
    return instance;
  };
  Object.assign(wrapped, actual.default);
  return { ...actual, default: wrapped };
});

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PKG_PATH = join(REPO, "apps/dashboard/public/agent-package.json");
const SKILLS = ["apps/dashboard/public/skills/pcc.md", "skills/pcc/SKILL.md", ".claude/skills/pcc/SKILL.md"];
const PIN = "2c32a6a7e1770671eff342fa76b96f6eef55e1f5";
const PINNED = `pcc-node[crypto] @ git+https://github.com/LamaSu/physical-capability-cloud@${PIN}#subdirectory=packages/pcc-node`;
const INSTALL = /\b(?:pip3?|pipx|uv\s+pip|uv\s+tool)\b[^\n`;&|]*?\binstall\b[^\n`;&|]*pcc-node[^\n`;&|]*/gi;
const SPEC = /pcc-node(?:\[[^\]]*\])?\s*[<>=!~]/;

const pkgText = readFileSync(PKG_PATH, "utf8");
const pkg = JSON.parse(pkgText) as {
  toolCount: number;
  tools: Array<{ name: string; description: string; endpoint: { method: string; path: string } }>;
};
const PACK: Array<[string, string]> = [
  ["agent-package.json", pkgText],
  ...SKILLS.map((p): [string, string] => [p, readFileSync(join(REPO, p), "utf8")]),
];

/** Every package name defined in this repo, private or not. */
function repoPackages(): Set<string> {
  const names = new Set<string>();
  for (const root of ["packages", "apps"]) {
    for (const entry of readdirSync(join(REPO, root), { withFileTypes: true })) {
      const pj = join(REPO, root, entry.name, "package.json");
      if (!entry.isDirectory() || !existsSync(pj)) continue;
      const name = JSON.parse(readFileSync(pj, "utf8")).name;
      if (typeof name === "string") names.add(name);
    }
  }
  return names;
}

describe("the agent pack tells agents only true things", () => {
  it("names the onboarding route that exists (N76)", () => {
    for (const [file, text] of PACK) {
      expect(text.includes("/api/onboard/session/start"), file).toBe(false);
    }
    const start = pkg.tools.find((t) => t.name === "pcc_onboard_session_start");
    expect(start?.endpoint).toEqual({ method: "POST", path: "/api/onboard/start" });
  });

  it("names only packages that exist in this repo", () => {
    const known = repoPackages();
    for (const [file, text] of PACK) {
      const named = new Set(text.match(/@pcc\/[a-z0-9-]+/g) ?? []);
      const missing = [...named].filter((n) => !known.has(n));
      expect(missing, file).toEqual([]);
    }
  });

  it("states tool counts the package can back", () => {
    expect(pkg.toolCount).toBe(pkg.tools.length);
    // metadata.tool_count said 254 on master while the package held 253 tools.
    const meta = (pkg as { metadata?: { tool_count?: number } }).metadata;
    if (meta?.tool_count !== undefined) expect(meta.tool_count).toBe(pkg.tools.length);
    for (const [file, text] of PACK) {
      for (const m of text.matchAll(/\b(\d{2,4})(\+?) tools\b/g)) {
        const n = Number(m[1]);
        if (m[2] === "+") expect(n, `${file}: "${m[0]}"`).toBeLessThanOrEqual(pkg.tools.length);
        else expect(n, `${file}: "${m[0]}"`).toBe(pkg.tools.length);
      }
    }
  });

  it("describes the gateway's live verification oracles and agent bridge without Bittensor claims", () => {
    const testPack = JSON.parse(readFileSync(join(REPO, "agent-package-test.json"), "utf8")) as {
      tools: Array<{ name: string; description: string }>;
    };
    for (const [file, tools] of [
      ["agent-package.json", pkg.tools],
      ["agent-package-test.json", testPack.tools],
    ] as const) {
      for (const tool of tools) {
        expect(tool.description, `${file}: ${tool.name}`).not.toMatch(/Bittensor/i);
      }
    }
  });

  it("does not sell kernel_announce_capabilities as registration (N75)", () => {
    const announce = pkg.tools.find((t) => t.name === "kernel_announce_capabilities");
    expect(announce).toBeDefined();
    expect(announce!.description).not.toMatch(/register/i);
    expect(announce!.description).toMatch(/stores nothing/i);
    expect(announce!.description).toContain("create_capability");
  });

  // 0.1.0 is yanked and no later release is on PyPI, so the pack installs a commit
  // pinned in full. And without pynacl (the crypto extra) the node cannot sign
  // evidence or register a signing key: log_capture.py and register.py fail closed,
  // so a plain install can never reach a verified run.
  it("installs a pcc-node that exists and can sign: pcc-node[crypto] at a commit pinned in full", () => {
    // These entry points also tell operators how to install the node.
    const entryPoints = ["README.md", "AGENTS.md", "pcc.json"].map((file): [string, string] => [
      file, readFileSync(join(REPO, file), "utf8"),
    ]);
    for (const [file, text] of [...PACK, ...entryPoints]) {
      for (const m of text.matchAll(INSTALL)) {
        // A commit pinned in full, with the crypto (or all) extra: never a bare install or a version.
        expect(m[0], file).toMatch(/pcc-node\[(?:[^\]]*,\s*)?(?:crypto|all)(?:\s*,[^\]]*)?\] @ git\+https:\/\/github\.com\/LamaSu\/physical-capability-cloud@[0-9a-f]{40}#subdirectory=packages\/pcc-node/);
      }
    }
  });
});

/**
 * Dress rehearsal R0 (refvertical, returns/pcc-refvertical-work/rehearsal/
 * R0-findings.md): a fresh agent onboarded a simulated instrument from this
 * pack against a gateway built from master. Each check below is a place where
 * the pack disagreed with that gateway. Each was re-verified in the code
 * before the pack changed (returns/pcc-adk-work/r0-pack-triage.md).
 */
describe("rehearsal R0: the pack matches the gateway it describes", () => {
  const full = pkg as unknown as {
    system_prompt: string;
    quickstart: unknown;
    dtos: { JobOffer: { shape: Record<string, unknown> } };
    tools: Array<{ name: string; description: string; input_schema: { required?: string[]; properties?: Record<string, any> } }>;
  };
  const sp = full.system_prompt;
  const tool = (name: string) => {
    const t = full.tools.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t;
  };

  it("P1: resolves against the gateway it was given, with production only the default", () => {
    expect(sp).not.toContain("All endpoints resolve against https://capability.network.");
    expect(sp).toContain("PCC_BASE");
    const quick = JSON.stringify(full.quickstart);
    expect(quick).not.toContain("const PCC_BASE = pkg.api_base;");
    expect(quick.match(/process\.env\.PCC_BASE/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("P4: does not sell /api/capabilities/types as an authoritative list of operators' types", () => {
    expect(sp).not.toContain("the complete, live list of every registered capability type");
    expect(sp).not.toContain("returns the complete set of registered types");
    expect(sp).toMatch(/may have no operator/);
  });

  it("P5: onboard_machine documents the operator it records", () => {
    const t = tool("onboard_machine");
    expect(t.input_schema.properties?.operator?.properties?.walletAddress).toBeDefined();
    expect(t.description).toContain("0x0000000000000000000000000000000000000000");
  });

  it("P6: JobOffer names the fields the offer routes return", () => {
    const shape = full.dtos.JobOffer.shape;
    expect(shape.claimedByKernelId).toBeDefined();
    expect(shape.claimedBy).toBeUndefined();
    expect(shape.posterDid).toBeUndefined();
    expect(shape.requireHeartbeat).toBeDefined();
  });

  // P7: the node path (pcc-node: POST /api/operator/evidence, then job-status
  // completed) and pcc_job_complete (execution scopes) are two ways to finish a
  // job. After the first, the second answers 409 (paid-job-flow.ts claim guard).
  it("P7: names the node's two-call finish and says pcc_job_complete then answers 409", () => {
    const status = tool("operator_update_job_status").description;
    expect(status).toContain("/api/operator/evidence");
    expect(status).toContain("pcc_job_complete");
    expect(tool("pcc_job_complete").description).toContain("409");
    expect(tool("pcc_job_complete").description).toContain("execution scopes");
  });

  it("P8: does not claim settlement flows through oracle routes the gateway does not serve", () => {
    for (const name of ["pcc_oracle_status", "pcc_oracle_verify"]) {
      const d = tool(name).description;
      expect(d).not.toMatch(/critical path|required for all escrow settlements/i);
      expect(d).toContain("404");
    }
  });

  // P9: pcc_job_complete's route lets only the job's parties or the admin complete the job, and a
  // party must send an explicit credential (paid-job-flow.ts, the PUT /api/jobs/:jobId/complete handler).
  it("P9: pcc_job_complete names who may call it, as the route decides", () => {
    expect(tool("pcc_job_complete").description).toContain(
      "Only the job's buyer, its kernel's operator or the gateway admin may call it: a buyer or operator must send an API key or session key in the Authorization header (a sign-in cookie alone gets 403), and any other proven wallet gets 404 (\"Job not found\").",
    );
    const flow = readFileSync(join(REPO, "packages/gateway/src/routes/paid-job-flow.ts"), "utf8");
    const route = '"/api/jobs/:jobId/complete"';
    expect(flow.split(route)).toHaveLength(2);
    const start = flow.indexOf(route);
    const handler = flow.slice(start, flow.indexOf("const body", start));
    for (const part of [
      "gateJobRead(req, jobId)",
      'refuseJobRead(reply, gate, { error: "Job not found" })',
      'gate.as !== "admin" && provenByCookieOnly(authorityOf(req))',
      "reply.status(403).send(EXPLICIT_CREDENTIAL_REQUIRED)",
    ]) expect(handler, part).toContain(part);
  });

  it("G8: register-device requires exactly what POST /api/setup/register-device requires", () => {
    // setup.ts: if (!kernelId || !deviceId || !type || !adapterType) -> 400 missing_required_fields
    expect([...(tool("setup_register_device").input_schema.required ?? [])].sort()).toEqual(
      ["adapterType", "deviceId", "kernelId", "type"],
    );
  });

  it("P1 (skills and examples): calls go to PCC_BASE, never a hard-coded production API URL", () => {
    for (const [file, text] of PACK) {
      expect(text, file).not.toMatch(/curl[^\n]*https:\/\/capability\.network\/(?:api|ask)\b/);
    }
  });

  it("G9 (everywhere): a storage line that mentions multipart says it is refused", () => {
    for (const [file, text] of PACK) {
      for (const line of text.split(/\\n|\n/)) {
        if (line.includes("/api/storage") && /multipart/i.test(line)) expect(line, file).toMatch(/refused/);
      }
    }
  });

  it("G5/N81: an operator is never told to PATCH an offer with evidence", () => {
    for (const [file, text] of PACK) {
      for (const line of text.split(/\\n|\n/)) {
        if (/PATCH/.test(line) && /evidence/i.test(line)) expect(line, file).toMatch(/poster-only|403/);
      }
    }
  });

  it("G9: storage uploads are the raw bytes, not a JSON body", () => {
    expect(sp).toMatch(/POST \/api\/storage[^\n]*application\/octet-stream/);
    expect(sp).toMatch(/JSON body is refused/);
  });
});

/**
 * Item 2b: the pack reports whole onboarding attempts in painpoints' contract v1
 * (returns/pcc-painpoints-work/item3-attempt-reporting-contract-v1.md): every
 * phase, success or failure, and a session roll-up. The lists below are the
 * contract's; if they change, the contract version changes first.
 */
describe("item 2b: attempt reporting follows painpoints' contract v1", () => {
  const PHASES = ["prerequisites", "identify", "intake", "research", "build", "register", "verify", "operate", "publish", "session"];
  const OUTCOMES = ["ok", "failed", "blocked", "skipped", "budget_stop", "abandoned", "in_progress"];
  const full = pkg as unknown as {
    system_prompt: string;
    attempt_reporting?: { contract: number; endpoint: { method: string; path: string }; phases: string[] };
    tools: Array<{ name: string; endpoint: { method: string; path: string }; input_schema: { required?: string[]; properties: Record<string, any> } }>;
  };
  const report = full.tools.find((t) => t.name === "pcc_report_attempt");

  it("ships a typed pcc_report_attempt tool on POST /api/feedback", () => {
    expect(report).toBeDefined();
    expect(report!.endpoint).toEqual({ method: "POST", path: "/api/feedback" });
    const p = report!.input_schema.properties;
    expect(p.kind.enum).toEqual(["attempt"]);
    expect(p.contract.enum).toEqual([1]);
    // Contract v1 accepts other values too (102g F3); the known lists are the first anyOf branch.
    expect(p.phase.anyOf[0].enum).toEqual(PHASES);
    expect(p.outcome.anyOf[0].enum).toEqual([...OUTCOMES, "budget-stop"]);
    expect(p.proposal.properties.target.enum).toEqual(["runbook", "agent-package", "docs", "code", "process", "other", null]);
    expect(p.tokens.properties.source.enum).toEqual(["self_reported", "harness", "metered", "unknown", null]);
  });

  it("requires what contract v1 requires, and never carries a transcript", () => {
    // summary is optional in contract v1 (102g F3); the description still says to send it while today's server needs it.
    expect([...(report!.input_schema.required ?? [])].sort()).toEqual(["kind", "outcome", "phase", "seq", "sessionId"]);
    expect(report!.input_schema.properties.transcript).toBeUndefined();
    expect(report!.input_schema.properties.consent.properties.transcript.enum).toEqual([false]);
  });

  it("describes the contract at the top level and in the operator path", () => {
    expect(full.attempt_reporting?.contract).toBe(1);
    expect(full.attempt_reporting?.endpoint).toEqual({ method: "POST", path: "/api/feedback" });
    expect(full.attempt_reporting?.phases).toEqual(PHASES);
    expect(full.system_prompt).toContain("pcc_report_attempt");
  });
});

/**
 * Verdict 102f on #452: each check below failed at f282e9ef, the reviewed SHA.
 * The pack must not bless a fail-open evidence path, describe fields the
 * routes do not serve, accept reports the contract forbids, or name an install
 * that cannot be resolved; and its claims are bound to the code behind them.
 */
describe("verdict 102f: the pack's claims hold, and its schema enforces contract v1", () => {
  const full = pkg as unknown as {
    tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>;
  };
  const tool = (name: string) => {
    const t = full.tools.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t;
  };
  const DASHBOARD_SKILL = PACK.find(([file]) => file === "apps/dashboard/public/skills/pcc.md")![1];
  const GW = join(REPO, "packages/gateway/src");
  const source = (rel: string) => readFileSync(join(GW, rel), "utf8");
  const gatewaySources = (dir = GW): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (e.name === "__tests__" ? [] : gatewaySources(join(dir, e.name)))
        : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);

  it("F1: the node finish counts evidence only when the receipt says stored: true for this job", () => {
    for (const name of ["operator_update_job_status", "operator_push_evidence"]) {
      const d = tool(name).description;
      expect(d, name).toMatch(/stored: ?true/);
      expect(d, name).toMatch(/stored: ?false/);
    }
  });

  it("F2: no copy tells an agent to read evidence from an offer, or a top-level offer status", () => {
    for (const [file, text] of PACK) {
      expect(text, file).not.toMatch(/evidence` field on the offer|offer's evidence field/);
      expect(text, file).not.toMatch(/until `status === "settled"`/);
    }
    expect(DASHBOARD_SKILL).toMatch(/offer\.status/);
  });

  describe("F3: pcc_report_attempt's schema enforces contract v1", () => {
    const UUID = "6f1c2a4e-8b7d-4c3f-9a21-0d5e6b7c8f90";
    const ok = {
      kind: "attempt", contract: 1, sessionId: UUID, seq: 4, phase: "register", outcome: "failed", durationMs: 41200,
      summary: "POST /api/kernels returned 400: missing evidence tier",
      logs: [{ step: 3, method: "POST", path: "/api/kernels", status: 400, note: "evidenceTier required" }],
      ids: { kernelId: null }, device: { make: "Opentrons", model: "OT-2", class: "lab_instrument" },
      harness: { name: "claude-code", version: "2.3.1", model: "claude-opus-5-5" },
      pack: { version: "2.20.0", digest: "sha256:" + "ab".repeat(32) },
      env: { os: "linux", python: "3.12.4", pccNode: "0.9.2" }, tokens: { in: null, out: null, source: "unknown" },
      proposal: { target: "runbook", path: "runbook.json#register", text: "Ask for the evidence tier during intake" },
      consent: { transcript: false },
    };
    async function status(body: unknown): Promise<number> {
      const { default: Fastify } = await import("fastify");
      const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
      app.post("/v", { schema: { body: tool("pcc_report_attempt").input_schema } }, async () => ({ ok: true }));
      const res = await app.inject({ method: "POST", url: "/v", payload: body as object });
      await app.close();
      return res.statusCode;
    }

    it("accepts the contract's own example", async () => {
      expect(await status(ok)).toBe(200);
      expect(await status({ ...ok, phase: "session", phases: [{ phase: "register", outcome: "failed" }] })).toBe(200);
    });

    // Each case changes one field of a report the reviewed schema also accepts, so it
    // fails for its own reason and not for the null id above.
    const base = { ...ok, ids: { kernelId: "kernel_bench" } };

    it("accepts the base report", async () => {
      expect(await status(base)).toBe(200);
    });

    it.each([
      ["a transcript", { ...base, transcript: "the whole conversation" }],
      ["a sessionId that is not a UUID v4", { ...base, sessionId: "attempt-42" }],
      ["negative tokens", { ...base, tokens: { in: -1, out: null, source: "self_reported" } }],
      ["a malformed id", { ...base, ids: { kernelId: "kernel 1; DROP" } }],
      ["a roll-up outside the session report", { ...base, phases: [{ phase: "register", outcome: "ok" }] }],
      ["an unknown nested field", { ...base, consent: { transcript: false, share: true } }],
      ["a digest that is not sha256:<64 hex>", { ...base, pack: { version: "2.20.0", digest: "sha256:abc" } }],
    ])("refuses %s", async (_label, body) => {
      expect(await status(body)).toBe(400);
    });
  });

  it("F4: every pcc-node install line installs the pinned commit with the crypto extra and names no version (the git fetch itself is not exercised here)", () => {
    let installs = 0;
    for (const [file, raw] of [...PACK, ...["CLAUDE.md", "apps/dashboard/public/llms.txt"].map((file): [string, string] => [file, readFileSync(join(REPO, file), "utf8")])]) {
      const text = raw.replace(/\\\n\s*/g, " "); // join shell line continuations
      const lines = [...text.matchAll(INSTALL)].map((m) => m[0]);
      for (const line of lines) {
        // Every install is the pinned commit with the crypto extra, and names no version.
        expect(line, `${file}: ${line}`).toContain(PINNED);
        expect(line, `${file}: ${line}`).not.toMatch(SPEC);
      }
      installs += lines.length;
    }
    expect(installs).toBeGreaterThan(0); // never vacuous
  });

  it("F5: the route claims are bound to the code that serves them", () => {
    // N76: templateSessionRoutes serves `${prefix}/start`, registered under /api/onboard.
    expect(source("routes/template-session.ts")).toContain("`${prefix}/start`");
    expect(source("server.ts")).toMatch(/register\(templateSessionRoutes,\s*\{\s*routePrefix:\s*["']\/api\/onboard["']/);
    // N75: announceCapabilities stores nothing; if it ever writes, the pack must change.
    const facade = source("facades/kernel.facade.ts");
    const announce = facade.slice(facade.indexOf("async announceCapabilities"), facade.indexOf("\n  }\n", facade.indexOf("async announceCapabilities")));
    expect(announce.length).toBeGreaterThan(0);
    expect(announce).not.toMatch(/\.(insert|upsert|update)\(|repos\.\w+\.(create|save|set)/);
    // The oracle tools say the gateway answers 404: no gateway route serves /api/oracle.
    const files = gatewaySources();
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/\.(get|post)\s*(?:<[\s\S]*?>)?\(\s*["'`]\/api\/oracle\//);
    }
    // create_capability names the route that stores a capability.
    expect(tool("create_capability").description.length).toBeGreaterThan(0);
    expect(source("routes/capabilities.ts")).toMatch(/\.post[\s\S]{0,120}["'`]\/api\/capabilities["'`]/);
  });

  it("F6: an @pcc package the pack tells agents to install is not private in this repo (npm resolution is not exercised)", () => {
    const publishable = new Map<string, boolean>();
    for (const root of ["packages", "apps"]) {
      for (const entry of readdirSync(join(REPO, root), { withFileTypes: true })) {
        const pj = join(REPO, root, entry.name, "package.json");
        if (!entry.isDirectory() || !existsSync(pj)) continue;
        const meta = JSON.parse(readFileSync(pj, "utf8"));
        if (typeof meta.name === "string") publishable.set(meta.name, meta.private !== true);
      }
    }
    for (const [file, text] of PACK) {
      for (const m of text.matchAll(/(?:npm (?:i|install)|npx|pnpm (?:add|dlx)|yarn add)\s+(@pcc\/[a-z0-9-]+)/g)) {
        expect(publishable.get(m[1]), `${file}: ${m[0]}`).toBe(true);
      }
    }
  });

  it("F8: every copy leads with the operator thesis, says it is a public beta, and qualifies Base", () => {
    const thesis = "Turn abilities and inventions into trusted, economically callable capacity";
    for (const [file, text] of PACK) {
      expect(text, file).toContain(thesis);
      expect(text, file).toMatch(/[Pp]ublic beta/);
      for (const line of text.split(/\\n|\n/)) {
        if (/settle[^\n]*\bon-chain \(Base\)/.test(line)) expect(line, file).toMatch(/test network|Sepolia/);
      }
    }
  });

  it("F9: the retired polish script refuses when run, and importing it never exits the importer", async () => {
    const { spawnSync } = await import("node:child_process");
    const script = join(REPO, "scripts/polish-agent-package-claude-max.mjs");
    const run = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/retired/);
    const imported = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(script)}); console.log("still here")`], { encoding: "utf8" });
    expect(imported.status).toBe(0);
    expect(imported.stdout).toContain("still here");
    expect(readFileSync(script, "utf8")).not.toMatch(/^ \* Idempotent\./m);
  });

  it("0.1.1: nothing says the pcc-node daemon takes, processes or polls jobs", () => {
    for (const [file, text] of [...PACK, ...["CLAUDE.md", "apps/dashboard/public/llms.txt"].map((file): [string, string] => [file, readFileSync(join(REPO, file), "utf8")])]) {
      for (const line of text.split(/\\n|\n/)) {
        if (/pcc-node|daemon/.test(line)) {
          expect(line, file).not.toMatch(/daemon that processes jobs|operator polling[^.\n]*pcc-node daemon|persistent operator polling[^.\n]*pcc-node|\bjob daemon\b/i);
        }
      }
    }
  });
});

describe("verdict 102g: offers are claims, the report schema is contract v1, and claims are bound to the running gateway", () => {
  type Tool = { name: string; description: string; endpoint: { method: string; path: string }; input_schema: Record<string, unknown> };
  const tools = (pkg as unknown as { tools: Tool[] }).tools;
  const tool = (name: string) => {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t;
  };
  /** Every string in the JSON package, decoded, so a check never depends on JSON escaping. */
  const strings = (o: unknown): string[] =>
    typeof o === "string" ? [o] : Array.isArray(o) ? o.flatMap(strings)
      : o && typeof o === "object" ? Object.values(o).flatMap(strings) : [];
  const CLAUDE_MD = readFileSync(join(REPO, "CLAUDE.md"), "utf8");
  const COPIES: Array<[string, string]> = [
    ["agent-package.json (decoded)", strings(pkg).join("\n")],
    ...SKILLS.map((p): [string, string] => [p, readFileSync(join(REPO, p), "utf8")]),
  ];

  let app: import("fastify").FastifyInstance;
  let posterKey: string;
  let strangerKey: string;

  beforeAll(async () => {
    process.env.PCC_DB_PATH = ":memory:";
    const { createGateway } = await import("../server.js");
    ({ app } = await createGateway(0));
    await app.ready();
    const { provisionApiKey } = await import("../auth/api-key-auth.js");
    posterKey = provisionApiKey({ operatorId: "poster@example.com", name: "poster", scopes: ["*"] }).rawKey;
    strangerKey = provisionApiKey({ operatorId: "stranger@example.com", name: "stranger", scopes: ["*"] }).rawKey;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
  });

  it("F1/F2: no copy reads an offer's delivered or settled status as a finished outcome", () => {
    const stale = [
      /status === "(settled|delivered)"/,
      /status=(settled|delivered)/,
      /until `offer\.status` is `"settled"` or `"delivered"`/,
      /`offer\.status` `settled` or `delivered`/,
      /`offer\.status` to be `settled`/,
      /Stop on status in \{settled, delivered/,
      /reported done \+ evidence submitted/,
      /call it complete only at `settled`/,
      /only terminal "ordered = arrived" state/,
      /terminal 'ordered = arrived' state/,
      /evidence field of the offer/,
      /evidence\?: \{ cid/,
      /cannot deliver on an offer|has no route to deliver on an offer/,
      /\(`settled` \/ `completed` \/ `delivered`\)/,
    ];
    for (const [file, text] of COPIES) {
      for (const pattern of stale) expect(text, `${file}: ${pattern}`).not.toMatch(pattern);
      if (/job-offers/.test(text)) {
        expect(text, `${file}: says a delivered offer is only a claim`).toMatch(/`delivered`[\s\S]{0,200}?\bclaim\b/);
      }
    }
  });

  it("F1 (102h): no copy treats an offer's verified flag as outcome proof", () => {
    for (const [file, text] of COPIES) {
      expect(text, file).not.toMatch(/trust the gateway's `verified` flag|verified flag, not your own optimism|sourceVerifyUrl passed\)/);
      for (const m of text.matchAll(/`?(?:offer\.)?verified(?:: true)?`?[^\n]{0,40}(?:means|proves|boolean)/g)) {
        const around = text.slice(m.index!, m.index! + 400);
        expect(around, `${file}: ${m[0]}`).toMatch(/not proof of fulfillment/);
      }
    }
  });

  it("F1 (102h binding): an offer is verified while still open, with no work and no evidence", async () => {
    const { createServer } = await import("node:http");
    const upstream = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    // A source is a public address: the guard refuses loopback. The stand-in resolver gives a public answer that is
    // never dialed, and the stand-in transport hands the exchange to the local source.
    const { _setOutboundDepsForTests } = await import("../services/outbound-url-guard.js");
    try {
      const port = (upstream.address() as { port: number }).port;
      _setOutboundDepsForTests({
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
        transport: async (req) => {
          const res = await globalThis.fetch(`http://127.0.0.1:${port}${req.url.pathname}`, { method: req.method, redirect: "manual" });
          const bytes = Buffer.from(await res.arrayBuffer());
          return { status: res.status, headers: Object.fromEntries(res.headers.entries()), bytesRead: bytes.length, truncated: false, ...(req.keepBody ? { body: bytes } : {}) };
        },
      });
      const created = await app.inject({
        method: "POST", url: "/api/job-offers", headers: { authorization: `Bearer ${posterKey}` },
        payload: { capabilityType: "pizza.order", requirements: { shopId: "shop-2", externalRef: "order-9" },
          pricing: { amount: 18.5, currency: "USD", model: "fixed" }, sourceVerifyUrl: "http://source.example.com/orders/9" },
      });
      expect(created.statusCode, created.body).toBeLessThan(300);
      const body = created.json() as { id?: string; offer?: { id: string } };
      const got = await app.inject({ method: "GET", url: `/api/job-offers/${body.offer?.id ?? body.id}` });
      const offer = (got.json() as { offer: { verified: boolean; status: string } }).offer;
      // If verified ever comes to mean fulfillment, the pack's verified text must change.
      expect(offer.verified).toBe(true);
      expect(offer.status).toBe("open");
    } finally {
      _setOutboundDepsForTests(null);
      upstream.close();
    }
  });

  it("F1 (binding): a key that neither posted nor claimed an offer cannot mark it delivered", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/job-offers", headers: { authorization: `Bearer ${posterKey}` },
      payload: { capabilityType: "pizza.order", requirements: { shopId: "shop-1", items: ["margherita"] },
        pricing: { amount: 18.5, currency: "USD", model: "fixed" } },
    });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const body = created.json() as { id?: string; offer?: { id: string } };
    const id = body.offer?.id ?? body.id;
    const delivered = await app.inject({
      method: "POST", url: `/api/job-offers/${id}/events`, headers: { authorization: `Bearer ${strangerKey}` },
      payload: { event: "delivered" },
    });
    expect(delivered.statusCode, delivered.body).toBe(403);
    const got = await app.inject({ method: "GET", url: `/api/job-offers/${id}` });
    // The pack's offer text still says any authenticated caller can post one; row N341 changes that text (#13597 P4).
    expect((got.json() as { offer: { status: string } }).offer.status).toBe("open");
  });

  it("FT4 (R2 binding): the skills' quote-required example is a body POST /api/job-offers accepts, and without its amount and currency it is refused", async () => {
    for (const file of ["skills/pcc/SKILL.md", ".claude/skills/pcc/SKILL.md"]) {
      const text = readFileSync(join(REPO, file), "utf8");
      const match = /"\$PCC_BASE\/api\/job-offers"[\s\S]*?-d '(\{[\s\S]*?\})'/.exec(text);
      expect(match, `${file}: job-offers curl body`).not.toBeNull();
      const body = JSON.parse(match![1]);
      expect(body.pricing.model, file).toBe("quote-required");
      const created = await app.inject({
        method: "POST", url: "/api/job-offers", headers: { authorization: `Bearer ${posterKey}` },
        payload: body,
      });
      expect(created.statusCode, `${file}: ${created.body}`).toBeLessThan(300);
      const invalidBody = { ...body, pricing: { model: body.pricing.model } };
      delete invalidBody.idempotencyKey;
      const refused = await app.inject({
        method: "POST", url: "/api/job-offers", headers: { authorization: `Bearer ${posterKey}` },
        payload: invalidBody,
      });
      expect(refused.statusCode, `${file}: ${refused.body}`).toBe(400);
      expect(refused.json().error, file).toBe("invalid_pricing");
    }
  });

  describe("F3: pcc_report_attempt's schema is contract v1, exactly", () => {
    const base = {
      kind: "attempt", contract: 1, sessionId: "6f1c2a4e-8b7d-4c3f-9a21-0d5e6b7c8f90", seq: 4, phase: "register",
      outcome: "failed", durationMs: 41200, summary: "POST /api/kernels returned 400",
      ids: { kernelId: "kernel_bench" }, harness: { name: "claude-code", version: "2.3.1", model: "claude-opus-5-5" },
      tokens: { in: null, out: null, source: "unknown" }, consent: { transcript: false },
    };
    async function status(body: unknown): Promise<number> {
      const { default: Fastify } = await import("fastify");
      const v = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
      v.post("/v", { schema: { body: tool("pcc_report_attempt").input_schema } }, async () => ({ ok: true }));
      const res = await v.inject({ method: "POST", url: "/v", payload: body as object });
      await v.close();
      return res.statusCode;
    }
    const { summary: _omit, ...withoutSummary } = base;

    it.each([
      ["a report without summary", withoutSummary],
      ["the budget-stop spelling", { ...base, outcome: "budget-stop" }],
      ["an unknown outcome", { ...base, outcome: "timed_out" }],
      ["an unknown phase", { ...base, phase: "calibrate" }],
      ["an unknown harness, with its label", { ...base, harness: { name: "cursor", label: "Cursor IDE", version: null, model: null } }],
      ["null for each unknown optional field", {
        ...base, durationMs: null, summary: null, detail: null, traceId: null,
        device: { make: null, model: null, class: null }, env: { os: null, python: null, pccNode: null },
        pack: { version: null, digest: null }, ids: { kernelId: null, capabilityId: null, kitId: null, jobId: null },
        consent: null,
      }],
    ])("accepts %s, as contract v1 does", async (_label, body) => {
      expect(await status(body)).toBe(200);
    });

    it("still tells agents to send a summary while today's server requires one", () => {
      expect(tool("pcc_report_attempt").description).toMatch(/summary/);
    });
  });

  it("F4: no copy says pcc-node start provisions a key by itself, or that the daemon polls jobs", () => {
    for (const [file, text] of [...COPIES, ["CLAUDE.md", CLAUDE_MD] as [string, string]]) {
      expect(text, file).not.toMatch(/key provisioning, and kernel registration|generates Ed25519 keys, provisions an API key|Provisions an API key from the gateway/);
    }
    expect(tool("operator_poll_jobs").description).not.toMatch(/Used by pcc-node daemon/);
  });

  it("F4 (binding): the gateway refuses the empty-email provisioning pcc-node 0.1.1 sends", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/provision", payload: { email: "", name: "pcc-node" } });
    expect(res.statusCode).toBe(400);
  });

  it("F-5: every path parameter is a required input_schema property", () => {
    const failures: string[] = [];
    for (const t of tools) {
      const parameters = new Set<string>();
      for (const match of t.endpoint.path.matchAll(/\{([^}]+)\}/gu)) parameters.add(match[1]);
      for (const match of t.endpoint.path.matchAll(/\/:([A-Za-z0-9_]+)/gu)) parameters.add(match[1]);
      const required = (t.input_schema.required ?? []) as string[];
      const properties = (t.input_schema.properties ?? {}) as Record<string, unknown>;
      for (const name of parameters) {
        if (!required.includes(name) || !Object.hasOwn(properties, name)) {
          failures.push(`${t.name}: path parameter ${name} is not a required input_schema property`);
        }
      }
    }
    expect(failures, failures.join("\n")).toEqual([]);
  });

  describe("every agent-pack tool matches a registered gateway method and path", () => {
    const KNOWN_ROUTE_GAPS: Array<{ tool: string; method: string; path: string; reason: string }> = [
      { tool: "get_operator_dashboard", method: "GET", path: "/api/operator",
        reason: "no route for GET /api/operator in packages/gateway/src" },
      { tool: "list_evidence", method: "GET", path: "/api/evidence",
        reason: "no /api/evidence route; GET /api/evidence/:jobId is registered at routes/settlement.ts:267" },
      { tool: "pcc_dht_query", method: "POST", path: "/api/dht/query",
        reason: "registered as GET at routes/dht-ws.ts:84" },
    ];
    const normalizePath = (path: string) => path.split("?")[0].replace(/\{([^}]+)\}/g, ":$1");
    const pathShape = (path: string) => path.split("/").map((segment) => segment.startsWith(":") ? ":" : segment).join("/");
    const key = (tool: string, method: string, path: string) => JSON.stringify([tool, method, path]);

    function checkEndpoints(packTools: Array<Pick<Tool, "name" | "endpoint">>, knownGaps: typeof KNOWN_ROUTE_GAPS): string[] {
      const routes = registeredRoutes.get(app);
      expect(routes, "the booted gateway's onRoute capture").toBeDefined();
      expect(routes!.length, "the booted gateway registered routes").toBeGreaterThan(0);
      const gaps = new Map(knownGaps.map((gap) => [key(gap.tool, gap.method, gap.path), gap]));
      const seenGaps = new Set<string>();
      const failures: string[] = [];

      for (const t of packTools) {
        const method = t.endpoint.method.toUpperCase();
        const path = normalizePath(t.endpoint.path);
        const methods = [...new Set(routes!.filter((route) => pathShape(route.path) === pathShape(path))
          .map((route) => route.method))].sort();
        const resolves = methods.includes(method);
        const line = `${t.name} ${method} ${path} -> registered: ${methods.join(",") || "none"}`;
        if (t.endpoint.path.startsWith("/api/oracle/")) {
          if (resolves) failures.push(`${line} (oracle must remain unavailable)`);
          continue;
        }
        const gapKey = key(t.name, method, path);
        if (gaps.has(gapKey)) {
          seenGaps.add(gapKey);
          if (resolves) failures.push(`${line} (known gap now resolves)`);
        } else if (!resolves) {
          failures.push(line);
        }
      }
      for (const [gapKey, gap] of gaps) {
        if (!seenGaps.has(gapKey)) failures.push(`${gap.tool} ${gap.method} ${gap.path} -> gap entry has no matching tool endpoint`);
      }
      return failures;
    }

    it("reconciles every endpoint and rejects resolved or stale gap entries", () => {
      const failures = checkEndpoints(tools, KNOWN_ROUTE_GAPS);
      expect(failures, failures.join("\n")).toEqual([]);
    });

    it("F-1: excludes websocket routes while the gateway still registers them", () => {
      expect(app.hasRoute({ method: "GET", url: "/ws/dht" })).toBe(true);
      expect(checkEndpoints([{ name: "ws_route_probe", endpoint: { method: "GET", path: "/ws/dht" } }], []))
        .toEqual(["ws_route_probe GET /ws/dht -> registered: none"]);
    });
  });

  it("F5: the route claims hold in the running gateway, not just in its source text", async () => {
    const auth = { authorization: `Bearer ${posterKey}` };
    // N76: onboarding starts at POST /api/onboard/start.
    expect(app.hasRoute({ method: "POST", url: "/api/onboard/start" })).toBe(true);
    // The oracle tools say the gateway answers 404: it does, for each of their endpoints.
    const oracle = tools.filter((t) => t.endpoint.path.startsWith("/api/oracle/"));
    expect(oracle.length).toBeGreaterThan(0);
    const routeTable = app.printRoutes({ commonPrefix: false });
    expect(routeTable).toContain("/api/onboard/start"); // the table lists full paths, so the next check is not vacuous
    expect(routeTable).not.toContain("/api/oracle");
    for (const t of oracle) {
      // A body with every required field, so a handler that served valid requests could not hide behind a 400.
      const props = (t.input_schema.properties ?? {}) as Record<string, { type?: string }>;
      const body = Object.fromEntries(((t.input_schema.required ?? []) as string[]).map((f) =>
        [f, props[f]?.type === "object" ? {} : props[f]?.type === "number" || props[f]?.type === "integer" ? 1 : "x"]));
      const res = await app.inject({ method: t.endpoint.method as "GET" | "POST", url: t.endpoint.path, headers: auth,
        ...(t.endpoint.method === "GET" ? {} : { payload: body }) });
      expect(res.statusCode, t.name).toBe(404);
      expect(res.json().message, t.name).toBe(`Route ${t.endpoint.method}:${t.endpoint.path} not found`);
    }
    // N75: announcing capabilities stores none: no row in the table, even after async work had time to run.
    const { getRepos, getStore } = await import("../db.js");
    const { schema } = await import("@pcc/store");
    const rows = () => (getStore().db as any).select().from(schema.capabilities).all().length as number;
    const kernelId = "kernel_announce_probe";
    const before = rows();
    const announced = await app.inject({ method: "POST", url: `/api/kernels/${kernelId}/capabilities`, headers: auth,
      payload: { capabilities: [{ type: "lab.absorbance", name: "probe" }] } });
    expect(announced.statusCode, announced.body).toBeLessThan(500);
    await new Promise((r) => setTimeout(r, 250));
    expect(rows()).toBe(before);
    const listed = await app.inject({ method: "GET", url: `/api/capabilities/by-kernel/${kernelId}`, headers: auth });
    expect(JSON.stringify(listed.json())).not.toContain("lab.absorbance");
    // create_capability's route stores a capability that can be read back, on a kernel its caller registered.
    const registered = await app.inject({ method: "POST", url: "/api/kernels", headers: auth,
      payload: { id: "kernel_create_probe", name: "probe kernel", location: { lat: 1, lng: 1 }, physicalAddress: "TEST_address" } });
    expect(registered.statusCode, registered.body).toBe(201);
    const created = await app.inject({ method: "POST", url: tool("create_capability").endpoint.path, headers: auth,
      payload: { kernelId: "kernel_create_probe", type: "lab.absorbance", name: "probe capability" } });
    expect(created.statusCode, created.body).toBeLessThan(300);
    expect(getRepos().capabilities.findByKernel("kernel_create_probe").length).toBeGreaterThan(0);
  });
});

describe("idempotencyKey is a random token made once per order, never the user's email, name, phone or address", () => {
  const R = "a random token you create once per order (a UUID, for example) and reuse on every retry of that post. Never the user's email, name, phone or address.";
  const flat = (t: string) => t.replace(/\s+/g, " ");
  const full = pkg as unknown as {
    system_prompt: string;
    dtos: { RequirementsByCategory: { common_optional_fields: { idempotencyKey: string } } };
  };
  const keyWindows = (text: string) => text.split(/\\n|\n/)
    .filter((line) => line.includes("idempotencyKey"))
    .map((line) => line.slice(line.indexOf("idempotencyKey")));

  it("I1: the pack's prompt and requirements text and each skill copy carry the rule sentence", () => {
    for (const [subject, text] of [
      ["system_prompt", full.system_prompt],
      ["dtos.RequirementsByCategory.common_optional_fields.idempotencyKey", full.dtos.RequirementsByCategory.common_optional_fields.idempotencyKey],
    ]) {
      expect(flat(text), `${PACK[0][0]}: ${subject}`).toContain(flat(R));
    }
    for (const [file, text] of PACK.filter(([file]) => SKILLS.includes(file))) {
      expect(flat(text), `${file}: skill text`).toContain(flat(R));
    }
  });

  it("I2: no idempotencyKey text holds an email, name, phone, address or street placeholder, or an @", () => {
    for (const [file, text] of PACK) {
      for (const window of keyWindows(text)) {
        expect(window, file).not.toMatch(/\{[^{}\s]*(?:mail|name|phone|address|addr|street|customer|user|zip|postcode|postal|tel|mobile|city)[^{}\s]*\}/i);
        expect(window, file).not.toContain("@");
      }
    }
  });

  it("I3: no idempotencyKey text holds the pizza walkthrough's street words", () => {
    for (const [file, text] of PACK) {
      for (const window of keyWindows(text)) {
        expect(window, file).not.toContain("728");
        expect(window, file).not.toMatch(/geary/i);
      }
    }
  });

  it("I4: every example idempotencyKey value is a per-order {uuid} token", () => {
    for (const [file, text] of PACK) {
      const values = Array.from(text.matchAll(/idempotencyKey(?:\\?["'`])?\s*[:=]\s*\\?(["'`])([^"'`\s\\]+)\\?\1/g), (match) => match[2]);
      expect(values.length, file).toBeGreaterThan(0);
      for (const value of values) expect(value, file).toContain("{uuid}");
    }
  });
});
