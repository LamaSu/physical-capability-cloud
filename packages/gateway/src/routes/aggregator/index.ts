/**
 * Universal aggregator routes barrel.
 *
 * Registers all /api/aggregator/* routes on the gateway.
 * Wired into server.ts via `await app.register(aggregatorRoutes)`.
 *
 * Routes (Phase 1):
 *   POST  /api/aggregator/ingest/mcp        — admin-gated MCP source ingest
 *   POST  /api/aggregator/ingest/openapi    — admin-gated OpenAPI ingest
 *   POST  /api/aggregator/ingest/agntcy     — admin-gated AGNTCY ADS ingest
 *   POST  /api/aggregator/publish/agntcy    — admin-gated AGNTCY publish
 *   GET   /api/aggregator/agntcy/status     — AGNTCY bridge state + counters
 *   GET   /api/aggregator/tools/search      — registry query (API key required)
 *   POST  /api/aggregator/invoke/:toolId    — keyed invoke proxy + receipt (API key required; x402-gated if priced)
 *   GET   /api/aggregator/receipts/:cid     — public receipt lookup
 *
 * The IndexedToolRegistry is process-singleton (Phase 1 in-memory).
 * Phase 2 swaps in a DB-backed registry while preserving these route shapes.
 */

import type { FastifyInstance } from "fastify";
import {
  IndexedToolRegistry,
  NonceCache,
  type X402GateConfig,
} from "@pcc/aggregator";
import type { Address } from "@pcc/spec";
import { ingestRoutes } from "./ingest.js";
import { searchRoutes } from "./search.js";
import { invokeRoutes } from "./invoke.js";
import { receiptsRoutes } from "./receipts.js";
import { randomBytes } from "node:crypto";
import { agntcyAdminRoutes } from "./agntcy.js";
import { checkOutboundUrl } from "../../services/outbound-url-guard.js";
import { configuredRecipient } from "../../middleware/x402-gate.js";

/**
 * A tool's upstreamUrl was named by whoever listed it (a crawled directory, a manifest), and the
 * invoke route fetches it. Every store passes the outbound guard's address check; the ingest
 * pipeline records a refused tool in its publish errors and stores nothing for it.
 */
class GuardedToolRegistry extends IndexedToolRegistry {
  override upsert(tool: Parameters<IndexedToolRegistry["upsert"]>[0]): ReturnType<IndexedToolRegistry["upsert"]> {
    const destination = checkOutboundUrl(tool.upstreamUrl);
    if (!destination.ok) {
      throw new Error(`tool ${tool.id}: upstreamUrl is not an allowed destination (${destination.reason})`);
    }
    return super.upsert(tool);
  }
}

/** Process-singleton registry used by every aggregator route. */
let _registry: IndexedToolRegistry | undefined;

export function getAggregatorRegistry(): IndexedToolRegistry {
  if (!_registry) _registry = new GuardedToolRegistry();
  return _registry;
}

/** For tests — reset the singleton between cases. */
export function _resetAggregatorRegistryForTests(): void {
  _registry = undefined;
  _x402Gate = undefined;
}

/** Process-singleton x402 gate config — built once from env at first use. */
let _x402Gate: X402GateConfig | undefined;

/** The gate is enabled, but its chain or payee is not usable: paid tools are refused. */
export interface X402GateMisconfigured {
  readonly misconfigured: true;
  /** One per problem; names the setting, never its value. */
  readonly reasons: readonly string[];
}

export function isX402GateMisconfigured(state: X402GateConfig | X402GateMisconfigured | undefined): state is X402GateMisconfigured {
  return state !== undefined && "misconfigured" in state;
}

const KNOWN_X402_CHAINS = new Set(["base-mainnet", "base", "base-sepolia"]);

/**
 * Build (or return cached) X402GateConfig from environment.
 *
 * Env vars consumed:
 *   PCC_X402_ENABLED           — "true" to enable, anything else disables (default off)
 *   PCC_X402_FACILITATOR_URL   — facilitator base URL (default x402.org testnet)
 *   PCC_X402_CHAIN             — "base-mainnet" | "base" | "base-sepolia" (unset: base-sepolia)
 *   PCC_AGGREGATOR_TREASURY    — payee address (required when enabled; configuredRecipient's rule)
 *   PCC_X402_HMAC_KEY          — 32-byte hex for price-tag HMAC
 *   PCC_AGGREGATOR_HMAC_KEY    — fallback HMAC key (re-uses receipt-signer's key)
 *   CDP_API_KEY_ID/SECRET      — production Coinbase facilitator credentials
 *
 * Returns undefined when disabled. When enabled with an unknown chain or an unusable payee it returns
 * X402GateMisconfigured, and a paid tool is refused (503) rather than called for free:
 *
 *   setting                      | PCC_X402_ENABLED | result for a paid tool
 *   -----------------------------|------------------|-----------------------------------------
 *   off                          | not "true"       | free (the gate is off)
 *   right chain and payee        | "true"           | 402 challenge, then the paid call
 *   wrong chain or payee         | "true"           | 503 payment_gate_misconfigured, no call
 *
 * Free tools are called in every row.
 */
export function getX402GateConfig(): X402GateConfig | X402GateMisconfigured | undefined {
  if (_x402Gate) return _x402Gate;
  const enabled = (process.env.PCC_X402_ENABLED ?? "").toLowerCase() === "true";
  if (!enabled) return undefined;
  const chain = (process.env.PCC_X402_CHAIN ?? "base-sepolia").toLowerCase();
  const payTo = configuredRecipient(process.env.PCC_AGGREGATOR_TREASURY) as Address | null;
  const reasons = [
    ...(KNOWN_X402_CHAINS.has(chain) ? [] : ["PCC_X402_CHAIN is not base-mainnet, base or base-sepolia"]),
    ...(payTo ? [] : ["PCC_AGGREGATOR_TREASURY is not a usable payee address"]),
  ];
  // Not cached, so a corrected environment is read on the next call.
  if (reasons.length > 0 || !payTo) return { misconfigured: true, reasons };
  const { network, usdcAddress, defaultFacilitatorUrl } =
    resolveChainConfig(chain);
  const facilitatorUrl =
    process.env.PCC_X402_FACILITATOR_URL ?? defaultFacilitatorUrl;
  const hmacSecretHex = resolveHmacKey();
  _x402Gate = {
    enabled,
    network,
    usdcAddress,
    payTo,
    maxTimeoutSeconds: 300,
    facilitator: {
      url: facilitatorUrl,
      cdpApiKeyId: process.env.CDP_API_KEY_ID,
      cdpApiKeySecret: process.env.CDP_API_KEY_SECRET,
    },
    hmacSecretHex,
    nonceCache: new NonceCache({ ttlMs: 10 * 60 * 1000 }),
  };
  return _x402Gate;
}

function resolveChainConfig(chain: string): {
  network: string;
  usdcAddress: Address;
  defaultFacilitatorUrl: string;
} {
  switch (chain) {
    case "base":
    case "base-mainnet":
      return {
        network: "eip155:8453",
        usdcAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address,
        defaultFacilitatorUrl:
          "https://api.cdp.coinbase.com/platform/v2/x402",
      };
    case "base-sepolia":
    default:
      return {
        network: "eip155:84532",
        usdcAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Address,
        defaultFacilitatorUrl: "https://x402.org/facilitator",
      };
  }
}

function resolveHmacKey(): string {
  const k1 = process.env.PCC_X402_HMAC_KEY;
  if (k1 && /^[0-9a-fA-F]{64}$/.test(k1)) return k1.toLowerCase();
  const k2 = process.env.PCC_AGGREGATOR_HMAC_KEY;
  if (k2 && /^[0-9a-fA-F]{64}$/.test(k2)) return k2.toLowerCase();
  // Ephemeral fallback — production deploys MUST set one of the above so
  // the gateway can verify priceTags across restarts.
  // eslint-disable-next-line no-console
  console.warn(
    "[x402] no PCC_X402_HMAC_KEY or PCC_AGGREGATOR_HMAC_KEY set; using ephemeral key (priceTags will not verify across restarts)",
  );
  return randomBytes(32).toString("hex");
}

export async function aggregatorRoutes(app: FastifyInstance): Promise<void> {
  await app.register(ingestRoutes);
  await app.register(searchRoutes);
  await app.register(invokeRoutes);
  await app.register(receiptsRoutes);
  await app.register(agntcyAdminRoutes);
}
