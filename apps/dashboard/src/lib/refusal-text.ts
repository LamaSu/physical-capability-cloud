/** The server's own words for a refusal: its `message`, else its `error`, else null. */
export function refusalText(body: unknown): string | null {
  if (body === null || typeof body !== "object") return null;
  const { message, error } = body as { message?: unknown; error?: unknown };
  if (typeof message === "string" && message.trim()) return message;
  if (typeof error === "string" && error.trim()) return error;
  return null;
}

/** A refusal of the caller (sign-in, right, record or conflict); any other failed status is a server that didn't answer. */
export function isRefusalStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 409;
}

/**
 * What a page may say after one read, from the response alone:
 * - busy: 429, or 503 with Retry-After: the server's words and when to try again.
 * - off: 503 without Retry-After: a part that is switched off or not ready, in the server's words.
 * - refused: any other failed status that carries the server's reason.
 * - unreachable: no answer (fetch threw: pass null), a gateway's answer (502, 504, 520 to 526)
 *   or a failed status whose body carries no reason. The page says it couldn't reach the server.
 * - answered: a 2xx; its body may be empty.
 * Only "answered" may be shown as a number or a list; the other four never read as 0 or empty.
 */
export type ReadOutcome =
  | { kind: "busy"; text: string; retryAt: Date | null }
  | { kind: "off"; text: string }
  | { kind: "refused"; text: string; status: number }
  | { kind: "unreachable"; status: number | null }
  | { kind: "answered"; body: unknown };

export function retryAfterDate(header: string | null, now: number): Date | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return new Date(now + Number(trimmed) * 1000);
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : new Date(at);
}

export async function readOutcome(res: Response | null, now: number = Date.now()): Promise<ReadOutcome> {
  if (res === null) return { kind: "unreachable", status: null };
  if (res.ok) return { kind: "answered", body: await res.json().catch(() => null) };
  const status = res.status;
  if (status === 502 || status === 504 || (status >= 520 && status <= 526)) return { kind: "unreachable", status };
  const text = refusalText(await res.json().catch(() => null));
  if (text === null) return { kind: "unreachable", status };
  const retryHeader = res.headers.get("retry-after");
  if (status === 429 || (status === 503 && retryHeader !== null)) {
    return { kind: "busy", text, retryAt: retryAfterDate(retryHeader, now) };
  }
  if (status === 503) return { kind: "off", text };
  return { kind: "refused", text, status };
}

/** One sentence for a non-answer: the server's words, and for busy when to try again. */
export function outcomeSentence(outcome: Exclude<ReadOutcome, { kind: "answered" }>, what: string): string {
  switch (outcome.kind) {
    case "busy":
      return outcome.retryAt
        ? `${outcome.text} The server is busy; try again after ${outcome.retryAt.toLocaleTimeString()}.`
        : `${outcome.text} The server is busy; try again later.`;
    case "off":
      return `${outcome.text} This part of the server is switched off or not ready.`;
    case "refused":
      return outcome.text;
    case "unreachable":
      return outcome.status === null
        ? `The ${what} can't be reached.`
        : `The ${what} can't be reached (${outcome.status}).`;
  }
}
