import type { FastifyRequest } from "fastify";
import {
  AUTHENTICATION_REQUIRED,
  authorityOf,
  isAnonymous,
  refuseKernelAction,
  type Refusal,
} from "../auth/kernel-authority.js";
import { getRepos } from "../db.js";

type DeviceRefusal = Refusal | { status: 401; body: typeof AUTHENTICATION_REQUIRED };

/** A binding needs authority over its target and, for a move, its current host. */
export function refuseDeviceBinding(
  req: FastifyRequest,
  targetKernelId: string,
  deviceId?: string,
): DeviceRefusal | null {
  const authority = authorityOf(req);
  if (isAnonymous(authority)) return { status: 401, body: AUTHENTICATION_REQUIRED };
  const refusal = refuseKernelAction(req, authority, targetKernelId, "operate");
  if (refusal) return refusal;
  if (authority.admin || !deviceId) return null;

  let device;
  try {
    device = getRepos().kernels.findDeviceById(deviceId);
  } catch (err) {
    req.log.warn({ deviceId, err }, "device read for a binding failed");
    return { status: 503, body: { error: "read_failed", message: "The device could not be read to check its current kernel. Try again shortly." } };
  }
  if (!device || device.kernelId === targetKernelId) return null;
  const previousRefusal = refuseKernelAction(req, authority, device.kernelId, "operate");
  if (previousRefusal) return previousRefusal;
  const targetDecisionRefusal = refuseKernelAction(req, authority, targetKernelId, "decide");
  if (targetDecisionRefusal) return targetDecisionRefusal;
  return refuseKernelAction(req, authority, device.kernelId, "decide");
}

/** Resolve the current host each time; an unknown device keeps the route's response. */
export function refuseDeviceAction(req: FastifyRequest, deviceId: string): DeviceRefusal | null {
  const authority = authorityOf(req);
  if (authority.admin) return null;

  let device;
  try {
    device = getRepos().kernels.findDeviceById(deviceId);
  } catch (err) {
    req.log.warn({ deviceId, err }, "device read for an operator action failed");
    return { status: 503, body: { error: "read_failed", message: "The device could not be read to check its current kernel. Try again shortly." } };
  }
  if (!device) return null;
  if (isAnonymous(authority)) return { status: 401, body: AUTHENTICATION_REQUIRED };
  return refuseKernelAction(req, authority, device.kernelId, "operate");
}
