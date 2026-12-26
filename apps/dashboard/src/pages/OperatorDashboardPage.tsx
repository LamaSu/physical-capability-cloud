import React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { GlassPanel, GlowBadge } from "@pcc/ui";
import { useUIStore } from "../stores/ui-store.js";
import { useOperatorStore } from "../stores/operator-store.js";
import { useAuthStore } from "../stores/auth-store.js";
import { authorizedFetch } from "../lib/authorized-fetch.js";
import { OPERATOR_SIGN_IN_NOTICE, requiresOperatorSignIn } from "../lib/auth-notices.js";
import { emergencyResume, emergencyStop, kernelsOf, machineLabel, type OperatorMachine } from "../lib/operator-api.js";
import { InboxPanel } from "../components/inbox/InboxPanel.js";
import { pendingApprovalsOf, readOperatorWork, refusalText, staleOperatorWork, type PendingApproval } from "../lib/operator-work-read.js";
import { OpenOffersPanel } from "../components/inbox/OpenOffersPanel.js";

const tabs = ["inbox", "overview", "approvals"] as const;
const YOUR_MACHINES = "Your Machines";

function operatorPrincipal(state: ReturnType<typeof useAuthStore.getState>): string {
  return state.sessionKeyId
    ? JSON.stringify(["session", state.sessionEpoch, state.address?.toLowerCase()])
    : JSON.stringify(["key", state.keyEpoch, state.sessionEpoch, state.address?.toLowerCase()]);
}

function stopPanelPrincipal(state: ReturnType<typeof useAuthStore.getState>): string {
  const address = state.address?.toLowerCase();
  // A wallet retains its stop panel through sign-in and session-key renewal.
  // A held key without session-key metadata instead identifies a separate key.
  return state.sessionToken !== null && (!state.isAuthenticated || state.sessionKeyId !== null)
    ? JSON.stringify(["wallet", address])
    : JSON.stringify(["key", state.keyEpoch, address]);
}

function EmergencyStopPanel({ kernels, loading }: { kernels: ReturnType<typeof kernelsOf>; loading: boolean }) {
  const [outcomes, setOutcomes] = React.useState<Record<string, {
    stopped: boolean;
    pending: "stop" | "resume" | null;
    error: string | null;
  }>>({});
  const inFlight = React.useRef(new Set<string>());
  const labelCounts = new Map<string, number>();
  if (Array.isArray(kernels)) {
    for (const machine of kernels) {
      const label = machineLabel(machine);
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
  }
  const targetLabel = (machine: OperatorMachine) => (labelCounts.get(machineLabel(machine)) ?? 0) > 1
    ? `${machineLabel(machine)} (${machine.id})` : machineLabel(machine);

  async function stop(requestedTargets: OperatorMachine[]) {
    const targets = requestedTargets.filter((machine) => !inFlight.current.has(machine.id));
    if (targets.length === 0) return;
    const names = targets.map(targetLabel).join(", ");
    const confirmation = targets.length === 1
      ? `EMERGENCY STOP for ${names}: PCC stops handing work to this machine and cancels its queued device commands. Queued jobs are held, not cancelled, and can start when you resume. Work already running stops only with the machine's own emergency stop. Continue?`
      : `EMERGENCY STOP for ${targets.length} machines (${names}): PCC stops handing work to these machines and cancels their queued device commands. Queued jobs are held, not cancelled, and can start when you resume. Work already running stops only with each machine's own emergency stop. Continue?`;
    if (!window.confirm(confirmation)) return;
    for (const machine of targets) inFlight.current.add(machine.id);
    setOutcomes((prev) => ({
      ...prev,
      ...Object.fromEntries(targets.map((machine) => [machine.id, { stopped: prev[machine.id]?.stopped === true, pending: "stop", error: null }])),
    }));
    await Promise.all(targets.map(async (machine) => {
      const result = await emergencyStop(machine);
      inFlight.current.delete(machine.id);
      setOutcomes((prev) => ({ ...prev, [machine.id]: { stopped: result.ok || prev[machine.id]?.stopped === true, pending: null, error: result.error } }));
    }));
  }

  async function resume(machine: OperatorMachine) {
    if (inFlight.current.has(machine.id) || !window.confirm(`Resume operations on ${targetLabel(machine)}? Jobs PCC held during the stop can start on the machine.`)) return;
    inFlight.current.add(machine.id);
    setOutcomes((prev) => ({ ...prev, [machine.id]: { stopped: true, pending: "resume", error: null } }));
    const result = await emergencyResume(machine);
    inFlight.current.delete(machine.id);
    setOutcomes((prev) => ({ ...prev, [machine.id]: { stopped: !result.ok, pending: null, error: result.error } }));
  }

  if (loading) {
    return <p role="status" className="text-sm text-white/50">Loading your machines. Use each machine's physical emergency stop.</p>;
  }
  if (kernels === "withheld") {
    return <p role="alert" className="text-sm text-red-400">Your machines aren't shown for this sign-in: PCC needs proof that you own them. Sign in with your wallet (or use a linked wallet) to see and stop them here. Until then, use each machine's physical emergency stop.</p>;
  }
  if (kernels === "unavailable") {
    return <p role="alert" className="text-sm text-red-400">Your machines can't be read right now. Use each machine's physical emergency stop.</p>;
  }
  if (kernels.length === 0) {
    return <p className="text-sm text-white/50">No machines are registered to this key yet.</p>;
  }

  return (
    <div className="space-y-3">
      {kernels.length > 1 && (
        <button
          onClick={() => void stop(kernels)}
          disabled={kernels.every((machine) => Boolean(outcomes[machine.id]?.pending))}
          className="w-full rounded-lg border border-red-400/40 px-4 py-3 text-sm font-medium text-red-400 hover:bg-red-400/10 disabled:opacity-40"
        >
          EMERGENCY STOP: all of your machines
        </button>
      )}
      {kernels.map((machine) => {
        const label = machineLabel(machine);
        const outcome = outcomes[machine.id];
        return (
          <section key={machine.id} aria-label={`Emergency controls for ${targetLabel(machine)}`} className="rounded-lg border border-red-400/30 px-4 py-3 space-y-2">
            <div className="text-sm font-medium text-white/70">{label}</div>
            {(labelCounts.get(label) ?? 0) > 1 && <div className="text-xs font-mono text-white/50">{machine.id}</div>}
            {outcome?.stopped ? (
              <span className="text-sm text-red-400 font-medium">
                {`EMERGENCY STOP ACTIVE for ${label}: PCC is holding this machine's jobs and has cancelled its queued device commands. Held jobs can start when you resume. Work already running stops only with the machine's own emergency stop.`}
              </span>
            ) : (
              <p className="text-xs text-white/50">
                {`No stop confirmed for ${label}. A confirmed stop makes PCC stop handing work to this machine and cancel its queued device commands. Queued jobs are held, not cancelled, and can start when you resume. Work already running stops only with the machine's physical emergency stop.`}
              </p>
            )}
            <button
              onClick={() => void (outcome?.stopped ? resume(machine) : stop([machine]))}
              disabled={Boolean(outcome?.pending)}
              className="rounded-lg border border-red-400/30 px-3 py-2 text-xs font-medium text-red-400 hover:bg-red-400/10 disabled:opacity-40"
            >
              {outcome?.pending === "stop" ? `Stopping ${label}...`
                : outcome?.pending === "resume" ? `Resuming ${label}...`
                  : outcome?.stopped ? `Resume Operations: ${label}` : `EMERGENCY STOP: ${label}`}
            </button>
            {outcome?.error && <p role="alert" className="text-sm text-red-400">{outcome.error}</p>}
          </section>
        );
      })}
    </div>
  );
}

/* ---------- Approval types ---------- */
type Approval = PendingApproval;

/* ---------- Time-ago helper ---------- */
function timeAgo(iso: string | null): string {
  if (!iso) return "";
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function OperatorDashboardPage() {
  const setPageMeta = useUIStore((s) => s.setPageMeta);
  const { activeTab, setActiveTab } = useOperatorStore();

  React.useEffect(() => {
    setPageMeta("Operator Dashboard");
  }, [setPageMeta]);

  const keyEpoch = useAuthStore((state) => state.keyEpoch);
  const sessionEpoch = useAuthStore((state) => state.sessionEpoch);
  const address = useAuthStore((state) => state.address);
  // A session-key renewal changes the credential, not the principal. The mint
  // restores sessionKeyId synchronously after adopting the key; React batches
  // those store updates. Pasted-key changes still require a fresh panel.
  const identity = useAuthStore(operatorPrincipal);
  const stopPanelIdentity = useAuthStore(stopPanelPrincipal);
  const machines = useQuery({
    queryKey: ["operator-machines", keyEpoch, sessionEpoch, address],
    queryFn: async ({ signal }) => {
      const res = await authorizedFetch("/api/agent/me", { cache: "no-store", signal });
      if (!res.ok) throw new Error("Machines unavailable");
      const kernels = kernelsOf(await res.json());
      if (kernels === "unavailable") throw new Error("Machines unavailable");
      return kernels;
    },
    enabled: activeTab === "overview",
    retry: false,
  });

  /* ---------- Approvals state ---------- */
  const [approvals, setApprovals] = React.useState<Approval[]>([]);
  const [approvalsLoading, setApprovalsLoading] = React.useState(false);
  const [approvalsError, setApprovalsError] = React.useState<string | null>(null);
  const [approvalSignIn, setApprovalSignIn] = React.useState<string | null>(null);
  const decisionNotice = approvalSignIn === identity ? OPERATOR_SIGN_IN_NOTICE : null;

  React.useEffect(() => { setApprovalSignIn(null); }, [identity]);

  const fetchApprovals = React.useCallback(async () => {
    setApprovalsLoading(true);
    setApprovalsError(null);
    try {
      // The same read as the Inbox (lib/operator-work-read.ts): the approvals of the caller's
      // own kernels. Listing every kernel's approvals is the administrator's alone.
      const res = await readOperatorWork().catch(() => { throw new Error("The server can't be reached."); });
      const body = await res.json();
      if (!res.ok) throw new Error(refusalText(body) ?? `The server refused the list (${res.status}).`);
      const pending = pendingApprovalsOf(body);
      if (!pending) throw new Error("The server's answer could not be read.");
      setApprovals(pending);
    } catch (err) {
      setApprovalsError(err instanceof Error ? err.message : "Failed to fetch approvals");
    } finally {
      setApprovalsLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (activeTab !== "approvals") return;
    fetchApprovals();
    const interval = setInterval(fetchApprovals, 10_000);
    return () => clearInterval(interval);
  }, [activeTab, fetchApprovals]);

  async function handleApprovalAction(id: string, action: "approve" | "reject") {
    try {
      const res = await authorizedFetch(`/api/operator/approvals/${encodeURIComponent(id)}/${action}`, {
        method: "POST",
      });
      if (await requiresOperatorSignIn(res)) {
        if (operatorPrincipal(useAuthStore.getState()) === identity) setApprovalSignIn(identity);
        return;
      }
      if (res.ok) setApprovalSignIn((principal) => principal === identity ? null : principal);
      staleOperatorWork();
      setApprovals((prev) => prev.filter((a) => a.id !== id));
    } catch {
      // silently fail — next auto-refresh will reconcile
    }
  }

  return (
    <div className="space-y-6">
      {/* Tab bar */}
      <div className="flex gap-1 border-b border-white/[0.06] pb-1">
        {tabs.map((t) => (
          <button
            key={t}
            onClick={() => setActiveTab(t)}
            className={`px-4 py-2 rounded-t-lg text-xs capitalize transition-all ${
              activeTab === t
                ? "bg-white/[0.04] text-green-400 border-b-2 border-green-400/30"
                : "text-white/30 hover:text-white/50"
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      {activeTab === "inbox" && <>
        <InboxPanel />
        <OpenOffersPanel />
      </>}

      {/* Keep confirmed outcomes across tabs; a different identity gets a fresh panel. */}
      <div hidden={activeTab !== "overview"}>
        <EmergencyStopPanel key={stopPanelIdentity} kernels={machines.isError ? "unavailable" : machines.data ?? "unavailable"} loading={machines.isPending} />
      </div>

      {/* Overview Tab */}
      {activeTab === "overview" && !machines.isError && Array.isArray(machines.data) && machines.data.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-xs text-white/30">{YOUR_MACHINES}</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {machines.data.map((machine) => (
              <Link
                key={machine.id}
                to={`/operator/${encodeURIComponent(machine.id)}`}
                className="rounded-lg border border-white/[0.06] p-4 text-sm text-white/70 hover:bg-white/[0.04] transition-colors"
              >
                {machineLabel(machine)}
              </Link>
            ))}
          </div>
        </section>
      )}

      {/* Approvals Tab */}
      {activeTab === "approvals" && (
        <div className="space-y-6">
          <span className="text-xs text-white/30">Pending Approvals</span>

          {approvalsLoading && approvals.length === 0 && (
            <GlassPanel padding="lg" className="text-center">
              <span className="text-xs text-white/30">Loading approvals...</span>
            </GlassPanel>
          )}

          {(decisionNotice || approvalsError) && (
            <GlassPanel padding="md">
              <span className="text-xs text-red-400">Error: {decisionNotice || approvalsError}</span>
            </GlassPanel>
          )}

          {!approvalsLoading && !approvalsError && !decisionNotice && approvals.length === 0 && (
            <GlassPanel padding="lg" className="text-center">
              <div className="text-sm text-white/30">No pending approvals.</div>
              <div className="text-xs text-white/20 mt-1">
                Jobs will appear here when agents request access.
              </div>
            </GlassPanel>
          )}

          <div className="space-y-4">
            {approvals.map((a) => (
              <GlassPanel key={a.id} padding="md">
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-2 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <GlowBadge color="cyan">{a.capabilityType}</GlowBadge>
                      <span className="text-[10px] text-white/20">{timeAgo(a.submittedAt)}</span>
                    </div>
                    {a.kernelId && (
                      <div className="flex items-center gap-4 text-xs">
                        <span className="text-white/30">
                          Machine{" "}
                          <span className="font-mono text-white/50">{a.kernelId}</span>
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => handleApprovalAction(a.id, "approve")}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium border border-green-400/30 text-green-400 hover:bg-green-400/10 transition-all"
                    >
                      Approve
                    </button>
                    <button
                      onClick={() => handleApprovalAction(a.id, "reject")}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium border border-red-400/30 text-red-400 hover:bg-red-400/10 transition-all"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              </GlassPanel>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
