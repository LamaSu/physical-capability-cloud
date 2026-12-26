import { authorizedFetch } from "./authorized-fetch.js";
import { onIdentityChange } from "../stores/auth-store.js";
export { refusalText } from "./refusal-text.js";

/**
 * One read of GET /api/operator/work for every view that needs it (the Inbox, the Approvals
 * tab, the process-log page's machine list). Calls made while a read is in flight share that
 * read, so views that refresh together cost one call; a refresh after it ends asks again.
 */
export const OPERATOR_WORK_PATH = "/api/operator/work?limit=200";

export interface OperatorWorkResponse {
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
}

type Fetcher = (path: string, init?: RequestInit) => Promise<{ status: number; json(): Promise<unknown> }>;

let flight: { key: number; controller: AbortController; read: Promise<{ status: number; body: unknown }> } | null = null;
let identityKey = 0;

/** Forget the read in flight (a new sign-in, or a decision that changed the list). */
export function forgetOperatorWork(): void {
  flight?.controller.abort();
  flight = null;
  identityKey += 1;
}

/** The next read asks the server again; a read in flight still answers its own callers. */
export function staleOperatorWork(): void {
  flight = null;
}

// A read never outlives the identity that made it.
onIdentityChange(forgetOperatorWork);

export function readOperatorWork(fetcher: Fetcher = authorizedFetch): Promise<OperatorWorkResponse> {
  if (!flight || flight.key !== identityKey) {
    const controller = new AbortController();
    const entry = {
      key: identityKey,
      controller,
      read: (async () => {
        const res = await fetcher(OPERATOR_WORK_PATH, { cache: "no-store", signal: controller.signal });
        let body: unknown = null;
        try { body = await res.json(); } catch { body = null; }
        return { status: res.status, body };
      })(),
    };
    const settle = () => { if (flight === entry) flight = null; };
    entry.read.then(settle, settle);
    flight = entry;
  }
  return flight!.read.then(({ status, body }) => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  }));
}

export interface PendingApproval {
  id: string;
  kernelId: string | null;
  capabilityType: string;
  submittedAt: string | null;
}

const APPROVE_ROUTE = /^\/api\/operator\/approvals\/([^/]+)\/approve$/;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";

/**
 * The pending approvals in an operator-work answer: every item waiting on the caller that
 * carries an approve action (an approval of its own, or one folded into its kernel job).
 */
export function pendingApprovalsOf(body: unknown): PendingApproval[] | null {
  if (!isRecord(body) || body.schemaId !== "pcc.operator-work/v1" || !Array.isArray(body.items)) return null;
  const out: PendingApproval[] = [];
  const seen = new Set<string>();
  for (const item of body.items) {
    if (!isRecord(item) || item.phase !== "awaiting_me" || !Array.isArray(item.actions)) continue;
    for (const action of item.actions) {
      if (!isRecord(action) || action.op !== "approve" || !isRecord(action.route)) continue;
      const m = typeof action.route.path === "string" ? APPROVE_ROUTE.exec(action.route.path) : null;
      let id: string | null = null;
      // A segment that is not valid percent-encoding is skipped, never the whole list.
      try { id = m ? decodeURIComponent(m[1]!) : null; } catch { id = null; }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        kernelId: typeof item.kernelId === "string" ? item.kernelId : null,
        capabilityType: typeof item.capabilityType === "string" && item.capabilityType ? item.capabilityType : "unknown capability",
        submittedAt: typeof item.postedAt === "string" ? item.postedAt : null,
      });
    }
  }
  return out;
}

/** The caller's kernels in an operator-work answer, or null when the answer has none listed. */
export function workKernelsOf(body: unknown): Array<{ kernelId: string; name: string | null }> | null {
  if (!isRecord(body) || !Array.isArray(body.kernels)) return null;
  return body.kernels.flatMap((k) => isRecord(k) && typeof k.kernelId === "string" && k.kernelId
    ? [{ kernelId: k.kernelId, name: typeof k.name === "string" && k.name ? k.name : null }]
    : []);
}
