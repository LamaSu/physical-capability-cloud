/**
 * Job Runner — orchestrates a single job step on the kernel.
 *
 * Coordinates machine adapter, sensor adapters, camera adapter,
 * and evidence emitter to execute a capability and produce a
 * signed evidence bundle.
 */

import { isRunGate, type RunGate, type RunGrant, type RunRefusalReason } from "./safety/run-gate.js";
import { createHash } from "node:crypto";
import { computeTierLadderDigest, TierLadderError, type AssuranceTier, type EvidenceEvent, type SHA256, type TierLadderV1 } from "@pcc/spec";
import type { MachineAdapter, SensorAdapter, CameraAdapter } from "./adapters/types.js";
import { EvidenceEmitter, KERNEL_SIGNER_REQUIRED_MESSAGE, refusesTestSigner } from "./evidence-emitter.js";
import { openEvidenceSession } from "./evidence-session.js";
import { isStepLeased, leaseStep } from "./step-lease.js";
import * as Sentry from "@sentry/node";

/** Callback fired at key pipeline phase transitions for external telemetry. */
export type OnPhaseCallback = (
  jobId: string,
  phase: "job_accepted" | "job_started" | "evidence_capture",
  status: "completed" | "failed",
  metadata?: Record<string, unknown>,
) => void;

export interface JobConfig {
  grant?: RunGrant;
  jobId: string;
  stepId: string;
  /** Exact input bytes' SHA-256: sha256: followed by 64 lowercase hex digits. Give exactly one hash. */
  inputHash?: SHA256;
  /** Legacy alias of inputHash. Give exactly one of inputHash and gcodeHash. */
  gcodeHash?: SHA256;
  assuranceTier: AssuranceTier;
  /** Exact input bytes; required for prepare. A string means its UTF-8 bytes. Give at most one data field. */
  inputData?: string | Uint8Array;
  /** Legacy alias of inputData. Give at most one of inputData and gcodeData. */
  gcodeData?: string | Uint8Array;
  /** From compileTierLadder(csd). Required for prepare; replaces FDM defaults on legacy jobs. */
  tierLadder?: TierLadderV1;
  /**
   * Optional callback for phase telemetry events.
   * The kernel package cannot import gateway telemetry directly, so callers
   * (e.g. kernel-service.ts) inject this to bridge phase events to the
   * gateway's pipelineTelemetry service.
   */
  onPhase?: OnPhaseCallback;
}

export interface JobResult {
  refused?: { reason: RunRefusalReason };
  success: boolean;
  bundleId?: string;
  bundleHash?: string;
  error?: string;
  /**
   * Set when the run was refused before it started: nothing ran, no step was registered
   * and nothing was recorded. The device is not at fault, so a caller should queue or
   * retry the job, never count a device failure.
   *   - "adapter": the device of adapter `adapterId` is recording job `jobId`'s evidence;
   *   - "quiescing": that adapter has not yet confirmed, through its quiesceEvidence(),
   *     that job `jobId`'s work is done, so what it emits now could still be that job's;
   *   - "step": this run's (jobId, stepId) is already running on this evidence emitter.
   */
  busy?: { jobId: string; adapterId?: string; stepId?: string; reason: "adapter" | "step" | "quiescing" };
  durationMs: number;
}

export interface JobRunnerOptions {
  gate: RunGate;
  /**
   * How long a run waits, once it stops accepting evidence, for the events it accepted
   * to be recorded. Past that it fails: an addEvent may never settle. Default 30 s.
   */
  evidenceSettleTimeoutMs?: number;
  /**
   * How long a run waits for its adapters' quiesceEvidence() before it fails, on every
   * exit. Default 15 s. A device whose hook is still pending then stays unavailable to the
   * next job until it resolves.
   */
  evidenceQuiesceTimeoutMs?: number;
}

export class JobRunner {
  private machine: MachineAdapter;
  private sensors: SensorAdapter[];
  private camera: CameraAdapter | null;
  private evidenceEmitter: EvidenceEmitter;
  private evidenceSettleTimeoutMs: number;
  private evidenceQuiesceTimeoutMs: number;

  constructor(
    machine: MachineAdapter,
    sensors: SensorAdapter[],
    camera: CameraAdapter | null,
    evidenceEmitter: EvidenceEmitter,
    private options: JobRunnerOptions,
  ) {
    this.machine = machine;
    this.sensors = sensors;
    this.camera = camera;
    this.evidenceEmitter = evidenceEmitter;
    this.evidenceSettleTimeoutMs = this.options?.evidenceSettleTimeoutMs ?? 30_000;
    this.evidenceQuiesceTimeoutMs = this.options?.evidenceQuiesceTimeoutMs ?? 15_000;
  }

  async run(config: JobConfig): Promise<JobResult> {
    const startTime = Date.now();
    const { jobId, stepId, inputHash, gcodeHash: legacyGcodeHash, inputData, gcodeData, tierLadder, assuranceTier, onPhase } = config;
    const refuse = (error: string, reason?: RunRefusalReason): JobResult => ({ success: false, error, ...(reason ? { refused: { reason } } : {}), durationMs: Date.now() - startTime });
    if (!isRunGate(this.options?.gate)) return refuse("refused: no_gate", "no_gate");
    const gate = this.options.gate;
    // Refuse the test-only signer before any session, step, device command or phase callback.
    if (refusesTestSigner(this.evidenceEmitter)) return refuse(KERNEL_SIGNER_REQUIRED_MESSAGE, "kernel_signer_required");
    if (assuranceTier !== 0 && assuranceTier !== 1 && assuranceTier !== 2 && assuranceTier !== 3) return refuse("the run's assurance tier must be 0, 1, 2 or 3", "tier_unsupported");

    // Synchronous preflight: no session, step registration, command or phase callback.
    if ((inputHash !== undefined) === (legacyGcodeHash !== undefined)) {
      return refuse("give exactly one of inputHash and gcodeHash", "hash_fields");
    }
    const gcodeHash = inputHash !== undefined ? inputHash : legacyGcodeHash!;
    if (inputData !== undefined && gcodeData !== undefined) {
      return refuse("give at most one of inputData and gcodeData", "data_fields");
    }
    const data = inputData !== undefined ? inputData : gcodeData;
    const accepts = this.machine.accepts;
    let prepare = false;
    if (accepts !== undefined) {
      if (!Array.isArray(accepts) || !accepts.every((type) => typeof type === "string")) {
        return refuse("accepts must be a list of command types", "accepts_malformed");
      }
      if (accepts.includes("prepare")) prepare = true;
      else if (!accepts.includes("load_gcode")) return refuse("accepts neither prepare nor load_gcode", "accepts_no_input");
      if (!accepts.includes("start")) return refuse("adapter does not accept start", "accepts_no_start");
    }
    if (prepare && (typeof gcodeHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(gcodeHash))) {
      return refuse("inputHash must be sha256: followed by 64 lowercase hex digits", "bad_hash");
    }
    if (prepare && data === undefined) return refuse("the prepare path needs input data", "input_missing");
    let inputBytes: Uint8Array | undefined;
    if (data !== undefined) {
      if (typeof data !== "string" && !(data instanceof Uint8Array)) {
        return refuse("input data must be a string or bytes", "input_type");
      }
      if (typeof data === "string" && Buffer.from(data, "utf8").toString("utf8") !== data) {
        return refuse("input data is not well-formed text", "input_text");
      }
      // Keep the hashed bytes private, including when the caller uses SharedArrayBuffer.
      try {
        inputBytes = typeof data === "string" ? new Uint8Array(Buffer.from(data, "utf8")) : new Uint8Array(data);
      } catch {
        return refuse("input data must be a string or bytes", "input_unreadable");
      }
      const computed = `sha256:${createHash("sha256").update(inputBytes).digest("hex")}`;
      if (computed !== gcodeHash) return refuse("input data does not match its hash", "input_mismatch");
    }
    let requirements: TierLadderV1["tiers"] | undefined;
    if (tierLadder !== undefined) {
      try {
        computeTierLadderDigest(tierLadder);
        requirements = structuredClone(tierLadder.tiers);
      } catch (err) {
        const code = err instanceof TierLadderError ? err.code : "malformed-ladder";
        return refuse(`tier ladder is malformed: ${code}`, "ladder_malformed");
      }
      if (!requirements.some((entry) => entry.tier === assuranceTier)) {
        return refuse(`tier ladder has no tier ${assuranceTier}`, "ladder_no_tier");
      }
    } else if (prepare) {
      return refuse("the prepare path needs a tier ladder", "ladder_missing");
    }

    const planned = gate.plan(this.machine, { jobId, inputHash: gcodeHash, types: [prepare ? "prepare" : "load_gcode", "start"] }, config.grant);
    if (!planned.ok) return refuse(`refused: ${planned.reason}`, planned.reason);
    const run = planned.run;

    // addEvent hashes asynchronously before it stores an event, so each one is
    // recorded on one chain, in the order it was emitted, and the tier check and the
    // bundle wait for the chain. An unawaited addEvent could land after both: an
    // inspection emitted at step 7 was missing from the step-8 check (found in
    // LO-SE-1 round 2).
    let recorded: Promise<void> = Promise.resolve();
    // Set when the run fails, so an event still queued is never written.
    let sealed = false;
    // The first event the run accepted but could not record (its hash or its write failed).
    // Its chain then lacks that event, so the run fails: success would sign an incomplete
    // record (found with astra pack 192, where printer-job.ts swallowed the same failure).
    const unrecorded: { first: { type: string; error: string } | null } = { first: null };
    const adapterMethodLoaded: { first: Omit<EvidenceEvent, "id" | "hash"> | null } = { first: null };
    let deviceJobId: string | undefined;
    const carriesInputHash = (payload: Record<string, unknown>): boolean =>
      payload !== null && typeof payload === "object" && "inputHash" in payload;
    const forbiddenAdapterMethod = (event: Omit<EvidenceEvent, "id" | "hash">): boolean =>
      event.type === "method_loaded" && (prepare || carriesInputHash(event.payload));
    const record = (
      event: Omit<EvidenceEvent, "id" | "hash">,
      adapterOrigin = false,
      kernelWritten = false,
    ): void => {
      recorded = recorded.then(async () => {
        if (sealed) return;
        // A listener may mutate an adapter event while it waits in this queue.
        if (adapterOrigin && carriesInputHash(event.payload) && forbiddenAdapterMethod(event)) {
          adapterMethodLoaded.first ??= event;
          return;
        }
        try {
          if (kernelWritten) {
            await this.evidenceEmitter.addKernelWrittenEvent(jobId, stepId, event);
          } else {
            await this.evidenceEmitter.addEvent(jobId, stepId, event);
          }
        } catch (err) {
          unrecorded.first ??= { type: event.type, error: err instanceof Error ? err.message : String(err) };
          console.error(err);
        }
      });
    };

    // Every refusal below comes before any adapter command, and before registerStep,
    // which would overwrite the step of a job already running under the same ids. The
    // checks, the session's claim and the step key's lease are one synchronous block.

    // Fail closed: without its quiesceEvidence() an adapter cannot say when a job's
    // evidence is complete, and nothing else binds an event to the job (round 3b).
    const adapters = [this.machine, ...this.sensors, ...(this.camera ? [this.camera] : [])];
    for (const adapter of adapters) {
      if (typeof (adapter as { quiesceEvidence?: unknown }).quiesceEvidence !== "function") {
        return {
          success: false,
          error: `adapter ${adapter.id} has no quiesceEvidence(), so its evidence cannot be bound to a job`,
          durationMs: Date.now() - startTime,
        };
      }
    }

    // registerStep overwrites a step under an active key, so a run of a (jobId, stepId)
    // already running on this emitter is refused (the step lease, step-lease.ts).
    if (isStepLeased(this.evidenceEmitter, jobId, stepId)) {
      return {
        success: false,
        error: `step ${stepId} of job ${jobId} is already running`,
        busy: { reason: "step", jobId, stepId },
        durationMs: Date.now() - startTime,
      };
    }

    // This run's evidence window: events reach the chain only while it is open.
    // A listener per run could not be removed, so it went on recording later and
    // overlapping jobs' events into this run's step (astra pack 168).
    const opened = openEvidenceSession(
      adapters,
      { jobId, stepId },
      (event) => {
        if (forbiddenAdapterMethod(event)) {
          adapterMethodLoaded.first ??= event;
          return;
        }
        record(event, true);
      },
    );
    if (!opened.ok) {
      const { reason, adapterId, jobId: holder } = opened.busy;
      return {
        success: false,
        error: reason === "adapter" ? `adapter ${adapterId} is in use by job ${holder}` : `adapter ${adapterId} is still quiescing after job ${holder}`,
        busy: { reason, adapterId, jobId: holder },
        durationMs: Date.now() - startTime,
      };
    }
    const session = opened.session;
    const releaseStep = leaseStep(this.evidenceEmitter, jobId, stepId);
    this.evidenceEmitter.registerStep(jobId, stepId, assuranceTier);

    // Wait for the chain, but not forever: an addEvent may never settle.
    // Resolves false when the timeout comes first.
    const settle = async (): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), this.evidenceSettleTimeoutMs);
      });
      try {
        return await Promise.race([recorded.then(() => true), timeout]);
      } finally {
        clearTimeout(timer);
      }
    };

    let succeeded = false;
    let settleTimedOut = false;
    // Set once the run has asked its adapters to quiesce (step 8, or the finally).
    let quiesceAsked = false;
    // Sensors this run started and has not stopped: a failed run stops them (see finally).
    const recording = new Set<SensorAdapter>();
    try {
      const result = await Sentry.startSpan(
        {
          name: "job.run",
          op: "job.run",
          attributes: {
            "job.id": jobId,
            "job.step_id": stepId,
            "job.assurance_tier": assuranceTier,
          },
        },
        async () => {
          // 1. Stage neutral input, or use the unchanged legacy G-code command.
          if (prepare) {
            const prepareResult = await Sentry.startSpan(
              { name: "job.prepare", op: "job.phase", attributes: { "job.id": jobId } },
              async () => gate.send(this.machine, {
                type: "prepare",
                payload: {
                  jobId,
                  inputHash: gcodeHash,
                  inputData: new Uint8Array(inputBytes!),
                },
              }, run),
            );
            // Read the ack once. Only validated local values reach the kernel proof.
            if (!prepareResult.ok) return refuse(`refused: ${prepareResult.reason}`, prepareResult.reason);
            const success = prepareResult.result.success;
            const message = prepareResult.result.message;
            const data = prepareResult.result.data;
            const ack = data !== null && typeof data === "object" && !Array.isArray(data) ? data : undefined;
            const ackJobId = ack?.jobId;
            const ackInputHash = ack?.inputHash;
            const ackDeviceJobId = ack?.deviceJobId;
            if (success !== true) return refuse(`Failed to prepare the input: ${message}`);
            if (ack === undefined) return refuse("the prepare ack carries no data");
            if (ackJobId !== jobId) return refuse("the prepare ack did not echo jobId");
            if (ackInputHash !== gcodeHash) return refuse("the prepare ack did not echo inputHash");
            if (typeof ackDeviceJobId !== "string" || ackDeviceJobId.length === 0) {
              return refuse("the prepare ack named no deviceJobId");
            }
            deviceJobId = ackDeviceJobId;
            if (adapterMethodLoaded.first !== null) return refuse("an adapter emitted method_loaded");
            record({
              type: "method_loaded",
              timestamp: new Date().toISOString(),
              source: { ...this.machine.source },
              payload: { jobId, deviceJobId, inputHash: gcodeHash },
            }, false, true);
          } else {
          const loadResult = await Sentry.startSpan(
            { name: "job.load_gcode", op: "job.phase", attributes: { "job.id": jobId } },
            async () =>
              gate.send(this.machine, {
                type: "load_gcode",
                // The job's own id, so the device binds its evidence to this job and no other
                // (astra pack 194: an adapter left to invent one signed another job's id).
                payload: { gcodeHash, jobId },
              }, run),
          );
          if (!loadResult.ok) return refuse(`refused: ${loadResult.reason}`, loadResult.reason);
          if (!loadResult.result.success) {
            return { success: false, error: `Failed to load G-code: ${loadResult.result.message}`, durationMs: Date.now() - startTime };
          }
          if (adapterMethodLoaded.first !== null) return refuse("an adapter emitted method_loaded");
          }

          // 2. Start sensors (Tier 1+)
          if (assuranceTier >= 1) {
            await Sentry.startSpan(
              { name: "job.start_sensors", op: "job.phase", attributes: { "job.id": jobId, "sensor.count": this.sensors.length } },
              async () => {
                for (const sensor of this.sensors) {
                  // Before the await: a start that throws may still have begun recording.
                  recording.add(sensor);
                  await sensor.startRecording(jobId);
                }
              },
            );
          }

          // 3. Take before-snapshot (Tier 2+)
          if (assuranceTier >= 2 && this.camera) {
            await Sentry.startSpan(
              { name: "job.before_snapshot", op: "job.phase", attributes: { "job.id": jobId } },
              async () => this.camera!.captureSnapshot({ jobId }),
            );
          }

          // 4. Start execution
          const startResult = await Sentry.startSpan(
            { name: "job.start_execution", op: "job.phase", attributes: { "job.id": jobId } },
            async () => gate.send(this.machine, { type: "start", payload: { jobId, inputHash: gcodeHash } }, run),
          );
          if (!startResult.ok) return refuse(`refused: ${startResult.reason}`, startResult.reason);
          if (!startResult.result.success) {
            return { success: false, error: `Failed to start: ${startResult.result.message}`, durationMs: Date.now() - startTime };
          }

          // 5. Wait for completion
          try {
            await Sentry.startSpan(
              { name: "job.wait_for_completion", op: "job.phase", attributes: { "job.id": jobId } },
              async () => this.waitForCompletion(),
            );
            gate.complete(run, true);
          } catch (error) {
            gate.complete(run, false);
            throw error;
          }

          // 6. Stop sensors and collect summaries (Tier 1+)
          if (assuranceTier >= 1) {
            await Sentry.startSpan(
              { name: "job.stop_sensors", op: "job.phase", attributes: { "job.id": jobId } },
              async () => {
                for (const sensor of this.sensors) {
                  await sensor.stopRecording();
                  // Only once stopped: a stop that fails is made again on the failure path.
                  recording.delete(sensor);
                }
              },
            );
          }

          // 7. Run CV inspection (Tier 2+)
          if (assuranceTier >= 2 && this.camera) {
            await Sentry.startSpan(
              { name: "job.cv_inspection", op: "job.phase", attributes: { "job.id": jobId } },
              async () => this.camera!.runInspection(undefined, { jobId }),
            );
          }

          // 8. Wait, still recording, until every adapter confirms (quiesceEvidence) that it
          // has emitted all of this job's evidence: returning from step 5, 6 or 7 does not
          // prove an adapter is done (a poll loop may report the completion later). Bounded:
          // an adapter that does not confirm in time fails the run, at every tier, and
          // nothing is finalized; its device stays unavailable until it does.
          quiesceAsked = true;
          if (!(await session.quiesce(this.evidenceQuiesceTimeoutMs))) {
            return {
              success: false,
              error: `evidence did not quiesce within ${this.evidenceQuiesceTimeoutMs} ms`,
              durationMs: Date.now() - startTime,
            };
          }

          // Then stop accepting evidence, so the chain stops growing, and wait for it. An
          // event emitted from here on is dropped, with a warning.
          session.close();
          if (!(await settle())) {
            settleTimedOut = true;
            return {
              success: false,
              error: `evidence recording did not settle within ${this.evidenceSettleTimeoutMs} ms`,
              durationMs: Date.now() - startTime,
            };
          }
          const lost = unrecorded.first;
          if (lost !== null) {
            return {
              success: false,
              error: `a ${lost.type} event of this job could not be recorded (${lost.error}), so its evidence is incomplete`,
              durationMs: Date.now() - startTime,
            };
          }

          // Check tier requirements are met, over every event the run accepted. A camera event
          // counts only as an LO-SE-1 capture for THIS job, so the check needs the jobId.
          const events = this.evidenceEmitter.getEvents(jobId, stepId);
          if (adapterMethodLoaded.first !== null) return refuse("an adapter emitted method_loaded");
          const methods = events.filter((event) => event.type === "method_loaded");
          if (prepare) {
            // Adapter events retain their references until recording. A type changed
            // after emission must not introduce another input proof into the bundle.
            const payload = methods[0]?.payload;
            // TODO PR-2a: allow the emitter's unit binding fields once JobRunner registers a unit.
            if (methods.length !== 1 || payload === null || typeof payload !== "object" ||
                Array.isArray(payload) || Reflect.ownKeys(payload).length !== 3 ||
                !["jobId", "deviceJobId", "inputHash"].every((key) => Object.hasOwn(payload, key)) ||
                payload.jobId !== jobId || payload.deviceJobId !== deviceJobId || payload.inputHash !== gcodeHash) {
              return refuse("the bundle would carry a method_loaded the kernel did not record");
            }
          } else if (methods.some((event) => carriesInputHash(event.payload))) {
            return refuse("the bundle would carry a method_loaded the kernel did not record");
          }

          // A signed bundle does not establish authorship of an individual event.
          // Inspect the settled stored objects, including late source mutations.
          const marked = events.filter((event) =>
            event.source !== null &&
            typeof event.source === "object" &&
            Object.getOwnPropertyDescriptor(event.source, "writer") !== undefined);
          if (prepare) {
            const descriptor = marked.length === 1
              ? Object.getOwnPropertyDescriptor(marked[0]!.source, "writer")
              : undefined;
            if (marked.length !== 1 || marked[0] !== methods[0] ||
                descriptor === undefined || !Object.hasOwn(descriptor, "value") ||
                descriptor.value !== "kernel") {
              return refuse("the bundle would carry a kernel-written marker the kernel did not write");
            }
          } else if (marked.length !== 0) {
            return refuse("the bundle would carry a kernel-written marker the kernel did not write");
          }

          const check = this.evidenceEmitter.checkTierRequirements(events, assuranceTier, requirements, { jobId });
          if (!check.met) {
            // For tier >= 2, unmet requirements are a hard failure
            if (assuranceTier >= 2) {
              onPhase?.(jobId, "evidence_capture", "failed", { missing: check.missing });
              return {
                success: false,
                error: `Tier ${assuranceTier} requirements not met: ${check.missing.join(", ")}`,
                durationMs: Date.now() - startTime,
              };
            }
            // For tier 0-1, warn but continue (self-attested/sensor-only)
            console.warn(`[job-runner] Tier ${assuranceTier} partially met: ${check.missing.join(", ")}`);
          }

          // 9. Finalize evidence bundle. The chain is closed and settled, so the step
          // cannot change while the bundle is hashed, signed and copied.
          const bundle = await Sentry.startSpan(
            { name: "job.finalize_bundle", op: "job.phase", attributes: { "job.id": jobId } },
            async () => this.evidenceEmitter.finalizeBundle(jobId, stepId),
          );

          // Emit phase callback for evidence capture so kernel-service can relay to telemetry
          onPhase?.(jobId, "evidence_capture", "completed", {
            eventCount: bundle.events.length,
            bundleHash: bundle.bundleHash,
          });

          return {
            success: true,
            bundleId: bundle.id,
            bundleHash: bundle.bundleHash,
            durationMs: Date.now() - startTime,
          };
        },
      );
      succeeded = result.success;
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: message, durationMs: Date.now() - startTime };
    } finally {
      // Every exit quiesces before it releases. A run that ended before step 8 first stops
      // the sensors it started (else a recording never ends and its device never frees),
      // then waits, bounded, for every adapter's word that its work is done; events that
      // arrive meanwhile still reach this run's (soon detached) step. A hook still pending
      // at the bound keeps its device quiescing until it resolves.
      if (!quiesceAsked) {
        quiesceAsked = true;
        for (const sensor of recording) {
          // A stop that throws, or rejects, is logged: it cannot abort this cleanup.
          const failed = (err: unknown) => console.error(`[job-runner] stopping sensor ${sensor.id} after a failed run:`, err);
          try {
            Promise.resolve(sensor.stopRecording()).catch(failed);
          } catch (err) {
            failed(err);
          }
        }
        try {
          await session.quiesce(this.evidenceQuiesceTimeoutMs);
        } catch (err) {
          console.error(`[job-runner] job ${jobId}: an adapter could not confirm its evidence is complete:`, err);
        }
      }
      // Every exit closes the window. A failed run also seals the chain, so an event
      // still queued is never written; waits, bounded, for the addEvent in flight; and
      // then detaches its step (cleanup), so getEvents() for it is empty from then on.
      // An addEvent still running at that bound cannot be recalled: it holds the step
      // record it looked up before it awaited the hash, so it appends to that detached
      // record, which nothing reads, after run() has returned.
      session.close();
      if (!succeeded) {
        sealed = true;
        if (!settleTimedOut) await settle();
        this.evidenceEmitter.cleanup(jobId, stepId);
      }
      // Released last, so a later run of this step registers a fresh record.
      releaseStep();
    }
  }

  private async waitForCompletion(timeoutMs = 120_000): Promise<void> {
    const start = Date.now();
    while (true) {
      const progress = await this.machine.getProgress();
      if (progress >= 100) return;

      const status = await this.machine.getStatus();
      if (status === "error") throw new Error("Machine reported error");
      if (status === "idle" && progress < 100) throw new Error("Machine went idle before completion");

      if (Date.now() - start > timeoutMs) throw new Error("Job timed out");
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
