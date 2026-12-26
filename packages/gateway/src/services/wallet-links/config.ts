import { deploymentEnvName } from "../../mcp/mcp-api-base.js";
import { publicOrigin, PublicOriginUnconfiguredError } from "../public-origin.js";

/** Current server settings are read at proof/approval time, never from a request. */
export interface WalletLinkConfig {
  publicOrigin: string;
  domain: string;
  uri: string;
  env: string;
  allowedChainIds: readonly number[];
}

export function walletLinkConfig(): WalletLinkConfig {
  // A missing origin in production refuses as public_origin_unconfigured; an unusable one keeps its own name.
  let origin: URL;
  try {
    origin = new URL(publicOrigin().origin);
  } catch (error) {
    if (error instanceof PublicOriginUnconfiguredError && error.reason === "missing") throw error;
    throw new Error("invalid_wallet_public_origin");
  }
  const env = deploymentEnvName() || process.env.NODE_ENV || "development";
  return {
    publicOrigin: origin.origin,
    domain: origin.host,
    uri: `${origin.origin}/link`,
    env: env === "production" ? "prod" : env,
    allowedChainIds: [84532],
  };
}
