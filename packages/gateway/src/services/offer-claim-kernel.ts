/**
 * Who may name a kernel when claiming an open offer (POST /api/job-offers/:id/claim's kernelId,
 * POST /api/courier-jobs/:id/claim's driverAgent, which the courier store passes through as the
 * claim's kernelId). A caller must not claim work for a registered kernel they do not operate.
 *
 * The check is refuseKernelAction's "operate" rule (auth/kernel-authority.ts): the admin secret,
 * the kernel's proven operator wallet, or its recorded principal. A 403 or a 503 (the kernel
 * could not be read; a failed read never passes) is the refusal to send. A 404 (no kernel is
 * registered with this id) passes: claim names that are not kernel ids, such as courier driver
 * names, keep their behaviour.
 */
import type { FastifyRequest } from "fastify";
import { authorityOf, refuseKernelAction } from "../auth/kernel-authority.js";

export function refuseOfferClaimKernel(
  req: FastifyRequest,
  kernelId: string,
): { status: number; body: Record<string, string> } | null {
  const refusal = refuseKernelAction(req, authorityOf(req), kernelId, "operate");
  if (refusal === null || refusal.status === 404) return null;
  return { status: refusal.status, body: refusal.body };
}
