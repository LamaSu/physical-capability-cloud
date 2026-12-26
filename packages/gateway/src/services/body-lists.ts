/**
 * Lists in a request body are measured before a schema reads them: zod 3 still reads every
 * element of a list that is already too long, and reports a fault for each. An answer about a
 * body names at most MAX_NAMED_FAULTS faults.
 */

/** The most faults one answer about a body names. */
export const MAX_NAMED_FAULTS = 10;

export interface OverlongList {
  /** The list's place in the body, its keys joined by dots. */
  path: string;
  max: number;
  length: number;
}

/**
 * The first list of `body` that holds more elements than its limit, or null. `limits` gives each
 * list by its place (keys joined by dots, such as `schedule.segments`; `*` stands for every element of
 * a list, such as `units.*.measures`) and the most elements it may hold. A list is walked by `*` only
 * after it is measured, so name a list before the lists inside its elements. The answer's `path`
 * names the list itself, with the element's index in place of `*`.
 */
export function overlongList(body: unknown, limits: Readonly<Record<string, number>>): OverlongList | null {
  for (const [path, max] of Object.entries(limits)) {
    const found = overlongAt(body, path.split("."), [], max);
    if (found) return found;
  }
  return null;
}

function overlongAt(value: unknown, keys: readonly string[], at: readonly string[], max: number): OverlongList | null {
  if (keys.length === 0) return Array.isArray(value) && value.length > max ? { path: at.join("."), max, length: value.length } : null;
  const [key, ...rest] = keys;
  if (key === "*") {
    if (!Array.isArray(value)) return null;
    for (let i = 0; i < value.length; i++) {
      const found = overlongAt(value[i], rest, [...at, String(i)], max);
      if (found) return found;
    }
    return null;
  }
  const next = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
  return overlongAt(next, rest, [...at, key], max);
}

/** The sentence for a list over its limit. */
export function overlongListMessage(list: OverlongList): string {
  return `${list.path} holds at most ${list.max} entries; this one holds ${list.length}. Send at most ${list.max}.`;
}

/** The faults an answer names: the first MAX_NAMED_FAULTS. */
export function namedFaults<T>(issues: readonly T[]): T[] {
  return issues.slice(0, MAX_NAMED_FAULTS);
}
