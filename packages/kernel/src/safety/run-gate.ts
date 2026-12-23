import { createHash } from "node:crypto";
import type { MachineAdapter, MachineCommand, MachineCommandResult } from "../adapters/types.js";
import { SafetyGateway } from "./gateway.js";
import type { PhysicalCommand } from "./governor.js";

export const RUN_GRANT_TTL_MS = 3_600_000;
export const RUN_REFUSAL_REASONS = Object.freeze([
  "no_gate", "not_certified", "no_grant", "grant_not_minted", "grant_mismatch",
  "grant_expired", "grant_used", "bad_hash", "stopped", "stop_unavailable",
  "circuit_open", "governor", "bytes_changed", "kernel_signer_required",
  "hash_fields", "data_fields", "accepts_malformed", "accepts_no_input", "accepts_no_start",
  "input_missing", "input_type", "input_text", "input_unreadable", "input_mismatch",
  "ladder_malformed", "ladder_no_tier", "ladder_missing",
  "tier_unsupported",
] as const);
export type RunRefusalReason = typeof RUN_REFUSAL_REASONS[number];
export type StopState = "clear" | "stopped" | "unavailable";
export type StopReader = () => StopState;
export interface LocalStop {
  readonly read: StopReader;
  readonly engage: () => void;
  readonly clear: () => void;
}
export function createLocalStop(): LocalStop {
  let state: StopState = "clear";
  return Object.freeze({ read: () => state, engage: () => { state = "stopped"; }, clear: () => { state = "clear"; } });
}

declare const grantBrand: unique symbol;
declare const planBrand: unique symbol;
export type RunGrant = { readonly [grantBrand]: true };
export type RunPlan = { readonly [planBrand]: true };
export type CertifiedCommands = Readonly<Record<string, readonly MachineCommand["type"][]>>;
const tables = new WeakSet<object>();
// Key: declared type (two adapters set it from config). Rows certify the same commands, so the key only refuses unlisted types; a differing row needs another key.
export const CERTIFIED_COMMANDS: CertifiedCommands = Object.freeze(Object.fromEntries(
  ["fdm", "liquid-handler", "ipp-2d", "cnc-3axis", "cnc-5axis", "lathe", "laser-cut"].map(
    (type) => [type, Object.freeze(["prepare", "load_gcode", "start"] as const)],
  ),
));
tables.add(CERTIFIED_COMMANDS);
export function narrowCertified(table: CertifiedCommands, type: string, without: readonly MachineCommand["type"][]): CertifiedCommands {
  if (!tables.has(table)) throw new TypeError("certified table must be minted by this module");
  const result = Object.freeze(Object.fromEntries(Object.entries(table).map(
    ([key, row]) => [key, key === type ? Object.freeze(row.filter((command) => !without.includes(command))) : row],
  )));
  tables.add(result);
  return result;
}
export interface AcceptRunInput {
  jobId: string;
  machineId: string;
  inputHash: string;
  requester: string;
  ttlMs: number;
}
interface GrantState extends Omit<AcceptRunInput, "ttlMs"> {
  expiresAt: number;
  state: "minted" | "started" | "closed";
}
const grants = new WeakMap<RunGrant, GrantState>();
const hashForm = /^sha256:[0-9a-f]{64}$/;
export function acceptRun(input: AcceptRunInput): RunGrant {
  const { jobId, machineId, inputHash, requester, ttlMs } = input;
  if (![jobId, machineId, requester].every((value) => typeof value === "string" && value.length > 0)
      || typeof inputHash !== "string" || !hashForm.test(inputHash)
      || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > RUN_GRANT_TTL_MS) {
    throw new TypeError("invalid run grant input");
  }
  const grant = Object.freeze({}) as RunGrant;
  grants.set(grant, { jobId, machineId, inputHash, requester, expiresAt: Date.now() + ttlMs, state: "minted" });
  return grant;
}
export interface RunGateConfig {
  safety: SafetyGateway;
  stop: StopReader;
  certified: CertifiedCommands;
}
export type GateSendResult = { ok: true; result: MachineCommandResult } | { ok: false; reason: RunRefusalReason };
interface PlanState {
  gate: RunGate;
  machine: MachineAdapter;
  grant: RunGrant;
  jobId: string;
  inputHash: string;
  types: ReadonlySet<MachineCommand["type"]>;
}
const plans = new WeakMap<RunPlan, PlanState>();
const instances = new WeakSet<object>();
const constructorToken = Symbol("run gate");
const neverGated = new Set<MachineCommand["type"]>(["stop", "pause", "status"]);
function checkGrant(grant: RunGrant | undefined, jobId: string, machineId: string, inputHash: string, resume = false): RunRefusalReason | undefined {
  if (grant === undefined || grant === null) return "no_grant";
  const state = grants.get(grant);
  if (!state) return "grant_not_minted";
  if (state.jobId !== jobId || state.machineId !== machineId || state.inputHash !== inputHash) return "grant_mismatch";
  if (Date.now() >= state.expiresAt) return "grant_expired";
  if (state.state !== (resume ? "started" : "minted")) return "grant_used";
}
function copyCommand(command: MachineCommand): MachineCommand {
  const copy = { ...command };
  const payload = copy.payload;
  if (payload !== undefined) copy.payload = { ...payload };
  if (copy.payload?.inputData !== undefined) {
    const data = copy.payload.inputData;
    copy.payload.inputData = typeof data === "string" ? new Uint8Array(Buffer.from(data, "utf8")) : new Uint8Array(data as Uint8Array);
  }
  return copy;
}
export class RunGate {
  readonly #safety: SafetyGateway;
  readonly #stop: StopReader;
  readonly #certified: CertifiedCommands;
  constructor(token: symbol, config: RunGateConfig) {
    if (token !== constructorToken) throw new TypeError("use createRunGate");
    this.#safety = config.safety;
    this.#stop = config.stop;
    this.#certified = config.certified;
    instances.add(this);
  }
  #readStop(): RunRefusalReason | undefined {
    let state: unknown;
    try { state = this.#stop(); } catch { state = "unavailable"; }
    if (state === "clear") return;
    return state === "stopped" ? "stopped" : "stop_unavailable";
  }
  plan(machine: MachineAdapter, input: { jobId: string; inputHash: string; types: readonly MachineCommand["type"][] }, grant?: RunGrant): { ok: true; run: RunPlan } | { ok: false; reason: RunRefusalReason } {
    if (typeof input.inputHash !== "string" || !hashForm.test(input.inputHash)) return { ok: false, reason: "bad_hash" };
    const row = Object.hasOwn(this.#certified, machine.type) ? this.#certified[machine.type] : undefined;
    if (!row || !input.types.every((type) => row.includes(type))
        || (machine.accepts !== undefined && (!Array.isArray(machine.accepts) || !machine.accepts.every((type) => row.includes(type) || neverGated.has(type))))) {
      return { ok: false, reason: "not_certified" };
    }
    const reason = checkGrant(grant, input.jobId, machine.id, input.inputHash) ?? this.#readStop();
    if (reason) return { ok: false, reason };
    const run = Object.freeze({}) as RunPlan;
    plans.set(run, { gate: this, machine, grant: grant!, jobId: input.jobId, inputHash: input.inputHash, types: Object.freeze(new Set(input.types)) });
    return { ok: true, run };
  }
  async send(machine: MachineAdapter, cmd: MachineCommand, run?: RunPlan): Promise<GateSendResult> {
    let state: GrantState | undefined;
    const privateCommand = copyCommand(cmd);
    const type = privateCommand.type;
    if (!neverGated.has(type)) {
      const plan = run && plans.get(run);
      if (!plan || plan.gate !== this || plan.machine !== machine) return { ok: false, reason: "no_grant" };
      if (!plan.types.has(type)) return { ok: false, reason: "not_certified" };
      const reason = checkGrant(plan.grant, plan.jobId, machine.id, plan.inputHash, type === "resume");
      if (reason) return { ok: false, reason };
      state = grants.get(plan.grant)!;
      const mapped: PhysicalCommand = {
        commandId: `${plan.jobId}:${type}`,
        deviceId: machine.id,
        // "safe": the governor's class check always passes; the grant is the authorization.
        class: "safe",
        type,
        params: { jobId: plan.jobId, type, inputHash: plan.inputHash },
        agentDid: state.requester,
      };
      const admission = await this.#safety.validateOnly(mapped);
      if (!admission.allowed) return { ok: false, reason: admission.reason === "circuit_open" ? "circuit_open" : "governor" };
      const stopped = this.#readStop();
      if (stopped) return { ok: false, reason: stopped };
      if (this.#safety.isCircuitOpen(machine.id)) return { ok: false, reason: "circuit_open" };
      const bytes = privateCommand.payload?.inputData;
      if (bytes !== undefined && `sha256:${createHash("sha256").update(bytes as Uint8Array).digest("hex")}` !== state.inputHash) return { ok: false, reason: "bytes_changed" };
      const lastReason = checkGrant(plan.grant, plan.jobId, machine.id, plan.inputHash, type === "resume");
      if (lastReason) return { ok: false, reason: lastReason };
      if (type === "start") state.state = "started";
    }
    try {
      const result = await machine.execute(privateCommand);
      if (type === "start" && result.success === false) {
        this.#safety.recordDeviceFailure(machine.id);
        state!.state = "closed";
      }
      return { ok: true, result };
    } catch (error) {
      if (type === "start") {
        this.#safety.recordDeviceFailure(machine.id);
        state!.state = "closed";
      }
      throw error;
    }
  }
  complete(run: RunPlan, ok: boolean): void {
    const plan = plans.get(run);
    if (!plan || plan.gate !== this) return;
    const state = grants.get(plan.grant)!;
    if (state.state !== "started") return;
    if (ok) this.#safety.recordDeviceSuccess(plan.machine.id);
    else this.#safety.recordDeviceFailure(plan.machine.id);
    state.state = "closed";
  }
}
export function createRunGate(config: RunGateConfig): RunGate {
  if (!(config?.safety instanceof SafetyGateway) || typeof config.stop !== "function" || !tables.has(config.certified)) throw new TypeError("invalid run gate config");
  return new RunGate(constructorToken, config);
}
export function isRunGate(value: unknown): value is RunGate {
  return typeof value === "object" && value !== null && instances.has(value);
}
