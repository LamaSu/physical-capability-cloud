/**
 * x402 Payment Middleware — server-side.
 *
 * Wraps protected routes with HTTP 402 payment gates. When a client
 * requests a protected resource without payment, the middleware returns
 * 402 with PAYMENT-REQUIRED header. When the client retries with a
 * PAYMENT-SIGNATURE header, the middleware verifies + settles the payment
 * and passes through to the route handler.
 *
 * This class holds no facilitator connection and no secret to verify a payment signature with,
 * so a PAYMENT-SIGNATURE header never counts as payment here: a protected route answers 402 with
 * or without one, verifyPayment refuses with "payment_verification_unavailable", and
 * settlePayment reports no settlement and no transaction. A real facilitator (for example
 * @x402/express or @x402/hono) is what can accept a payment.
 */

import type {
  X402PaymentRequired,
  X402PaymentPayload,
  X402SettlementResponse,
  X402RouteConfig,
  Address,
} from "@pcc/spec";

export interface X402Config {
  /** Facilitator URL for verify + settle */
  facilitatorUrl: string;
  /** Network in CAIP-2 format */
  network: string;
  /** USDC contract address on the target chain */
  usdcAddress: Address;
  /** Our treasury address */
  treasuryAddress: Address;
}

/** Route pattern → payment config */
export type RoutePaymentMap = Record<string, X402RouteConfig>;

/**
 * Framework-agnostic x402 middleware logic.
 *
 * Returns helper functions that can be wired into any HTTP framework.
 */
export class X402Middleware {
  private config: X402Config;
  private routes: RoutePaymentMap;

  constructor(config: X402Config, routes: RoutePaymentMap) {
    this.config = config;
    this.routes = routes;
  }

  /**
   * Check if a request requires payment and hasn't paid yet.
   * Returns the PaymentRequired payload if payment needed, null if paid/free.
   */
  checkPayment(
    method: string,
    path: string,
    paymentSignatureHeader?: string,
  ): { requiresPayment: true; payload: X402PaymentRequired } | { requiresPayment: false } {
    const routeKey = `${method.toUpperCase()} ${path}`;
    const routeConfig = this.routes[routeKey];

    if (!routeConfig) {
      return { requiresPayment: false }; // Free route
    }

    // A payment header this class cannot verify is not payment: the route still answers 402.
    void paymentSignatureHeader;

    // No verified payment — return 402
    const priceInAtomicUnits = this.parsePrice(routeConfig.price);

    const paymentRequired: X402PaymentRequired = {
      x402Version: 2,
      resource: {
        url: path,
        description: routeConfig.description,
      },
      accepts: [
        {
          scheme: routeConfig.scheme,
          network: this.config.network,
          amount: priceInAtomicUnits,
          asset: this.config.usdcAddress,
          payTo: routeConfig.payTo,
          maxTimeoutSeconds: 300,
        },
      ],
    };

    return { requiresPayment: true, payload: paymentRequired };
  }

  /**
   * Verify a payment payload. Without a facilitator and its secret there is nothing to verify the
   * signature against, so this refuses every payload.
   */
  async verifyPayment(paymentPayload: X402PaymentPayload): Promise<{
    valid: boolean;
    payer?: Address;
    error?: string;
  }> {
    void paymentPayload;
    return { valid: false, error: "payment_verification_unavailable" };
  }

  /**
   * Settle a payment. Without a facilitator nothing is settled: the answer says so and carries no
   * transaction.
   */
  async settlePayment(paymentPayload: X402PaymentPayload): Promise<X402SettlementResponse> {
    void paymentPayload;
    return {
      success: false,
      errorReason: "payment_settlement_unavailable",
      transaction: "",
      network: this.config.network,
    };
  }

  /**
   * Encode a PaymentRequired payload to base64 for the header.
   */
  encodeHeader(payload: X402PaymentRequired): string {
    return Buffer.from(JSON.stringify(payload)).toString("base64");
  }

  /**
   * Decode a PAYMENT-SIGNATURE header from base64.
   */
  decodePaymentSignature(header: string): X402PaymentPayload {
    return JSON.parse(Buffer.from(header, "base64").toString("utf-8"));
  }

  /** Parse "$0.10" → "100000" (USDC has 6 decimals) */
  private parsePrice(price: string): string {
    const match = price.match(/^\$?(\d+\.?\d*)$/);
    if (!match) return "0";
    return Math.round(parseFloat(match[1]) * 1_000_000).toString();
  }
}
