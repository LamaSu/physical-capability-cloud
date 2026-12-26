/**
 * Who spends, for every call of takeServerSpend (services/server-spend.ts): the administrator, else
 * the proven wallet, else the key (`key:` and its record id); a route that lets a caller in without
 * either counts the network of the connecting address (`ip:`, middleware/address-key.ts).
 *
 * A module of its own: the limits are read by the scope checker, which the request's authority
 * depends on, so the limits cannot import the authority.
 */
import type { FastifyRequest } from "fastify";
import { authorityOf } from "../auth/kernel-authority.js";
import { addressKeyOf } from "../middleware/address-key.js";
import { ADMIN_SPEND_CALLER } from "./server-spend.js";

export function serverSpendCallerOf(req: FastifyRequest, routeProvenWallet?: string | null): string {
  const a = authorityOf(req);
  if (a.admin) return ADMIN_SPEND_CALLER;
  // A public route is passed over by the gate, which then proves no wallet; such a route reads the
  // session itself (provenOwnerAddress in routes/provision.ts) and hands the wallet in.
  const wallet = a.provenWallet ?? routeProvenWallet;
  if (wallet) return wallet.toLowerCase();
  if (a.apiKeyId) return `key:${a.apiKeyId}`;
  return `ip:${addressKeyOf(req.ip)}`;
}
