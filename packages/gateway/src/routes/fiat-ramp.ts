import { isFeatureEnabled, featurePaused } from "../services/feature-switches.js";
/**
 * Fiat ramp routes — on-ramp (fiat→crypto) and off-ramp (crypto→fiat).
 *
 * Wires Stripe (US/EU on-ramp), Yellowcard (emerging market on/off-ramp),
 * and Wise (enterprise fiat payouts) into PCC's settlement flow.
 *
 * All providers run in mock mode unless env vars are set:
 *   STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY
 *   YELLOWCARD_API_KEY, YELLOWCARD_SECRET_KEY
 *   WISE_API_TOKEN, WISE_PROFILE_ID
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { isAddress, type Address } from "viem";
import { isAdminCaller } from "../auth/admin-caller.js";
import { AUTHENTICATION_REQUIRED, authorityOf, provenCallerWallet } from "../auth/kernel-authority.js";
import { adminOnlySpend, takeServerSpend } from "../services/server-spend.js";
import { serverSpendCallerOf } from "../services/server-spend-caller.js";

const FAUCET_TOKEN = "0x6c7ce5d5decee9983feaa3e637ea3fe3e6945cdb";
const FAUCET_DEFAULT_DRIP = 100;
const FAUCET_MAX_DRIP = 1000;
import {
  StripeOnrampClient,
  StripeCreditService,
  YellowcardClient,
  YellowcardOfframp,
  YellowcardOnramp,
  WiseClient,
  WisePayoutService,
  CdpWalletClient,
  isCdpMockAddress,
  CdpOnrampClient,
  CdpSpendPermissionService,
} from "@pcc/payments";

// ---------------------------------------------------------------------------
// Service singletons (lazy-init)
// ---------------------------------------------------------------------------

let stripeOnramp: StripeOnrampClient | undefined;
let stripeCredits: StripeCreditService | undefined;
let ycClient: YellowcardClient | undefined;
let ycOfframp: YellowcardOfframp | undefined;
let ycOnramp: YellowcardOnramp | undefined;
let wiseClient: WiseClient | undefined;
let wisePayout: WisePayoutService | undefined;

function getStripeOnramp(): StripeOnrampClient {
  if (!stripeOnramp) {
    const mock = !process.env.STRIPE_SECRET_KEY;
    stripeOnramp = new StripeOnrampClient({
      secretKey: process.env.STRIPE_SECRET_KEY ?? "sk_test_mock",
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY ?? "pk_test_mock",
      webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
      mock,
    });
  }
  return stripeOnramp;
}

function getStripeCredits(): StripeCreditService {
  if (!stripeCredits) {
    stripeCredits = new StripeCreditService({
      secretKey: process.env.STRIPE_SECRET_KEY ?? "sk_test_mock",
      mock: !process.env.STRIPE_SECRET_KEY,
    });
  }
  return stripeCredits;
}

// ── Legacy Stripe prepaid-credits + unsigned provider webhooks: RETIRED (audit PR2) ──
// Retired because (1) NOTHING consumes the credits — deductCredits is never called
// outside tests; the real billing rail is x402 / on-chain USDC — and (2) the provider
// webhooks verify NO provider signature, so any AUTHENTICATED PCC caller could POST a
// forged event and mint credits / advance a funding session. Being behind an API key is
// NOT provider authentication. Funding is moving to direct USDC into a user-controlled
// wallet (the onramp flow), so this path is being removed rather than hardened.
// Default: 410 Gone. PCC_LEGACY_FIAT_WEBHOOKS=true re-enables the legacy, UNSIGNED,
// in-memory, dev/testnet-ONLY behavior — never enable in production (it is still unsigned).
function legacyFiatCreditsEnabled(): boolean {
  // Never in production. The fiatRampRoutes startup guard hard-fails boot if the flag is
  // set under NODE_ENV=production; this is the matching per-request floor (defense in depth).
  return (
    process.env.PCC_LEGACY_FIAT_WEBHOOKS === "true" &&
    process.env.NODE_ENV !== "production"
  );
}
const RETIRED_FIAT_CREDITS_MSG =
  "Retired: the Stripe prepaid-credits path and the unsigned provider webhooks are " +
  "removed. Fund jobs directly in USDC via the onramp flow. (Legacy dev-only behavior " +
  "is available behind PCC_LEGACY_FIAT_WEBHOOKS=true; never enable in production.)";

function getYellowcard(): { client: YellowcardClient; offramp: YellowcardOfframp; onramp: YellowcardOnramp } {
  if (!ycClient) {
    const mock = !process.env.YELLOWCARD_API_KEY;
    ycClient = new YellowcardClient({
      apiKey: process.env.YELLOWCARD_API_KEY ?? "yc_mock_key",
      secretKey: process.env.YELLOWCARD_SECRET_KEY ?? "yc_mock_secret",
      environment: (process.env.YELLOWCARD_ENVIRONMENT as "sandbox" | "production") ?? "sandbox",
      mock,
    });
    ycOfframp = new YellowcardOfframp(ycClient);
    ycOnramp = new YellowcardOnramp(ycClient);
  }
  return { client: ycClient, offramp: ycOfframp!, onramp: ycOnramp! };
}

function getWise(): { client: WiseClient; payout: WisePayoutService } {
  if (!wiseClient) {
    const mock = !process.env.WISE_API_TOKEN;
    wiseClient = new WiseClient({
      apiToken: process.env.WISE_API_TOKEN ?? "wise_mock_token",
      profileId: process.env.WISE_PROFILE_ID,
      environment: (process.env.WISE_ENVIRONMENT as "sandbox" | "production") ?? "sandbox",
      mock,
    });
    wisePayout = new WisePayoutService(wiseClient);
  }
  return { client: wiseClient, payout: wisePayout! };
}

let cdpWallet: CdpWalletClient | undefined;
let cdpOnramp: CdpOnrampClient | undefined;
let cdpSpendPerm: CdpSpendPermissionService | undefined;

function getCdp(): {
  wallet: CdpWalletClient;
  onramp: CdpOnrampClient;
  spendPerm: CdpSpendPermissionService;
} {
  if (!cdpWallet) {
    const cfg = {
      apiKeyId: process.env.CDP_API_KEY_ID,
      apiKeySecret: process.env.CDP_API_KEY_SECRET,
      walletSecret: process.env.CDP_WALLET_SECRET,
      network: (process.env.CDP_NETWORK as "base-sepolia" | "base") ?? "base-sepolia",
      onrampAppId: process.env.CDP_ONRAMP_APP_ID,
    };
    cdpWallet = new CdpWalletClient(cfg);
    cdpOnramp = new CdpOnrampClient(cfg);
    cdpSpendPerm = new CdpSpendPermissionService(cfg);
  }
  return { wallet: cdpWallet, onramp: cdpOnramp!, spendPerm: cdpSpendPerm! };
}

function onrampRefusal(walletAddress: unknown): {
  status: 400 | 409 | 503;
  body: { error: string; message: string };
} | null {
  if (typeof walletAddress !== "string" || !isAddress(walletAddress)) {
    return {
      status: 400,
      body: { error: "invalid_wallet_address", message: "walletAddress must be a valid EVM address" },
    };
  }
  if (getCdp().wallet.isMock) {
    return {
      status: 503,
      body: { error: "cdp_wallet_mock", message: "Card checkout is off while the CDP wallet client is in mock mode." },
    };
  }
  if (isCdpMockAddress(walletAddress)) {
    return {
      status: 409,
      body: { error: "mock_wallet_address", message: "Card checkout is off for a wallet address minted in mock mode." },
    };
  }
  if (!process.env.COINBASE_APP_ID) {
    return {
      status: 503,
      body: { error: "not_configured", message: "Card checkout is not configured: COINBASE_APP_ID is not set." },
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Who made a ramp record
// ---------------------------------------------------------------------------

/**
 * The caller as a ramp record names it, from what the caller has proven: the wallet it proved
 * (a wallet sign-in, or a key minted from one), else the API key it presented. Null for nobody.
 * A key that only names a wallet or an e-mail address is that key, never the wallet it names.
 */
function rampPrincipal(req: FastifyRequest): string | null {
  const wallet = provenCallerWallet(req);
  if (wallet) return `wallet:${wallet}`;
  const { apiKeyId } = authorityOf(req);
  return apiKeyId ? `key:${apiKeyId}` : null;
}

/**
 * Who made each ramp session listed by GET /api/fiat-ramp/sessions, by session id. The provider
 * clients keep their sessions in this process's memory, so this record lives exactly as long as
 * they do. A session with no entry here is listed to the administrator alone.
 */
const sessionCreators = new Map<string, string>();
function recordSessionCreator(sessionId: unknown, principal: string | null): void {
  if (typeof sessionId === "string" && principal) sessionCreators.set(sessionId, principal);
}

/** Who made each smart wallet through POST /cdp/wallet or /cdp/provision, by lower-cased address. */
const walletCreators = new Map<string, string>();
function recordWalletCreator(address: unknown, principal: string | null): void {
  if (typeof address === "string" && principal) walletCreators.set(address.toLowerCase(), principal);
}

/**
 * A spending permission over `account` is given or taken back by the administrator, by the caller
 * who proved that wallet, or by the caller who made it here. Nobody else, whatever the body names.
 */
function maySpendFrom(req: FastifyRequest, account: string): boolean {
  if (isAdminCaller(req)) return true;
  const a = account.toLowerCase();
  if (provenCallerWallet(req) === a) return true;
  const principal = rampPrincipal(req);
  return principal !== null && walletCreators.get(a) === principal;
}

const WALLET_NOT_FOUND = {
  error: "wallet_not_found",
  message: "No wallet with this address was made here by this caller or proven by it; nothing was issued.",
};
const SPEND_PERMISSION_NOT_FOUND = {
  error: "spend_permission_not_found",
  message: "No spending permission with this id is recorded for a wallet this caller made here or proved; nothing was revoked.",
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function fiatRampRoutes(app: FastifyInstance) {
  // Production must NEVER re-enable the retired unsigned webhooks / prepaid-credits path.
  // The dev-only escape hatch is ENFORCED here (not merely documented): fail startup if
  // PCC_LEGACY_FIAT_WEBHOOKS is set under NODE_ENV=production.
  if (
    process.env.NODE_ENV === "production" &&
    process.env.PCC_LEGACY_FIAT_WEBHOOKS === "true"
  ) {
    throw new Error(
      "PCC_LEGACY_FIAT_WEBHOOKS=true is forbidden in production: the legacy Stripe " +
        "prepaid-credits path and the unsigned provider webhooks are retired and must " +
        "never be re-enabled in prod (they verify no provider signature). Unset it.",
    );
  }

  // ── Status ────────────────────────────────────────────────────────

  app.get("/api/fiat-ramp/status", async () => {
    return {
      providers: {
        coinbase: {
          available: true,
          mock: !process.env.COINBASE_APP_ID,
          capabilities: ["onramp"],
          note: "Primary on-ramp. No merchant account needed. User pays via Coinbase or credit card → USDC on Base.",
        },
        stripe: {
          available: true,
          mock: !process.env.STRIPE_SECRET_KEY,
          capabilities: ["onramp", "credits"],
        },
        yellowcard: {
          available: true,
          mock: !process.env.YELLOWCARD_API_KEY,
          capabilities: ["onramp", "offramp"],
        },
        wise: {
          available: true,
          mock: !process.env.WISE_API_TOKEN,
          capabilities: ["payout"],
        },
      },
      recommended: "coinbase",
    };
  });

  // ── CDP funded-key on-ramp (lane #017) ──────────────────────────
  // Net-new vs /coinbase/onramp below: /provision also CREATES the smart wallet
  // (no bring-your-own-address) and issues a SCOPED, REVOCABLE spend-permission —
  // never a raw private key. Card → funded wallet → scoped agent key, one human step.

  // Card-FREE start: a gasless smart wallet so a user can use PCC immediately —
  // gasless USDC on Base via the paymaster (receive payments, hold an identity,
  // operate). No card, no gas. They fund it later (only when they want to SPEND).
  // Pair with POST /api/auth/provision for an API key.
  app.post("/api/fiat-ramp/cdp/wallet", async (req) => {
    const { wallet } = getCdp();
    const w = await wallet.createWallet();
    recordWalletCreator(w.address, rampPrincipal(req));
    return {
      walletAddress: w.address,
      network: w.network,
      smartAccount: w.smartAccount,
      mock: wallet.isMock,
      usableNow: true,
      note:
        "Usable on PCC now — gasless on Base, no card, no gas. Pair with POST /api/auth/provision " +
        "for an API key. Fund with a card later (POST /api/fiat-ramp/coinbase/onramp) only to pay for jobs.",
    };
  });

  app.post("/api/fiat-ramp/cdp/provision", async (req, reply) => {
    if (!isFeatureEnabled("key_minting")) return reply.code(409).send(featurePaused("key_minting"));
    const body = (req.body ?? {}) as { presetAmountUSD?: number };
    const { wallet, onramp } = getCdp();
    const w = await wallet.createWallet();
    recordWalletCreator(w.address, rampPrincipal(req));
    const session = await onramp.createSession({
      destinationAddress: w.address,
      presetAmountUSD: body.presetAmountUSD,
    });
    return {
      walletAddress: w.address,
      network: w.network,
      smartAccount: w.smartAccount,
      onrampUrl: session.onrampUrl,
      sessionId: session.sessionId,
      mock: wallet.isMock,
      instructions: wallet.isMock
        ? "Mock mode: card checkout is off, and onrampUrl is a placeholder."
        : "Open onrampUrl, pay once by card → USDC lands in the smart wallet on Base (gasless). " +
          "Then POST /api/fiat-ramp/cdp/spend-permission to give your agent a scoped, revocable spending key.",
    };
  });

  app.get("/api/fiat-ramp/cdp/wallet/:address/balance", async (req) => {
    const { address } = req.params as { address: string };
    return getCdp().wallet.getBalance(address as `0x${string}`);
  });

  app.post("/api/fiat-ramp/cdp/spend-permission", async (req, reply) => {
    const body = req.body as
      | {
          walletAddress?: string;
          spender?: string;
          allowanceUSDC?: number;
          periodSec?: number;
          expiresAt?: string;
        }
      | undefined;
    if (!body?.walletAddress || !body?.spender || body.allowanceUSDC == null) {
      return reply
        .status(400)
        .send({ error: "walletAddress, spender, allowanceUSDC required" });
    }
    if (typeof body.walletAddress !== "string" || !isAddress(body.walletAddress)) {
      return reply.status(400).send({ error: "invalid_wallet_address", message: "walletAddress must be a valid EVM address" });
    }
    if (rampPrincipal(req) === null && !isAdminCaller(req)) return reply.status(401).send(AUTHENTICATION_REQUIRED);
    if (!maySpendFrom(req, body.walletAddress)) return reply.status(404).send(WALLET_NOT_FOUND);
    return getCdp().spendPerm.issue({
      account: body.walletAddress as `0x${string}`,
      spender: body.spender as `0x${string}`,
      allowanceUSDC: body.allowanceUSDC,
      periodSec: body.periodSec ?? 86_400,
      expiresAt: body.expiresAt,
    });
  });

  app.delete("/api/fiat-ramp/cdp/spend-permission/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (rampPrincipal(req) === null && !isAdminCaller(req)) return reply.status(401).send(AUTHENTICATION_REQUIRED);
    const { spendPerm } = getCdp();
    const permission = await spendPerm.get(id);
    if (!permission || !maySpendFrom(req, permission.account)) return reply.status(404).send(SPEND_PERMISSION_NOT_FOUND);
    return spendPerm.revoke(id);
  });

  // ── Coinbase Onramp (PRIMARY — no merchant account needed) ──────

  /**
   * POST /api/fiat-ramp/coinbase/onramp
   *
   * Generates a Coinbase Onramp URL. The user opens this URL,
   * pays with credit card or Coinbase account, and receives USDC
   * directly in their wallet on Base. Zero merchant setup.
   *
   * Mock mode builds no live payment link. Needs COINBASE_APP_ID; without it,
   * answers 503 not_configured.
   * Get one free at: https://portal.cdp.coinbase.com
   */
  app.post("/api/fiat-ramp/coinbase/onramp", async (req, reply) => {
    const body = req.body as {
      walletAddress: string;
      amount?: number;
      currency?: string;
      asset?: string;
      network?: string;
    } | undefined;

    if (!body?.walletAddress) {
      return reply.status(400).send({ error: "walletAddress is required" });
    }

    const refusal = onrampRefusal(body.walletAddress);
    if (refusal) return reply.status(refusal.status).send(refusal.body);

    const appId = process.env.COINBASE_APP_ID!;
    const asset = body.asset ?? "USDC";
    const network = body.network ?? "base";
    const fiatCurrency = body.currency ?? "USD";

    // Build Coinbase Onramp URL
    // Docs: https://docs.cdp.coinbase.com/onramp/docs/api-initializing
    const params = new URLSearchParams();
    params.set("appId", appId);
    params.set("defaultAsset", asset);
    params.set("defaultNetwork", network);
    params.set("fiatCurrency", fiatCurrency);
    if (body.amount) params.set("presetFiatAmount", String(body.amount));

    // Encode addresses as JSON: {"0xAddr": ["base"]}
    const addresses = JSON.stringify({ [body.walletAddress]: [network] });
    params.set("addresses", addresses);

    // Lock to USDC on Base (prevent user from switching to BTC etc.)
    params.set("assets", JSON.stringify([asset]));

    const onrampUrl = `https://pay.coinbase.com/buy/select-asset?${params.toString()}`;

    return {
      provider: "coinbase",
      onrampUrl,
      walletAddress: body.walletAddress,
      asset,
      network,
      fiatCurrency,
      amount: body.amount ?? null,
      instructions: "Open the URL to fund your wallet. Pay with credit card, debit card, or Coinbase account. USDC arrives on Base in ~1 minute.",
      mock: false,
      note: "Live Coinbase Onramp",
    };
  });

  /** GET /api/fiat-ramp/coinbase/onramp-url — Quick URL generator (GET for easy linking) */
  app.get("/api/fiat-ramp/coinbase/onramp-url", async (req, reply) => {
    const { wallet, amount, currency } = req.query as {
      wallet?: string;
      amount?: string;
      currency?: string;
    };

    if (!wallet) {
      return {
        error: "wallet query param required",
        example: "/api/fiat-ramp/coinbase/onramp-url?wallet=0x...&amount=50&currency=USD",
      };
    }

    const refusal = onrampRefusal(wallet);
    if (refusal) return reply.status(refusal.status).send(refusal.body);

    const appId = process.env.COINBASE_APP_ID!;
    const params = new URLSearchParams();
    params.set("appId", appId);
    params.set("defaultAsset", "USDC");
    params.set("defaultNetwork", "base");
    params.set("addresses", JSON.stringify({ [wallet]: ["base"] }));
    params.set("assets", JSON.stringify(["USDC"]));
    if (amount) params.set("presetFiatAmount", amount);
    if (currency) params.set("fiatCurrency", currency);

    return {
      url: `https://pay.coinbase.com/buy/select-asset?${params.toString()}`,
      wallet,
    };
  });

  // ── Stripe: Crypto On-Ramp ────────────────────────────────────────

  app.post<{
    Body: {
      walletAddress: string;
      sourceAmount?: string;
      destinationAmount?: string;
      destinationCurrency?: string;
      destinationNetwork?: string;
      customerEmail?: string;
      escrowId?: string;
    };
  }>("/api/fiat-ramp/stripe/onramp", async (req, reply) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body?.walletAddress || !isAddress(body.walletAddress as string)) {
      return reply.status(400).send({ error: "Valid walletAddress is required" });
    }

    try {
      const client = getStripeOnramp();
      const session = await client.createSession({
        walletAddress: body.walletAddress as Address,
        sourceAmount: body.sourceAmount as string | undefined,
        destinationAmount: body.destinationAmount as string | undefined,
        destinationCurrency: body.destinationCurrency as string | undefined,
        destinationNetwork: body.destinationNetwork as string | undefined,
        customerEmail: body.customerEmail as string | undefined,
        escrowId: body.escrowId as string | undefined,
      });
      recordSessionCreator(`stripe_${session.id}`, rampPrincipal(req));

      return {
        session,
        publishableKey: client.publishableKey,
        provider: "stripe",
      };
    } catch (err) {
      return reply.status(502).send({
        error: "stripe_onramp_failed",
        message: err instanceof Error ? err.message : "Failed to create onramp session",
      });
    }
  });

  // ── Stripe: Prepaid Credits ───────────────────────────────────────

  app.post<{
    Body: { amountUsd: number };
  }>("/api/fiat-ramp/stripe/credits/deposit", async (req, reply) => {
    if (!legacyFiatCreditsEnabled()) {
      return reply.status(410).send({ error: "gone", message: RETIRED_FIAT_CREDITS_MSG });
    }
    // IDOR fix: derive userId from session, not body (red team #10).
    // Previously anyone could fund any other user's credit balance on their behalf
    // (or more dangerously, trigger a deposit session with stolen userId).
    const userId = (req as any).operatorId ?? (req as any).userId;
    if (!userId) {
      return reply.status(401).send({ error: "authentication_required" });
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (typeof body?.amountUsd !== "number" || body.amountUsd <= 0) {
      return reply.status(400).send({ error: "amountUsd (positive number) is required" });
    }

    try {
      const credits = getStripeCredits();
      const result = await credits.createDepositSession(userId, body.amountUsd);
      return { ...result, provider: "stripe" };
    } catch (err) {
      return reply.status(502).send({
        error: "stripe_credits_failed",
        message: "Failed to create credit deposit",
      });
    }
  });

  app.get<{
    Params: { userId: string };
  }>("/api/fiat-ramp/stripe/credits/:userId", async (req, reply) => {
    if (!legacyFiatCreditsEnabled()) {
      return reply.status(410).send({ error: "gone", message: RETIRED_FIAT_CREDITS_MSG });
    }
    const credits = getStripeCredits();
    const balance = credits.getBalance(req.params.userId);
    if (!balance) {
      return reply.status(404).send({ error: "No credit balance found" });
    }
    return balance;
  });

  // ── Yellowcard: Channels & Rates ──────────────────────────────────

  app.get<{
    Querystring: { country?: string };
  }>("/api/fiat-ramp/yellowcard/channels", async (_req) => {
    const { client } = getYellowcard();
    const channels = await client.getChannels(_req.query.country);
    return { channels };
  });

  app.get("/api/fiat-ramp/yellowcard/rates", async () => {
    const { client } = getYellowcard();
    const rates = await client.getRates();
    return { rates };
  });

  // ── Yellowcard: Off-Ramp (operator withdrawal) ────────────────────

  app.post<{
    Body: {
      walletAddress: string;
      amountUsd: string;
      fiatCurrency: string;
      country: string;
      channelId: string;
      destination: {
        type: string;
        accountName: string;
        accountNumber: string;
        networkName?: string;
        country: string;
      };
      sender: {
        name: string;
        country: string;
        address: string;
        dob: string;
        email: string;
        idNumber: string;
        idType: string;
      };
      cryptoCurrency?: string;
      cryptoNetwork?: string;
      escrowId?: string;
    };
  }>("/api/fiat-ramp/yellowcard/withdraw", async (req, reply) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body?.walletAddress || !body?.amountUsd || !body?.fiatCurrency || !body?.channelId || !body?.destination || !body?.sender) {
      return reply.status(400).send({ error: "Missing required fields" });
    }

    try {
      const { offramp } = getYellowcard();
      const result = await offramp.submitWithdrawal({
        walletAddress: body.walletAddress as Address,
        amountUsd: body.amountUsd as string,
        fiatCurrency: body.fiatCurrency as string,
        country: body.country as string,
        channelId: body.channelId as string,
        destination: body.destination as {
          type: "bank_transfer" | "mobile_money" | "iban" | "spei" | "pix";
          accountName: string;
          accountNumber: string;
          networkName?: string;
          country: string;
        },
        sender: body.sender as {
          name: string;
          country: string;
          address: string;
          dob: string;
          email: string;
          idNumber: string;
          idType: string;
        },
        cryptoCurrency: body.cryptoCurrency as string | undefined,
        cryptoNetwork: body.cryptoNetwork as string | undefined,
        escrowId: body.escrowId as string | undefined,
      });

      recordSessionCreator(result.session?.id, rampPrincipal(req));
      return { ...result, provider: "yellowcard" };
    } catch (err) {
      return reply.status(502).send({
        error: "yellowcard_withdraw_failed",
        message: err instanceof Error ? err.message : "Failed to submit withdrawal",
      });
    }
  });

  // ── Yellowcard: On-Ramp (emerging market deposit) ─────────────────

  app.post<{
    Body: {
      fiatAmount: string;
      fiatCurrency: string;
      country: string;
      channelId: string;
      recipient: {
        name: string;
        country: string;
        phone: string;
        address: string;
        dob: string;
        idNumber: string;
        idType: string;
      };
      walletAddress: string;
      cryptoCurrency?: string;
      cryptoNetwork?: string;
      escrowId?: string;
    };
  }>("/api/fiat-ramp/yellowcard/deposit", async (req, reply) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body?.fiatAmount || !body?.fiatCurrency || !body?.channelId || !body?.recipient || !body?.walletAddress) {
      return reply.status(400).send({ error: "Missing required fields" });
    }

    try {
      const { onramp } = getYellowcard();
      const result = await onramp.submitCollection({
        fiatAmount: body.fiatAmount as string,
        fiatCurrency: body.fiatCurrency as string,
        country: body.country as string,
        channelId: body.channelId as string,
        recipient: body.recipient as {
          name: string;
          country: string;
          phone: string;
          address: string;
          dob: string;
          idNumber: string;
          idType: string;
        },
        walletAddress: body.walletAddress as Address,
        cryptoCurrency: body.cryptoCurrency as string | undefined,
        cryptoNetwork: body.cryptoNetwork as string | undefined,
        escrowId: body.escrowId as string | undefined,
      });

      recordSessionCreator(result.session?.id, rampPrincipal(req));
      return { ...result, provider: "yellowcard" };
    } catch (err) {
      return reply.status(502).send({
        error: "yellowcard_deposit_failed",
        message: err instanceof Error ? err.message : "Failed to submit collection",
      });
    }
  });

  // ── Wise: Enterprise Payout ───────────────────────────────────────

  app.post<{
    Body: {
      sourceAmount: number;
      sourceCurrency?: string;
      recipient: {
        name: string;
        currency: string;
        type: string;
        details: Record<string, unknown>;
      };
      reference: string;
      escrowId?: string;
    };
  }>("/api/fiat-ramp/wise/payout", async (req, reply) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body?.sourceAmount || !body?.recipient || !body?.reference) {
      return reply.status(400).send({ error: "sourceAmount, recipient, and reference are required" });
    }

    try {
      const { payout } = getWise();
      const profileId = parseInt(process.env.WISE_PROFILE_ID ?? "12345", 10);
      const result = await payout.sendPayout({
        profileId,
        sourceAmount: body.sourceAmount as number,
        sourceCurrency: body.sourceCurrency as string | undefined,
        recipient: body.recipient as {
          name: string;
          currency: string;
          type: string;
          details: Record<string, unknown>;
        },
        reference: body.reference as string,
        escrowId: body.escrowId as string | undefined,
      });

      recordSessionCreator(result.session?.id, rampPrincipal(req));
      return { ...result, provider: "wise" };
    } catch (err) {
      return reply.status(502).send({
        error: "wise_payout_failed",
        message: err instanceof Error ? err.message : "Failed to create payout",
      });
    }
  });

  // ── Wise: Batch Payout ────────────────────────────────────────────

  app.post<{
    Body: {
      payouts: Array<{
        sourceAmount: number;
        sourceCurrency?: string;
        recipient: {
          name: string;
          currency: string;
          type: string;
          details: Record<string, unknown>;
        };
        reference: string;
        escrowId?: string;
      }>;
    };
  }>("/api/fiat-ramp/wise/batch-payout", async (req, reply) => {
    const body = req.body as Record<string, unknown> | undefined;
    const payouts = (body?.payouts as unknown[]) ?? [];
    if (!Array.isArray(payouts) || payouts.length === 0) {
      return reply.status(400).send({ error: "payouts array is required" });
    }

    try {
      const { payout } = getWise();
      const profileId = parseInt(process.env.WISE_PROFILE_ID ?? "12345", 10);
      const requests = payouts.map((p: unknown) => {
        const item = p as Record<string, unknown>;
        return {
          profileId,
          sourceAmount: item.sourceAmount as number,
          sourceCurrency: item.sourceCurrency as string | undefined,
          recipient: item.recipient as {
            name: string;
            currency: string;
            type: string;
            details: Record<string, unknown>;
          },
          reference: item.reference as string,
          escrowId: item.escrowId as string | undefined,
        };
      });

      const result = await payout.sendBatch(requests);
      for (const sent of result.successful) recordSessionCreator(sent.session?.id, rampPrincipal(req));
      return { ...result, provider: "wise" };
    } catch (err) {
      return reply.status(502).send({
        error: "wise_batch_failed",
        message: err instanceof Error ? err.message : "Failed to process batch payout",
      });
    }
  });

  // ── Webhooks ──────────────────────────────────────────────────────

  app.post("/api/fiat-ramp/webhook/stripe", async (req, reply) => {
    // RETIRED (audit PR2): unsigned webhook — any authenticated caller could forge a
    // Stripe event and mint credits. 410 unless the legacy dev-only flag is set.
    if (!legacyFiatCreditsEnabled()) {
      return reply.status(410).send({ error: "gone", message: RETIRED_FIAT_CREDITS_MSG });
    }
    const body = req.body as { type?: string; data?: { object?: Record<string, unknown> } } | undefined;
    if (!body?.type || !body?.data?.object) {
      return { received: false };
    }

    const client = getStripeOnramp();
    const session = client.handleWebhook(body.type, body.data.object);
    if (session) return { received: true, session };

    const credits = getStripeCredits();
    if (body.type === "checkout.session.completed") {
      const balance = credits.handleCheckoutWebhook(body.data.object);
      if (balance) return { received: true, balance };
    }

    return { received: true };
  });

  app.post("/api/fiat-ramp/webhook/yellowcard", async (req, reply) => {
    // RETIRED (audit PR2): unsigned webhook. Yellow Card also stays disabled until its
    // inbound X-YC-Signature (base64 HMAC-SHA256 of the raw body, per the Yellow Card
    // docs) is verified against a real signed sample. 410 unless the legacy flag is set.
    if (!legacyFiatCreditsEnabled()) {
      return reply.status(410).send({ error: "gone", message: RETIRED_FIAT_CREDITS_MSG });
    }
    const body = req.body as { event?: string; data?: Record<string, unknown> } | undefined;
    if (!body?.event || !body?.data) {
      return { received: false };
    }

    const { offramp, onramp } = getYellowcard();
    const offSession = offramp.handleWebhook(body.event, body.data);
    if (offSession) return { received: true, session: offSession };

    const onSession = onramp.handleWebhook(body.event, body.data);
    if (onSession) return { received: true, session: onSession };

    return { received: true };
  });

  // ── Session Listing ───────────────────────────────────────────────

  app.get<{
    Querystring: { provider?: string };
  }>("/api/fiat-ramp/sessions", async (req, reply) => {
    // Each caller sees the sessions it made; the administrator sees every session.
    const admin = isAdminCaller(req);
    const principal = rampPrincipal(req);
    if (!admin && principal === null) return reply.status(401).send(AUTHENTICATION_REQUIRED);
    const provider = req.query.provider;
    const sessions = [];

    if (!provider || provider === "stripe") {
      sessions.push(...getStripeOnramp().listSessions());
    }
    if (!provider || provider === "yellowcard") {
      const { offramp, onramp } = getYellowcard();
      sessions.push(...offramp.listSessions());
      sessions.push(...onramp.listSessions());
    }
    if (!provider || provider === "wise") {
      sessions.push(...getWise().payout.listSessions());
    }

    return { sessions: admin ? sessions : sessions.filter((s) => sessionCreators.get(s.id) === principal) };
  });

  // ── Testnet USDC faucet: the administrator's ─────────────────────

  /**
   * POST /api/faucet/usdc
   *
   * Mints test USDC to one address with the server's key (MockUSDC on Sepolia). Only the
   * administrator may call it, within the server-spend limits (services/server-spend.ts). The
   * address must be a valid EVM address and the amount a whole number from 1 to FAUCET_MAX_DRIP,
   * both checked before anything is built. A sending that fails is answered as failed (502),
   * and no answer carries a transaction that was not sent.
   */
  app.post("/api/faucet/usdc", async (req, reply) => {
    if (!isAdminCaller(req)) {
      const refusal = adminOnlySpend("testnet_faucet");
      return reply.status(refusal.status).send(refusal.body);
    }
    const body = req.body as { walletAddress?: unknown; amount?: unknown } | undefined;

    if (typeof body?.walletAddress !== "string" || !isAddress(body.walletAddress, { strict: false })) {
      return reply.status(400).send({ error: "invalid_wallet_address", message: "walletAddress must be a valid EVM address (0x + 40 hex chars)." });
    }

    const amount = body.amount ?? FAUCET_DEFAULT_DRIP;
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1 || amount > FAUCET_MAX_DRIP) {
      return reply.status(400).send({ error: "invalid_amount", message: `amount must be a whole number from 1 to ${FAUCET_MAX_DRIP} USDC.` });
    }

    const MOCK_USDC = FAUCET_TOKEN;
    const amountRaw = BigInt(amount) * BigInt(1e6); // 6 decimals

    const privateKey = process.env.DEPLOYER_PRIVATE_KEY || process.env.PCC_GATEWAY_PRIVATE_KEY;
    if (!privateKey) {
      return reply.status(503).send({
        error: "faucet_not_configured",
        message: "The faucet has no signing key: set DEPLOYER_PRIVATE_KEY or PCC_GATEWAY_PRIVATE_KEY. Nothing was sent.",
      });
    }

    const limited = takeServerSpend("testnet_faucet", serverSpendCallerOf(req));
    if (limited) return reply.status(limited.status).send(limited.body);

    try {
      const { createWalletClient, http, encodeFunctionData } = await import("viem");
      const { privateKeyToAccount } = await import("viem/accounts");
      const { sepolia } = await import("viem/chains");

      const account = privateKeyToAccount(privateKey as `0x${string}`);
      const client = createWalletClient({
        account,
        chain: sepolia,
        transport: http("https://rpc.sepolia.org"),
      });

      const mintData = encodeFunctionData({
        abi: [{ name: "mint", type: "function", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [] }],
        functionName: "mint",
        args: [body.walletAddress as `0x${string}`, amountRaw],
      });

      const txHash = await client.sendTransaction({
        to: MOCK_USDC as `0x${string}`,
        data: mintData,
      });

      return {
        success: true,
        provider: "faucet",
        walletAddress: body.walletAddress,
        amount: `${amount}.00`,
        currency: "mUSDC",
        network: "sepolia",
        txHash,
        tokenContract: MOCK_USDC,
        note: "Testnet USDC mint sent. Transaction confirming on Sepolia.",
      };
    } catch (err) {
      req.log?.warn({ err: err instanceof Error ? err.message : String(err) }, "faucet mint failed");
      return reply.status(502).send({
        success: false,
        error: "faucet_send_failed",
        message: "The mint transaction could not be sent. Nothing was minted.",
      });
    }
  });

  /** GET /api/faucet/usdc — the administrator's description of the faucet. It sends nothing. */
  app.get("/api/faucet/usdc", async (req, reply) => {
    if (!isAdminCaller(req)) {
      const refusal = adminOnlySpend("testnet_faucet");
      return reply.status(refusal.status).send(refusal.body);
    }
    return {
      endpoint: "POST /api/faucet/usdc",
      body: { walletAddress: "0x...", amount: FAUCET_DEFAULT_DRIP },
      description: "Testnet USDC faucet for the administrator. Mints mUSDC to one wallet on Sepolia. A GET sends nothing.",
      limits: { maxPerRequest: FAUCET_MAX_DRIP, currency: "mUSDC", network: "sepolia" },
      tokenContract: FAUCET_TOKEN,
    };
  });
}
