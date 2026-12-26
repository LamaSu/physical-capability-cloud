/**
 * Chain reads a caller asks for (`GET /api/escrow/chain/**`): each one costs the server's one
 * account at the chain node, so three bounds hold for all of them together.
 *
 * - An event-log read covers at most MAX_CHAIN_LOG_BLOCKS blocks. A start further back is
 *   refused and the refusal names the smallest allowed start; no start means that start.
 * - The same read asked again within CHAIN_READ_REPEAT_MS gets the last answer, not a new call.
 * - All callers together make at most CHAIN_READS_PER_MINUTE new reads a minute, so the payment
 *   checks the server makes itself (which do not pass through here) keep their part.
 * - The same read asked while it is still running joins it: one call, one count, one answer.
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
  | { status: 400; body: { error: "invalid_block_range"; message: string; from_block?: string; to_block?: string } }
  | { status: 503; retryAfterSeconds: number; body: { error: "chain_node_unavailable"; message: string; retry_after_seconds: number } };

/** Seconds a caller waits before asking again when the chain node did not answer: a short outage, not a limit. */
export const CHAIN_NODE_RETRY_SECONDS = 5;

let latestBlockReader: () => Promise<bigint> = () => getPublicClient().getBlockNumber();
let now: () => number = () => Date.now();
let windowStart = 0;
let windowCount = 0;
/** Reads still running, by key: a second caller of the same read joins the first. */
const running = new Map<string, Promise<unknown>>();
/** The block an escrow was made in, when the server knows it; the history ends there. */
let creationBlockOf: (address: string) => bigint | undefined = () => undefined;
let answers = new BoundedStore<string, unknown>("chain read answers", {
  maxEntries: CHAIN_READ_ANSWERS_KEPT, maxBytes: 8 * 1024 * 1024, ttlMs: CHAIN_READ_REPEAT_MS,
}, () => now());

function reserve(): ChainReadRefusal | null {
  const t = now();
  // A time before the window's start (the clock was set back) begins a new window.
  if (t < windowStart || t - windowStart >= WINDOW_MS) {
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
  const joined = running.get(key);
  if (joined) return { ok: true, answer: (await joined) as T };
  const refused = reserve();
  if (refused) return { ok: false, refusal: refused };
  // Started on the next tick, so `running` holds the call before a read that throws at once can end it.
  const call = (async () => {
    await Promise.resolve();
    try {
      const answer = await read();
      if (keep(answer)) {
        try { answers.set(key, answer); } catch { /* a full store only means no repeat answer */ }
      }
      return answer;
    } finally {
      running.delete(key);
    }
  })();
  running.set(key, call);
  return { ok: true, answer: await call };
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
  const read = await latestBlock();
  if (!read.ok) return read;
  const latest = { answer: read.latest };
  const smallest = smallestStart(latest.answer);
  if (asked === undefined) return { ok: true, fromBlock: smallest };
  if (asked < smallest) return { ok: false, refusal: rangeTooLarge(smallest, latest.answer) };
  return { ok: true, fromBlock: asked };
}

/** The smallest start whose read, both ends included, holds at most MAX_CHAIN_LOG_BLOCKS blocks up to `upper`. */
function smallestStart(upper: bigint): bigint {
  return upper >= MAX_CHAIN_LOG_BLOCKS ? upper - MAX_CHAIN_LOG_BLOCKS + 1n : 0n;
}

function rangeTooLarge(smallest: bigint, upper: bigint): ChainReadRefusal {
  return {
    status: 400,
    body: {
      error: "block_range_too_large",
      message: `One event read covers at most ${MAX_CHAIN_LOG_BLOCKS} blocks; start at block ${smallest} or later.`,
      smallest_from_block: smallest.toString(),
      latest_block: upper.toString(),
    },
  };
}

/** The node's latest block, counted and repeated like every guarded read, or the refusal naming the node. */
async function latestBlock(): Promise<{ ok: true; latest: bigint } | { ok: false; refusal: ChainReadRefusal }> {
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
  return { ok: true, latest: BigInt(read.answer) };
}

/** One piece of an escrow's event history: the blocks it covers and where the next earlier piece ends. */
export interface EventLogPiece {
  fromBlock: bigint;
  /** Fixed: the read asks the node for exactly this upper end, so a cached latest block cannot widen it. */
  toBlock: bigint;
  /** The block the escrow was made in, when the server knows it. */
  creationBlock: bigint | null;
  /** True when this piece reaches the escrow's creation block (or block 0): nothing earlier exists. */
  complete: boolean;
  /** The upper end to ask for the next earlier piece, or null when the history is complete. */
  nextToBlock: bigint | null;
  /** Where the next later piece begins, or null when this piece ends at the newest block. */
  nextFromBlock: bigint | null;
  /** The node's newest block when this piece was decided. */
  latestBlock: bigint;
  /** True for an empty look: nothing new since the caller's last read; no node call is made. */
  empty: boolean;
}

const BLOCK_TEXT = /^\d{1,20}$/;

/**
 * The piece of `address`'s event history a read covers. `toBlock` defaults to the node's latest
 * block; `fromBlock` defaults to MAX_CHAIN_LOG_BLOCKS below it, but never before the block the
 * escrow was made in when the server knows it. A start block alone that lies further back than one
 * piece (the way installed tools page through history) gets the piece that begins there, with
 * `complete` false and `nextFromBlock` naming where the next one begins; a start and an end too
 * far apart are refused.
 */
export async function eventLogPiece(
  address: string,
  fromBlockText: string | undefined,
  toBlockText: string | undefined,
): Promise<{ ok: true; piece: EventLogPiece } | { ok: false; refusal: ChainReadRefusal }> {
  const parse = (text: string | undefined, name: "fromBlock" | "toBlock"): bigint | undefined | ChainReadRefusal => {
    if (text === undefined || text === "") return undefined;
    if (!BLOCK_TEXT.test(text)) {
      return name === "fromBlock"
        ? { status: 400, body: { error: "invalid_from_block", message: "fromBlock must be a whole block number." } }
        : { status: 400, body: { error: "invalid_block_range", message: "toBlock must be a whole block number." } };
    }
    return BigInt(text);
  };
  const askedFrom = parse(fromBlockText, "fromBlock");
  if (typeof askedFrom === "object") return { ok: false, refusal: askedFrom };
  const askedTo = parse(toBlockText, "toBlock");
  if (typeof askedTo === "object") return { ok: false, refusal: askedTo };
  const read = await latestBlock();
  if (!read.ok) return read;
  // A reversed pair. A start one past the end asked for, or past the newest block (a saved place
  // that the node hasn't reached yet) without an end asked for below the newest block, is the question of a reader that follows the log when nothing
  // new has come: an empty look, answered with the bounds as asked (an end past the newest block
  // answers as the newest block: blocks that don't exist yet are not called complete) and the
  // caller's start kept as the block to ask from next time. Every other reversed pair is refused by
  // name with both numbers. The tool and the command line pass such a pair on to here.
  const upper = askedTo === undefined || askedTo > read.latest ? read.latest : askedTo;
  if (askedFrom !== undefined && askedFrom > upper) {
    if (askedFrom === upper + 1n || (askedFrom > read.latest && (askedTo === undefined || askedTo >= read.latest))) {
      return {
        ok: true,
        piece: {
          fromBlock: askedFrom, toBlock: upper, creationBlock: creationBlockOf(address.toLowerCase()) ?? null,
          complete: true, nextToBlock: null, nextFromBlock: askedFrom, latestBlock: read.latest, empty: true,
        },
      };
    }
    const endName = askedTo === undefined || askedTo > read.latest ? "the newest block" : "toBlock";
    return {
      ok: false,
      refusal: {
        status: 400,
        body: {
          error: "invalid_block_range",
          message: `fromBlock ${askedFrom} is after ${endName} ${upper}. Ask with fromBlock at most ${upper + 1n}; ` +
            `fromBlock ${upper + 1n} is an empty look that names the block to ask from next time.`,
          from_block: askedFrom.toString(),
          to_block: upper.toString(),
        },
      },
    };
  }
  let toBlock = upper;
  const creationBlock = creationBlockOf(address.toLowerCase()) ?? null;
  const floor = creationBlock ?? 0n;
  const smallest = smallestStart(toBlock);
  let fromBlock: bigint;
  let forward = false;
  if (askedFrom === undefined) {
    fromBlock = smallest > floor ? smallest : floor;
  } else if (askedFrom < smallest && askedTo === undefined) {
    // A start alone, further back than one piece: the piece that begins there.
    fromBlock = askedFrom;
    toBlock = askedFrom + MAX_CHAIN_LOG_BLOCKS - 1n;
    forward = true;
  } else if (askedFrom < smallest) {
    return { ok: false, refusal: rangeTooLarge(smallest, toBlock) };
  } else {
    fromBlock = askedFrom;
  }
  if (fromBlock > toBlock) {
    return { ok: false, refusal: { status: 400, body: { error: "invalid_block_range", message: "fromBlock must not be after toBlock." } } };
  }
  const reachesFloor = fromBlock <= floor;
  const complete = reachesFloor && !forward;
  return {
    ok: true,
    piece: {
      fromBlock, toBlock, creationBlock, complete,
      nextToBlock: reachesFloor ? null : fromBlock - 1n,
      nextFromBlock: toBlock < read.latest ? toBlock + 1n : null,
      latestBlock: read.latest, empty: false,
    },
  };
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
export function __setChainReadGuardForTest(opts: { latestBlock?: () => Promise<bigint>; now?: () => number; creationBlock?: (address: string) => bigint | undefined } = {}): void {
  latestBlockReader = opts.latestBlock ?? (() => getPublicClient().getBlockNumber());
  now = opts.now ?? (() => Date.now());
  windowStart = 0;
  windowCount = 0;
  answers = new BoundedStore<string, unknown>("chain read answers", {
    maxEntries: CHAIN_READ_ANSWERS_KEPT, maxBytes: 8 * 1024 * 1024, ttlMs: CHAIN_READ_REPEAT_MS,
  }, () => now());
  running.clear();
  creationBlockOf = opts.creationBlock ?? (() => undefined);
}
