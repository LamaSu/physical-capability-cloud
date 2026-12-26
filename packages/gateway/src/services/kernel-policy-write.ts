/**
 * The one transaction a route uses to change a kernel's operator policy that is not the emergency stop itself.
 *
 * `write` reads the policy and writes it back on the store's own connection, inside one immediate transaction:
 * SQLite takes the write lock before the read, so no other writer (an emergency stop from another connection or
 * process) can land between the read and the write. A write that would leave a stopped kernel no longer stopped is
 * rolled back and throws `KernelPolicyStopKept`: only the resume route clears a stop, and it does not come here.
 */
import { getStore } from "../db.js";
import { emergencyStopState } from "../routes/device-relay.js";

export class KernelPolicyStopKept extends Error {
  constructor(readonly kernelId: string) {
    super("This policy write would clear the kernel's emergency stop; only the resume route clears it.");
    this.name = "KernelPolicyStopKept";
  }
}

export function writeKernelPolicy<T>(kernelId: string, write: () => T): T {
  const { db } = getStore();
  return db.transaction(() => {
    const before = emergencyStopState(kernelId);
    const result = write();
    if (before === "stopped" && emergencyStopState(kernelId) !== "stopped") throw new KernelPolicyStopKept(kernelId);
    return result;
  }, { behavior: "immediate" });
}
