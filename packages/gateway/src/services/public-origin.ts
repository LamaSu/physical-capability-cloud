/**
 * The one public origin of this installation, read from settings and never from a request.
 *
 * `PCC_PUBLIC_URL` names it (with `PCC_GATEWAY_URL` as the older name the wallet-link proofs
 * already read). In production a missing or unusable value is a named refusal at start and at
 * every use; outside production the default is the local listen address. Request headers
 * (`Host`, `X-Forwarded-Host`, `X-Forwarded-Proto`) never decide which host a signed message,
 * a passkey or a generated link belongs to.
 */

export class PublicOriginUnconfiguredError extends Error {
  readonly code = "public_origin_unconfigured";
  constructor(readonly reason: "missing" | "invalid") {
    super(reason === "missing"
      ? "public_origin_unconfigured: PCC_PUBLIC_URL must name this installation's public origin in production"
      : "public_origin_unconfigured: PCC_PUBLIC_URL is not an http(s) origin without credentials");
    this.name = "PublicOriginUnconfiguredError";
  }
}

export interface PublicOrigin {
  /** scheme://host[:port], no trailing slash. */
  origin: string;
  /** host[:port], lowercase: the EIP-4361 domain. */
  host: string;
  /** host without port: the WebAuthn relying-party id. */
  hostname: string;
  /** origin plus the configured base path, no trailing slash: the base of links the server hands out. */
  baseUrl: string;
}

export function publicOrigin(env: NodeJS.ProcessEnv = process.env): PublicOrigin {
  const configured = (env.PCC_PUBLIC_URL || env.PCC_GATEWAY_URL || "").trim();
  let raw = configured;
  if (!raw) {
    if (env.NODE_ENV === "production") throw new PublicOriginUnconfiguredError("missing");
    raw = `http://localhost:${/^\d{1,5}$/.test(env.PORT ?? "") ? env.PORT : "3200"}`;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PublicOriginUnconfiguredError("invalid");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !url.hostname) {
    throw new PublicOriginUnconfiguredError("invalid");
  }
  return {
    origin: url.origin,
    host: url.host.toLowerCase(),
    hostname: url.hostname.toLowerCase(),
    baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`,
  };
}

/** Whether a raw `Host` header names exactly the expected host. X-Forwarded-Host is never read. */
export function rawHostIs(rawHost: string | undefined, expectedHost: string): boolean {
  return typeof rawHost === "string" && rawHost.trim().toLowerCase() === expectedHost.toLowerCase();
}
