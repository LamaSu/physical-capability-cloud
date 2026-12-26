/**
 * Chain reads a caller asks for (`GET /api/escrow/chain/**`): each one costs the server's one
 * account at the chain node, so three bounds hold for all of them together.
 *
 * - An event-log read covers at most MAX_CHAIN_LOG_BLOCKS blocks. A start further back is
 *   refused and the refusal names the smallest allowed start; no start means that start.
 * - The same read asked again within CHAIN_READ_REPEAT_MS gets the last answer, not a new call.
 * - All callers together make at most CHAIN_READS_PER_MINUTE new reads a minute, so the payment
 *   checks the server makes itself (which do not pass through here) keep their part.
 */
import { getPublicClient } from "../contracts/escrow-client.js";
import { BoundedStore } from "./bounded-store.js";

/** The block span one log query may cover: the span common node providers allow per query. */
export const MAX_CHAIN_LOG_BLOCKS = 10_000n;
/** How long the last answer to the same read is given again: a page polling every few seconds costs one call. */
export const CHAIN_READ_REPEAT_MS = 5_000;
/** New chain reads a minute for all callers together: ten a second, far above what pages and tools make. */
export const CHAIN_READS_PER_MINUTE = 600;
/** Answers kept for repeats; each is small and lives CHAIN_READ_REPEAT_MS. */
export const CHAIN_READ_ANSWERS_KEPT = 1_000;
const WINDOW_MS = 60_000;

export type ChainReadRefusal =
  | { status: 503; retryAfterSeconds: number; body: { error: "chain_reads_busy"; message: string; retry_after_seconds: number } }
  | { status: 400; body: { error: "block_range_too_large"; message: string; smallest_from_block: string; latest_block: string } }
  | { status: 400; body: { error: "invalid_from_block"; message: string } }
  | { status: 503; retryAfterSeconds: number; body: { error: "chain_node_unavailable"; message: string; retry_after_seconds: number } };

/** Seconds a caller waits before asking again when the chain node did not answer: a short outage, not a limit. */
export const CHAIN_NODE_RETRY_SECONDS = 5;

let latestBlockReader: () => Promise<bigint> = () => getPublicClient().getBlockNumber();
let now: () => number = () => Date.now();
let windowStart = 0;
let windowCount = 0;
let answers = new BoundedStore<string, unknown>("chain read answers", {
  maxEntries: CHAIN_READ_ANSWERS_KEPT, maxBytes: 8 * 1024 * 1024, ttlMs: CHAIN_READ_REPEAT_MS,
}, () => now());

function reserve(): ChainReadRefusal | null {
  const t = now();
  if (t - windowStart >= WINDOW_MS) {
    windowStart = t;
    windowCount = 0;
  }
  if (windowCount >= CHAIN_READS_PER_MINUTE) {
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + WINDOW_MS - t) / 1000));
    return {
      status: 503,
      retryAfterSeconds,
      body: {
        error: "chain_reads_busy",
        message: `The chain node's reads for this minute are used. Try again in ${retryAfterSeconds} seconds.`,
        retry_after_seconds: retryAfterSeconds,
      },
    };
  }
  windowCount++;
  return null;
}

/**
 * Answers `key` from the last answer when it is younger than CHAIN_READ_REPEAT_MS, else counts
 * one read and makes it. `keep` decides which answers may be given again (a failure is not).
 */
export async function guardedChainRead<T>(
  key: string,
  read: () => Promise<T>,
  keep: (answer: T) => boolean = () => true,
): Promise<{ ok: true; answer: T } | { ok: false; refusal: ChainReadRefusal }> {
  if (answers.has(key)) return { ok: true, answer: answers.get(key) as T };
  const refused = reserve();
  if (refused) return { ok: false, refusal: refused };
  const answer = await read();
  if (keep(answer)) {
    try { answers.set(key, answer); } catch { /* a full store only means no repeat answer */ }
  }
  return { ok: true, answer };
}

/** The start block of an event-log read, or the refusal naming the smallest allowed start. */
export async function eventLogStart(
  fromBlockText: string | undefined,
): Promise<{ ok: true; fromBlock: bigint } | { ok: false; refusal: ChainReadRefusal }> {
  let asked: bigint | undefined;
  if (fromBlockText !== undefined && fromBlockText !== "") {
    if (!/^\d{1,20}$/.test(fromBlockText)) {
      return { ok: false, refusal: { status: 400, body: { error: "invalid_from_block", message: "fromBlock must be a whole block number." } } };
    }
    asked = BigInt(fromBlockText);
  }
  // Kept as text: the answer store measures answers as JSON.
  let read: Awaited<ReturnType<typeof guardedChainRead<string>>>;
  try {
    read = await guardedChainRead("latest-block", async () => (await latestBlockReader()).toString());
  } catch {
    return {
      ok: false,
      refusal: {
        status: 503,
        retryAfterSeconds: CHAIN_NODE_RETRY_SECONDS,
        body: {
          error: "chain_node_unavailable",
          message: "The chain node did not answer the latest block number; try again shortly.",
          retry_after_seconds: CHAIN_NODE_RETRY_SECONDS,
        },
      },
    };
  }
  if (!read.ok) return read;
  const latest = { answer: BigInt(read.answer) };
  const smallest = latest.answer > MAX_CHAIN_LOG_BLOCKS ? latest.answer - MAX_CHAIN_LOG_BLOCKS : 0n;
  if (asked === undefined) return { ok: true, fromBlock: smallest };
  if (asked < smallest) {
    return {
      ok: false,
      refusal: {
        status: 400,
        body: {
          error: "block_range_too_large",
          message: `One event read covers at most ${MAX_CHAIN_LOG_BLOCKS} blocks; start at block ${smallest} or later.`,
          smallest_from_block: smallest.toString(),
          latest_block: latest.answer.toString(),
        },
      },
    };
  }
  return { ok: true, fromBlock: asked };
}

/** Sends a refusal, with Retry-After when it has one. */
export function sendChainReadRefusal(
  reply: { header: (k: string, v: string) => unknown; status: (code: number) => { send: (body: unknown) => unknown } },
  refusal: ChainReadRefusal,
): unknown {
  if ("retryAfterSeconds" in refusal) reply.header("Retry-After", String(refusal.retryAfterSeconds));
  return reply.status(refusal.status).send(refusal.body);
}

/** Test-only: a stand-in for the node's latest block and the clock; resets every count. */
export function __setChainReadGuardForTest(opts: { latestBlock?: () => Promise<bigint>; now?: () => number } = {}): void {
  latestBlockReader = opts.latestBlock ?? (() => getPublicClient().getBlockNumber());
  now = opts.now ?? (() => Date.now());
  windowStart = 0;
  windowCount = 0;
  answers = new BoundedStore<string, unknown>("chain read answers", {
    maxEntries: CHAIN_READ_ANSWERS_KEPT, maxBytes: 8 * 1024 * 1024, ttlMs: CHAIN_READ_REPEAT_MS,
  }, () => now());
}
