// @vitest-environment jsdom
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { authorizedFetch } = vi.hoisted(() => ({ authorizedFetch: vi.fn() }));
vi.mock("../../../lib/authorized-fetch.js", () => ({ authorizedFetch }));
vi.mock("@pcc/ui", () => ({ GlassPanel: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

import { RateSubmitForm } from "../RateSubmitForm.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  authorizedFetch.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function rate(reply: Response) {
  authorizedFetch.mockResolvedValue(reply);
  await act(async () => root.render(<RateSubmitForm operatorId="TEST_operator" />));
  const input = container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "TEST_job_1");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Submit rating")!;
  await act(async () => { button.click(); });
  await act(async () => { await Promise.resolve(); });
  return container.textContent ?? "";
}
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe("the rating form's answers", () => {
  it("says the job was rated already only when the server says so", async () => {
    const text = await rate(reply(409, { error: "already_rated", message: "This job has already been rated." }));
    expect(text).toContain("You've already rated this job.");
  });

  it("shows the server's own sentence for another conflict", async () => {
    const text = await rate(reply(409, { error: "job_not_finished", message: "TEST a job is rated once it is completed" }));
    expect(text).toContain("TEST a job is rated once it is completed");
    expect(text).not.toContain("already rated");
  });
});
