import { createRunGate, SafetyGateway, CERTIFIED_COMMANDS, acceptRun, type StopReader, type MachineAdapter } from "../../index.js";

export function testGate(stop?: StopReader) {
  return createRunGate({ safety: new SafetyGateway(), stop: stop ?? (() => "clear"), certified: CERTIFIED_COMMANDS });
}
export function testGrant(machine: Pick<MachineAdapter, "id">, jobId: string, inputHash: string) {
  return acceptRun({ jobId, machineId: machine.id, inputHash, requester: "test", ttlMs: 60_000 });
}
