/**
 * The table of every route (route-table/route-table.ts): the server's own list of registered
 * routes is walked as nobody signed in and as a stranger's signed-in wallet, with path values no
 * record has. Each route must be in the table with the status each caller gets, and a route that
 * lets nobody or a stranger in must give its reason. A new route without an entry fails here.
 *
 * What it proves: it is an inventory of the registered routes and of what nobody and a stranger
 * get in this test's own setup. It does not prove that every role may do exactly what it should.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STRANGER, ask, routeKeys, signIn } from "./route-table/route-walk.js";
import { ROUTE_TABLE } from "./route-table/route-table.js";

let app: FastifyInstance;
let keys: string[] = [];
const dataDir = mkdtempSync(join(tmpdir(), "route-table-"));
const lets = (status: number) => status === 0 || (status >= 200 && status < 400);

beforeAll(async () => {
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("PCC_DB_PATH", join(dataDir, "pcc.sqlite"));
  vi.stubEnv("NEAR_MOCK", "true");
  vi.stubEnv("PCC_ADMIN_KEY", "TEST_route_table_admin_key");
  vi.stubEnv("WAITLIST_ADMIN_TOKEN", "TEST_route_table_waitlist_token");
  // The invite service and the chain answer from a closed loopback port, so the routes that
  // call them give the table's 502 whether or not this machine reaches a network.
  vi.stubEnv("GATECRAFT_URL", "http://127.0.0.1:9");
  vi.stubEnv("PCC_RPC_URL", "http://127.0.0.1:9");
  const { createGateway } = await import("../server.js");
  const gateway = await createGateway(0);
  app = gateway.app as unknown as FastifyInstance;
  await app.ready();
  keys = routeKeys(gateway.routes);
}, 180000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("the table of every route", () => {
  it("has one entry for each registered route, and none for a route that is gone", () => {
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((k) => !(k in ROUTE_TABLE)), "routes without an entry").toEqual([]);
    expect(Object.keys(ROUTE_TABLE).filter((k) => !keys.includes(k)), "entries without a route").toEqual([]);
  });

  it("gives a reason exactly for the routes that let nobody or a stranger in", () => {
    for (const [key, row] of Object.entries(ROUTE_TABLE)) {
      const open = lets(row.nobody) || lets(row.stranger);
      expect(open ? (row.reason ?? "").length > 0 : row.reason === undefined, key).toBe(true);
    }
  });

  it("answers every route as the table says, for nobody and for a stranger", async () => {
    const stranger = await signIn(app, STRANGER);
    const differs: string[] = [];
    // A route that answers twice shows up as an unhandled rejection after its answer.
    const answeredTwice: string[] = [];
    let current = "";
    const onRejection = () => { answeredTwice.push(current); };
    process.on("unhandledRejection", onRejection);
    for (const key of keys) {
      current = key;
      const row = ROUTE_TABLE[key];
      if (!row) continue;
      const nobody = await ask(app, key, {});
      const asStranger = await ask(app, key, stranger);
      if (nobody !== row.nobody || asStranger !== row.stranger) differs.push(`${key}: nobody ${nobody} (table ${row.nobody}), stranger ${asStranger} (table ${row.stranger})`);
      await new Promise((r) => setImmediate(r));
    }
    await new Promise((r) => setTimeout(r, 100));
    process.off("unhandledRejection", onRejection);
    expect(differs).toEqual([]);
    expect(answeredTwice, "routes that answered twice").toEqual([]);
  }, 1_800_000);
});
