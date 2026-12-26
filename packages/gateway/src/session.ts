/**
 * Session manager — one UserAgent per browser session (identified by session ID).
 * Sessions auto-expire after inactivity.
 */

import { v4 as uuid } from "uuid";

export interface GatewaySession {
  id: string;
  createdAt: number;
  lastActive: number;
}

const sessions = new Map<string, GatewaySession>();
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

// Entries are bounded by MAX_SESSIONS and age by SESSION_TTL_MS; a full store
// refuses a new session and never drops a live one.
const MAX_SESSIONS = 10_000;

export class SessionStoreFullError extends Error {
  readonly code = "session_store_full";
  constructor() {
    super("The session store is full; try again later.");
    this.name = "SessionStoreFullError";
  }
}

function pruneExpired(now = Date.now()): void {
  for (const [id, session] of sessions) {
    if (now - session.lastActive > SESSION_TTL_MS) sessions.delete(id);
  }
}

/** Stores a new session, or throws SessionStoreFullError and stores nothing. */
export function createSession(): GatewaySession {
  if (sessions.size >= MAX_SESSIONS) {
    pruneExpired();
    if (sessions.size >= MAX_SESSIONS) throw new SessionStoreFullError();
  }
  const session: GatewaySession = {
    id: uuid(),
    createdAt: Date.now(),
    lastActive: Date.now(),
  };
  sessions.set(session.id, session);
  return session;
}

export function getSession(id: string): GatewaySession | undefined {
  const session = sessions.get(id);
  if (session) {
    session.lastActive = Date.now();
  }
  return session;
}

/**
 * The session a request names in X-PCC-Session, when it exists. Otherwise a
 * session for this request alone, which is not stored: its id is sent to
 * nobody, so storing it would only hold memory. Requests therefore never grow
 * the store; only createSession does.
 */
export function getOrCreateSession(id?: string): GatewaySession {
  if (id) {
    const existing = getSession(id);
    if (existing) return existing;
  }
  const now = Date.now();
  return { id: uuid(), createdAt: now, lastActive: now };
}

/** Test-only: how many sessions are stored, and empty the store. */
export function __storedSessionCount(): number {
  return sessions.size;
}
export function __clearSessions(): void {
  sessions.clear();
}

// Cleanup expired sessions periodically
setInterval(() => {
  pruneExpired();
}, 60_000);
