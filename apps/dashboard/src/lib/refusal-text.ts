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
