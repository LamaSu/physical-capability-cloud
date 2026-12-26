/**
 * The programs the server starts for captures: a model comes from the server's own list, one
 * run at a time, a time limit that ends the program, and error answers with no command, path
 * or program output.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

vi.mock("../auth/siwe-auth.js", () => ({ resolveSession: vi.fn(() => ({ address: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266" })) }));

import { captureSimRoutes, setGenesisSpawnerForTests } from "../routes/capture-sim.js";
import { capture3dRoutes } from "../routes/capture-3d.js";
import { setLingBotSpawnerForTests } from "@pcc/verifier/dist/capture/lingbot-adapter.js";
import { listedModelPath, runAlone, runnerTimeoutMs } from "../services/capture-runner-guard.js";

let app: FastifyInstance;
const ROLLOUT = Buffer.from("TEST rollout").toString("base64");

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(captureSimRoutes);
  await app.register(capture3dRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  setGenesisSpawnerForTests(null);
  setLingBotSpawnerForTests(null);
  delete process.env.PCC_CAPTURE_RUNNER_TIMEOUT_MS;
  delete process.env.PCC_CAPTURE_MODELS;
});

beforeEach(() => {
  process.env.PCC_CAPTURE_RUNNER_TIMEOUT_MS = "30000";
  delete process.env.PCC_CAPTURE_MODELS;
  setGenesisSpawnerForTests(null);
});

describe("capture programs", () => {
  it("a model is a name on the server's list, and its path comes from the list", async () => {
    process.env.PCC_CAPTURE_MODELS = JSON.stringify({ TEST_small: "/opt/TEST/models/small.pt" });
    expect(listedModelPath("TEST_small")).toEqual({ ok: true, path: "/opt/TEST/models/small.pt" });
    expect(listedModelPath("/opt/TEST/models/small.pt").ok).toBe(false);
    let seenArgs: string[] = [];
    setGenesisSpawnerForTests(async (_cmd, args) => {
      seenArgs = args;
      return { code: 1, stdout: "", stderr: "" };
    });
    await app.inject({ method: "POST", url: "/api/capture/sim", payload: { rolloutBytesBase64: ROLLOUT, modelPath: "TEST_small" } });
    expect(seenArgs[seenArgs.indexOf("--model-path") + 1]).toBe("/opt/TEST/models/small.pt");
    const refused = await app.inject({ method: "POST", url: "/api/capture/sim", payload: { rolloutBytesBase64: ROLLOUT, modelPath: "/tmp/TEST/upload.pt" } });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toBe("model_not_listed");
  });

  it("an error answer carries no command, argument, path or program output", async () => {
    setGenesisSpawnerForTests(async () => ({ code: 1, stdout: "TEST_stdout /srv/TEST", stderr: "TEST_stderr python3 /srv/TEST/runner.py" }));
    const res = await app.inject({ method: "POST", url: "/api/capture/sim", payload: { rolloutBytesBase64: ROLLOUT } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "runner_exit_nonzero", message: "The capture program failed. The server log has the details." });
  });

  it("a second run while one runs is refused, and the place is kept until the first ends", async () => {
    let finish: () => void = () => {};
    setGenesisSpawnerForTests(() => new Promise((resolve) => { finish = () => resolve({ code: 1, stdout: "", stderr: "" }); }));
    const first = app.inject({ method: "POST", url: "/api/capture/sim", payload: { rolloutBytesBase64: ROLLOUT } });
    await vi.waitFor(() => expect(finish).not.toBeNull());
    await new Promise((r) => setTimeout(r, 20));
    const second = await app.inject({ method: "POST", url: "/api/capture/sim", payload: { rolloutBytesBase64: ROLLOUT } });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("runner_busy");
    finish();
    expect((await first).statusCode).toBe(502);
  });

  it("a run past its time limit is answered 504 and its program is told to end", async () => {
    process.env.PCC_CAPTURE_RUNNER_TIMEOUT_MS = "50";
    let aborted = false;
    setGenesisSpawnerForTests((_cmd, _args, _out, signal) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => { aborted = true; resolve({ code: -1, stdout: "", stderr: "" }); });
    }));
    const res = await app.inject({ method: "POST", url: "/api/capture/sim", payload: { rolloutBytesBase64: ROLLOUT } });
    expect(res.statusCode).toBe(504);
    expect(res.json().error).toBe("runner_timeout");
    expect(aborted).toBe(true);
  });

  it("a 3D capture past its time limit ends its program, so the next run is not refused as busy", async () => {
    process.env.PCC_CAPTURE_RUNNER_TIMEOUT_MS = "50";
    let aborted = false;
    setLingBotSpawnerForTests((_cmd, _args, _out, signal) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => { aborted = true; resolve({ code: -1, stdout: "", stderr: "" }); });
    }));
    const video = Buffer.from("TEST video").toString("base64");
    const res = await app.inject({ method: "POST", url: "/api/capture/3d-stream", payload: { videoBytesBase64: video } });
    expect(res.statusCode).toBe(504);
    expect(res.json().error).toBe("runner_timeout");
    expect(aborted).toBe(true);
    setLingBotSpawnerForTests(async () => ({ code: 1, stdout: "", stderr: "" }));
    const next = await app.inject({ method: "POST", url: "/api/capture/3d-stream", payload: { videoBytesBase64: video } });
    expect(next.json().error).not.toBe("runner_busy");
  });

  it("without the time-limit setting no program is started, and the refusal names the setting", async () => {
    delete process.env.PCC_CAPTURE_RUNNER_TIMEOUT_MS;
    const spawner = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    setGenesisSpawnerForTests(spawner);
    const res = await app.inject({ method: "POST", url: "/api/capture/sim", payload: { rolloutBytesBase64: ROLLOUT } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "runner_setting_missing", missing: ["PCC_CAPTURE_RUNNER_TIMEOUT_MS"] });
    expect(spawner).not.toHaveBeenCalled();
    expect(runnerTimeoutMs().ok).toBe(false);
  });

  it("runAlone gives the place back only when the work has ended", async () => {
    let end: () => void = () => {};
    const slow = runAlone("TEST_runner", 10, () => new Promise<void>((resolve) => { end = resolve; }));
    expect((await slow).ok).toBe(false);
    expect((await runAlone("TEST_runner", 10, async () => 1)).ok).toBe(false);
    end();
    await new Promise((r) => setTimeout(r, 0));
    expect(await runAlone("TEST_runner", 10, async () => 1)).toEqual({ ok: true, value: 1 });
  });
});
