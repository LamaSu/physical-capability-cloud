import React from "react";
import {
  GlassPanel,
  DataCell,
  GlowBadge,
  AddressDisplay,
} from "@pcc/ui";
import { useUIStore } from "../stores/ui-store";
import { authorizedFetch } from "../lib/authorized-fetch.js";
import { scopeErrorMessage } from "../lib/scope-notice.js";
import { useSettlementStatus, useSettlementEpochs } from "../api/hooks/use-pcc-data.js";
import { UnavailableState, StaleNotice } from "../components/ReadState.js";

// ── Types ───────────────────────────────────────────────────────

interface QueueStatus {
  batchEnabled: boolean;
  pending: number;
  totalValue: string;
  oldestAge: number;
  autoFlush: boolean;
  smartAccountAddress: string | null;
}

interface BatchDetail {
  userOpHash: string;
  operationCount: number;
  trigger: string;
}

interface EpochSummary {
  epochId: number;
  batches: BatchDetail[];
  totalIntents: number;
  byAgent: Record<string, number>;
  byOperation: Record<string, number>;
  startedAt: number;
  completedAt: number;
}

// ── Component ───────────────────────────────────────────────────

export function SettlementPage() {
  const setPageMeta = useUIStore((s) => s.setPageMeta);
  const statusQuery = useSettlementStatus();
  const epochsQuery = useSettlementEpochs();
  const earlierStatus = React.useRef<QueueStatus | undefined>(undefined);
  const validStatus = typeof statusQuery.data?.batchEnabled === "boolean";
  if (validStatus) earlierStatus.current = statusQuery.data;
  const status = validStatus ? statusQuery.data : earlierStatus.current;
  const statusError = statusQuery.error ?? (statusQuery.isSuccess && !validStatus
    ? new Error("Couldn't read the settlement queue reply.")
    : null);
  const epochs = epochsQuery.data as EpochSummary[] | undefined;
  const [flushing, setFlushing] = React.useState(false);
  const [flushNotice, setFlushNotice] = React.useState<string | null>(null);
  const [selectedEpoch, setSelectedEpoch] = React.useState<number | null>(null);

  React.useEffect(() => {
    setPageMeta("Settlement", "ERC-4337 Batch Settlement");
  }, [setPageMeta]);

  const handleFlush = async () => {
    setFlushing(true);
    setFlushNotice(null);
    try {
      const result = await authorizedFetch("/api/settlement/flush", { method: "POST" });
      if (!result.ok) {
        setFlushNotice(await scopeErrorMessage(result, "/api/settlement/flush", "POST"));
        return;
      }
      await statusQuery.refetch();
    } catch {
      // Ignore
    } finally {
      setFlushing(false);
    }
  };

  const totalSettled = epochs?.reduce((s, e) => s + e.totalIntents, 0) ?? 0;
  const totalBatches = epochs?.reduce((s, e) => s + e.batches.length, 0) ?? 0;
  const avgOpsPerBatch = totalBatches > 0
    ? Math.round(totalSettled / totalBatches)
    : 0;

  const selected = selectedEpoch !== null
    ? epochs?.find((e) => e.epochId === selectedEpoch)
    : null;

  return (
    <div className="space-y-6 p-6">
      {status && statusError && (
        <StaleNotice what="the settlement queue" updatedAt={statusQuery.dataUpdatedAt} onRetry={() => void statusQuery.refetch()} />
      )}
      {epochs && epochsQuery.isError && (
        <StaleNotice what="the epoch history" updatedAt={epochsQuery.dataUpdatedAt} onRetry={() => void epochsQuery.refetch()} />
      )}
      <div className="grid grid-cols-5 gap-4">
        <GlassPanel>
          {status ? <DataCell label="Queue Depth" value={status.pending.toString()} sub={status.autoFlush ? "auto-flush on" : "manual only"} />
            : statusError ? <DataCell label="Queue Depth" value="Unavailable" /> : <ReadPlaceholder label="Queue Depth" />}
        </GlassPanel>
        <GlassPanel>
          {status ? <DataCell label="Queue Value" value={`$${(parseInt(status.totalValue) / 1_000_000).toFixed(2)}`} sub="USDC pending" />
            : statusError ? <DataCell label="Queue Value" value="Unavailable" /> : <ReadPlaceholder label="Queue Value" />}
        </GlassPanel>
        <GlassPanel>
          {epochs ? <DataCell label="Epochs Settled" value={epochs.length.toString()} sub={`${totalSettled} total ops`} />
            : epochsQuery.isError ? <DataCell label="Epochs Settled" value="Unavailable" /> : <ReadPlaceholder label="Epochs Settled" />}
        </GlassPanel>
        <GlassPanel>
          {epochs ? <DataCell label="Avg Ops/Batch" value={avgOpsPerBatch.toString()} sub={`${avgOpsPerBatch}x throughput`} />
            : epochsQuery.isError ? <DataCell label="Avg Ops/Batch" value="Unavailable" /> : <ReadPlaceholder label="Avg Ops/Batch" />}
        </GlassPanel>
        <GlassPanel>
          {status ? <DataCell label="Status" value={status.batchEnabled ? "Active" : "Disabled"} sub={status.batchEnabled ? "ERC-4337" : "Set PCC_BUNDLER_URL"} />
            : statusError ? <DataCell label="Status" value="Unavailable" /> : <ReadPlaceholder label="Status" />}
        </GlassPanel>
      </div>

      {status ? <div className="grid grid-cols-3 gap-4">
        <GlassPanel glow="green" className="col-span-2">
          <div className="space-y-3">
            <p className="text-[10px] uppercase tracking-wider text-white/40">
              Smart Account
            </p>
            {status.smartAccountAddress ? (
              <div className="space-y-2">
                <div className="flex items-center gap-3">
                  <AddressDisplay address={status.smartAccountAddress} chars={10} />
                  <GlowBadge color="green">ERC-4337</GlowBadge>
                </div>
                <p className="text-xs text-white/50">
                  All agent settlements route through this smart account.
                  {epochs && <> Operations are batched into single UserOperations for {avgOpsPerBatch}x throughput.</>}
                </p>
              </div>
            ) : (
              <p className="text-sm text-white/50">
                No smart account configured. Set PCC_BUNDLER_URL and PCC_GATEWAY_PRIVATE_KEY to enable.
              </p>
            )}
          </div>
        </GlassPanel>

        <GlassPanel>
          <div className="space-y-3">
            <p className="text-[10px] uppercase tracking-wider text-white/40">
              Manual Flush
            </p>
            <button
              onClick={handleFlush}
              disabled={flushing || status.pending === 0}
              className={`w-full rounded-lg px-4 py-2.5 text-sm font-medium transition-all ${
                flushing || status.pending === 0
                  ? "bg-white/5 text-white/30 cursor-not-allowed"
                  : "bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 border border-emerald-500/30"
              }`}
            >
              {flushing ? "Flushing..." : `Flush ${status.pending} ops`}
            </button>
            {flushNotice && <p role="status" className="text-xs text-amber-400/80">{flushNotice}</p>}
            <p className="text-[10px] text-white/40">
              {status.autoFlush
                ? "Auto-flush triggers on size, value, or age thresholds"
                : "Auto-flush disabled — manual only"}
            </p>
          </div>
        </GlassPanel>
      </div> : statusError ? (
        <UnavailableState what="the settlement queue" error={statusError} onRetry={() => void statusQuery.refetch()} />
      ) : <ReadPlaceholder label="Settlement queue" />}

      {epochs ? <div className="grid grid-cols-3 gap-4">
        <div className="col-span-2 space-y-3">
          <p className="text-[10px] uppercase tracking-wider text-white/40">
            Epoch History
          </p>
          {epochs.map((epoch) => (
            <GlassPanel
              key={epoch.epochId}
              hover
              glow={selectedEpoch === epoch.epochId ? "green" : "none"}
              onClick={() =>
                setSelectedEpoch(
                  selectedEpoch === epoch.epochId ? null : epoch.epochId,
                )
              }
              className="cursor-pointer"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <span className="text-sm font-mono text-emerald-400">
                    #{epoch.epochId}
                  </span>
                  <span className="text-sm text-white/80">
                    {epoch.totalIntents} ops in{" "}
                    {epoch.batches.length} batch{epoch.batches.length !== 1 ? "es" : ""}
                  </span>
                  <GlowBadge
                    color={
                      epoch.batches[0]?.trigger === "size"
                        ? "teal"
                        : epoch.batches[0]?.trigger === "value"
                          ? "gold"
                          : "gray"
                    }
                  >
                    {epoch.batches[0]?.trigger ?? "manual"}
                  </GlowBadge>
                </div>
                <div className="flex items-center gap-4 text-xs text-white/40">
                  <span>
                    {(epoch.completedAt - epoch.startedAt).toFixed(0)}ms
                  </span>
                  <span>
                    {new Date(epoch.startedAt).toLocaleTimeString()}
                  </span>
                </div>
              </div>
            </GlassPanel>
          ))}
          {epochs.length === 0 && (
            <GlassPanel>
              <p className="text-sm text-white/40 text-center py-4">
                No epochs yet. Submit settlements and flush to see history.
              </p>
            </GlassPanel>
          )}
        </div>

        {/* Selected Epoch Detail */}
        <div className="space-y-3">
          <p className="text-[10px] uppercase tracking-wider text-white/40">
            {selected ? `Epoch #${selected.epochId} Detail` : "Select an Epoch"}
          </p>
          {selected ? (
            <>
              <GlassPanel>
                <p className="text-[10px] uppercase tracking-wider text-white/40 mb-2">
                  By Agent
                </p>
                <div className="space-y-1.5">
                  {Object.entries(selected.byAgent).map(([agent, count]) => (
                    <div
                      key={agent}
                      className="flex items-center justify-between text-sm"
                    >
                      <span className="text-white/60 font-mono text-xs truncate max-w-[140px]">
                        {agent}
                      </span>
                      <span className="text-white/80">{count}</span>
                    </div>
                  ))}
                </div>
              </GlassPanel>
              <GlassPanel>
                <p className="text-[10px] uppercase tracking-wider text-white/40 mb-2">
                  By Operation
                </p>
                <div className="space-y-1.5">
                  {Object.entries(selected.byOperation).map(([op, count]) => (
                    <div
                      key={op}
                      className="flex items-center justify-between text-sm"
                    >
                      <span className="text-white/60">{op}</span>
                      <span className="text-white/80">{count}</span>
                    </div>
                  ))}
                </div>
              </GlassPanel>
              <GlassPanel>
                <p className="text-[10px] uppercase tracking-wider text-white/40 mb-2">
                  Batches
                </p>
                {selected.batches.map((b, i) => (
                  <div key={i} className="text-xs space-y-1">
                    <div className="font-mono text-emerald-400/80 truncate">
                      {b.userOpHash}
                    </div>
                    <div className="text-white/40">
                      {b.operationCount} ops, trigger: {b.trigger}
                    </div>
                  </div>
                ))}
              </GlassPanel>
            </>
          ) : (
            <GlassPanel>
              <p className="text-sm text-white/30 text-center py-8">
                Click an epoch to see breakdown
              </p>
            </GlassPanel>
          )}
        </div>
      </div> : epochsQuery.isError ? (
        <UnavailableState what="the epoch history" error={epochsQuery.error} onRetry={() => void epochsQuery.refetch()} />
      ) : <ReadPlaceholder label="Epoch history" />}
    </div>
  );
}

function ReadPlaceholder({ label }: { label: string }) {
  return <div aria-label={`Loading ${label}`} className="h-16 animate-pulse rounded-lg bg-white/5" />;
}
