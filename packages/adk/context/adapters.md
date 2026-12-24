# Build a device adapter

Use this guide for the adapter, evidence and local testing work in [phase 4: build](../../../starter/runbook/04-build.md). Return to [where to start](index.md) for registration and the checks that precede operation. The agent identifies a machine with its own model, using the operator's information, device responses and manufacturer documentation. PCC calls no model to identify it for the agent. Key creation is paused for now; adapter development and mock tests can proceed locally. No human name or email address is required.

A device adapter translates the kernel's commands into the device's documented protocol and translates its observations into evidence. Keep physical control in the operator's kernel. The ADK contains worked examples to read and adapt, not a device driver generator or an operating service.

## Choose the example and establish the device contract

The examples are available through the templates subpath:

| Export | Source | Use |
| --- | --- | --- |
| `@pcc/adk/templates#GenericHttpAdapter` | [HTTP machine example](../src/templates/generic-http-adapter.ts) | Stage exact input bytes, start the staged job, read status and progress, and stop it through HTTP. |
| `@pcc/adk/templates#GenericSensorAdapter` | [Sensor example](../src/templates/generic-sensor-adapter.ts) | Read a named numeric channel, record samples and return a summary. |
| `@pcc/adk/templates#GenericCameraAdapter` | [Camera example](../src/templates/generic-camera-adapter.ts) | Capture an image reference and, when configured, call the operator's inspection endpoint. |
| `@pcc/adk/templates#OutstandingWork` | [Outstanding work tracker](../src/templates/outstanding-work.ts) | Count loops, commands and callbacks that can still emit evidence. |

For the runtime interfaces, read [the kernel's adapter contracts](../../kernel/src/adapters/types.ts). They define machine, sensor and camera adapters. Execution admission, run gates and runner integration belong to `@pcc/kernel`; consult [the kernel runner](../../kernel/src/job-runner.ts) and its tests when integrating. The ADK does not export a runner or an execution admission function.

Before adapting code, record:

- The device's actual protocol, status vocabulary, input format and source documentation.
- Every allowed operation, with typed parameters and sourced limits from the research phase. A job must select one of these operations; it must never supply a raw URL, request method or arbitrary device command.
- A staging operation that stores input without actuating, the command that starts only that staged input, and the device's own identifier for it.
- How the device reports terminal success, failure and cancellation, including which job each observation describes.
- The physical stop mechanism and the device command that reaches it. Carry the human-confirmed safety envelope from the build phase into the kernel integration.

If the documented API cannot stage without running, do not pretend that its upload-and-run endpoint is a staging endpoint. Write a device-specific staging layer or record the missing capability and keep execution disabled.

## Implement the staging interface

Declare `accepts` as the complete list of commands implemented by the adapter. The HTTP example declares `prepare`, `start`, `stop` and `status`; it adds `pause` and `resume` only when their endpoints are configured. Reject unsupported commands without contacting the device.

The neutral command flow is:

1. `prepare` receives `payload: { jobId, inputHash, inputData }`. `inputData` is a fresh `Uint8Array` containing the exact bytes the kernel hashed. `inputHash` is `sha256:` followed by the lowercase SHA-256 digest of those bytes.
2. Copy those bytes before awaiting anything. Check the digest without changing encoding, newlines, byte order marks or binary content. Missing bytes, a malformed digest or a mismatch must fail before starting anything.
3. Stage only those bytes. Preparing must cause no motion, heating, dispensing or execution. In the HTTP example, configure `endpoints.loadProgram` as a non-actuating `POST` or `PUT`. It receives the bytes as an octet-stream body and `X-Job-Id` and `X-Input-Hash` headers. The device replies with JSON containing its non-empty `deviceJobId`.
4. Acknowledge with `{ success: true, data: { jobId, inputHash, deviceJobId } }`. Echo the PCC job ID and input hash exactly; use the device's staged-job ID for `deviceJobId`. A local invented ID is suitable only in a clearly marked mock.
5. `start` receives `{ jobId, inputHash }`. Both must match the acknowledged preparation. The example consumes that acknowledgement once and sends the device JSON `{ deviceJobId }`. The same device-job ID goes to its pause, resume and stop endpoints.

The kernel records `method_loaded` from the preparation acknowledgement as its input proof. The adapter must never emit `method_loaded`. Every machine execution event must carry `payload.deviceJobId`; let the kernel commit `payload.jobId`.

The example's `bodyTemplate` is for ordinary endpoint requests. It does not replace the exact staging body or the JSON body containing `deviceJobId`. Configure authenticated device access privately; do not put credentials in evidence, a listing or the repository.

## Let the device end the run, and always deliver stop

**Only a state the device reports establishes a physical end.** Emit `execution_completed` only after the device reports successful terminal completion for that device job. Report device failure or confirmed cancellation from the device's observations. An elapsed estimate, a locally incremented percentage, an HTTP acknowledgement that merely accepted a command, or a lost connection does not establish a terminal device state. The cancel-confirm deadline described below can end evidence with a failure that explicitly leaves the physical outcome unconfirmed.

Map unknown status values conservatively. A status read failure means the state is unknown or offline, never idle or successfully finished. A device can report full progress while it is still running; require its documented terminal state. Continue tracking an uncertain run and keep the device unavailable to subsequent work until its state is resolved through the kernel's failure and recovery path.

**Stop always reaches the device.** Forward a stop request to the device even when the adapter's cached state says idle, its local run record is missing, or another command is in flight. Arrange command ordering or a separate emergency-stop channel so a pending prepare or start cannot swallow the stop. Clearing a timer, discarding an active-job reference or resolving a promise is not a physical stop. After sending stop, obtain the device's terminal cancellation state; a transport error is a failed stop attempt and must remain visible.

The HTTP example reads status on every poll, including when progress fails or is null, absent, blank or not numeric. It retains the last progress the device reported; unreadable progress alone never ends a run or establishes completion. A mapped `error` status fails the run regardless of progress. A failed or unmapped status read is not a live observation. A mapped `idle` status confirms an accepted stop as cancelled; otherwise, idle completes the run only after this job has been seen busy through a successful status read mapped to a non-idle state and its last reported progress reached 100; after that live observation, idle fails it as ending before completion if progress fell short. Without an accepted stop, idle before that live observation may belong to the previous job, so its progress, even full progress, never completes the run. A job can also start and end between two polls. For that case the example can ask the optional `endpoints.jobRecord`, a non-actuating read sent JSON `{ deviceJobId }`, on each mapped idle reading taken before the run was seen busy and with no accepted stop. Only a JSON object whose `deviceJobId` equals the run's staged ID and whose `outcome` is `completed`, `failed` or `cancelled` counts: `completed` emits `execution_completed` with progress 100 and the record attached, `failed` emits `execution_failed` with `origin: "device"`, and `cancelled` emits `execution_failed` with `cancelled: true`. A failed read, another job's ID or an unknown outcome is no record. The first such idle reading arms a one-shot `unobservedMs` timer (default 60000 ms) before the record request is awaited; later idle readings still ask for the record but never re-arm a pending timer. A mapped busy reading, an accepted stop or the end of the run disarms it; failed, unmapped, maintenance, offline and error readings neither arm it nor stop a timer already running. A matching record still resolves the run first. If the timer fires while that run is still active, the run ends `execution_failed` with `reason: "not-observed"`, whether or not another reading has arrived. That is not a confirmed device end: the example keeps the device-job binding for stop and refuses new preparation. Full progress while the device is still running does not end the run. Adapt the status mapping to the device's documented terminal states.

A runner may treat idle status or full progress as the end of a run, so the example's public reads in real mode never get ahead of the adapter's own record. While a run is active, `getStatus()` returns `busy`, and `getProgress()` returns only progress read after the run was seen busy, never above 99, even when the device reports 100 while running. From the run's end until the next start, `getProgress()` returns 100 only if the run completed, and at most 99 otherwise. Mock mode reads are unchanged.

A failed or unclear status read keeps the run tracked and polling, as do refused pause or resume requests. A start whose connection fails remains uncertain until a device state resolves it, and stop can still reach that job. Stop waits for in-flight preparation and start to settle before it is sent, so a pending command cannot start work after the stop. The real-device stop request is sent even without a local active run, using the retained device-job ID when available.

After the device accepts stop, `cancelConfirmMs` bounds the wait for a terminal device state. Healthy reads do not clear that deadline. If it expires, the example emits `execution_failed` with `reason: "cancel-unconfirmed"` and drains evidence, while retaining the unresolved device-job binding and refusing new preparation; a later stop still reaches that job. A failed stop request does not arm the deadline. Ordinary failed reads have no recovery deadline. Each request is bounded by `requestTimeoutMs`; disposal drains requests and preserves an accepted stop's cancel deadline, while a run without a confirmed end or expired cancel deadline keeps `quiesceEvidence()` pending.

Its mock mode simulates progress without device requests; that behavior is for tests only. Do not enable physical operation on the strength of a mock run.

## Collect evidence and drain it before handoff

Use the required events in the capability's evidence tier ladder as the collection contract. A camera or a sensor is useful when it supplies a required observation; adding one does not automatically establish a higher tier. Read [the specification's tier ladder implementation](../../spec/src/evidence/tier-ladder.ts) before compiling a ladder for your capability.

Machine events describe the device's work:

| Event | Meaning |
| --- | --- |
| `execution_started` | The device accepted the start of the staged device job. |
| `execution_progress` | An observed progress update for that device job. |
| `execution_completed` | The device reported successful terminal completion. |
| `execution_failed` | The device reported terminal failure or cancellation; include the reason and cancellation marker where applicable. |

Give each event an observation timestamp and an accurate source: device ID, device type, kernel ID and adapter or firmware version. Preserve the device-job binding on every machine event. Report device results honestly; an input hash establishes a byte binding, not the quality of a manufactured part.

The sensor example provides `startRecording(jobId)`, `getCurrentReading()` and `stopRecording()`. It emits channel samples with units and timestamps and returns a `sensor_data_summary` from `stopRecording()`. Adapt event types to the actual quantity and the capability's requirements. Stop the sampling timer, account for reads already in flight, and prevent a replaced recording's late results from entering a new recording. If the summary must include every final sample, drain those reads before constructing it.

The camera example provides `captureSnapshot()` and `runInspection(referenceHash)`. Preserve the returned image hash and storage reference; keep image bytes outside on-chain state. A capture is an observation, and an inspection response describes only what that configured inspection did. With no inspection endpoint, the example returns a pass-through result: it has performed no quality inspection. Do not use that response as evidence of one.

Every adapter must implement `quiesceEvidence()` with this contract:

- It resolves only after every event for the work given to that adapter has been emitted.
- It remains pending while a run loop, sampling timer, command, read, capture, inspection or callback can still emit for that work.
- Once it resolves, that work emits nothing further. A second call with no new work resolves immediately.

The kernel records evidence in the job window that is open when an event arrives. Resolving too early can put old evidence into a later job. Count all outstanding work, beginning before a synchronous event could fire, and finish each count after its final possible emission. `OutstandingWork` offers `begin()`, `track()` and `idle()` for this purpose. It cannot infer whether an uncounted timer or callback is still alive. Disposal must also drain in-flight work before dropping listeners.

Mock evidence must identify its source as simulated and its payload as mock, as the ADK examples do. Never pass simulated observations off as physical results. Kernel evidence assembly handles canonical JSON and content hashes; preserve source observations rather than inventing success to satisfy a tier.

## Test without equipment first

Read [the ADK's example tests](../src/__tests__/templates.test.ts) for the current staging and quiescence checks. A minimal preparation test can exercise the exact byte contract without starting a device:

```typescript
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { GenericHttpAdapter } from "@pcc/adk/templates";

it("stages exact bytes in mock mode without contacting a device", async () => {
  const deviceFetch = vi.fn(() => { throw new Error("Unexpected device request"); });
  vi.stubGlobal("fetch", deviceFetch);
  const adapter = new GenericHttpAdapter("device-test", {
    baseUrl: "http://device.test",
    kernelId: "kernel-test",
    machineType: "liquid-handler",
    mockMode: true,
    endpoints: {
      status: { method: "GET", path: "/status" },
      progress: { method: "GET", path: "/progress" },
      loadProgram: { method: "POST", path: "/programs/stage" },
      start: { method: "POST", path: "/runs/start" },
      stop: { method: "POST", path: "/runs/stop" },
    },
    statusMapping: {
      statusField: "state",
      map: { ready: "idle", running: "busy", fault: "error" },
      default: "offline",
    },
    progressMapping: { progressField: "percentComplete" },
  });
  try {
    const inputData = new Uint8Array([0xef, 0xbb, 0xbf, 0, 0xff, 13, 10]);
    const inputHash = `sha256:${createHash("sha256").update(inputData).digest("hex")}`;
    const result = await adapter.execute({
      type: "prepare",
      payload: { jobId: "job-test", inputHash, inputData },
    });
    expect(result).toEqual({
      success: true,
      data: { jobId: "job-test", inputHash, deviceJobId: expect.any(String) },
    });
    expect(deviceFetch).not.toHaveBeenCalled();
    await adapter.quiesceEvidence();
  } finally {
    await adapter.dispose();
    vi.unstubAllGlobals();
  }
});
```

For the adapter you build, cover these behaviors with stubbed transport and controlled timers:

- Preparation changes no physical state, preserves binary bytes and rejects missing input, altered hashes, missing device IDs and mismatched starts.
- Concurrent preparation or start cannot replace work already in flight. A failed preparation cannot leave an older acknowledgement available to start.
- Full progress while the device still reports running does not end a run. Status is still read when progress is unreadable; mapped error ends the run, and mapped idle uses the last reported progress or confirms an accepted stop.
- An idle reading taken before the current job has been seen busy through a successful status read mapped to a non-idle state may belong to the previous job, including its full progress, so it never completes the run. A failed or unmapped status read is not a live observation. Completion needs a live observation of this job followed by idle with full progress, or the device's own record of this job (`jobRecord`, matching `deviceJobId`, outcome `completed`). A matching `failed` or `cancelled` record fails the run; another job's record, an unknown outcome or a failed read is no record. With no usable record, the one-shot `unobservedMs` timer, armed by the first mapped idle reading before busy and disarmed by a mapped busy reading or an accepted stop, ends the run as `not-observed` when it fires, never as completed, and keeps the device binding for stop. Maintenance, offline, unmapped and failed readings neither arm that timer nor stop it, so a run whose status reads fail after one idle reading still ends. A mapped device error ends the run even when progress is unreadable. After an accepted stop, only the device's own report that it stopped, or the cancel-confirm deadline, ends the run. While a run is active, public reads return `busy` and progress of at most 99 read after the run was seen busy; afterwards progress reads 100 only for a completed run.
- Stop is delivered during preparation, starting, normal running and uncertain local state. Cancellation remains pending until the device reports its outcome or the cancel-confirm deadline emits an unconfirmed failure; stale polls cannot emit a later success.
- Quiescence waits for a terminal observation or the accepted stop's cancel-confirm deadline, and every in-flight read, command, capture and inspection. Repeated idle checks resolve, and no evidence arrives after resolution.
- Mock mode makes no device requests and marks every observation as simulated. An absent inspection endpoint does not become a quality assertion.

Integrate these checks with the runtime through `@pcc/kernel`. Its [neutral command tests](../../kernel/src/__tests__/job-runner-neutral-commands.test.ts), [evidence handoff tests](../../kernel/src/__tests__/job-runner-evidence-handoff.test.ts) and [run-gate tests](../../kernel/src/__tests__/run-gate.test.ts) show the runtime boundaries. Keep runner construction and execution admission in that integration, outside the ADK guide examples.

Before any physical drill, follow [phase 6: verify](../../../starter/runbook/06-verify.md), including its human-approved stop drill and current gateway limitations. A local adapter test does not authorize a live test request. Continue with [phase 7: operate](../../../starter/runbook/07-operate.md) only when its conditions hold; report any blocked condition through the entry guide's reporting path.

## Protocol reference

These are patterns to confirm against the manufacturer's documentation, not endpoints to assume exist on an unknown machine:

| Protocol | Observe | Stage and start | Stop |
| --- | --- | --- | --- |
| HTTP/REST | Read device status, job status and progress endpoints; retain the device-job ID. | Use a non-actuating exact-byte upload that returns `deviceJobId`, then start that ID. The HTTP example implements this shape. | Send the documented stop or cancellation command and read the named job's terminal state. |
| OPC-UA | Read documented status, progress and fault nodes with units and data types. | Stage a program using the device's documented mechanism, then invoke cycle start for that staged program. | Write or call the documented cycle-stop control, then observe terminal status. |
| Modbus TCP/RTU | Decode documented registers, byte order, scale and units. | Usually a sensor transport; do not infer machine-control registers from an example map. | If controlling a device, use its documented stop control; a stopped polling loop has no physical effect. |
| SiLA 2 | Read the service's status and execution streams. | Use the feature's documented method-staging and execution identifiers; adapt the neutral command contract explicitly. | Invoke the feature's abort operation and follow its execution status to a terminal outcome. |
| Serial, USB, MQTT or custom transport | Bind messages and replies to the device job; handle disconnects explicitly. | Build a device-specific adapter with the same non-actuating preparation and exact-input acknowledgement. | Keep a reliable stop channel and obtain the device's confirmation. |

For existing implementations, inspect [the kernel adapter directory](../../kernel/src/adapters). Some drivers use legacy command paths; select by the device's real protocol and inspect their contracts before reusing them. A matching protocol name alone does not establish staging support or safe terminal-state handling.
