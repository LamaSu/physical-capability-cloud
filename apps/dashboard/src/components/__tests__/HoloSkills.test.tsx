// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HoloSkills, holoSkillNames } from "../HoloSkills.js";
import { AgentLandingHero } from "../AgentLandingHero.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const ten = [
  "CNC_MILLING", "IMPACT_DRIVING", "AERIAL_SURVEY", "FDM_PRINTING", "FORKLIFT_OPS",
  "LATHE_TURNING", "FREIGHT_TRANSPORT", "ROBOTIC_ASSEMBLY", "MECHANICAL_REPAIR", "LAB_ANALYSIS",
];

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.restoreAllMocks();
});

const mount = async (element: React.ReactElement) => { await act(async () => { root.render(element); }); };

describe("holographic skills", () => {
  it("1 lists all ten tools in order", () => {
    expect(holoSkillNames()).toEqual(ten);
  });

  it("2 omits only the named tool", () => {
    expect(holoSkillNames("ROBOTIC_ASSEMBLY")).toEqual([
      "CNC_MILLING", "IMPACT_DRIVING", "AERIAL_SURVEY", "FDM_PRINTING", "FORKLIFT_OPS",
      "LATHE_TURNING", "FREIGHT_TRANSPORT", "MECHANICAL_REPAIR", "LAB_ANALYSIS",
    ]);
    expect(holoSkillNames("UNKNOWN_TOOL")).toEqual(ten);
  });

  it("3 starts with ten tools by default", async () => {
    await mount(<HoloSkills />);
    expect(container.querySelector("span.hsk-idx")?.textContent).toBe("01 / 10");
    expect(container.querySelector("span.hsk-name")?.textContent).toBe("CNC_MILLING");
  });

  it("4 starts with nine tools without the arm", async () => {
    await mount(<HoloSkills without="ROBOTIC_ASSEMBLY" />);
    expect(container.querySelector("span.hsk-idx")?.textContent).toBe("01 / 09");
    expect(container.querySelector("span.hsk-name")?.textContent).toBe("CNC_MILLING");
  });

  it("5 keeps all ten tools in the hero", async () => {
    await mount(<AgentLandingHero />);
    expect(container.querySelectorAll("div.hsk-wrap")).toHaveLength(1);
    expect(container.querySelector("div.hsk-wrap span.hsk-idx")?.textContent).toBe("01 / 10");
  });
});
