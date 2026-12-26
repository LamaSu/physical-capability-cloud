// @ts-expect-error The installed jsdom package has no TypeScript declarations.
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it } from "vitest";
import { SUMMIT_HTML } from "../routes/summit-page.js";

interface FetchCall {
  url: string;
  method: string;
  body?: Record<string, unknown>;
}

const pages: JSDOM[] = [];

afterEach(async () => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (const page of pages) page.window.close();
  pages.length = 0;
});

function loadPage() {
  const calls: FetchCall[] = [];
  const dom = new JSDOM(SUMMIT_HTML, {
    runScripts: "dangerously",
    url: "https://capability.network/summit",
    beforeParse(window: object) {
      Object.defineProperty(window, "fetch", {
        value: async (url: string, options?: { method?: string; body?: string }) => {
          calls.push({
            url: String(url),
            method: options?.method ?? "GET",
            body: options?.body ? JSON.parse(options.body) : undefined,
          });
          return { ok: true, json: async () => ({}) };
        },
      });
    },
  });
  pages.push(dom);
  const document = dom.window.document;

  return {
    calls,
    document,
    type(id: string, value: string) {
      (document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement).value = value;
    },
    submit(formId: string) {
      document.getElementById(formId)!.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      );
    },
    click(selector: string) {
      (document.querySelector(selector) as HTMLElement).click();
    },
    change(id: string) {
      document.getElementById(id)!.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    },
    fireHide() {
      dom.window.dispatchEvent(new dom.window.Event("pagehide"));
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new dom.window.Event("visibilitychange"));
    },
  };
}

function reachFinal(page: ReturnType<typeof loadPage>) {
  page.type("email", "  ada@example.org  ");
  page.submit("fEmail");
  page.type("name", "  Ada Lovelace  ");
  page.submit("fName");
  page.type("company", "  Analytical Lab  ");
  page.submit("fCompany");
}

const answered = () => new Promise<void>((resolve) => setImmediate(resolve));

/** One save at a time: each step waits for the server's answer to the one before. */
async function reachFinalAnswered(page: ReturnType<typeof loadPage>) {
  page.type("email", "  ada@example.org  ");
  page.submit("fEmail");
  await answered();
  page.type("name", "  Ada Lovelace  ");
  page.submit("fName");
  await answered();
  page.type("company", "  Analytical Lab  ");
  page.submit("fCompany");
  await answered();
}

describe("summit page", () => {
  it("S1(a): sends nothing when an unsubmitted email is hidden", () => {
    const page = loadPage();
    page.type("email", "ada@example.org");
    page.fireHide();
    expect(page.calls).toEqual([]);
  });

  it("S1(b): never sends an unsubmitted name when hidden", () => {
    const page = loadPage();
    page.type("email", "ada@example.org");
    page.submit("fEmail");
    page.type("name", "Ada Lovelace");
    page.fireHide();
    for (const call of page.calls) expect(call.body ?? {}).not.toHaveProperty("name");
  });

  it("S1(c): never sends a company after going back without submitting it", () => {
    const page = loadPage();
    page.type("email", "ada@example.org");
    page.submit("fEmail");
    page.type("name", "Ada Lovelace");
    page.submit("fName");
    page.type("company", "Analytical Lab");
    page.click('[data-back="2"]');
    page.fireHide();
    for (const call of page.calls) expect(call.body ?? {}).not.toHaveProperty("company");
  });

  it("S2(a): submits only the email, consent choices and lead metadata", () => {
    const page = loadPage();
    page.type("email", "  ada@example.org  ");
    page.submit("fEmail");
    const posts = page.calls.filter(({ method }) => method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual({
      url: "/api/waitlist",
      method: "POST",
      body: {
        email: "ada@example.org",
        leadId: expect.stringMatching(/^lead-/),
        source: "aiscience",
        notifyConsent: false,
        contactConsent: false,
      },
    });
  });

  it("S2(b): saves the role click and finishes with every submitted value", async () => {
    const page = loadPage();
    await reachFinalAnswered(page);
    const beforeRole = page.calls.length;
    page.click('[data-side="operator"]');
    expect(page.calls).toHaveLength(beforeRole + 1);
    expect(page.calls[beforeRole]).toMatchObject({
      url: "/api/waitlist", method: "POST", body: { role: "operator" },
    });
    page.type("pitch", "  Run sample preparation  ");
    page.type("invite", "  SUMMIT  ");
    await answered();
    page.submit("fRest");
    expect(page.calls.filter(({ method }) => method === "POST").at(-1)).toMatchObject({
      url: "/api/waitlist",
      method: "POST",
      body: {
        email: "ada@example.org",
        name: "Ada Lovelace",
        company: "Analytical Lab",
        role: "operator",
        useCase: "Run sample preparation",
        inviteCode: "SUMMIT",
        completed: true,
      },
    });
  });

  it("S2(e): cuts each text to the waitlist's limit, so a long pitch never loses the final step", async () => {
    const page = loadPage();
    page.type("email", "ada@example.org");
    page.submit("fEmail");
    await answered();
    page.type("name", "n".repeat(300));
    page.submit("fName");
    await answered();
    page.type("company", "c".repeat(300));
    page.submit("fCompany");
    await answered();
    page.type("pitch", "p".repeat(1_500));
    page.type("invite", "i".repeat(300));
    page.submit("fRest");
    const body = page.calls.filter(({ method }) => method === "POST").at(-1)!.body!;
    expect(body).toMatchObject({ name: "n".repeat(200), company: "c".repeat(200), useCase: "p".repeat(1_000), inviteCode: "i".repeat(200), completed: true });
  });

  it("S2(c): never sends a pitch after going back without Finish", () => {
    const page = loadPage();
    reachFinal(page);
    page.type("pitch", "Run sample preparation");
    page.click('[data-back="3"]');
    page.fireHide();
    for (const call of page.calls) expect(call.body ?? {}).not.toHaveProperty("useCase");
  });

  it("S2(d): a role click sends the role without an unsubmitted pitch", async () => {
    const page = loadPage();
    await reachFinalAnswered(page);
    page.type("pitch", "Run sample preparation");
    const beforeRole = page.calls.length;
    page.click('[data-side="operator"]');
    expect(page.calls).toHaveLength(beforeRole + 1);
    expect(page.calls[beforeRole]).toMatchObject({
      url: "/api/waitlist", method: "POST", body: { role: "operator" },
    });
    expect(page.calls[beforeRole].body).not.toHaveProperty("useCase");
  });

  it("S3(a): never fetches a count at load or after Finish", async () => {
    const page = loadPage();
    expect(page.calls.filter(({ url }) => url === "/api/waitlist/count")).toEqual([]);
    reachFinal(page);
    page.submit("fRest");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(page.calls.filter(({ url }) => url === "/api/waitlist/count")).toEqual([]);
  });

  it("S3(b): has no counter and shows the static operator completion text", async () => {
    const page = loadPage();
    expect(page.document.getElementById("counter")).toBeNull();
    reachFinal(page);
    page.click('[data-side="operator"]');
    page.submit("fRest");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(page.document.getElementById("counter")).toBeNull();
    expect(page.document.getElementById("doneTitle")!.textContent).toBe("You're in.");
    expect(page.document.getElementById("doneSub")!.textContent).toBe("Next: publish a capability.");
  });

  it("S4: contains no visibility listener or count endpoint", () => {
    expect(SUMMIT_HTML.match(/visibilitychange|\/api\/waitlist\/count/g)).toBeNull();
  });

  it("C1: submits notification consent without contact consent", () => {
    const page = loadPage();
    page.type("email", "ada@example.org");
    page.click("#notifyConsent");
    page.submit("fEmail");
    const posts = page.calls.filter(({ method }) => method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      url: "/api/waitlist",
      method: "POST",
      body: { notifyConsent: true, contactConsent: false },
    });
  });

  it("C2: submits contact consent without notification consent", () => {
    const page = loadPage();
    page.type("email", "ada@example.org");
    page.click("#contactConsent");
    page.submit("fEmail");
    const posts = page.calls.filter(({ method }) => method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      url: "/api/waitlist",
      method: "POST",
      body: { notifyConsent: false, contactConsent: true },
    });
  });

  it("C3: sends nothing when consent choices change without email submission", () => {
    const page = loadPage();
    page.type("email", "ada@example.org");
    page.click("#notifyConsent");
    page.click("#contactConsent");
    page.change("notifyConsent");
    page.change("contactConsent");
    page.fireHide();
    expect(page.calls).toEqual([]);
  });

  it("C4: carries submitted consent choices through the rest of the flow", async () => {
    const page = loadPage();
    page.click("#notifyConsent");
    await reachFinalAnswered(page);
    page.click('[data-side="operator"]');
    await answered();
    page.submit("fRest");
    const posts = page.calls.filter(({ method }) => method === "POST");
    expect(posts).toHaveLength(5);
    for (const post of posts) {
      expect(post.body).toMatchObject({ notifyConsent: true, contactConsent: false });
    }
    expect(posts.at(-1)!.body).toMatchObject({ completed: true });
  });

  it("C5: starts with two unticked consent checkboxes and visible labels", () => {
    const page = loadPage();
    for (const id of ["notifyConsent", "contactConsent"]) {
      const input = page.document.querySelector(`#fEmail #${id}`) as HTMLInputElement;
      expect(input).not.toBeNull();
      expect(input.type).toBe("checkbox");
      expect(input.checked).toBe(false);
      expect(input.hasAttribute("checked")).toBe(false);
      const label = page.document.querySelector(`#fEmail label[for="${id}"]`);
      expect(label).not.toBeNull();
      expect(label!.textContent?.trim()).toBeTruthy();
      expect(label!.closest("[hidden]")).toBeNull();
    }
  });
});
