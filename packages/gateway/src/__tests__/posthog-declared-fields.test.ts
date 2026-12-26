/**
 * PostHog receives only the properties declared for each event, and only values that fit their
 * kinds (services/posthog-service.ts EVENT_KINDS). Every other property is dropped, an undeclared event is not sent, and the distinct
 * id is sent only for events whose id is a trace id, a kernel id or a keyed hash.
 *
 * The last test finds every analytics call in the gateway's source, and sends the property names
 * each call passes through the real trackServerEvent into a stand-in client.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const STAND_IN_sdk = vi.hoisted(() => ({ capture: vi.fn(), identify: vi.fn(), constructed: vi.fn() }));
vi.mock("posthog-node", () => ({
  PostHog: class STAND_IN_PostHog {
    capture = STAND_IN_sdk.capture;
    identify = STAND_IN_sdk.identify;
    constructor() { STAND_IN_sdk.constructed(); }
  },
}));

import { EVENT_FIELDS, EVENT_KINDS, type FieldKind, IDENTIFY_FIELDS, PSEUDONYMOUS_ID_EVENTS, declaredProperties, identifyAgent, initPostHog, trackServerEvent } from "../services/posthog-service.js";
import { ONBOARDING_STAGES, OPERATOR_STAGES } from "../services/funnel-tracker.js";

const TEST_EMAIL = "TEST_person@example.test";
const TEST_WALLET = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // local chain 31337 test account 1
/** Ids in the forms this server makes (a trace id, a kernel id); the form has no capitals, so no TEST_ prefix. */
const TEST_TRACE = "tr_0123456789abcdef";
const TEST_KERNEL = "kernel_0123456789abcdef";
const SRC = fileURLToPath(new URL("..", import.meta.url));

/** Property names some calls pass that are declared for no event: names, contact details, wallets, DIDs, free-text paths. */
const UNDECLARED_PERSONAL = new Set([
  "email", "operatorAddress", "name", "operatorDid", "endpoint",
  "ip", "clientIp", "remoteAddress", "userAgent", "walletAddress", "wallet", "address", "url", "query",
]);

beforeAll(async () => {
  vi.stubEnv("POSTHOG_API_KEY", "TEST_posthog_key");
  initPostHog();
  await vi.waitFor(() => expect(STAND_IN_sdk.constructed).toHaveBeenCalledOnce());
});
afterAll(() => { vi.unstubAllEnvs(); });
beforeEach(() => {
  STAND_IN_sdk.capture.mockClear();
  STAND_IN_sdk.identify.mockClear();
});

const lastCapture = () => STAND_IN_sdk.capture.mock.calls.at(-1)?.[0] as
  { distinctId: string; event: string; properties: Record<string, unknown> } | undefined;

describe("PostHog declared fields", () => {
  it("sends the declared properties of an event and drops every other one", () => {
    trackServerEvent("api_key_provisioned", {
      email: TEST_EMAIL, capability: "TEST_capability", ed25519_keypair_source: "none", extra: "TEST_extra",
    });
    expect(lastCapture()?.properties).toEqual({
      capability: true, ed25519_keypair_source: "none", source: "gateway", environment: process.env.NODE_ENV,
    });
    expect(JSON.stringify(STAND_IN_sdk.capture.mock.calls)).not.toContain(TEST_EMAIL);
  });

  it("does not send an event whose name is not declared", () => {
    trackServerEvent("TEST_undeclared_event", { kernelId: "TEST_kernel" });
    expect(STAND_IN_sdk.capture).not.toHaveBeenCalled();
    expect(declaredProperties("toString", {})).toBeNull();
    expect(declaredProperties("__proto__", {})).toBeNull();
  });

  it("sends the gateway's own id instead of an actor id that can be an email or a wallet", () => {
    trackServerEvent("kernel_registered", { kernelId: TEST_KERNEL, operatorAddress: TEST_WALLET, name: "TEST_name" }, TEST_EMAIL);
    expect(lastCapture()).toMatchObject({ distinctId: "pcc-gateway", event: "kernel_registered", properties: { kernelId: TEST_KERNEL } });
    const sent = JSON.stringify(STAND_IN_sdk.capture.mock.calls);
    for (const value of [TEST_EMAIL, TEST_WALLET, "TEST_name"]) expect(sent).not.toContain(value);
  });

  it("keeps the trace id and kernel id of the funnel events, which join the funnel charts", () => {
    trackServerEvent("onboarding_provision", { trace_id: TEST_TRACE, route: "/api/provision", status: 201, email: TEST_EMAIL }, TEST_TRACE);
    expect(lastCapture()).toMatchObject({ distinctId: TEST_TRACE, properties: { trace_id: TEST_TRACE, route: "/api/provision", status: 201 } });
    expect(lastCapture()?.properties).not.toHaveProperty("email");
    trackServerEvent("operator_kernel_created", { kernel_id: TEST_KERNEL }, TEST_KERNEL);
    expect(lastCapture()?.distinctId).toBe(TEST_KERNEL);
  });

  it("sends neither an email, a wallet address nor an IP address that a caller wrote into a declared field", () => {
    trackServerEvent("feedback_filed", {
      feedback_id: "fb-test1-abc123", agent_kind: TEST_WALLET, trace_id: `trace for ${TEST_EMAIL}`, error_code: "from 203.0.113.7", severity: "low",
    });
    expect(lastCapture()?.properties).toEqual({
      feedback_id: "fb-test1-abc123", agent_kind: true, error_code: true, severity: "low", source: "gateway", environment: process.env.NODE_ENV,
    });
    trackServerEvent("agent_report_filed", {
      report_id: "agr_0123456789abcdef", confused_about: `ask ${TEST_EMAIL}`, last_error_code: "at 2001:db8::7 now", agent_kind: "TEST_agent",
    });
    expect(lastCapture()?.properties).toEqual({
      report_id: "agr_0123456789abcdef", confused_about: "short", last_error_code: true, agent_kind: true, source: "gateway", environment: process.env.NODE_ENV,
    });
    identifyAgent(TEST_TRACE, { first_stage: "provision", first_route: `/api/${TEST_WALLET}` });
    expect(STAND_IN_sdk.identify.mock.calls.at(-1)![0].properties).not.toHaveProperty("first_route");
    const sent = JSON.stringify([STAND_IN_sdk.capture.mock.calls, STAND_IN_sdk.identify.mock.calls]);
    for (const value of [TEST_EMAIL, TEST_WALLET, "203.0.113.7", "2001:db8::7"]) expect(sent).not.toContain(value);
  });

  it("keeps a declared hash, a version or a kernel id that only looks partly like an address", () => {
    const txHash = `0x${"ab".repeat(32)}`;
    trackServerEvent("zk_proof_anchored", { type: "proof", txHash, merkleRoot: "ab".repeat(32) });
    expect(lastCapture()?.properties).toMatchObject({ txHash, merkleRoot: "ab".repeat(32) });
    trackServerEvent("device_registered", { kernelId: "kernel_fe80000000000a01", deviceId: "dev_fe80000000000001" });
    expect(lastCapture()?.properties).toMatchObject({ kernelId: "kernel_fe80000000000a01", deviceId: "dev_fe80000000000001" });
  });

  it("identifyAgent sets only the declared person properties", () => {
    identifyAgent(TEST_TRACE, { first_stage: "provision", first_route: "/api/provision", email: TEST_EMAIL });
    expect(STAND_IN_sdk.identify.mock.calls[0]![0]).toMatchObject({
      distinctId: TEST_TRACE, properties: { first_stage: "provision", first_route: "/api/provision" },
    });
    expect(JSON.stringify(STAND_IN_sdk.identify.mock.calls)).not.toContain(TEST_EMAIL);
    expect(IDENTIFY_FIELDS).toEqual(["first_stage", "first_route"]);
  });

  it("keeps a caller's id only for the funnel events and the security events, whose ids are trace ids, kernel ids or keyed hashes", () => {
    const security = ["honeypot_triggered", "attack_detected", "bot_detected", "rate_limit_exceeded", "request_fingerprint"];
    const funnel = [...ONBOARDING_STAGES.map((s) => `onboarding_${s}`), ...OPERATOR_STAGES.map((s) => `operator_${s}`)];
    expect([...PSEUDONYMOUS_ID_EVENTS].sort()).toEqual([...security, ...funnel].sort());
  });

  it("declares every funnel stage the funnel tracker emits", () => {
    for (const stage of ONBOARDING_STAGES) expect(EVENT_FIELDS, stage).toHaveProperty(`onboarding_${stage}`);
    for (const stage of OPERATOR_STAGES) expect(EVENT_FIELDS, stage).toHaveProperty(`operator_${stage}`);
  });

  it("declares no name, contact detail, wallet, DID or free-text path for any event", () => {
    for (const [event, fields] of Object.entries(EVENT_FIELDS)) {
      for (const field of fields) expect(UNDECLARED_PERSONAL.has(field), `${event}.${field}`).toBe(false);
    }
  });

  it("every analytics call in the gateway names a declared event, and only its declared properties are sent", () => {
    const calls = analyticsCalls();
    expect(calls.length).toBeGreaterThanOrEqual(30);
    const files = new Set(calls.map((c) => c.file));
    expect(files.size).toBeGreaterThanOrEqual(15);
    for (const call of calls) {
      const where = `${call.file}:${call.line} ${call.events.join("|")}`;
      expect(call.events.length, where).toBeGreaterThan(0);
      for (const event of call.events) {
        expect(EVENT_FIELDS, where).toHaveProperty(event);
        const declared = new Set(EVENT_FIELDS[event]);
        for (const key of call.keys) {
          expect(declared.has(key) || UNDECLARED_PERSONAL.has(key), `${where}: property ${key}`).toBe(true);
        }
        STAND_IN_sdk.capture.mockClear();
        const props = Object.fromEntries(call.keys.map((k) => [k, fittingValue(event, k)]));
        trackServerEvent(event, props, TEST_EMAIL);
        expect(STAND_IN_sdk.capture, where).toHaveBeenCalledOnce();
        const sent = lastCapture()!;
        const { source: _s, environment: _e, ...rest } = sent.properties;
        expect(Object.keys(rest).sort(), where).toEqual(call.keys.filter((k) => declared.has(k)).sort());
        // An email is not an id this server makes, so not even a pseudonymous event keeps it.
        expect(sent.distinctId, where).toBe("pcc-gateway");
        expect(JSON.stringify(sent), where).not.toContain(TEST_EMAIL);
        for (const key of call.keys) if (UNDECLARED_PERSONAL.has(key)) expect(rest, where).not.toHaveProperty(key);
      }
    }
  });
});

/** A value that fits the field's declared kind (a text for an undeclared field). */
function fittingValue(event: string, field: string): unknown {
  const kind = (EVENT_KINDS as Record<string, Record<string, FieldKind>>)[event]?.[field];
  switch (kind?.kind) {
    case "id": return field === "feedback_id" ? "fb-test1-abc123" : "rec_0123456789abcdef";
    case "hash": return "ab".repeat(32);
    case "int": return kind.min;
    case "bool": return true;
    case "word": return kind.words[0];
    case "route": return "/api/test";
    case "given": case "length": return "TEST_text";
    default: return `TEST_${field}`;
  }
}

interface AnalyticsCall { file: string; line: number; events: string[]; keys: string[] }

/** The analytics calls in the gateway's source: trackServerEvent, and the security monitor's emitSecurityEvent. */
function analyticsCalls(): AnalyticsCall[] {
  const out: AnalyticsCall[] = [];
  for (const path of sourceFiles(SRC)) {
    const text = readFileSync(path, "utf8");
    if (!/trackServerEvent\(|emitSecurityEvent\(/.test(text)) continue;
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && ["trackServerEvent", "emitSecurityEvent"].includes(node.expression.text)) {
        const [name, props] = node.arguments;
        // A forwarding call (`trackServerEvent(name, …)` inside a helper) names no event of its own.
        if (name && !ts.isIdentifier(name)) {
          out.push({
            file: relative(SRC, path),
            line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            events: eventNames(name),
            keys: props && ts.isObjectLiteralExpression(props) ? literalKeys(props) : [],
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

function eventNames(node: ts.Expression): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node) && node.templateSpans.length === 1 && node.templateSpans[0]!.literal.text === "") {
    if (node.head.text === "onboarding_") return ONBOARDING_STAGES.map((s) => `onboarding_${s}`);
    if (node.head.text === "operator_") return OPERATOR_STAGES.map((s) => `operator_${s}`);
  }
  return [];
}

function literalKeys(obj: ts.ObjectLiteralExpression): string[] {
  const keys: string[] = [];
  for (const p of obj.properties) {
    if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      keys.push(p.name.text);
    }
  }
  return keys;
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) files.push(path);
  }
  return files;
}
