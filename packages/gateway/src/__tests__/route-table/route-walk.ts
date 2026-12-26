/**
 * Walks every route the gateway registers, as nobody and as a stranger's signed-in wallet,
 * and answers the status each got. The route list is the server's own: every route Fastify
 * registers, collected by an onRoute hook installed before the first plugin.
 */
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { privateKeyToAccount } from "viem/accounts";

// Local chain 31337 public test accounts.
export const OWNER = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
export const STRANGER = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

export interface WalkedRoute { key: string; nobody: number; stranger: number }

const SKIP_METHODS = new Set(["HEAD", "OPTIONS"]);
/** How long one request may take before the walk records it as 0 (no answer in time). */
const ANSWER_WITHIN_MS = 5_000;

export async function signIn(app: FastifyInstance, account: typeof OWNER): Promise<Record<string, string>> {
  const host = "localhost:3200";
  const nonce = await app.inject({ method: "GET", url: "/api/auth/nonce", headers: { host } });
  const message = [
    `${host} wants you to sign in with your Ethereum account:`, account.address,
    "", "Sign in to PCC.", "", `URI: http://${host}`, "Version: 1", "Chain ID: 8453",
    `Nonce: ${nonce.json().nonce}`, `Issued At: ${new Date().toISOString()}`,
  ].join("\n");
  const res = await app.inject({ method: "POST", url: "/api/auth/verify", headers: { host }, payload: { message, signature: await account.signMessage({ message }) } });
  if (res.statusCode !== 200) throw new Error(`sign-in failed: ${res.statusCode} ${res.body}`);
  return { authorization: `Bearer ${res.json().token}` };
}

/** Each registered route once, as "METHOD /path", path parameters in Fastify's :name form. */
export function routeKeys(collected: Array<{ method: string | string[]; url: string }>): string[] {
  const keys = new Set<string>();
  for (const r of collected) {
    for (const m of Array.isArray(r.method) ? r.method : [r.method]) {
      if (!SKIP_METHODS.has(m.toUpperCase())) keys.add(`${m.toUpperCase()} ${r.url}`);
    }
  }
  return [...keys].sort();
}

/** The path with every parameter filled by a TEST_ value no record has. */
export function concrete(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, (_m, name: string) => `TEST_${name}`).replace(/\*/g, "TEST_rest");
}

let ip = 0;
export async function ask(app: FastifyInstance, key: string, who: Record<string, string>): Promise<number> {
  return (await answer(app, key, who)).status;
}

/** The status and the start of the body, or status 0 when no answer came in time. */
export async function answer(app: FastifyInstance, key: string, who: Record<string, string>): Promise<{ status: number; body: string }> {
  const [method, path] = key.split(" ", 2) as [string, string];
  ip++;
  const request = app.inject({
    method: method as "GET", url: concrete(path), headers: { host: "localhost", ...who },
    remoteAddress: `198.18.${Math.floor(ip / 250) % 250}.${ip % 250}`,
    ...(method === "GET" || method === "DELETE" ? {} : { payload: {} }),
  });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), ANSWER_WITHIN_MS); });
  const res = (await Promise.race([request, late])) as LightMyRequestResponse | null;
  if (timer) clearTimeout(timer);
  return res ? { status: res.statusCode, body: res.body.slice(0, 160) } : { status: 0, body: "" };
}
