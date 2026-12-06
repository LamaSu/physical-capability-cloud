import { describe, it, expect } from "vitest";
import { navGroups } from "../nav-config.js";

describe("navGroups", () => {
  const items = navGroups.flatMap((group) => group.items);

  it("points Dashboard to /dashboard", () => {
    expect(items.find((item) => item.label === "Dashboard")?.path).toBe("/dashboard");
  });

  it("has no item pointing to the root path", () => {
    expect(items.some((item) => item.path === "/")).toBe(false);
  });
});
