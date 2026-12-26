/**
 * Going back to the copy of the database made before an update undoes every stop and resume made since then, unless
 * the rows of operator_policies that differ from the copy are written into the restored file before the earlier
 * version starts. The two statements are read from the deploy guide and run as it gives them: one lists the differing
 * rows against the copy, one writes them from the moved-away file into the restored one.
 *
 * Stops and resumes go through the real routes on a database file; the state a machine is told at its poll is read
 * with the gateway's own reader (emergencyStopState).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiGate } from "../middleware/api-gate.js";
import { kernelRoutes } from "../routes/kernels.js";
import { operatorRoutes } from "../routes/operator.js";
import { emergencyStopState } from "../routes/device-relay.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { initStore, closeStore, getStore } from "../db.js";

const PREV_DB = process.env.PCC_DB_PATH;
const PREV_ADMIN = process.env.PCC_ADMIN_KEY;
const ADMIN = "TEST_rollback_stops_admin";
const OPERATOR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // a public test account of the local chain 31337
const STOPPED_AFTER = "TEST_kernel_stopped_after_update";
const RESUMED_AFTER = "TEST_kernel_resumed_after_update";
const UNTOUCHED = "TEST_kernel_untouched";
const dir = mkdtempSync(join(tmpdir(), "pcc-rollback-stops-"));
const file = join(dir, "pcc.db");
const copy = join(dir, "pcc.db.before-TEST_sha_0001");
const movedAway = join(dir, "moved-away");

type Statement = { all: (...a: unknown[]) => unknown[]; run: (...a: unknown[]) => unknown };
type Connection = { prepare: (sql: string) => Statement; exec: (sql: string) => void; close: () => void };
type Ctor = new (path: string, opts?: { readonly?: boolean }) => Connection;

// The guide's sqlite3 commands of this section that attach a second file, in their order: the list, then the write.
const GUIDE = readFileSync(new URL("../../../../docs/DEPLOY.md", import.meta.url), "utf8");
const GUIDE_SQL = [...GUIDE.split("## Going back to the copy before an update")[1].matchAll(/^\s*sqlite3 pcc\.db "(ATTACH [^"]+)"$/gm)]
  .map((m) => m[1]);
const LIST_SQL = (copyPath: string) => GUIDE_SQL[0].replace("pcc.db.before-<first 12 of sha>", copyPath);
const WRITE_SQL = (movedPath: string) => GUIDE_SQL[1].replace("moved-away/pcc.db", movedPath);

let app: FastifyInstance;
let operatorKey = "";
let Sqlite: Ctor;

const send = (route: "emergency-stop" | "emergency-resume", kernelId: string) =>
  app.inject({
    method: "POST", url: `/api/operator/${route}`,
    headers: { authorization: `Bearer ${operatorKey}`, "x-admin-key": ADMIN }, payload: { kernelId },
  });

async function openApp(): Promise<void> {
  initStore({ seed: false });
  Sqlite = (getStore().db as unknown as { $client: { constructor: Ctor } }).$client.constructor;
  app = Fastify({ logger: false });
  await app.register(apiGate);
  await app.register(kernelRoutes);
  await app.register(operatorRoutes);
  await app.ready();
}

async function stopGateway(): Promise<void> {
  await app.close();
  closeStore();
}

/** Runs ATTACH and one statement on a connection of its own; returns a query's rows, else the count of rows written. */
function runOn(path: string, sql: string): unknown[] {
  const db = new Sqlite(path);
  try {
    const [attach, ...rest] = sql.split("; ");
    db.exec(`${attach};`);
    const statement = rest.join("; ");
    if (/^\s*select/i.test(statement)) return db.prepare(statement).all();
    db.exec(statement);
    return db.prepare("SELECT total_changes() AS written").all();
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  process.env.PCC_DB_PATH = file;
  process.env.PCC_ADMIN_KEY = ADMIN;
  closeStore();
  await openApp();
  operatorKey = provisionApiKey({ operatorId: OPERATOR, name: "TEST_rollback_operator", scopes: ["*"] }).rawKey;
  for (const id of [STOPPED_AFTER, RESUMED_AFTER, UNTOUCHED]) {
    const reg = await app.inject({
      method: "POST", url: "/api/kernels", headers: { authorization: `Bearer ${operatorKey}` },
      payload: { id, name: "TEST kernel", location: { lat: 1, lng: 1 }, physicalAddress: "TEST_address" },
    });
    expect(reg.statusCode).toBe(201);
  }
  // Before the update: one machine is stopped, one has never been stopped, one has a stop and a resume.
  expect((await send("emergency-stop", RESUMED_AFTER)).statusCode).toBe(200);
  expect((await send("emergency-stop", UNTOUCHED)).statusCode).toBe(200);
  expect((await send("emergency-resume", UNTOUCHED)).statusCode).toBe(200);
  await stopGateway();
  copyFileSync(file, copy);
  for (const suffix of ["-wal", "-shm"]) if (existsSync(file + suffix)) copyFileSync(file + suffix, copy + suffix);
  // After the update: the first machine is stopped, the second started again.
  await openApp();
  expect((await send("emergency-stop", STOPPED_AFTER)).statusCode).toBe(200);
  expect((await send("emergency-resume", RESUMED_AFTER)).statusCode).toBe(200);
  expect(emergencyStopState(STOPPED_AFTER)).toBe("stopped");
  expect(emergencyStopState(RESUMED_AFTER)).toBe("clear");
  await stopGateway();
}, 60_000);

afterAll(async () => {
  try { closeStore(); } catch { /* closed already */ }
  rmSync(dir, { recursive: true, force: true });
  if (PREV_DB === undefined) delete process.env.PCC_DB_PATH;
  else process.env.PCC_DB_PATH = PREV_DB;
  if (PREV_ADMIN === undefined) delete process.env.PCC_ADMIN_KEY;
  else process.env.PCC_ADMIN_KEY = PREV_ADMIN;
});

describe("going back to the copy before an update", () => {
  it("lists the stops and resumes made since the update, writes them into the restored file, and the restored file tells each machine what it was told before going back", async () => {
    // Step 1, with the gateway stopped: the list against the copy names exactly the two machines changed since.
    expect(GUIDE_SQL).toHaveLength(2);
    expect(LIST_SQL(copy)).toContain(copy);
    expect(WRITE_SQL(join(movedAway, "pcc.db"))).toContain(join(movedAway, "pcc.db"));
    const listed = runOn(file, LIST_SQL(copy)) as Array<{ kernel_id: string; stopped: number; updated_by: string }>;
    expect(listed.map((r) => [r.kernel_id, r.stopped, r.updated_by]).sort()).toStrictEqual([
      [RESUMED_AFTER, 0, "emergency-resume"],
      [STOPPED_AFTER, 1, "emergency-stop"],
    ]);

    // Step 2: the database moves away under its own names; step 3: the copy becomes pcc.db.
    mkdirSync(movedAway);
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(file + suffix)) renameSync(file + suffix, join(movedAway, "pcc.db" + suffix));
    copyFileSync(copy, file);

    // The copy alone would undo both: the machine stopped since the update reads clear, the one started again stopped.
    await openApp();
    expect(emergencyStopState(STOPPED_AFTER)).toBe("clear");
    expect(emergencyStopState(RESUMED_AFTER)).toBe("stopped");
    await stopGateway();

    // Still step 3: the listed rows go into the restored file before the earlier version starts.
    // It writes exactly the two listed rows, none of the unchanged ones.
    expect(runOn(file, WRITE_SQL(join(movedAway, "pcc.db")))).toStrictEqual([{ written: 2 }]);

    // Step 4: the version starts on the restored file.
    await openApp();
    expect(emergencyStopState(STOPPED_AFTER)).toBe("stopped");
    expect(emergencyStopState(RESUMED_AFTER)).toBe("clear");
    expect(emergencyStopState(UNTOUCHED)).toBe("clear");
    await stopGateway();
  });
});
