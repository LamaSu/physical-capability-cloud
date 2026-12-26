import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { privateKeyToAccount } from "viem/accounts";
import { siweAuthPlugin, parseSiweMessage } from "../auth/siwe-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { publicOrigin, PublicOriginUnconfiguredError } from "../services/public-origin.js";
import { MAX_AS_OF_SKEW_MS } from "@pcc/spec";
import { buildSiweMessage } from "../../../../apps/dashboard/src/lib/siwe-message.js";

// Local chain 31337 public test account 0.
const account = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const SITE = "http://127.0.0.1:3200";
const SITE_HOST = "127.0.0.1:3200";
const OTHER_HOST = "TEST_other.invalid";
let app: FastifyInstance;

beforeEach(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("PCC_PUBLIC_URL", SITE);
  vi.stubEnv("PCC_SIGVERIFY_CHAIN_ID", "84532");
  initStore({ seed: false });
  app = Fastify({ logger: false, trustProxy: true });
  await app.register(cookie, { secret: "TEST_siwe_public_origin_cookie_secret" });
  await app.register(siweAuthPlugin);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  closeStore();
  vi.unstubAllEnvs();
});

async function nonce(): Promise<string> {
  return (await app.inject({ method: "GET", url: "/api/auth/nonce" })).json().nonce;
}

function message(fields: { domain?: string; uri?: string; chainId?: number; nonce: string; issuedAt?: string; extra?: string[] }) {
  return [
    `${fields.domain ?? SITE_HOST} wants you to sign in with your Ethereum account:`, account.address,
    "", "Sign in to PCC.", "",
    `URI: ${fields.uri ?? SITE}`, "Version: 1", `Chain ID: ${fields.chainId ?? 84532}`,
    `Nonce: ${fields.nonce}`, `Issued At: ${fields.issuedAt ?? new Date().toISOString()}`,
    ...(fields.extra ?? []),
  ].join("\n");
}

async function verify(text: string, headers: Record<string, string> = {}) {
  const signature = await account.signMessage({ message: text });
  return app.inject({ method: "POST", url: "/api/auth/verify", headers, payload: { message: text, signature } });
}

function sessionCount(): number {
  return getRepos().sessions.listActive(new Date().toISOString()).length;
}

describe("sign-in belongs to the configured public origin", () => {
  it("refuses a message for another host even when Host and X-Forwarded-Host name that host", async () => {
    const text = message({ domain: OTHER_HOST, uri: `https://${OTHER_HOST}`, nonce: await nonce() });
    const response = await verify(text, { host: OTHER_HOST, "x-forwarded-host": OTHER_HOST });
    expect(response.statusCode).toBe(401);
    expect(response.json().error).toBe("Domain mismatch");
    expect(sessionCount()).toBe(0);
  });

  it("accepts the configured host whatever the request headers say", async () => {
    const response = await verify(message({ nonce: await nonce() }), { host: OTHER_HOST, "x-forwarded-host": OTHER_HOST });
    expect(response.statusCode).toBe(200);
    expect(response.json().address).toBe(account.address);
    expect(sessionCount()).toBe(1);
  });

  it("refuses a URI on another origin under the configured domain", async () => {
    const response = await verify(message({ uri: `https://${OTHER_HOST}`, nonce: await nonce() }));
    expect(response.statusCode).toBe(401);
    expect(response.json().error).toBe("Domain mismatch");
  });

  it("refuses a message with a second Nonce line", async () => {
    const fresh = await nonce();
    const response = await verify(message({ nonce: fresh, extra: [`Nonce: ${await nonce()}`] }));
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe("Invalid SIWE message format");
    expect(parseSiweMessage(message({ nonce: fresh, extra: [`Nonce: ${fresh}`] }))).toBeNull();
  });

  it("reads each field only in its own place", () => {
    const valid = message({ nonce: "TEST_nonce_1234" });
    expect(parseSiweMessage(valid)?.nonce).toBe("TEST_nonce_1234");
    // A field line in another field's place is refused, and so are a repeated URI and an unknown line.
    expect(parseSiweMessage(valid.replace("URI: ", "Nonce: TEST_moved\nURI: "))).toBeNull();
    expect(parseSiweMessage(`${valid}\nURI: https://${OTHER_HOST}`)).toBeNull();
    expect(parseSiweMessage(`${valid}\nUnknown: x`)).toBeNull();
  });

  it("accepts an issue time ahead by the clock allowance and refuses one a millisecond further", async () => {
    const fresh = [await nonce(), await nonce()];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const now = Date.now();
      const ahead = await verify(message({ nonce: fresh[0]!, issuedAt: new Date(now + MAX_AS_OF_SKEW_MS + 1).toISOString() }));
      expect(ahead.statusCode).toBe(401);
      expect(ahead.json().error).toBe("SIWE message issued in the future");
      expect(ahead.json().message).toBe("This device's clock seems to be about 5 minutes ahead of the server's. Set the device to take its time automatically, then sign in again.");
      expect(sessionCount()).toBe(0);
      const edge = await verify(message({ nonce: fresh[1]!, issuedAt: new Date(now + MAX_AS_OF_SKEW_MS).toISOString() }));
      expect(edge.statusCode).toBe(200);
      expect(sessionCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a second use of a nonce inside the clock allowance", async () => {
    const text = message({ nonce: await nonce(), issuedAt: new Date(Date.now() + 20_000).toISOString() });
    expect((await verify(text)).statusCode).toBe(200);
    const repeated = await verify(text);
    expect(repeated.statusCode).toBe(401);
    expect(repeated.json().error).toBe("Nonce expired or invalid");
    expect(sessionCount()).toBe(1);
  });

  it("accepts an issue time exactly five minutes old and refuses one a millisecond older", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fresh = [await nonce(), await nonce()];
      // A second after the nonces were given: the stale message is earlier than them by less than the clock allowance.
      vi.setSystemTime(Date.now() + 1_000);
      const now = Date.now();
      const stale = await verify(message({ nonce: fresh[0]!, issuedAt: new Date(now - 300_001).toISOString() }));
      expect(stale.statusCode).toBe(401);
      expect(stale.json().error).toBe("SIWE message too old (>5 minutes)");
      expect(stale.json().message).toBe("This sign-in took longer than five minutes. Begin it again.");
      const edge = await verify(message({ nonce: fresh[1]!, issuedAt: new Date(now - 300_000).toISOString() }));
      expect(edge.statusCode).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names why a sign-in is too old: slow, a clock behind, or a nonce no longer known", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const givenAt = Date.now();
      const slow = await nonce();
      const behind = await nonce();
      vi.setSystemTime(givenAt + 6 * 60_000);
      // Signed a second after the nonce was given, sent six minutes later: the clock is right.
      const late = await verify(message({ nonce: slow, issuedAt: new Date(givenAt + 1_000).toISOString() }));
      expect(late.statusCode).toBe(401);
      expect(late.json().error).toBe("SIWE message too old (>5 minutes)");
      expect(late.json().message).toBe("This sign-in took longer than five minutes. Begin it again.");
      // Signed with a time earlier than the nonce's by more than the clock allowance: the clock runs behind.
      const early = await verify(message({ nonce: behind, issuedAt: new Date(givenAt - MAX_AS_OF_SKEW_MS - 1).toISOString() }));
      expect(early.statusCode).toBe(401);
      expect(early.json().error).toBe("SIWE message too old (>5 minutes)");
      expect(early.json().message).toBe("This device's clock seems to be about 11 minutes behind the server's. Set the device to take its time automatically, then sign in again.");
      // A nonce the server doesn't know (any more): both possibilities.
      const unknown = await verify(message({ nonce: "TEST0nonce0no0longer0known", issuedAt: new Date(givenAt + 1_000).toISOString() }));
      expect(unknown.statusCode).toBe(401);
      expect(unknown.json().error).toBe("SIWE message too old (>5 minutes)");
      expect(unknown.json().message).toBe("This sign-in took longer than five minutes, or this device's clock is behind the server's. Begin the sign-in again; if this comes back, set the device to take its time automatically.");
      expect(sessionCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a Not Before time in the future", async () => {
    const notBefore = new Date(Date.now() + 1_000).toISOString();
    const response = await verify(message({ nonce: await nonce(), extra: [`Not Before: ${notBefore}`] }));
    expect(response.statusCode).toBe(401);
    expect(response.json().error).toBe("SIWE message not yet valid");
    expect(sessionCount()).toBe(0);
  });

  it("compares a scheme in front of the domain with the configured origin's scheme", async () => {
    const other = await verify(message({ domain: `https://${SITE_HOST}`, nonce: await nonce() }));
    expect(other.statusCode).toBe(401);
    expect(other.json().error).toBe("Domain mismatch");
    const same = await verify(message({ domain: `http://${SITE_HOST}`, nonce: await nonce() }));
    expect(same.statusCode).toBe(200);
  });

  it("signs in an ordinary wallet through the dashboard's own message from another chain", async () => {
    for (const walletChain of [1, 8453]) {
      // The dashboard builds the message from the page's host and origin and the wallet's current chain.
      const text = buildSiweMessage({
        domain: SITE_HOST, address: account.address, statement: "Sign in to Physical Capability Cloud",
        uri: SITE, version: "1", chainId: walletChain, nonce: await nonce(), issuedAt: new Date().toISOString(),
      });
      expect(text).toContain(`Chain ID: ${walletChain}`);
      const response = await verify(text);
      expect(response.statusCode).toBe(200);
      expect(response.json().address).toBe(account.address);
    }
    expect(sessionCount()).toBe(2);
  });

  it("signs in an ordinary wallet whatever the sign-in chain setting says", async () => {
    vi.stubEnv("PCC_SIGVERIFY_CHAIN_ID", "TEST_not_a_chain");
    const response = await verify(message({ nonce: await nonce(), chainId: 1 }));
    expect(response.statusCode).toBe(200);
    expect(sessionCount()).toBe(1);
  });

  it("refuses a message whose Chain ID is missing or not a number", async () => {
    const fresh = await nonce();
    const valid = message({ nonce: fresh });
    for (const text of [valid.replace("Chain ID: 84532\n", ""), valid.replace("Chain ID: 84532", "Chain ID: TEST_base")]) {
      const response = await verify(text);
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe("Invalid SIWE message format");
    }
    expect(sessionCount()).toBe(0);
  });

  it("answers public_origin_unconfigured in production without the setting", async () => {
    vi.stubEnv("PCC_PUBLIC_URL", "");
    vi.stubEnv("PCC_GATEWAY_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    const response = await verify(message({ nonce: await nonce() }));
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "public_origin_unconfigured" });
  });
});

describe("publicOrigin", () => {
  it("refuses by name in production without the setting", () => {
    expect(() => publicOrigin({ NODE_ENV: "production" })).toThrow(PublicOriginUnconfiguredError);
    expect(() => publicOrigin({ NODE_ENV: "production" })).toThrow(/public_origin_unconfigured/);
  });

  it("is the local listen address in development", () => {
    expect(publicOrigin({ NODE_ENV: "development", PORT: "4100" })).toEqual({
      origin: "http://localhost:4100", host: "localhost:4100", hostname: "localhost", baseUrl: "http://localhost:4100",
    });
  });

  it("refuses an origin with credentials", () => {
    expect(() => publicOrigin({ PCC_PUBLIC_URL: "https://TEST_user:TEST_pass@127.0.0.1" })).toThrow(/public_origin_unconfigured/);
  });

  it("starts the gateway in production with the setting and signs in for that host only", async () => {
    vi.stubEnv("PCC_PUBLIC_URL", SITE);
    vi.stubEnv("PCC_GATEWAY_URL", "");
    vi.stubEnv("PCC_LISTEN_HOST", "127.0.0.1");
    const { createGateway } = await import("../server.js");
    const gateway = await createGateway(0);
    vi.stubEnv("NODE_ENV", "production");
    try {
      await expect(gateway.start()).resolves.toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(gateway.app.server.listening).toBe(true);
      const fresh = async () => (await gateway.app.inject({ method: "GET", url: "/api/auth/nonce" })).json().nonce as string;
      const signIn = async (text: string) => gateway.app.inject({
        method: "POST", url: "/api/auth/verify", headers: { host: OTHER_HOST },
        payload: { message: text, signature: await account.signMessage({ message: text }) },
      });
      expect((await signIn(message({ nonce: await fresh() }))).statusCode).toBe(200);
      const second = await signIn(message({ domain: OTHER_HOST, uri: `https://${OTHER_HOST}`, nonce: await fresh() }));
      expect(second.statusCode).toBe(401);
      expect(second.json().error).toBe("Domain mismatch");
    } finally {
      vi.stubEnv("NODE_ENV", "test");
      await gateway.app.close();
    }
  }, 60_000);

  it("makes the gateway start refuse in production without the setting", async () => {
    vi.stubEnv("PCC_PUBLIC_URL", "");
    vi.stubEnv("PCC_GATEWAY_URL", "");
    vi.stubEnv("PCC_LISTEN_HOST", "127.0.0.1");
    const { createGateway } = await import("../server.js");
    const gateway = await createGateway(0);
    vi.stubEnv("NODE_ENV", "production");
    try {
      await expect(gateway.start()).rejects.toThrow(/public_origin_unconfigured/);
      expect(gateway.app.server.listening).toBe(false);
    } finally {
      vi.stubEnv("NODE_ENV", "test");
      await gateway.app.close();
    }
  }, 60_000);
});
