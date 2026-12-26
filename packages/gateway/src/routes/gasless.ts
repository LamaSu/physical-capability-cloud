/**
 * Gasless Onboarding Routes
 *
 * Provides endpoints for ERC-4337 smart account onboarding without requiring
 * agents to hold ETH for gas. Bundler/paymaster is resolved across providers
 * (ZeroDev, Coinbase CDP, Pimlico, custom) via config/bundler-config.ts.
 *
 * POST /api/gasless/onboard
 *   - Accepts agent's EOA address
 *   - Returns that EOA's own counterfactual smart account address (or none) + paymaster status
 *   - No transaction sent — just reads the address from the account factory
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

import {
  resolveBundlerConfig,
  redactBundlerUrl,
} from "../config/bundler-config.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface OnboardRequest {
  /** The agent's EOA (externally-owned account) signer address */
  signerAddress: string;
}

interface OnboardResponse {
  /** The signer's own counterfactual smart account address, or null when it could not be computed */
  smartAccountAddress: string | null;
  /** Why no address is given, when smartAccountAddress is null */
  addressUnavailable?: string;
  /** Whether the smart account has been deployed on-chain */
  deployed: boolean;
  /** Chain name */
  chain: string;
  /** Whether Coinbase Paymaster is configured and available */
  paymasterActive: boolean;
  /** Paymaster provider name, if active */
  paymasterProvider?: string;
  /** Bundler URL in use (without API keys) */
  bundlerEndpoint?: string;
  /** EntryPoint version */
  entryPoint: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Validate that a string is a plausible Ethereum address (0x + 40 hex chars).
 * Does not checksum-validate — just structural check.
 */
function isEthAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

/**
 * Detect paymaster/bundler configuration from the environment via the shared
 * bundler-config resolver. Recognizes ZeroDev, Coinbase CDP, Pimlico, and
 * custom bundler URLs. `active` means a paymaster (sponsored gas) is present.
 */
function detectPaymaster(): {
  active: boolean;
  provider?: string;
  url?: string;
} {
  const cfg = resolveBundlerConfig();
  if (cfg.sponsored) {
    return { active: true, provider: cfg.provider, url: cfg.paymasterUrl };
  }
  return { active: false };
}

/** Each chain is read through its own endpoint: Base through BASE_RPC_URL, which has no default. */
function rpcUrlFor(chainName: string): string | null {
  return chainName === "base"
    ? process.env.BASE_RPC_URL?.trim() || null
    : process.env.BASE_SEPOLIA_RPC ?? "https://sepolia.base.org";
}

/**
 * The counterfactual SimpleAccount address of `signerAddress` (salt 0), read from the v0.7
 * SimpleAccountFactory's getAddress view: the same CREATE2 address permissionless's
 * toSimpleSmartAccount computes for that owner. It uses no key of the server's, so it can only ever
 * name the caller's own account. Null when the chain cannot be read; the answer then names no address.
 */
async function computeCounterfactualAddress(
  signerAddress: string,
  chainName: string,
): Promise<string | null> {
  try {
    const { SIMPLE_ACCOUNT_FACTORY_V07 } = await import("@pcc/bundler");
    const { createPublicClient, http } = await import("viem");
    const { baseSepolia, base } = await import("viem/chains");
    const chain = chainName === "base" ? base : baseSepolia;
    const rpcUrl = rpcUrlFor(chainName);
    if (!rpcUrl) return null;
    const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
    const address = await publicClient.readContract({
      address: SIMPLE_ACCOUNT_FACTORY_V07,
      abi: [{
        name: "getAddress", type: "function", stateMutability: "view",
        inputs: [{ name: "owner", type: "address" }, { name: "salt", type: "uint256" }],
        outputs: [{ name: "", type: "address" }],
      }] as const,
      functionName: "getAddress",
      args: [signerAddress as `0x${string}`, 0n],
    });
    return typeof address === "string" && isEthAddress(address) ? address : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

export async function gaslessRoutes(app: FastifyInstance) {
  /**
   * POST /api/gasless/onboard
   *
   * Compute the counterfactual ERC-4337 smart account address for an agent EOA.
   * Does not deploy — just calculates where the smart account WILL be deployed.
   *
   * This is the gasless onboarding entry point: the operator can fund the
   * smart account address before it's deployed, then the first UserOp
   * (sponsored by the paymaster) deploys it atomically.
   */
  app.post<{
    Body: OnboardRequest;
    Reply: OnboardResponse | { error: string };
  }>(
    "/api/gasless/onboard",
    async (
      req: FastifyRequest<{ Body: OnboardRequest }>,
      reply: FastifyReply,
    ) => {
      const body = req.body as Partial<OnboardRequest>;

      // Validate input
      if (!body?.signerAddress) {
        return reply.status(400).send({
          error: "signerAddress is required",
        });
      }

      if (!isEthAddress(body.signerAddress)) {
        return reply.status(400).send({
          error: "signerAddress must be a valid Ethereum address (0x + 40 hex chars)",
        });
      }

      // Detect bundler/paymaster configuration (ZeroDev, Coinbase CDP, custom)
      const paymaster = detectPaymaster();

      // Determine which chain and bundler to use
      const chainName = resolveBundlerConfig().chain;
      const entryPoint = "0.7";

      // Try to compute actual counterfactual address
      const computedAddress = await computeCounterfactualAddress(body.signerAddress, chainName);

      // Check if deployed (only if we have an address)
      let deployed = false;
      if (computedAddress) {
        try {
          const { createPublicClient, http } = await import("viem");
          const { baseSepolia, base } = await import("viem/chains");
          const chain = chainName === "base" ? base : baseSepolia;
          const rpcUrl = rpcUrlFor(chainName);
          if (!rpcUrl) throw new Error("no endpoint for this chain");

          const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
          const code = await publicClient.getCode({
            address: computedAddress as `0x${string}`,
          });
          deployed = !!code && code !== "0x";
        } catch {
          // RPC not available — assume undeployed
          deployed = false;
        }
      }

      // Build response: the signer's own address, or none at all.
      const response: OnboardResponse = {
        smartAccountAddress: computedAddress,
        ...(computedAddress ? {} : { addressUnavailable: "The smart account address of this signer could not be read from the chain. Do not fund any address for it until one is given." }),
        deployed,
        chain: chainName,
        paymasterActive: paymaster.active,
        entryPoint,
      };

      if (paymaster.active) {
        response.paymasterProvider = paymaster.provider;
        // Strip secrets from the URL before exposing it
        const redacted = redactBundlerUrl(paymaster.url);
        if (redacted) response.bundlerEndpoint = redacted;
      }

      return reply.send(response);
    },
  );

  /**
   * GET /api/gasless/status
   *
   * Check gasless infrastructure status: bundler reachable, paymaster configured.
   */
  app.get("/api/gasless/status", async (_req: FastifyRequest, reply: FastifyReply) => {
    const cfg = resolveBundlerConfig();

    return reply.send({
      bundlerConfigured: !!cfg.bundlerUrl,
      paymasterConfigured: cfg.sponsored,
      paymasterProvider: cfg.sponsored ? cfg.provider : null,
      provider: cfg.provider,
      bundlerEndpoint: redactBundlerUrl(cfg.bundlerUrl) ?? null,
      chain: cfg.chain,
      chainId: cfg.chainId,
      entryPoint: "0.7",
      features: {
        gaslessOnboarding: cfg.sponsored && !!cfg.bundlerUrl,
        batchedTransactions: !!cfg.bundlerUrl,
        sessionKeys: false, // planned
      },
    });
  });
}
