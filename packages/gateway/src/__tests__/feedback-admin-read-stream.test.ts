import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAll } from "../routes/feedback.js";

const dir = mkdtempSync(join(tmpdir(), "TEST_feedback_"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("admin feedback read", () => {
  it("reads every record and leaves out lines that are not JSON", async () => {
    const file = join(dir, "TEST_small.jsonl");
    writeFileSync(file, `{"id":"TEST_a"}\nnot json\n\n{"id":"TEST_b"}\n`);
    expect(await readAll(file)).toEqual([{ id: "TEST_a" }, { id: "TEST_b" }]);
  });

  it("serves other work between the chunks of a large file", async () => {
    const file = join(dir, "TEST_large.jsonl");
    const line = JSON.stringify({ id: "TEST_row", text: "x".repeat(200) }) + "\n";
    writeFileSync(file, line.repeat(20_000));
    let turns = 0;
    let running = true;
    const tick = () => { if (running) { turns++; setImmediate(tick); } };
    setImmediate(tick);
    const rows = await readAll(file);
    running = false;
    expect(rows).toHaveLength(20_000);
    expect(turns).toBeGreaterThan(1);
  });
});
