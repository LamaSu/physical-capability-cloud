// @ts-expect-error The installed jsdom package has no TypeScript declarations.
import { JSDOM } from "jsdom";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SUMMIT_HTML } from "../routes/summit-page.js";

const ADMIN_TOKEN = "TEST_waitlist_admin_token";
let tmpDir: string;
let waitlistRoutes: typeof import("../routes/waitlist.js").waitlistRoutes;
let resetLimits: () => void;
let app: FastifyInstance;
const pages: JSDOM[] = [];

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "summit-last-word-"));
  vi.stubEnv("PCC_DB_PATH", join(tmpDir, "pcc.sqlite"));
  const mod = await import("../routes/waitlist.js");
  waitlistRoutes = mod.waitlistRoutes;
  resetLimits = mod.__resetWaitlistLimits;
});
beforeEach(async () => {
  rmSync(join(tmpDir, "waitlist.jsonl"), { force: true });
  resetLimits();
  vi.stubEnv("WAITLIST_ADMIN_TOKEN", ADMIN_TOKEN);
  app = Fastify({ logger: false });
  await app.register(waitlistRoutes);
  await app.ready();
});
afterEach(async () => {
  for (const page of pages) page.window.close();
  pages.length = 0;
  await app.close();
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The page against the real waitlist route. STAND_IN_fetch: a request reaches the server when its
 * delay ends; the delays are taken in order (0 when the list is empty), so a slow early save can
 * arrive after a later one. `release()` lets the held requests arrive.
 */
function loadPage(delays: boolean[]) {
  const held: Array<() => void> = [];
  const sent: Array<Record<string, unknown>> = [];
  const dom = new JSDOM(SUMMIT_HTML, {
    runScripts: "dangerously",
    url: "http://localhost/summit",
    beforeParse(window: Record<string, unknown>) {
      window.fetch = (_url: string, options: { body: string }) => {
        sent.push(JSON.parse(options.body));
        const arrive = async () => {
          const res = await app.inject({ method: "POST", url: "/api/waitlist", payload: options.body,
            headers: { "content-type": "application/json" }, remoteAddress: "127.0.0.1" });
          return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: { get: () => null } };
        };
        if (!delays.shift()) return arrive();
        return new Promise((resolve, reject) => { held.push(() => { arrive().then(resolve, reject); }); });
      };
    },
  });
  pages.push(dom);
  const document = dom.window.document;
  return {
    sent, document, dom,
    type: (id: string, v: string) => { (document.getElementById(id) as HTMLInputElement).value = v; },
    submit: (id: string) => document.getElementById(id)!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })),
    title: () => document.getElementById("doneTitle")!.textContent,
    async release() { for (const go of held.splice(0)) go(); for (let i = 0; i < 10; i++) await tick(); },
  };
}

async function exported(): Promise<Record<string, unknown>[]> {
  const res = await app.inject({ method: "GET", url: "/api/admin/waitlist", headers: { "x-admin-token": ADMIN_TOKEN }, remoteAddress: "127.0.0.1" });
  expect(res.statusCode).toBe(200);
  return res.json().items;
}

describe("the summit form keeps the last word", () => {
  it("a slow save of an older name and a newer name: the exported row holds what stood on the screen, and \"You're in.\" only after it is confirmed", async () => {
    // The email's save is quick; the first name's save is slow.
    const page = loadPage([false, true]);
    page.type("email", "TEST_lead@example.org");
    page.submit("fEmail");
    for (let i = 0; i < 5; i++) await tick();
    page.type("name", "TEST_Old Name");
    page.submit("fName");
    await tick();
    // Back to the name, which is changed, then on to the end.
    (page.document.querySelector('[data-back="2"]') as HTMLElement).click();
    page.type("name", "TEST_New Name");
    page.submit("fName");
    page.submit("fCompany");
    page.submit("fRest");
    await tick();
    expect(page.title()).toBe("Saving...");
    await page.release();
    for (let i = 0; i < 10; i++) await tick();

    const rows = await exported();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: "test_lead@example.org", name: "TEST_New Name", completed: true });
    expect(page.title()).toBe("You're in.");
    // One save under way at a time: the newest state follows the slow answer once.
    expect(page.sent.map((b) => b.name ?? null)).toEqual([null, "TEST_Old Name", "TEST_New Name"]);
  });

  it("a name and a company typed, then cleared after going back: the exported record holds neither", async () => {
    const page = loadPage([]);
    page.type("email", "TEST_lead@example.org");
    page.submit("fEmail");
    for (let i = 0; i < 5; i++) await tick();
    page.type("name", "TEST_Removed Name");
    page.submit("fName");
    for (let i = 0; i < 5; i++) await tick();
    page.type("company", "TEST_Removed Company");
    page.submit("fCompany");
    for (let i = 0; i < 5; i++) await tick();
    expect(await exported()).toEqual([expect.objectContaining({ name: "TEST_Removed Name", company: "TEST_Removed Company" })]);
    // Back to the company and the name, both cleared, then on to the end.
    (page.document.querySelector('[data-back="3"]') as HTMLElement).click();
    page.type("company", "");
    (page.document.querySelector('[data-back="2"]') as HTMLElement).click();
    page.type("name", "   ");
    page.submit("fName");
    for (let i = 0; i < 5; i++) await tick();
    page.submit("fCompany");
    for (let i = 0; i < 5; i++) await tick();
    page.submit("fRest");
    for (let i = 0; i < 10; i++) await tick();
    const rows = await exported();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: "test_lead@example.org", completed: true });
    expect(rows[0]).not.toHaveProperty("name");
    expect(rows[0]).not.toHaveProperty("company");
    expect(page.title()).toBe("You're in.");
  });

  it("an older page that does not send a field keeps the earlier value; one sent empty removes it", async () => {
    const post = (body: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/waitlist", payload: body, remoteAddress: "127.0.0.1" });
    const lead = { email: "TEST_older@example.org", leadId: "TEST_lead_older" };
    expect((await post({ ...lead, name: "TEST_Kept Name", company: "TEST_Kept Company" })).statusCode).toBe(200);
    expect((await post({ ...lead, role: "user" })).statusCode).toBe(200);
    expect((await exported())[0]).toMatchObject({ name: "TEST_Kept Name", company: "TEST_Kept Company", role: "user" });
    expect((await post({ ...lead, company: "" })).statusCode).toBe(200);
    const row = (await exported())[0]!;
    expect(row).toMatchObject({ name: "TEST_Kept Name", role: "user" });
    expect(row).not.toHaveProperty("company");
  });

  it("leaving the page while a newer state waits sends that state", async () => {
    const page = loadPage([false, true]);
    page.type("email", "TEST_lead@example.org");
    page.submit("fEmail");
    for (let i = 0; i < 5; i++) await tick();
    page.type("name", "TEST_First");
    page.submit("fName");
    page.type("company", "TEST_Company");
    page.submit("fCompany");
    await tick();
    expect(page.sent).toHaveLength(2);
    page.dom.window.dispatchEvent(new page.dom.window.Event("pagehide"));
    for (let i = 0; i < 5; i++) await tick();
    expect(page.sent.at(-1)).toMatchObject({ name: "TEST_First", company: "TEST_Company" });
  });
});
