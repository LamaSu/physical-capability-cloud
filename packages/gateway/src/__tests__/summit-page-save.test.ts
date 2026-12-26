// @ts-expect-error The installed jsdom package has no TypeScript declarations.
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it } from "vitest";
import { SUMMIT_HTML } from "../routes/summit-page.js";

/** One answer of the stand-in server: a status with headers, or no answer at all. */
type Answer = { status: number; retryAfter?: string } | "no answer";

const pages: JSDOM[] = [];
afterEach(() => {
  for (const page of pages) page.window.close();
  pages.length = 0;
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function loadPage(answers: Answer[]) {
  const bodies: Array<Record<string, unknown>> = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const dom = new JSDOM(SUMMIT_HTML, {
    runScripts: "dangerously",
    url: "https://capability.network/summit",
    beforeParse(window: Record<string, unknown>) {
      // STAND_IN_fetch: answers from the list in order, then 200.
      window.fetch = async (_url: string, options: { body: string }) => {
        bodies.push(JSON.parse(options.body));
        const a = answers.shift() ?? { status: 200 };
        if (a === "no answer") throw new TypeError("Failed to fetch");
        return { ok: a.status >= 200 && a.status < 300, status: a.status, headers: { get: (h: string) => (h.toLowerCase() === "retry-after" ? a.retryAfter ?? null : null) } };
      };
      // STAND_IN_setTimeout: the waits are recorded and run by the test.
      window.setTimeout = (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; };
    },
  });
  pages.push(dom);
  const document = dom.window.document;
  const submit = (id: string) => document.getElementById(id)!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  return {
    bodies, timers, document,
    title: () => document.getElementById("doneTitle")!.textContent,
    retryHidden: () => (document.getElementById("retrySave") as HTMLButtonElement).hidden,
    async finish() {
      (document.getElementById("email") as HTMLInputElement).value = "TEST_lead@example.org";
      submit("fEmail");
      await tick();
      submit("fName");
      await tick();
      submit("fCompany");
      await tick();
      submit("fRest");
      await tick();
    },
    async runNextWait(): Promise<number> {
      const t = timers.shift()!;
      t.fn();
      await tick();
      return t.ms;
    },
  };
}

describe("the summit page's save", () => {
  it("tries again after Retry-After, then 5 and 15 seconds, and says \"You're in.\" only after a confirmed save", async () => {
    // Email, name and company are saved; the finish meets 429 with Retry-After, 503, no answer, then 200.
    const page = loadPage([{ status: 200 }, { status: 200 }, { status: 200 }, { status: 429, retryAfter: "7" }, { status: 503 }, "no answer", { status: 200 }]);
    await page.finish();
    expect(page.title()).toBe("Saving...");
    expect(page.retryHidden()).toBe(true);
    expect(await page.runNextWait()).toBe(7000);
    expect(page.title()).toBe("Saving...");
    expect(await page.runNextWait()).toBe(5000);
    expect(page.title()).toBe("Saving...");
    expect(await page.runNextWait()).toBe(15000);
    expect(page.title()).toBe("You're in.");
    expect(page.timers).toHaveLength(0);
    expect(page.bodies).toHaveLength(7);
    // Every try sends the whole record.
    for (const body of page.bodies.slice(3)) expect(body).toMatchObject({ email: "TEST_lead@example.org", completed: true });
  });

  it("after the last try says \"This isn't saved yet.\" with a button that tries again", async () => {
    const page = loadPage([{ status: 200 }, { status: 200 }, { status: 200 }, { status: 503 }, { status: 503 }, "no answer", { status: 429 }]);
    await page.finish();
    expect(await page.runNextWait()).toBe(2000);
    expect(await page.runNextWait()).toBe(5000);
    expect(await page.runNextWait()).toBe(15000);
    expect(page.title()).toBe("This isn't saved yet.");
    expect(page.retryHidden()).toBe(false);
    expect(page.timers).toHaveLength(0);
    (page.document.getElementById("retrySave") as HTMLButtonElement).click();
    await tick();
    expect(page.title()).toBe("You're in.");
    expect(page.retryHidden()).toBe(true);
    expect(page.bodies.at(-1)).toMatchObject({ completed: true });
  });

  it("one save at a time: a failed step holds the next ones, and after its wait the newest state is sent once", async () => {
    const page = loadPage([{ status: 503 }, { status: 200 }]);
    await page.finish();
    expect(page.title()).toBe("Saving...");
    expect(page.bodies).toHaveLength(1);
    expect(await page.runNextWait()).toBe(2000);
    expect(page.bodies).toHaveLength(2);
    expect(page.bodies[1]).toMatchObject({ email: "TEST_lead@example.org", completed: true });
    expect(page.title()).toBe("You're in.");
    expect(page.timers).toHaveLength(0);
  });
});
