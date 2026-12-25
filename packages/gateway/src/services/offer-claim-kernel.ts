/**
 * Who may name a registered kernel when claiming an open offer.
 *
 * POST /api/job-offers/:id/claim records body.kernelId as the offer's claimedByKernelId, and
 * POST /api/courier-jobs/:id/claim passes body.driverAgent through as the claim's kernelId. Any
 * caller with an identity may claim an open offer, so without this check a caller could claim
 * in the name of a kernel someone else operates.
 *
 * The rule: when the named id is a registered kernel, the caller must hold the gateway admin
 * secret or a proven wallet equal to that kernel's operatorAddress. This is the "read" action of
 * auth/kernel-authority.ts, deliberately not "operate": "operate" also accepts a claimed identity
 * (an API key's operatorId or a session's userId), and anyone can provision a key naming any
 * wallet, so a claimed identity is never enough here.
 *
 *   - 404 from the kernel read (no kernel registered with that id) passes: courier driver names
 *     and other unregistered ids claim exactly as before.
 *   - 403 refuses with { error: "forbidden", reason: "operator_proof_required" }.
 *   - A failed kernel read refuses with 503 { error: "read_failed" }; it never passes.
 *
 * Routes call this after the caller-identity (401) check and before the store claim, so a
 * refused claim writes nothing.
 */
import type { FastifyRequest } from "fastify";
import { authorityOf, refuseKernelAction } from "../auth/kernel-authority.js";

export interface OfferClaimKernelRefusal {
  status: 403 | 503;
  body: Record<string, string>;
}

/** Null when the claim may name this kernel id; otherwise the refusal to send. */
export function refuseOfferClaimKernel(req: FastifyRequest, kernelId: string): OfferClaimKernelRefusal | null {
  const refusal = refuseKernelAction(req, authorityOf(req), kernelId, "read");
  if (refusal === null || refusal.status === 404) return null;
  if (refusal.status === 503) return { status: 503, body: { ...refusal.body, error: "read_failed" } };
  return {
    status: 403,
    body: { ...refusal.body, error: "forbidden", reason: "operator_proof_required" },
  };
}
