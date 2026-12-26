import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { builtinEnvironments } from "vitest/environments";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

let page: Window & typeof globalThis;
let teardown: () => void | PromiseLike<void>;
let STAND_IN_fetch: Mock<[], Promise<Response>>;

beforeEach(async () => {
  const environment = await builtinEnvironments.jsdom.setupVM!({
    jsdom: { url: "https://example.test/", beforeParse(window: typeof page) { page = window; } },
  });
  teardown = () => environment.teardown();
  STAND_IN_fetch = vi.fn(async () => Response.json({}));
  page.fetch = STAND_IN_fetch as typeof fetch;
});
afterEach(() => teardown());

function boot(query: string) {
  const html = readFileSync(resolve(__dirname, "../../../public/operator-status.html"), "utf8");
  const between = (start: string, end: string) => {
    const offset = html.indexOf(start) + start.length;
    return html.slice(offset, html.indexOf(end, offset));
  };
  page.history.replaceState(null, "", `/operator-status.html${query}`);
  page.document.body.innerHTML = between("<body>", "<script>");
  page.eval(between("<script>", "</script>"));
}
const out = () => page.document.querySelector("#out")!.textContent ?? "";

describe("the operator status page says what it read", () => {
  it("an answered empty record says \"none yet\" for each list and shows only the server's numbers", async () => {
    STAND_IN_fetch.mockResolvedValueOnce(Response.json({
      operatorSlug: "TEST_operator", status: "unconfigured",
      totals: { kernelCount: 0, capabilityCount: 0, channelCount: 0, enabledChannelCount: 0 },
      kernels: [], capabilities: [], channels: [], agentCardUrls: [], missing: [],
    }));
    boot("?slug=TEST_operator");
    await vi.waitFor(() => expect(out()).toContain("TEST_operator"));
    const text = out();
    expect(text.match(/none yet/g)).toHaveLength(3);
    expect(text).not.toContain("undefined");
    expect(text).not.toContain("lanes"); // the server sent no lane counts, so none are shown
  });

  it("a failed read says it failed, with the server's words, and shows no number", async () => {
    STAND_IN_fetch.mockResolvedValueOnce(new Response("TEST_not_ready", { status: 503 }));
    boot("?slug=TEST_operator");
    await vi.waitFor(() => expect(page.document.querySelector("#out .error")).not.toBeNull());
    expect(out()).toBe("The status could not be read (HTTP 503): TEST_not_ready");
    expect(out()).not.toContain("none yet");
  });

  it("no answer at all says the status could not be read", async () => {
    STAND_IN_fetch.mockRejectedValueOnce(new TypeError("TEST_network"));
    boot("?slug=TEST_operator");
    await vi.waitFor(() => expect(page.document.querySelector("#out .error")).not.toBeNull());
    expect(out()).toContain("The status could not be read: the server can't be reached");
  });
});
