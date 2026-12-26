/**
 * What the server's own wallet and its paid accounts do on somebody's call, and who may ask for it.
 *
 * One rule for all of it: only the administrator, or a caller for an order of its own, and every
 * spend that opens something new counts against a limit per caller and a limit for all callers
 * together. Settling an order that already exists (paying finished work) is not limited here: it
 * moves money that is already owed.
 *
 * SERVER_SPEND_INVENTORY names every place in the gateway that signs, sends a transaction, or orders
 * at a paid service, with the rule each one follows. The inventory test walks the gateway's write
 * sites and paid-account reads and fails for one that has no entry here.
 *
 * The limits are the operator's: PCC_SERVER_SPEND_PER_CALLER and PCC_SERVER_SPEND_ALL (counts) per
 * PCC_SERVER_SPEND_WINDOW_MS. When one of them is missing or not a whole number above zero, every
 * limited spend is refused by name; there is no default.
 */

/**
 * - "admin": only the administrator.
 * - "own_order": the caller for an order of its own (the job's buyer or its kernel's proven operator), or the administrator.
 * - "worker": no caller; a background worker of the server runs it on the server's own records.
 *
 * - "settlement": a key holding the settlement scope, or the administrator. The scope checker refuses
 *   everybody else (the operator scope and "*" included); only a key made for a proven wallet on
 *   PCC_SETTLEMENT_OPERATORS holds it, and only while that wallet stays on the list
 *   (middleware/scope-checker.ts, settlementGrantFor and getCallerScopes).
 *
 * One more value records a place that does not follow the one rule yet, so it stays visible:
 * - "open": any signed-in caller, or anybody, within that route's own limits.
 */
export type ServerSpendRule = "admin" | "own_order" | "worker" | "settlement" | "open";

export interface ServerSpendEntry {
  /** Stable name, also the limit's counter key. */
  readonly id: string;
  readonly what: string;
  readonly rule: ServerSpendRule;
  /**
   * Whether a call counts against a limit: the per-caller and all-callers server-spend limits under
   * this entry's id, or, for an entry that names `paidCallPlaces`, the paid-call budget under those places.
   */
  readonly limited: boolean;
  /**
   * The places of the paid-call budget (services/paid-call-budget.ts, PAID_CALL_LIMITS) this entry
   * counts under instead of the server-spend limits. That budget has limits of its own and needs no setting.
   */
  readonly paidCallPlaces?: readonly string[];
  /**
   * For an entry that is neither limited nor the administrator's, a worker's or behind the right to
   * settle: why a call on somebody's request costs the server nothing.
   */
  readonly costsNothingBecause?: string;
  /**
   * Where a caller without the right is refused: "scope" when the scope checker already refuses
   * everybody but the administrator, or everybody but the administrator and a settlement key for a
   * "settlement" entry (an "admin" route checks again), "route" when only the route can tell
   * (an order is the server's to pay only when its kernel takes no buyer funding).
   */
  readonly refusedBy?: "scope" | "route";
  /** The routes that reach it on somebody's call. A worker has none. */
  readonly routes: ReadonlyArray<{ readonly method: string; readonly path: string }>;
  /**
   * The sites, as `file#enclosing` the way the write scanner names a signing call, or
   * `file#env:NAME` for a read of a paid service's account key. Paths are relative to packages/gateway/src.
   */
  readonly sites: readonly string[];
}

const ESCROW_RELAY = [
  { method: "POST", path: "/api/escrow/chain/:address/fund" },
  { method: "POST", path: "/api/escrow/chain/:address/release/:milestoneIndex" },
  { method: "POST", path: "/api/escrow/chain/:address/dispute/:milestoneIndex" },
  { method: "POST", path: "/api/escrow/chain/:address/deposit-bond/:milestoneIndex" },
  { method: "POST", path: "/api/escrow/chain/:address/evidence/:milestoneIndex" },
  { method: "POST", path: "/api/escrow/chain/:address/attestation/:milestoneIndex" },
  { method: "POST", path: "/api/escrow/chain/:address/approve-release/:milestoneIndex" },
] as const;
const OWN_JOB_SETTLEMENT = [
  { method: "PUT", path: "/api/jobs/:jobId/complete" },
  { method: "POST", path: "/api/jobs/:jobId/resume-settlement" },
] as const;
const SERVER_PAID_ORDER = [
  { method: "POST", path: "/api/jobs/submit-from-discovery" },
  { method: "POST", path: "/api/negotiate/session/:id/commit" },
  { method: "POST", path: "/api/negotiate/session/:id/retry-settlement" },
] as const;

export const SERVER_SPEND_INVENTORY: readonly ServerSpendEntry[] = Object.freeze([
  {
    id: "testnet_faucet",
    what: "Mints test USDC to an address with the server's key.",
    rule: "admin", limited: true,
    routes: [{ method: "POST", path: "/api/faucet/usdc" }, { method: "GET", path: "/api/faucet/usdc" }],
    sites: ["routes/fiat-ramp.ts#<anonymous> in fiatRampRoutes"],
  },
  {
    id: "protocol_escrow",
    what: "Creates an escrow through the protocol factory with the server's key.",
    rule: "admin", limited: true,
    routes: [{ method: "POST", path: "/api/protocol/create-escrow" }],
    sites: ["contracts/protocol-client.ts#createEscrowViaProtocol"],
  },
  {
    id: "server_paid_order",
    what: "Opens an order whose escrow the server creates, funds and pays for itself.",
    rule: "admin", limited: true, refusedBy: "route",
    routes: SERVER_PAID_ORDER,
    sites: [
      "routes/paid-job-flow.ts#<anonymous> in createJobFromSession",
      "contracts/escrow-client.ts#createEscrowV3",
      "contracts/escrow-client.ts#addMilestoneV2",
      "contracts/escrow-client.ts#approveToken",
    ],
  },
  {
    id: "settlement_release",
    what: "Releases a milestone of a job's own escrow with the server's key.",
    rule: "admin", limited: true,
    routes: [{ method: "POST", path: "/api/settlement/release" }],
    sites: ["contracts/escrow-client.ts#releaseMilestone"],
  },
  {
    id: "settlement_batch",
    what: "Queues and sends batched escrow operations from the server's smart account.",
    rule: "admin", limited: false,
    routes: [{ method: "POST", path: "/api/settlement/submit" }, { method: "POST", path: "/api/settlement/flush" }],
    // Sent through the bundler package's smart account (contracts/batch-settlement.ts), outside this tree's write scan.
    sites: [],
  },
  {
    id: "dispute_resolution",
    what: "Resolves a dispute on a job's own escrow, filed by an address that has no part in the order.",
    rule: "admin", limited: false,
    routes: [{ method: "POST", path: "/api/settlement/resolve-dispute" }],
    sites: ["contracts/protocol-client.ts#resolveEscrowDispute"],
  },
  {
    id: "escrow_relay",
    what: "Escrow chain writes on an escrow this server created (fund, attest, release, dispute); the route takes only the administrator's secret.",
    rule: "admin", limited: false, refusedBy: "route",
    routes: ESCROW_RELAY,
    sites: [
      "contracts/escrow-client.ts#fundEscrow", "contracts/escrow-client.ts#fundEscrowV2",
      "contracts/escrow-client.ts#depositBond", "contracts/escrow-client.ts#depositBondV2",
      "contracts/escrow-client.ts#fileDispute", "contracts/escrow-client.ts#fileDisputeV2",
      "contracts/escrow-client.ts#submitEvidence", "contracts/escrow-client.ts#submitEvidenceV2",
      "contracts/escrow-client.ts#submitAttestation", "contracts/escrow-client.ts#submitAttestationV2",
      "contracts/escrow-client.ts#releaseMilestoneV2",
    ],
  },
  {
    id: "own_job_settlement",
    what: "Pays finished work: evidence, attestation and release on the job's own escrow.",
    rule: "own_order", limited: false,
    costsNothingBecause: "It spends no money of the server's: the payout comes from the job's own escrow, which the buyer funded, for finished work. The server's key pays only the gas of these sends, bounded by the escrow (at most one of each per milestone); nothing new is opened.",
    routes: OWN_JOB_SETTLEMENT,
    sites: [
      "contracts/escrow-client.ts#submitEvidenceV3", "contracts/escrow-client.ts#submitAttestationV3",
      "contracts/escrow-client.ts#releaseMilestoneV3", "contracts/escrow-client.ts#approveAndReleaseV3",
    ],
  },
  {
    id: "oracle_attestation",
    what: "Asks the oracle to verify a finished job's evidence; the oracle signs its attestation with the server operator's oracle key.",
    rule: "own_order", limited: false,
    costsNothingBecause: "The caller asks the oracle to sign an attestation for a job of its own; signing is no payment and sends nothing on a chain.",
    routes: OWN_JOB_SETTLEMENT,
    sites: ["services/oracle-client.ts#env:PCC_ORACLE_KEY"],
  },
  {
    id: "settlement_worker",
    what: "The settlement crank, keeper and reclaim service drive the server's own escrows.",
    rule: "worker", limited: false,
    routes: [],
    sites: [
      "contracts/escrow-client.ts#reclaimAfterDeadlineV3", "contracts/escrow-client.ts#signReclaimAfterDeadlineV3",
      "contracts/escrow-client.ts#broadcastSignedTransaction",
    ],
  },
  {
    id: "identity_registration",
    what: "Registers a new key's agent identity on the identity registry at sign-up, once per caller.",
    rule: "own_order", limited: true,
    routes: [{ method: "POST", path: "/api/auth/provision" }],
    sites: ["services/erc8004-identity-write.ts#registerAgentOnChain"],
  },
  {
    id: "identity_wallet",
    what: "Updates an agent identity's wallet; no route calls it.",
    rule: "worker", limited: false,
    routes: [],
    sites: ["services/erc8004-identity-write.ts#setAgentWalletOnChain"],
  },
  {
    id: "capture_anchor",
    what: "Anchors a capture verdict on the capture registry with the server's key.",
    rule: "admin", limited: false,
    routes: [{ method: "POST", path: "/api/capture/anchor" }],
    sites: ["routes/capture.ts#client.anchorCapture"],
  },
  {
    id: "lit_usage_key",
    what: "Mints a usage key on the server's Lit account for a kernel's evidence encryption.",
    rule: "own_order", limited: true,
    routes: [{ method: "POST", path: "/api/lit/provision" }],
    sites: ["routes/lit-provision.ts#env:LIT_API_KEY"],
  },
  {
    id: "starknet_anchor",
    what: "Anchors a proof's Merkle root on Starknet with the server's Starknet account.",
    rule: "admin", limited: false,
    routes: [{ method: "POST", path: "/api/zk/anchor-starknet" }],
    sites: ["routes/zk-proofs.ts#env:STARKNET_PRIVATE_KEY"],
  },
  {
    id: "oracle_submission",
    what: "Submits a bundle to the live oracle adapters, which sign with the server's oracle key.",
    rule: "admin", limited: false,
    routes: [{ method: "POST", path: "/api/verification/subnet-submit" }],
    sites: [],
  },
  {
    id: "mail_letter",
    what: "Orders a letter on the server's Lob account for a job; the kernel's operator decides (the label's proof).",
    rule: "own_order", limited: true,
    routes: [{ method: "POST", path: "/api/lob/letters" }],
    sites: ["routes/lob.ts#env:LOB_API_KEY", "services/lob-client.ts#env:LOB_API_KEY"],
  },
  {
    id: "carrier_label",
    what: "Buys a shipping label on the server's EasyPost account for a job.",
    rule: "own_order", limited: true,
    routes: [{ method: "POST", path: "/api/carrier/shipments" }],
    sites: ["routes/carrier.ts#env:EASYPOST_API_KEY", "services/easypost-client.ts#env:EASYPOST_API_KEY"],
  },
  {
    id: "fiat_provider",
    what: "Orders at the fiat providers (Coinbase CDP wallets and on-ramp, Stripe, Yellowcard, Wise) on the server's accounts.",
    rule: "settlement", limited: false, refusedBy: "scope",
    routes: [{ method: "POST", path: "/api/fiat-ramp/**" }],
    sites: [
      "routes/fiat-ramp.ts#env:STRIPE_SECRET_KEY", "routes/fiat-ramp.ts#env:YELLOWCARD_API_KEY",
      "routes/fiat-ramp.ts#env:WISE_API_TOKEN", "routes/fiat-ramp.ts#env:CDP_API_KEY_ID",
    ],
  },
  {
    id: "aggregator_cdp",
    what: "The aggregator's payment gate reads the server's CDP account for x402 settlement.",
    rule: "open", limited: false,
    costsNothingBecause: "The facilitator credentials verify and settle payments the caller makes to the server; the server pays nothing for a call.",
    routes: [],
    sites: ["routes/aggregator/index.ts#env:CDP_API_KEY_ID"],
  },
  {
    id: "model_calls",
    what: "Calls a model provider on the server's account (onboarding chat, device identification, analysis, request decomposition, commentary, photo comparison).",
    rule: "open", limited: true,
    paidCallPlaces: ["onboard_chat", "identify_device", "onboard_analysis", "commentary", "photo_compare", "request_planner"],
    routes: [
      { method: "POST", path: "/api/onboard/chat" }, { method: "POST", path: "/api/onboard/identify-device" },
      { method: "POST", path: "/api/requests/:id/decompose" }, { method: "POST", path: "/api/commentary/stream" },
      { method: "POST", path: "/api/photo/compare" },
    ],
    sites: [
      "routes/commentary.ts#env:ANTHROPIC_API_KEY", "routes/onboard-chat.ts#env:ANTHROPIC_API_KEY",
      "routes/identify-device.ts#env:ANTHROPIC_API_KEY", "routes/onboard-analysis.ts#env:ANTHROPIC_API_KEY",
      "routes/requests.ts#env:ANTHROPIC_API_KEY", "services/commentary-narrator.ts#env:ANTHROPIC_API_KEY",
      "services/agentic-decomposer.ts#env:ANTHROPIC_API_KEY", "services/agentic-decomposer.ts#env:PCC_DECOMPOSE_API_KEY",
      "routes/photo-verification.ts#env:GEMINI_API_KEY",
    ],
  },
  {
    id: "evidence_search_embedding",
    what: "Embeds evidence for search at the configured CLIP endpoint with the server's key; only a call that goes to that endpoint counts.",
    rule: "open", limited: true,
    paidCallPlaces: ["embeddings"],
    routes: [{ method: "POST", path: "/api/evidence/search" }],
    sites: ["routes/evidence-search.ts#env:CLIP_API_KEY"],
  },
  {
    id: "evidence_lit_decrypt",
    what: "Decrypts an encrypted evidence bundle through Lit with the server's usage or account key; only a call that goes to Lit counts.",
    rule: "open", limited: true,
    paidCallPlaces: ["lit_decrypt"],
    routes: [{ method: "POST", path: "/api/evidence/:bundleId/lit-decrypt" }],
    sites: ["routes/evidence-encrypted.ts#env:LIT_API_KEY"],
  },
  {
    id: "signature_check",
    what: "A read-only deployless call that checks a signature; it never sends.",
    rule: "worker", limited: false,
    routes: [],
    sites: ["auth/evm-signature.ts#verifyEvmMessageSignature"],
  },
]);

/** Money paths these entries add to the scope checker's list: a route under one without a rule is refused. */
export const SERVER_SPEND_MONEY_PATHS = Object.freeze([
  "/api/faucet/",
  "/api/protocol/",
  "/api/lit/",
  "/api/capture/anchor/",
  "/api/zk/anchor-starknet/",
  "/api/verification/subnet-submit/",
]);

/** The paid-service account keys the inventory test looks for in the gateway's sources. */
export const PAID_SERVICE_ACCOUNT_KEYS = Object.freeze([
  "LIT_API_KEY", "STARKNET_PRIVATE_KEY", "LOB_API_KEY", "EASYPOST_API_KEY", "STRIPE_SECRET_KEY",
  "YELLOWCARD_API_KEY", "WISE_API_TOKEN", "CDP_API_KEY_ID", "ANTHROPIC_API_KEY", "CLIP_API_KEY",
  "PCC_DECOMPOSE_API_KEY", "PCC_ORACLE_KEY", "GEMINI_API_KEY",
]);

/**
 * Keys whose names look like an account's secret but that order nothing at a paid service, each
 * with the reason. The inventory test fails for a secret-named key on neither list.
 */
export const NOT_PAID_ACCOUNT_KEYS: Readonly<Record<string, string>> = Object.freeze({
  PCC_GATEWAY_PRIVATE_KEY: "The server's signing key: every send with it is a write site the write scan finds.",
  DEPLOYER_PRIVATE_KEY: "The server's signing key: every send with it is a write site the write scan finds.",
  UMA_ASSERTER_PRIVATE_KEY: "Read only to tell whether it is set.",
  MPP_SECRET_KEY: "Checks payments the server receives; it pays nothing.",
  POSTHOG_API_KEY: "Sends the server's own usage events; no order on somebody's call.",
  POSTHOG_PERSONAL_API_KEY: "Reads the server's own analytics.",
  YELLOWCARD_SECRET_KEY: "Signs the same Yellowcard orders as YELLOWCARD_API_KEY, which is named.",
});

export interface SpendRefusal {
  status: number;
  body: { error: string; message: string; spend: string };
}

const LIMIT_NAMES = ["PCC_SERVER_SPEND_PER_CALLER", "PCC_SERVER_SPEND_ALL", "PCC_SERVER_SPEND_WINDOW_MS"] as const;

function wholeAboveZero(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : null;
}

/** The names of the server-spend limits that are missing or malformed (their spends answer 503). */
export function missingServerSpendSettings(): string[] {
  const values = readLimits();
  return LIMIT_NAMES.filter((_, i) => values[i] === null);
}

/** The three limits as read, in the order of LIMIT_NAMES; null for one that is missing or malformed. */
function readLimits(): Array<number | null> {
  return LIMIT_NAMES.map((name) => wholeAboveZero(process.env[name]));
}

/** The operator's limits, or null when one is missing or malformed. */
export function serverSpendLimits(): { perCaller: number; all: number; windowMs: number } | null {
  const [perCaller, all, windowMs] = readLimits();
  if (perCaller === null || all === null || windowMs === null) return null;
  return { perCaller, all, windowMs };
}

// Fixed windows per counter, the same shape as the gateway's other limiters (canProvision,
// canOnboardChat in middleware/security-hardening.ts). Per process. Unlike the other fixed windows,
// a time before a window's start (the clock was set back) keeps the window and its count: these
// counters bound money the server pays, so a clock that jumps keeps them shut rather than open.
const spendWindows = new Map<string, { count: number; windowStart: number }>();

/** Whether one more call fits in `key`'s current window; counts nothing. */
function fitsInWindow(key: string, limit: number, windowMs: number, now: number): boolean {
  const entry = spendWindows.get(key);
  return !entry || now - entry.windowStart > windowMs || entry.count < limit;
}

function countInWindow(key: string, windowMs: number, now: number): void {
  const entry = spendWindows.get(key);
  if (!entry || now - entry.windowStart > windowMs) spendWindows.set(key, { count: 1, windowStart: now });
  else entry.count++;
}

/** Test hook: clears every spend counter. */
export function __resetServerSpendForTests(): void {
  spendWindows.clear();
}

/**
 * Count one limited spend for `caller` (a proven identity, or the administrator's fixed key) against
 * the per-caller limit and the all-callers limit. Null when it may go ahead; a refusal otherwise,
 * which names the spend and never the caller.
 */
export function takeServerSpend(spendId: string, caller: string): SpendRefusal | null {
  const limits = serverSpendLimits();
  if (!limits) {
    return {
      status: 503,
      body: {
        error: "server_spend_limits_unset",
        spend: spendId,
        message: `This spends the server's own funds, and its limits are not set: ${LIMIT_NAMES.join(", ")} must each be a whole number above zero.`,
      },
    };
  }
  // Both limits are checked before either is counted: a call refused by one uses up neither.
  const now = Date.now();
  const own = `${spendId}::${caller.toLowerCase()}`;
  const shared = `${spendId}::*`;
  if (!fitsInWindow(own, limits.perCaller, limits.windowMs, now)) {
    return {
      status: 429,
      body: { error: "server_spend_caller_limit", spend: spendId, message: "The limit per caller for this spend of the server's funds is reached; try again later." },
    };
  }
  if (!fitsInWindow(shared, limits.all, limits.windowMs, now)) {
    return {
      status: 429,
      body: { error: "server_spend_shared_limit", spend: spendId, message: "The limit for all callers together for this spend of the server's funds is reached; try again later." },
    };
  }
  countInWindow(own, limits.windowMs, now);
  countInWindow(shared, limits.windowMs, now);
  return null;
}

/** The refusal every admin-only spend gives a caller who is not the administrator. */
export function adminOnlySpend(spendId: string): SpendRefusal {
  return {
    status: 403,
    body: { error: "admin_required", spend: spendId, message: "Only the administrator may make the server spend its own funds here." },
  };
}

/** The counter key for the administrator, who is one caller. */
export const ADMIN_SPEND_CALLER = "admin";

/** Who spends, for every limited spend: services/server-spend-caller.ts, serverSpendCallerOf. */
