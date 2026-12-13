// @vitest-environment jsdom
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import visionSource from "../vision/vision.md?raw";
import {
  GUARDED_CLAIMS,
  PUBLISHED_SURFACES,
  findClaimViolations,
  publishedText,
} from "../../lib/public-claims.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const VISION_PATH = "apps/dashboard/src/pages/vision/vision.md";
const PAGE_PATH = "apps/dashboard/src/pages/VisionPage.tsx";
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
const withoutWhitespace = (text: string) => text.replace(/\s/g, "");

// Load the real page within each rendering test so the disk-only checks also
// run during the test-first reproduction, before the page module exists.
const loadVision = () => vi.importActual<typeof import("../VisionPage.js")>("../VisionPage.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(children: ReactNode) {
  await act(async () => root.render(children));
}

describe("approved Vision page", () => {
  it("C1: pins the approved ASCII bytes and the raw import", () => {
    const bytes = readFileSync(resolve(REPO_ROOT, VISION_PATH));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("9b340828b10ee730d7c31632bd7bdc3fa44f2d55986cf095dd2b6287588d43ab");
    expect(bytes.every((byte) => byte <= 0x7f)).toBe(true);
    expect(visionSource).toBe(bytes.toString("utf8"));
  });

  it("C2: renders all 103 approved texts in order, with no extra text", async () => {
    const { VisionPage } = await loadVision();
    await render(<VisionPage />);
    const expected = read(VISION_PATH).split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => normalize(line.replace(/^(?:### |#### |- )/, "").replace(/\*\*/g, "")));
    const elements = [...container.querySelectorAll("h1, h2, p, li")];
    expect(expected).toHaveLength(103);
    expect(elements.map((element) => normalize(element.textContent ?? ""))).toEqual(expected);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector("h1")?.textContent).toBe("Vision");
    expect(container.querySelectorAll("h2")).toHaveLength(13);
    expect(container.querySelectorAll("p")).toHaveLength(40);
    expect(container.querySelectorAll("li")).toHaveLength(49);
    expect(container.querySelectorAll("ul")).toHaveLength(11);
    expect(container.querySelectorAll("li p")).toHaveLength(0);
    expect(container.querySelectorAll("strong")).toHaveLength(4);
    expect([...container.querySelectorAll("strong")].map((element) => element.textContent)).toEqual([
      "Instant organizations.", "Stacked contracts.", "IP terms.", "Evidence admission.",
    ]);
    expect(withoutWhitespace(container.textContent ?? "")).toBe(withoutWhitespace(expected.join("")));
  });

  it("C3: uses React text children and keeps HTML-looking text literal", async () => {
    const source = read(PAGE_PATH);
    expect(source).not.toContain("dangerouslySetInnerHTML");
    expect(source).not.toContain("innerHTML");
    const { VisionContent } = await loadVision();
    await render(<VisionContent source={"### T\n\nA <img src=x onerror=alert(1)> **b** c\n"} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("p")?.textContent).toBe("A <img src=x onerror=alert(1)> b c");
    expect(container.querySelector("strong")?.textContent).toBe("b");
    await render(<VisionContent source="An unmatched **marker" />);
    expect(container.querySelector("p")?.textContent).toBe("An unmatched **marker");
    expect(container.querySelector("strong")).toBeNull();
  });

  it("C3: pairs bold spans while preserving a final unmatched marker", async () => {
    const { VisionContent } = await loadVision();
    await render(<VisionContent source={"### **Title**\n#### **Section**\n- **item** directly\n\nBefore **one** and **two** then **literal"} />);
    expect(container.querySelector("h1 strong")?.textContent).toBe("Title");
    expect(container.querySelector("h2 strong")?.textContent).toBe("Section");
    expect(container.querySelector("li")?.textContent).toBe("item directly");
    expect(container.querySelector("li p")).toBeNull();
    expect(container.querySelector("p")?.textContent).toBe("Before one and two then **literal");
    expect([...container.querySelectorAll("p strong")].map((element) => element.textContent)).toEqual(["one", "two"]);
  });

  it.each([VISION_PATH, PAGE_PATH])("C4: %s passes the public claims check", (path) => {
    expect(findClaimViolations(publishedText(path, read(path)))).toEqual([]);
  });

  const claimCells: Array<[string, string[]]> = [
    ["pcc-plans-the-work", ["It does not plan the work."]],
    ["automatic-contributor-payout", ["people will likely get paid when their ip is used", "its developers are paid under the agreements that use it"]],
    ["story-onchain-ip", ["IP mints an NFT that is linked to terms and conditions"]],
    ["escrow-releases-on-evidence", ["frictionless evidence admission means the ability to send hashed sensor data"]],
    ["proof-on-every-job", ["frictionless evidence admission means the ability to send hashed sensor data"]],
    ["bounty-rewards", ["incentives for independent development", "its developers are paid under the agreements that use it"]],
    ["retired-tagline", []],
    ["thesis", []],
  ];

  it.each(claimCells)("C4: preserves the approved %s claim cell", (id, sentences) => {
    const source = read(VISION_PATH);
    const claim = GUARDED_CLAIMS.find((entry) => entry.id === id);
    expect(claim).toBeDefined();
    expect(source).not.toMatch(claim!.pattern);
    for (const sentence of sentences) {
      expect(source.split(sentence).length - 1, sentence).toBe(1);
    }
  });

  it("C5: contains no status labels", () => {
    const source = read(VISION_PATH);
    expect(source).not.toMatch(/\b(?:live|positioning|testnet|preview|demo|roadmap|forbidden)\b/i);
    expect(source).not.toMatch(/not implemented/i);
  });

  it("C7: registers both public surfaces and includes the copy in served-file checks", () => {
    expect(PUBLISHED_SURFACES).toContain(PAGE_PATH);
    expect(PUBLISHED_SURFACES).toContain(VISION_PATH);
    expect(VISION_PATH).toMatch(/\.(md|html|json)$/);
  });

  it("parses only the supported blocks and ends lists at blank or other lines", async () => {
    const { parseVision } = await loadVision();
    const source = "\n### T\n#### S\n- a\n- b\nparagraph\n- c\n\n- d\n#### End\n# literal\n   \n";
    const expected = [
      { type: "h1", text: "T" },
      { type: "h2", text: "S" },
      { type: "list", items: ["a", "b"] },
      { type: "paragraph", text: "paragraph" },
      { type: "list", items: ["c"] },
      { type: "list", items: ["d"] },
      { type: "h2", text: "End" },
      { type: "paragraph", text: "# literal" },
    ];
    expect(parseVision(source)).toEqual(expected);
    expect(parseVision(source)).toEqual(expected);
    expect(parseVision("\n \n")).toEqual([]);
  });
});
