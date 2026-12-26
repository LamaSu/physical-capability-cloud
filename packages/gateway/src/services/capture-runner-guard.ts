/**
 * Guards for the programs the server starts for captures (routes/capture-3d.ts,
 * routes/capture-sim.ts):
 *
 *   - A model is named, never given as a path: the name must be on the server's own list
 *     (PCC_CAPTURE_MODELS, a JSON object of name to path), and the path comes from that list.
 *   - One run at a time per runner. A second call while one runs is refused; a run that passed
 *     its time limit keeps its place until its program has really ended.
 *   - A time limit from PCC_CAPTURE_RUNNER_TIMEOUT_MS. Without it no program is started.
 *   - Error answers carry a code and a fixed text: no command, argument, path or program output.
 */

export const CAPTURE_RUNNER_ENV = {
  models: "PCC_CAPTURE_MODELS",
  timeoutMs: "PCC_CAPTURE_RUNNER_TIMEOUT_MS",
} as const;

export interface RunnerRefusal {
  status: 400 | 409 | 503 | 504;
  body: { error: string; message: string; missing?: string[] };
}

/** The path of a listed model, undefined when no model is named, or the refusal to send. */
export function listedModelPath(name: string | undefined): { ok: true; path: string | undefined } | { ok: false; refusal: RunnerRefusal } {
  if (name === undefined) return { ok: true, path: undefined };
  let list: Record<string, unknown> = {};
  const raw = process.env[CAPTURE_RUNNER_ENV.models];
  if (typeof raw === "string" && raw.trim() !== "") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) list = parsed as Record<string, unknown>;
    } catch {
      list = {};
    }
  }
  const path = Object.prototype.hasOwnProperty.call(list, name) ? list[name] : undefined;
  if (typeof path !== "string" || path === "") {
    return { ok: false, refusal: { status: 400, body: { error: "model_not_listed", message: "This model name is not on the server's list of models." } } };
  }
  return { ok: true, path };
}

/** The time limit, or the refusal to send when its setting is missing. */
export function runnerTimeoutMs(): { ok: true; ms: number } | { ok: false; refusal: RunnerRefusal } {
  const raw = process.env[CAPTURE_RUNNER_ENV.timeoutMs];
  const ms = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isInteger(ms) || ms <= 0) {
    return {
      ok: false,
      refusal: {
        status: 503,
        body: {
          error: "runner_setting_missing",
          message: `This server starts no capture program until ${CAPTURE_RUNNER_ENV.timeoutMs} is set.`,
          missing: [CAPTURE_RUNNER_ENV.timeoutMs],
        },
      },
    };
  }
  return { ok: true, ms };
}

const running = new Set<string>();

export class RunnerTimeoutError extends Error {
  constructor() {
    super("runner_timeout");
    this.name = "RunnerTimeoutError";
  }
}

/**
 * Run `fn` as the only run of `runner`, and stop waiting after `ms`. `fn` gets an AbortSignal
 * that fires at the limit, so a program it started can be ended. Returns the refusal to send
 * when another run holds the place.
 */
export async function runAlone<T>(
  runner: string,
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; refusal: RunnerRefusal }> {
  if (running.has(runner)) {
    return { ok: false, refusal: { status: 409, body: { error: "runner_busy", message: "A capture of this kind is running now. Try again when it ends." } } };
  }
  running.add(runner);
  const controller = new AbortController();
  const work = fn(controller.signal);
  // The place is given back only when the work itself has ended, never at the time limit.
  void work.then(() => running.delete(runner), () => running.delete(runner));
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new RunnerTimeoutError());
    }, ms);
  });
  try {
    return { ok: true, value: await Promise.race([work, limit]) };
  } catch (err) {
    if (err instanceof RunnerTimeoutError) {
      return { ok: false, refusal: { status: 504, body: { error: "runner_timeout", message: "The capture program did not finish in time." } } };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** The fixed answer text for a runner's error code; the code is the runner's own. */
export function runnerErrorBody(code: string): { error: string; message: string } {
  return { error: code, message: "The capture program failed. The server log has the details." };
}
