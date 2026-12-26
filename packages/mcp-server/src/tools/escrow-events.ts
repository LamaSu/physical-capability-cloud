/**
 * pcc_get_escrow_events and `pcc escrow events`: the gateway answers one piece of an escrow's
 * event history at a time (a bounded block range) and says where the next earlier piece ends.
 * This reads back piece by piece, at most MAX_EVENT_PIECES pieces for one question, and says
 * plainly when it stopped before the beginning.
 */

/** Pieces read back for one question: enough for a long history, bounded so one question stays cheap. */
export const MAX_EVENT_PIECES = 20;

/** How to read an escrow's history and what an answer says: the same words in every served copy. */
export const ESCROW_HISTORY_READING =
  "`complete` means the window asked for was read down to its beginning (the escrow's creation or the fromBlock asked for), not everything up to now; `latestBlock` names the newest block at the time of reading and `chainId` the network. To read on backwards while complete is false, keep fromBlock (if you gave one) and pass nextToBlock as toBlock. Later events are asked for from nextFromBlock: fromBlock one past toBlock, or past the newest block without a toBlock below it, is an empty look that names the block to ask from next time; any other fromBlock after toBlock is refused. This is what the chain's log says for these blocks; by itself it doesn't prove that a payment is final or that work was done.";

export const ESCROW_EVENTS_DESCRIPTION =
  "Get the on-chain event log for an escrow contract by address (Funded, MilestoneReleased, Disputed, EvidenceSubmitted, etc.). " +
  "The gateway answers bounded block ranges; this tool reads back piece by piece from the newest block (or from toBlock), " +
  `at most ${MAX_EVENT_PIECES} pieces, down to fromBlock or the escrow's creation. ` +
  ESCROW_HISTORY_READING + " Read-only chain query.";

interface EventPiece {
  events: unknown[];
  fromBlock: string;
  toBlock: string;
  complete: boolean;
  earlierMayExist?: boolean;
  nextToBlock: string | null;
  nextFromBlock?: string | null;
  chainId?: number;
  latestBlock?: string;
}

export interface EscrowHistory {
  events: unknown[];
  fromBlock: string | null;
  toBlock: string | null;
  /** True when the window asked for was read down to its beginning (or to the fromBlock asked for); not "everything up to now". */
  complete: boolean;
  pieces: number;
  /** Where to continue when the reading stopped before the beginning; null when complete. */
  nextToBlock: string | null;
  /** Where the next later piece begins, past the newest block read; null when the newest block was read. */
  nextFromBlock: string | null;
  /** The network, as the gateway names it. */
  chainId: number | null;
  /** The newest block when the first piece was read. */
  latestBlock: string | null;
  note?: string;
}

/** One piece as the whole answer: the gateway's empty look (or its refusal, thrown by fetchPiece). */
function onePiece(answer: unknown): EscrowHistory {
  if (!isPiece(answer)) {
    throw new Error("The gateway's event answer does not name the blocks it covers; it cannot be paged.");
  }
  return {
    events: answer.events, fromBlock: answer.fromBlock, toBlock: answer.toBlock, complete: answer.complete, pieces: 1,
    nextToBlock: answer.complete ? null : answer.nextToBlock,
    nextFromBlock: typeof answer.nextFromBlock === "string" ? answer.nextFromBlock : null,
    chainId: typeof answer.chainId === "number" ? answer.chainId : null,
    latestBlock: typeof answer.latestBlock === "string" ? answer.latestBlock : null,
  };
}

function isPiece(v: unknown): v is EventPiece {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return Array.isArray(p.events) && typeof p.fromBlock === "string" && typeof p.toBlock === "string"
    && typeof p.complete === "boolean" && (p.nextToBlock === null || typeof p.nextToBlock === "string");
}

/**
 * Reads `address`'s history from `toBlock` (default: the newest block) back to `fromBlock`
 * (default: the beginning), newest piece first; the events come back oldest first.
 */
export async function readEscrowHistory(
  fetchPiece: (query: { fromBlock?: string; toBlock?: string }) => Promise<unknown>,
  opts: { fromBlock?: string; toBlock?: string } = {},
): Promise<EscrowHistory> {
  for (const name of ["fromBlock", "toBlock"] as const) {
    const text = opts[name];
    if (text !== undefined && text !== "" && !/^\d{1,20}$/.test(text)) {
      throw new Error(`${name} must be a whole block number.`);
    }
  }
  const floor = opts.fromBlock !== undefined && opts.fromBlock !== "" ? BigInt(opts.fromBlock) : null;
  const pieces: EventPiece[] = [];
  let toBlock = opts.toBlock !== undefined && opts.toBlock !== "" ? opts.toBlock : undefined;
  // A reversed pair is decided by the gateway: an empty look, or a refusal naming both blocks.
  if (floor !== null && toBlock !== undefined && floor > BigInt(toBlock)) {
    return onePiece(await fetchPiece({ fromBlock: opts.fromBlock, toBlock }));
  }
  let reachedFloor = false;
  let refusedAt: string | null = null;
  while (pieces.length < MAX_EVENT_PIECES) {
    let answer: unknown;
    try {
      answer = await fetchPiece({ toBlock });
    } catch (err) {
      // The first piece's refusal is the answer; a later one keeps what was already read.
      if (pieces.length === 0) throw err;
      refusedAt = err instanceof Error ? err.message : String(err);
      break;
    }
    if (!isPiece(answer)) {
      throw new Error("The gateway's event answer does not name the blocks it covers; it cannot be paged.");
    }
    // A fromBlock past the newest block read: the pair as asked goes to the gateway, which decides,
    // so the answer and its words are the route's.
    if (pieces.length === 0 && floor !== null && floor > BigInt(answer.toBlock)) {
      return onePiece(await fetchPiece({ fromBlock: opts.fromBlock, ...(toBlock !== undefined ? { toBlock } : {}) }));
    }
    pieces.push(answer);
    if (floor !== null && BigInt(answer.fromBlock) <= floor) { reachedFloor = true; break; }
    if (answer.complete || answer.nextToBlock === null) break;
    toBlock = answer.nextToBlock;
  }
  const last = pieces[pieces.length - 1];
  const events: unknown[] = [];
  for (let i = pieces.length - 1; i >= 0; i--) {
    for (const e of pieces[i].events) {
      const block = (e as { blockNumber?: unknown })?.blockNumber;
      if (floor !== null && typeof block === "number" && BigInt(block) < floor) continue;
      events.push(e);
    }
  }
  const complete = reachedFloor || last.complete || last.nextToBlock === null;
  return {
    events,
    fromBlock: reachedFloor && floor !== null ? floor.toString() : last.fromBlock,
    toBlock: pieces[0].toBlock,
    complete,
    pieces: pieces.length,
    nextToBlock: complete ? null : last.nextToBlock,
    nextFromBlock: typeof pieces[0].nextFromBlock === "string" ? pieces[0].nextFromBlock : null,
    chainId: typeof pieces[0].chainId === "number" ? pieces[0].chainId : null,
    latestBlock: typeof pieces[0].latestBlock === "string" ? pieces[0].latestBlock : null,
    ...(complete ? {} : refusedAt !== null ? {
      note: `Stopped after ${pieces.length} pieces before the beginning of the history because the gateway refused the next one (${refusedAt}); earlier events may exist. Ask again with toBlock=${last.nextToBlock} to continue.`,
    } : {
      note: `Stopped after ${MAX_EVENT_PIECES} pieces before the beginning of the history; earlier events may exist. Ask again with toBlock=${last.nextToBlock} to continue.`,
    }),
  };
}
