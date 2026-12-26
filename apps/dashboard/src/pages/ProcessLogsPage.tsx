import React from "react";
import { GlassPanel, GlowBadge } from "@pcc/ui";
import type { ProcessLogEntry } from "@pcc/spec";
import { useUIStore } from "../stores/ui-store.js";
import { useQuery } from "@tanstack/react-query";
import { useSSEStream } from "../hooks/use-sse-stream.js";
import { useAuthStore } from "../stores/auth-store.js";
import { readOperatorWork, refusalText, workKernelsOf } from "../lib/operator-work-read.js";

const LEVEL_COLORS: Record<ProcessLogEntry["level"], string> = {
  trace: "text-white/20",
  debug: "text-white/30",
  info: "text-green-400",
  warn: "text-amber-400",
  error: "text-red-400",
  fatal: "text-red-500 font-bold",
};

const LEVEL_BADGE_COLORS: Record<ProcessLogEntry["level"], "green" | "gold" | "red" | "gray"> = {
  trace: "gray",
  debug: "gray",
  info: "green",
  warn: "gold",
  error: "red",
  fatal: "red",
};

export function ProcessLogsPage() {
  const setPageMeta = useUIStore((s) => s.setPageMeta);
  const [logs, setLogs] = React.useState<ProcessLogEntry[]>([]);
  const [levelFilter, setLevelFilter] = React.useState<ProcessLogEntry["level"] | "all">("all");
  const [jobFilter, setJobFilter] = React.useState<string>("all");
  const [autoScroll, setAutoScroll] = React.useState(true);
  const containerRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    setPageMeta("Process Logs", "Real-time log streaming");
  }, [setPageMeta]);

  // The machines the signed-in person operates (the same read as the operator Inbox). Only
  // their streams can be read; with none, no stream is opened.
  const keyEpoch = useAuthStore((state) => state.keyEpoch);
  const sessionEpoch = useAuthStore((state) => state.sessionEpoch);
  const machines = useQuery({
    queryKey: ["process-log-machines", keyEpoch, sessionEpoch],
    queryFn: async () => {
      const res = await readOperatorWork().catch(() => { throw new Error("The server can't be reached."); });
      const body = await res.json();
      if (!res.ok) throw new Error(refusalText(body) ?? `The server refused the list of your machines (${res.status}).`);
      const kernels = workKernelsOf(body);
      if (!kernels) throw new Error("The server's answer could not be read.");
      return kernels;
    },
    retry: false,
  });
  const [chosenKernel, setChosenKernel] = React.useState<string | null>(null);
  const kernels = machines.data ?? [];
  const kernelId = kernels.some((k) => k.kernelId === chosenKernel) ? chosenKernel : kernels[0]?.kernelId ?? null;
  React.useEffect(() => { setLogs([]); }, [kernelId]);

  // Stream process logs via SSE
  const handleSSEEvent = React.useCallback(
    (type: string, data: unknown) => {
      if (type === "process_log") {
        setLogs((prev) => [...prev.slice(-200), data as ProcessLogEntry]);
      }
    },
    [],
  );

  const stream = useSSEStream({
    url: kernelId ? `/sse/stream/kernel/${encodeURIComponent(kernelId)}` : null,
    onEvent: handleSSEEvent,
  });
  const shownName = kernels.find((k) => k.kernelId === kernelId)?.name;
  const sourceLine = machines.isPending
    ? "Looking up your machines..."
    : machines.isError
      ? machines.error.message
      : !kernelId
        ? "You operate no machine yet, so there is no log to show."
        : stream.state === "unopened"
          ? `The log stream of ${kernelId} doesn't open right now; it is tried again each minute.`
          : `Showing the logs of ${shownName ? `${shownName} (${kernelId})` : kernelId}.`;

  // Auto-scroll
  React.useEffect(() => {
    if (autoScroll && containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  const filteredLogs = logs.filter((l) => {
    if (levelFilter !== "all" && l.level !== levelFilter) return false;
    if (jobFilter !== "all" && l.jobId !== jobFilter) return false;
    return true;
  });

  const jobIds = [...new Set(logs.map((l) => l.jobId))];

  return (
    <div className="space-y-4">
      {/* Which machine */}
      <GlassPanel padding="sm">
        <div className="flex items-center gap-4">
          <span role="status" className="text-xs text-white/40">{sourceLine}</span>
          {kernels.length > 1 && (
            <div className="flex items-center gap-2">
              <span className="text-xs text-white/40">Machine:</span>
              {kernels.map((k) => (
                <button
                  key={k.kernelId}
                  onClick={() => setChosenKernel(k.kernelId)}
                  className={`px-2 py-0.5 rounded text-[10px] border font-mono transition-all ${
                    kernelId === k.kernelId
                      ? "bg-green-500/15 border-green-500/30 text-green-400"
                      : "bg-white/[0.03] border-white/[0.06] text-white/40"
                  }`}
                >
                  {k.name ?? k.kernelId}
                </button>
              ))}
            </div>
          )}
        </div>
      </GlassPanel>

      {/* Filters */}
      <GlassPanel padding="sm">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <span className="text-xs text-white/40">Level:</span>
            {(["all", "info", "warn", "error", "debug", "trace"] as const).map((level) => (
              <button
                key={level}
                onClick={() => setLevelFilter(level)}
                className={`px-2 py-0.5 rounded text-[10px] border transition-all ${
                  levelFilter === level
                    ? "bg-green-500/15 border-green-500/30 text-green-400"
                    : "bg-white/[0.03] border-white/[0.06] text-white/40 hover:border-white/[0.12]"
                }`}
              >
                {level}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-white/40">Job:</span>
            <button
              onClick={() => setJobFilter("all")}
              className={`px-2 py-0.5 rounded text-[10px] border transition-all ${
                jobFilter === "all"
                  ? "bg-green-500/15 border-green-500/30 text-green-400"
                  : "bg-white/[0.03] border-white/[0.06] text-white/40"
              }`}
            >
              all
            </button>
            {jobIds.map((id) => (
              <button
                key={id}
                onClick={() => setJobFilter(id)}
                className={`px-2 py-0.5 rounded text-[10px] border font-mono transition-all ${
                  jobFilter === id
                    ? "bg-green-500/15 border-green-500/30 text-green-400"
                    : "bg-white/[0.03] border-white/[0.06] text-white/40"
                }`}
              >
                {id}
              </button>
            ))}
          </div>
          <div className="ml-auto flex items-center gap-2">
            <label className="flex items-center gap-1 text-xs text-white/40 cursor-pointer">
              <input
                type="checkbox"
                checked={autoScroll}
                onChange={(e) => setAutoScroll(e.target.checked)}
                className="rounded"
              />
              Auto-scroll
            </label>
            <span className="text-[10px] text-white/20">{filteredLogs.length} entries</span>
          </div>
        </div>
      </GlassPanel>

      {/* Phase progress bars */}
      <GlassPanel padding="sm">
        <div className="flex gap-4">
          {[...new Set(logs.slice(-20).map((l) => l.phase))].slice(0, 4).map((phase) => {
            const latest = logs.filter((l) => l.phase === phase).slice(-1)[0];
            return (
              <div key={phase} className="flex-1">
                <div className="flex items-center justify-between text-[10px] mb-1">
                  <span className="text-white/40">{phase.replace(/_/g, " ")}</span>
                  <span className="text-white/60">{latest?.phaseProgress ?? 0}%</span>
                </div>
                <div className="h-1 bg-white/[0.06] rounded-full overflow-hidden">
                  <div
                    className="h-full bg-green-500/50 rounded-full transition-all"
                    style={{ width: `${latest?.phaseProgress ?? 0}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </GlassPanel>

      {/* Log stream */}
      <GlassPanel padding="none">
        <div
          ref={containerRef}
          className="h-[600px] overflow-y-auto font-mono text-xs"
        >
          {filteredLogs.map((log) => (
            <div
              key={log.id}
              className="flex items-start gap-3 px-4 py-1.5 border-b border-white/[0.03] hover:bg-white/[0.02]"
            >
              <span className="text-white/20 text-[10px] w-20 shrink-0">
                {new Date(log.timestamp).toLocaleTimeString()}
              </span>
              <span className={`w-10 shrink-0 text-[10px] ${LEVEL_COLORS[log.level]}`}>
                {log.level.toUpperCase().padEnd(5)}
              </span>
              <span className="text-white/25 text-[10px] w-16 shrink-0 truncate">
                {log.jobId}
              </span>
              <span className="text-blue-400/40 text-[10px] w-24 shrink-0 truncate">
                {log.phase}
              </span>
              <span className="text-white/60 flex-1">{log.message}</span>
            </div>
          ))}
        </div>
      </GlassPanel>
    </div>
  );
}
