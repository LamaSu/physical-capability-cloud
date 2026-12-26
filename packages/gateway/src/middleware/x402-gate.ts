/**
 * Fastify payment gate — supports both MPP (mppx/Tempo, default) and x402 (legacy).
 *
 * Protocol selection via environment variable:
 *   (default)           -> MPP (mppx/Tempo) — requires MPP_SECRET_KEY
 *   PCC_X402_LEGACY=true -> x402 (legacy, deprecated)
 *   MPP_ENABLED=true    -> backwards-compat alias for MPP (same as default now)
 *
 * x402 mode: verifies and settles nothing itself (packages/payments refuses both without a
 * facilitator); a paid route stays at 402. PCC_X402_FACILITATOR_URL names the facilitator.
 * MPP mode: uses mppx with Tempo charge method + WWW-Authenticate headers.
 *
 * Recipient: x402 asks for payment to PCC_TREASURY_ADDRESS; MPP to TEMPO_RECIPIENT when it is
 * set, else PCC_TREASURY_ADDRESS. There is no default: with payments on and no configured
 * recipient (a well-formed address outside the zero range, not one repeated digit, not an account
 * of the public test mnemonic), every priced route answers 503 payments_not_configured.
 *
 * @deprecated x402 path — activate with PCC_X402_LEGACY=true
 */
import { publicOrigin } from "../services/public-origin.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { isAddress } from "viem";
import { X402Middleware, type RoutePaymentMap, type X402Config } from "@pcc/payments";
import { MppMiddleware } from "@pcc/payments";
import { hasValidAdminKey } from "../readmodels/job-execution.js";

// ---------------------------------------------------------------------------
// Shared route pricing — single source of truth for both protocols
// ---------------------------------------------------------------------------

interface RoutePricing {
  /** Human-readable dollar price e.g. "$0.01" */
  price: string;
  description: string;
}

/** Canonical payment route map — both protocols are derived from this. */
export const PAYMENT_ROUTES: Record<string, RoutePricing> = {
  "POST /api/capabilities/quote": {
    price: "$0.01",
    description: "Quote a workflow — returns pricing breakdown",
  },
  "POST /api/capabilities/simulate": {
    price: "$0.05",
    description: "Dry-run simulation — estimate time, cost, and resource usage",
  },
  "POST /api/capabilities/route": {
    price: "$0.02",
    description: "Optimization routing — find best kernel assignment",
  },
  "GET /api/capabilities/search": {
    price: "$0.001",
    description: "Search capabilities across all kernels",
  },
};

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const NETWORK = "eip155:84532"; // Base Sepolia
const USDC_ADDRESS = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // Base Sepolia USDC

/** The accounts of the public test mnemonic (#0 to #9): their keys are published, so anybody can take what is paid to them. */
const PUBLIC_TEST_ACCOUNTS: ReadonlySet<string> = new Set([
  "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
  "0x976EA74026E726554dB657fA54763abd0C3a0aa9", "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955",
  "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8F", "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
].map((a) => a.toLowerCase()));

/**
 * `raw` as a payment recipient, or null: it must be a well-formed address (a mixed-case one with a
 * valid checksum), outside the zero range (below 0x10000), not one hex digit repeated, and not an
 * account of the public test mnemonic.
 */
export function configuredRecipient(raw: string | undefined): `0x${string}` | null {
  const value = (raw ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(value) || !isAddress(value, { strict: true })) return null;
  const lower = value.toLowerCase();
  if (/^0x0{36}/.test(lower) || /^0x([0-9a-f])\1{39}$/.test(lower) || PUBLIC_TEST_ACCOUNTS.has(lower)) return null;
  return value as `0x${string}`;
}

/**
 * The settings the payment gate runs on, read when it registers. Payments are on with
 * PCC_PAYMENT_ENABLED=true (or the older PCC_X402_ENABLED=true). MPP is the default protocol;
 * x402 is chosen with PCC_X402_LEGACY=true, or with MPP_ENABLED=false (MPP_ENABLED=true is the
 * older opt-in name). MPP without MPP_SECRET_KEY falls back to x402, which pays
 * PCC_TREASURY_ADDRESS; with the secret and TEMPO_RECIPIENT set, MPP pays TEMPO_RECIPIENT, and a
 * TEMPO_RECIPIENT that is not a real address does not fall back to the treasury. `runs` is the
 * protocol priced routes answer with. The agent card reads the same function.
 */
export function paymentGateSettings(): {
  enabled: boolean;
  useMpp: boolean;
  mppSecret: string | undefined;
  recipient: `0x${string}` | null;
  runs: "mpp" | "x402";
} {
  const enabled = process.env.PCC_PAYMENT_ENABLED === "true" || process.env.PCC_X402_ENABLED === "true";
  const x402Legacy =
    process.env.PCC_X402_LEGACY === "true" ||
    (process.env.MPP_ENABLED === undefined && process.env.PCC_X402_LEGACY === undefined
      ? false
      : process.env.MPP_ENABLED === "false");
  const useMpp = !x402Legacy;
  const mppSecret = useMpp && enabled ? process.env.MPP_SECRET_KEY : undefined;
  const tempoSet = (process.env.TEMPO_RECIPIENT ?? "").trim() !== "";
  const recipient = mppSecret && tempoSet
    ? configuredRecipient(process.env.TEMPO_RECIPIENT)
    : configuredRecipient(process.env.PCC_TREASURY_ADDRESS);
  return { enabled, useMpp, mppSecret, recipient, runs: useMpp && (!enabled || mppSecret) ? "mpp" : "x402" };
}

/** The refusal of a priced route while no recipient is configured. */
export const PAYMENTS_NOT_CONFIGURED = Object.freeze({
  error: "payments_not_configured",
  message: "This route is priced, and this gateway has no payment recipient configured (PCC_TREASURY_ADDRESS, or TEMPO_RECIPIENT for MPP). It asks for no payment until one is set.",
});

function x402ConfigFor(treasury: `0x${string}`): X402Config {
  return {
    facilitatorUrl: process.env.PCC_X402_FACILITATOR_URL ?? "http://localhost:4020",
    network: NETWORK,
    usdcAddress: USDC_ADDRESS,
    treasuryAddress: treasury,
  };
}

/** Build the x402 RoutePaymentMap from the shared PAYMENT_ROUTES constant. */
function buildX402Routes(payTo: `0x${string}`): RoutePaymentMap {
  const result: RoutePaymentMap = {};
  for (const [routeKey, { price, description }] of Object.entries(PAYMENT_ROUTES)) {
    result[routeKey] = {
      price,
      scheme: "exact",
      network: NETWORK,
      payTo,
      description,
    };
  }
  return result;
}

const TEMPO_CURRENCY = (process.env.TEMPO_CURRENCY ?? USDC_ADDRESS) as `0x${string}`;

/** Build the MPP route map from the shared PAYMENT_ROUTES constant. */
function buildMppRoutes(): import("@pcc/spec").MppRouteMap {
  const result: import("@pcc/spec").MppRouteMap = {};
  for (const [routeKey, { price, description }] of Object.entries(PAYMENT_ROUTES)) {
    result[routeKey] = {
      amount: MppMiddleware.parsePrice(price),
      description,
    };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Derived route maps (built from PAYMENT_ROUTES)
// ---------------------------------------------------------------------------

const mppRoutes = buildMppRoutes();

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * The route a payment was for, as the app declared it (N107): its pattern, never the caller's path.
 * A path can carry a value (a query, a fragment, an encoded separator, a token in a segment), and
 * recentPayments is shown to an admin who is not the payer.
 */
const routeOf = (req: FastifyRequest) => req.routeOptions?.url ?? "unmatched";

/** Payment stats tracking */
interface PaymentStats {
  totalRequests: number;
  paidRequests: number;
  gatedRequests: number;
  totalRevenue: string; // In USDC atomic units
  recentPayments: Array<{
    path: string;
    payer: string;
    amount: string;
    timestamp: string;
  }>;
}

const stats: PaymentStats = {
  totalRequests: 0,
  paidRequests: 0,
  gatedRequests: 0,
  totalRevenue: "0",
  recentPayments: [],
};

export async function paymentGate(app: FastifyInstance) {
  const { enabled, useMpp, mppSecret, recipient } = paymentGateSettings();
  const protocol = useMpp ? "mpp" : "x402";
  if (enabled && !recipient) {
    app.log.error("[payment-gate] payments are on and no payment recipient is configured; priced routes answer 503 payments_not_configured.");
    app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
      if (PAYMENT_ROUTES[`${req.method} ${req.url.split("?")[0]}`]) {
        return reply.status(503).send(PAYMENTS_NOT_CONFIGURED);
      }
    });
  }
  const payTo = recipient ?? ("0x" as `0x${string}`); // used only when a recipient is configured
  const middleware = new X402Middleware(x402ConfigFor(payTo), buildX402Routes(payTo));

  // Lazily create MPP middleware only when MPP is requested
  let mppMiddleware: MppMiddleware | null = null;
  if (useMpp && enabled && recipient) {
    const secretKey = mppSecret;
    if (!secretKey) {
      app.log.warn("[payment-gate] MPP is the default but MPP_SECRET_KEY is not set — falling back to x402. Set MPP_SECRET_KEY or use PCC_X402_LEGACY=true to silence this warning.");
    } else {
      mppMiddleware = new MppMiddleware({
        secretKey,
        realm: process.env.MPP_REALM,
        recipient,
        currency: TEMPO_CURRENCY,
        testnet: process.env.MPP_TESTNET !== "false",
        routes: mppRoutes,
      });
    }
  }

  // --- MPP path (mppx/Tempo) ---
  if (mppMiddleware) {
    app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
      if (!enabled) return;
      stats.totalRequests++;

      const path = req.url.split("?")[0];
      const check = mppMiddleware!.getRouteHandler(req.method, path);

      if (!check.isProtected) return; // Free route

      // Create a Web API Request from the Fastify request for mppx
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
        else if (Array.isArray(value)) value.forEach(v => headers.append(key, v));
      }

      const webRequest = new Request(
        `${publicOrigin().origin}${req.url}`,
        {
          method: req.method,
          headers,
        },
      );

      try {
        const handler = mppMiddleware!.createChargeHandler(check.routeConfig);
        const result = await handler(webRequest);

        if (result.status === 402) {
          // Payment required — send 402 with WWW-Authenticate header
          stats.gatedRequests++;
          const challengeResponse = result.challenge as Response;
          const wwwAuth = challengeResponse.headers.get("WWW-Authenticate") ?? "";

          reply.status(402).headers({
            "WWW-Authenticate": wwwAuth,
            "Content-Type": "application/json",
          }).send({
            error: "payment_required",
            protocol: "mpp",
            message: check.routeConfig.description,
          });
          return;
        }

        // Payment verified — track and continue
        stats.paidRequests++;
        stats.recentPayments.unshift({
          path: routeOf(req),
          payer: "mpp-verified",
          amount: check.routeConfig.amount,
          timestamp: new Date().toISOString(),
        });
        if (stats.recentPayments.length > 50) stats.recentPayments.pop();
      } catch (err) {
        // Fail CLOSED — payment verification errors block the request (HIGH-05 fix)
        app.log.error({ err }, "[payment-gate] MPP payment check error — blocking request");
        stats.gatedRequests++;
        reply.status(402).headers({ "Content-Type": "application/json" }).send({
          error: "payment_verification_failed",
          message: "Payment verification encountered an error. Please try again.",
        });
        return;
      }
    });
  }

  // --- x402 path (legacy, deprecated) ---
  // @deprecated Use MPP (default) instead. Activate with PCC_X402_LEGACY=true.
  if (!mppMiddleware) {
    if (!useMpp && enabled) {
      app.log.warn(
        "[payment-gate] x402 is deprecated. Set MPP_SECRET_KEY and remove PCC_X402_LEGACY=true to upgrade to MPP.",
      );
    }

    app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
      if (!enabled || !recipient) return; // payment disabled — all routes free (no recipient: refused above)

      stats.totalRequests++;

      const paymentSig = req.headers["payment-signature"] as string | undefined;
      const result = middleware.checkPayment(req.method, req.url.split("?")[0], paymentSig);

      if (!result.requiresPayment) {
        if (paymentSig) {
          // Payment was provided — verify and track
          try {
            const payload = middleware.decodePaymentSignature(paymentSig);
            const verification = await middleware.verifyPayment(payload);
            if (verification.valid) {
              stats.paidRequests++;
              stats.recentPayments.unshift({
                path: routeOf(req),
                payer: verification.payer ?? "unknown",
                amount: payload.accepted.amount,
                timestamp: new Date().toISOString(),
              });
              if (stats.recentPayments.length > 50) stats.recentPayments.pop();
            }
          } catch {
            // If payment decode fails, still let through (middleware said not required)
          }
        }
        return; // Free or paid — continue
      }

      // 402 — payment required
      stats.gatedRequests++;
      const encoded = middleware.encodeHeader(result.payload);
      reply.status(402).headers({
        "PAYMENT-REQUIRED": encoded,
        "Content-Type": "application/json",
        // Deprecation signal to clients
        "X-PCC-Deprecated": "x402",
      }).send({
        error: "payment_required",
        message: result.payload.resource.description,
        x402Version: 2,
        deprecated: true,
        upgrade: "Set MPP_SECRET_KEY on the server and use WWW-Authenticate/Authorization headers (MPP/Tempo protocol).",
      });
    });
  }

  // Payment stats endpoint (admin/debug)
  // Note: URL kept as /api/x402/stats for backwards compat — deprecated when MPP is active
  // Who paid for which path (recentPayments) is an admin's to see (N107); anyone else gets the
  // counts. No client reads this route.
  app.get("/api/x402/stats", async (req) => {
    const { recentPayments, ...counts } = stats;
    return {
      enabled,
      protocol,
      deprecated: protocol === "x402",
      ...counts,
      ...(hasValidAdminKey(req.headers["x-admin-key"]) ? { recentPayments } : {}),
      protectedRoutes: Object.entries(PAYMENT_ROUTES).map(([key, rc]) => ({
        route: key,
        price: rc.price,
        description: rc.description,
      })),
    };
  });

  // List all protected routes (public — helps clients know what needs payment)
  // Note: URL kept as /api/x402/routes for backwards compat — deprecated when MPP is active
  app.get("/api/x402/routes", async () => {
    if (mppMiddleware) {
      return {
        protocol: "mpp",
        deprecated: false,
        routes: mppMiddleware.getProtectedRoutes(),
      };
    }
    return {
      protocol: "x402",
      deprecated: true,
      x402Version: 2,
      network: NETWORK,
      // No recipient configured: none is named, and priced routes answer payments_not_configured.
      payTo: enabled ? recipient : configuredRecipient(process.env.PCC_TREASURY_ADDRESS),
      routes: Object.entries(PAYMENT_ROUTES).map(([key, rc]) => ({
        method: key.split(" ")[0],
        path: key.split(" ")[1],
        price: rc.price,
        scheme: "exact",
        description: rc.description,
      })),
    };
  });
}

/**
 * @deprecated Use `paymentGate` instead. This alias exists for backwards compatibility
 * with any code that imports `x402Gate` directly. Will be removed in a future release.
 */
export const x402Gate = paymentGate;
