/**
 * The security monitor's open-then-close signatures answer exactly as their
 * regex forms do, in time proportional to the input's length.
 */
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { openThenClose, securityMonitorPlugin } from "../middleware/security-monitor.js";

const LINES = /[\n\r\u2028\u2029]/;
const PAIRS: Array<[RegExp, ReturnType<typeof openThenClose>]> = [
  [/\$\(.*\)/, openThenClose("\\$\\(.*\\)", "$(", ")", LINES, 0, false)],
  [/<img[^>]+onerror/i, openThenClose("<img[^>]+onerror", "<img", "onerror", />/, 1, true)],
  [/<svg[^>]+onload/i, openThenClose("<svg[^>]+onload", "<svg", "onload", />/, 1, true)],
];

function randomText(seed: number): string {
  const parts = ["$(", ")", "\n", "<img", "<IMG", " ", "onerror", "ONERROR", ">", "<svg", "onload", "x", "\r", "\u2028"];
  let n = seed;
  let out = "";
  for (let i = 0; i < 12; i++) {
    n = (n * 1103515245 + 12345) & 0x7fffffff;
    out += parts[n % parts.length];
  }
  return out;
}

describe("security monitor signatures", () => {
  it("match exactly where the regex forms match", () => {
    for (let seed = 0; seed < 5000; seed++) {
      const text = randomText(seed);
      for (const [regex, linear] of PAIRS) expect(linear.test(text), `${regex} on ${JSON.stringify(text)}`).toBe(regex.test(text));
    }
  });

  it("take time proportional to the length on repeated openers", () => {
    for (const [, linear] of PAIRS) {
      for (const input of ["$(".repeat(200_000), "<img".repeat(100_000), "<svg".repeat(100_000)]) {
        const t0 = performance.now();
        linear.test(input);
        expect(performance.now() - t0).toBeLessThan(100);
      }
    }
  });

  it("a request with a long repeated opener is answered quickly, and a real one is still refused", async () => {
    // The scanning hook covers the plugin's own (honeypot) routes.
    const app = Fastify({ logger: false });
    await app.register(securityMonitorPlugin);
    await app.ready();
    const t0 = performance.now();
    const slow = await app.inject({ method: "GET", url: "/.env", headers: { "user-agent": "$(".repeat(30_000) } });
    // The honeypot itself waits 50-200 ms before it answers.
    expect(performance.now() - t0).toBeLessThan(400);
    expect(slow.statusCode).toBe(404);
    const real = await app.inject({ method: "GET", url: "/.env", headers: { "user-agent": "TEST $(id) agent" } });
    expect(real.statusCode).toBe(403);
    await app.close();
  });
});
