import { describe, expect, it } from "vitest";
import { leastRecentlyUsedOf, placeForNewcomer, type PlaceHolder } from "../services/fair-place.js";

const e = (key: string, network: string, lastUsed: number, busy = false): PlaceHolder<string> => ({ key, network, lastUsed, busy });

describe("the place a full store gives a newcomer", () => {
  it("comes from the network that holds the most, its least recently used entry", () => {
    const entries = [e("a1", "A", 5), e("a2", "A", 1), e("a3", "A", 9), e("b1", "B", 0)];
    expect(placeForNewcomer(entries, "C")?.key).toBe("a2");
  });

  it("comes from the newcomer's own network when it holds as many as any other", () => {
    const entries = [e("a1", "A", 0), e("a2", "A", 1), e("c1", "C", 5), e("c2", "C", 7)];
    expect(placeForNewcomer(entries, "C")?.key).toBe("c1");
  });

  it("on a tie between other networks, takes the oldest entry", () => {
    expect(placeForNewcomer([e("a1", "A", 4), e("b1", "B", 2)], "C")?.key).toBe("b1");
  });

  it("chooses an entry with a call in flight only when no other entry of that network can be", () => {
    const entries = [e("a1", "A", 0, true), e("a2", "A", 3), e("b1", "B", 1)];
    expect(placeForNewcomer(entries, "C")?.key).toBe("a2");
    expect(leastRecentlyUsedOf([e("a1", "A", 0, true), e("a2", "A", 3, true)], "A")?.key).toBe("a1");
  });

  it("counts places that can't end, and gives none when nothing but such places is left", () => {
    expect(placeForNewcomer([e("a1", "A", 0)], "B", new Map([["B", 3]]))?.key).toBe("a1");
    expect(placeForNewcomer([e("a1", "A", 0), e("b1", "B", 1)], "C", new Map([["B", 4]]))?.key).toBe("b1");
    expect(placeForNewcomer([], "C", new Map([["A", 100]]))).toBeNull();
  });

  it("weighs each entry by what it holds when a size is given: the network holding the most bytes gives", () => {
    const entries: PlaceHolder<string>[] = [
      { key: "a1", network: "A", lastUsed: 0, size: 10 }, { key: "a2", network: "A", lastUsed: 1, size: 10 },
      { key: "b1", network: "B", lastUsed: 2, size: 500 },
    ];
    expect(placeForNewcomer(entries, "C")?.key).toBe("b1");
  });
});
