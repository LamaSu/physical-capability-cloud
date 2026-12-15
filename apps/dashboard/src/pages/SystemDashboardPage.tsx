import React from "react";
import { GlassPanel } from "@pcc/ui";
import { useUIStore } from "../stores/ui-store.js";
import { useQuery } from "@tanstack/react-query";
import { authorizedFetch } from "../lib/authorized-fetch.js";
import { UnavailableState, StaleNotice } from "../components/ReadState.js";

// ---------------------------------------------------------------------------
// Types — mirrors /api/telemetry/system response shape
// ---------------------------------------------------------------------------

type SponsorStatus = "active" | "mock" | "disabled" | "pending" | "not-deployed";

interface ChainInfo {
  name: string;
  contractAddress: string | null;
  status: "active" | "pending" | "unavailable";
  explorerUrl?: string;
}

interface SystemPayload {
  timestamp: string;

  // Row 1: Protocol Economics
  protocol: {
    feeBps: number;
    feeRecipient: string;
    totalFeesCollected: string;
  };
  escrow: {
    totalEscrows: number;
    totalVolume: string;
  };
  marketplace: {
    listingsCount: number;
    orderCount: number;
    categoryCount: number;
  };

  // Row 2: Infrastructure
  chains: ChainInfo[];
  operators: {
    registered: number;
    activeKernels: number;
    dhtPeers: number;
    capabilityAnnouncements: number;
  };
  gateway: {
    routeCount: number;
    testCount: number;
    version: string;
    uptimeSeconds: number;
  };

  // Row 3: Sovereign Data Stack
  evidence: {
    bundlesStored: number;
    bundlesEncrypted: number;
    ipfsUploads: number;
    zkProofsAnchored: number;
  };
  storage: {
    storageMode: "storacha" | "helia" | "mock";
    encryptionMode: "real" | "mock";
  };
  near: {
    quotes: number;
    intentsSubmitted: number;
    status: "active" | "mock";
  };

  // Row 4: Agent Layer
  agentPackage: {
    version: string;
    toolCount: number;
    lastUpdated: string | null;
  };
  a2a: {
    conversations: number;
    intentsProcessed: number;
    toolCalls: number;
  };
  jobs: {
    total: number;
    pending: number;
    active: number;
    completed: number;
    failed: number;
  };

  // Sponsor statuses for bottom strip
  sponsors: {
    storacha: SponsorStatus;
    starknet: SponsorStatus;
    lit: SponsorStatus;
    flow: SponsorStatus;
    near: SponsorStatus;
  };
}

// ---------------------------------------------------------------------------
// API fetch
// ---------------------------------------------------------------------------

type SystemReply = Record<string, unknown>;

async function fetchSystemTelemetry(): Promise<SystemReply> {
  const res = await authorizedFetch("/api/telemetry/system");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body: unknown = await res.json();
  const data = readObject(body);
  if (!data) throw new Error("Couldn't read the system overview reply.");
  return data;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NOT_REPORTED = "Not reported";

function readObject(value: unknown): SystemReply | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as SystemReply
    : undefined;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function reportedNumber(value: unknown): number | string {
  return isNumber(value) ? value : NOT_REPORTED;
}

function formattedNumber(value: unknown): string {
  return isNumber(value) ? value.toLocaleString() : NOT_REPORTED;
}

function reportedString(value: unknown): string {
  return typeof value === "string" ? value : NOT_REPORTED;
}

function counted(value: unknown, label: string): string {
  return isNumber(value) ? `${value} ${label}` : NOT_REPORTED;
}

function choice<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return typeof value === "string" && values.includes(value as T) ? value as T : undefined;
}

function truncateAddr(addr: string | null, chars = 6): string {
  if (!addr) return "—";
  if (addr.length <= chars * 2 + 2) return addr;
  return `${addr.slice(0, chars)}...${addr.slice(-4)}`;
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

// ---------------------------------------------------------------------------
// Reusable display components
// ---------------------------------------------------------------------------

function MetricRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-[11px] text-white/40 uppercase tracking-wider flex-shrink-0">
        {label}
      </span>
      <span
        className={`text-xs text-white/75 text-right truncate ${mono ? "font-mono" : ""}`}
      >
        {value}
      </span>
    </div>
  );
}

function BigNumber({ value, label }: { value: React.ReactNode; label: string }) {
  return (
    <div className="space-y-0.5">
      <div className="text-2xl font-bold font-mono text-white/90 leading-none">{value}</div>
      <div className="text-[10px] text-white/35 uppercase tracking-wider">{label}</div>
    </div>
  );
}

type BadgeColor = "green" | "yellow" | "red" | "blue" | "white";

function Badge({
  color,
  children,
}: {
  color: BadgeColor;
  children: React.ReactNode;
}) {
  const styles: Record<BadgeColor, string> = {
    green: "border-emerald-500/40 bg-emerald-500/10 text-emerald-400",
    yellow: "border-amber-500/40 bg-amber-500/10 text-amber-400",
    red: "border-red-500/30 bg-red-500/[0.06] text-red-400/70",
    blue: "border-sky-500/40 bg-sky-500/10 text-sky-400",
    white: "border-white/20 bg-white/[0.04] text-white/40",
  };
  const dots: Record<BadgeColor, string> = {
    green: "bg-emerald-400",
    yellow: "bg-amber-400",
    red: "bg-red-400/60",
    blue: "bg-sky-400 animate-pulse",
    white: "bg-white/20",
  };
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10px] font-semibold tracking-wide ${styles[color]}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${dots[color]}`} />
      {children}
    </span>
  );
}

function JobBadge({
  count,
  label,
  color,
}: {
  count: unknown;
  label: string;
  color: BadgeColor;
}) {
  return (
    <div className="flex flex-col items-center gap-0.5 min-w-[48px]">
      <Badge color={color}>{reportedNumber(count)}</Badge>
      <span className="text-[9px] text-white/30 uppercase tracking-wide">{label}</span>
    </div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="text-[10px] font-semibold text-white/30 uppercase tracking-widest mb-3">
      {children}
    </h2>
  );
}

// ---------------------------------------------------------------------------
// Skeleton card
// ---------------------------------------------------------------------------

function CardSkeleton() {
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4 animate-pulse">
        <div className="flex items-start justify-between">
          <div className="space-y-1.5">
            <div className="h-3.5 w-28 bg-white/[0.06] rounded" />
            <div className="h-2.5 w-18 bg-white/[0.04] rounded" />
          </div>
          <div className="h-6 w-12 bg-white/[0.05] rounded-full" />
        </div>
        <div className="grid grid-cols-3 gap-3">
          {[...Array(3)].map((_, i) => (
            <div key={i} className="space-y-1">
              <div className="h-5 w-10 bg-white/[0.04] rounded" />
              <div className="h-2.5 w-14 bg-white/[0.03] rounded" />
            </div>
          ))}
        </div>
        <div className="space-y-2">
          {[...Array(3)].map((_, i) => (
            <div key={i} className="flex justify-between">
              <div className="h-2.5 w-16 bg-white/[0.04] rounded" />
              <div className="h-2.5 w-12 bg-white/[0.03] rounded" />
            </div>
          ))}
        </div>
      </div>
    </GlassPanel>
  );
}

// ---------------------------------------------------------------------------
// Row 1: Protocol Economics
// ---------------------------------------------------------------------------

function EscrowActivityCard({ data }: { data: SystemReply }) {
  const escrow = readObject(data.escrow) ?? {};
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">Escrow Activity</h3>
            <p className="text-[11px] text-white/35 mt-0.5">Milestone settlement contracts</p>
          </div>
        </div>
        <div className="flex gap-4">
          <BigNumber value={formattedNumber(escrow.totalEscrows)} label="Escrows" />
          <BigNumber value={typeof escrow.totalVolume === "string" ? `$${escrow.totalVolume}` : NOT_REPORTED} label="Volume" />
        </div>
        <div className="pt-1 border-t border-white/[0.06]">
          <MetricRow label="Contract Type" value={NOT_REPORTED} />
        </div>
      </div>
    </GlassPanel>
  );
}

function MarketplaceCard({ data }: { data: SystemReply }) {
  const marketplace = readObject(data.marketplace) ?? {};
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">Marketplace</h3>
            <p className="text-[11px] text-white/35 mt-0.5">Capability listings and orders</p>
          </div>
        </div>
        <div className="flex gap-4">
          <BigNumber value={formattedNumber(marketplace.listingsCount)} label="Listings" />
          <BigNumber value={formattedNumber(marketplace.orderCount)} label="Orders" />
          <BigNumber
            value={formattedNumber(marketplace.categoryCount)}
            label="Categories"
          />
        </div>
      </div>
    </GlassPanel>
  );
}

// ---------------------------------------------------------------------------
// Row 2: Infrastructure
// ---------------------------------------------------------------------------

const CHAIN_EXPLORER: Record<string, string> = {
  "Base Sepolia": "https://sepolia.basescan.org",
  "Flow EVM": "https://evm-testnet.flowscan.io",
  Starknet: "https://sepolia.starkscan.co",
};

function MultiChainCard({ data }: { data: SystemReply }) {
  const chains = Array.isArray(data.chains) ? data.chains.map((chain) => readObject(chain) ?? {}) : undefined;
  const activeCount = chains?.every((chain) => choice(chain.status, ["active", "pending", "unavailable"]))
    ? chains.filter((chain) => chain.status === "active").length
    : undefined;
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">Multi-Chain</h3>
            <p className="text-[11px] text-white/35 mt-0.5">Deployed contract infrastructure</p>
          </div>
          <Badge color="green">{counted(activeCount, "Active")}</Badge>
        </div>
        <div className="space-y-2.5">
          {chains ? chains.map((chain, index) => {
            const name = reportedString(chain.name);
            const status = choice(chain.status, ["active", "pending", "unavailable"]);
            const address = typeof chain.contractAddress === "string" ? chain.contractAddress : undefined;
            const explorer = typeof chain.explorerUrl === "string" ? chain.explorerUrl : CHAIN_EXPLORER[name] ?? "#";
            const addrUrl = address ? `${explorer}/address/${address}` : explorer;
            return (
              <div
                key={index}
                className="flex items-center justify-between gap-3 py-1.5 px-2 rounded-lg bg-white/[0.02] border border-white/[0.04]"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                      status === "active"
                        ? "bg-emerald-400"
                        : status === "pending"
                          ? "bg-sky-400 animate-pulse"
                          : "bg-white/20"
                    }`}
                  />
                  <span className="text-xs text-white/70 font-medium">{name}</span>
                  {address ? (
                    <a
                      href={addrUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-mono text-[10px] text-teal-400/70 hover:text-teal-300 truncate transition-colors"
                    >
                      {truncateAddr(address)}
                    </a>
                  ) : chain.contractAddress === null || chain.contractAddress === "" ? null : (
                    <span className="text-xs text-white/40">{NOT_REPORTED}</span>
                  )}
                </div>
                <Badge
                  color={
                    status === "active"
                      ? "green"
                      : status === "pending"
                        ? "blue"
                        : "white"
                  }
                >
                  {status ?? NOT_REPORTED}
                </Badge>
              </div>
            );
          }) : <p className="text-xs text-white/40">{NOT_REPORTED}</p>}
        </div>
      </div>
    </GlassPanel>
  );
}

function OperatorNetworkCard({ data }: { data: SystemReply }) {
  const operators = readObject(data.operators) ?? {};
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">Operator Network</h3>
            <p className="text-[11px] text-white/35 mt-0.5">DePIN infrastructure nodes</p>
          </div>
          <Badge color={isNumber(operators.registered) && operators.registered > 0 ? "green" : "white"}>
            {counted(operators.registered, "Ops")}
          </Badge>
        </div>
        <div className="flex gap-4">
          <BigNumber value={reportedNumber(operators.registered)} label="Operators" />
          <BigNumber value={reportedNumber(operators.activeKernels)} label="Kernels" />
          <BigNumber value={reportedNumber(operators.dhtPeers)} label="DHT Peers" />
        </div>
        <div className="space-y-2 pt-1 border-t border-white/[0.06]">
          <MetricRow
            label="Capability Announcements"
            value={formattedNumber(operators.capabilityAnnouncements)}
            mono
          />
        </div>
      </div>
    </GlassPanel>
  );
}

function GatewayCard({ data }: { data: SystemReply }) {
  const gateway = readObject(data.gateway) ?? {};
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">Gateway</h3>
            <p className="text-[11px] text-white/35 mt-0.5">HTTP API + SSE streams</p>
          </div>
          <Badge color="green">Online</Badge>
        </div>
        <div className="flex gap-4">
          <BigNumber value={reportedNumber(gateway.routeCount)} label="Routes" />
          <BigNumber value={reportedNumber(gateway.testCount)} label="Tests" />
        </div>
        <div className="space-y-2 pt-1 border-t border-white/[0.06]">
          <MetricRow label="Version" value={reportedString(gateway.version)} mono />
          <MetricRow label="Uptime" value={isNumber(gateway.uptimeSeconds) ? formatUptime(gateway.uptimeSeconds) : NOT_REPORTED} />
        </div>
      </div>
    </GlassPanel>
  );
}

// ---------------------------------------------------------------------------
// Row 3: Sovereign Data Stack
// ---------------------------------------------------------------------------

function EvidencePipelineCard({ data }: { data: SystemReply }) {
  const evidence = readObject(data.evidence) ?? {};
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">Evidence Pipeline</h3>
            <p className="text-[11px] text-white/35 mt-0.5">Hash-chained proof bundles</p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <BigNumber value={formattedNumber(evidence.bundlesStored)} label="Stored" />
          <BigNumber value={formattedNumber(evidence.bundlesEncrypted)} label="Encrypted" />
          <BigNumber value={formattedNumber(evidence.ipfsUploads)} label="IPFS" />
          <BigNumber value={formattedNumber(evidence.zkProofsAnchored)} label="ZK Proofs" />
        </div>
      </div>
    </GlassPanel>
  );
}

function StorageCard({ data }: { data: SystemReply }) {
  const storage = readObject(data.storage) ?? {};
  const storageModeColor =
    storage.storageMode === "storacha"
      ? "green"
      : storage.storageMode === "helia"
        ? "blue"
        : "yellow";
  const encryptModeColor = storage.encryptionMode === "real" ? "green" : "yellow";
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">Storage</h3>
            <p className="text-[11px] text-white/35 mt-0.5">Evidence storage + encryption</p>
          </div>
        </div>
        <div className="space-y-3">
          <div>
            <div className="text-[10px] text-white/35 uppercase tracking-wider mb-1.5">
              Storage Backend
            </div>
            <Badge color={storageModeColor}>
              {!choice(storage.storageMode, ["storacha", "helia", "mock"]) ? NOT_REPORTED : storage.storageMode === "storacha"
                ? "Storacha w3up"
                : storage.storageMode === "helia"
                  ? "Helia IPFS"
                  : "Mock"}
            </Badge>
          </div>
          <div>
            <div className="text-[10px] text-white/35 uppercase tracking-wider mb-1.5">
              Encryption
            </div>
            <Badge color={encryptModeColor}>
              {!choice(storage.encryptionMode, ["real", "mock"]) ? NOT_REPORTED : storage.encryptionMode === "real"
                ? "Lit Protocol (real)"
                : "AES-256-GCM (mock)"}
            </Badge>
          </div>
        </div>
      </div>
    </GlassPanel>
  );
}

function NearIntentsCard({ data }: { data: SystemReply }) {
  const near = readObject(data.near) ?? {};
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">NEAR Intents</h3>
            <p className="text-[11px] text-white/35 mt-0.5">Cross-chain payment routing</p>
          </div>
          <Badge color={near.status === "active" ? "green" : "yellow"}>
            {choice(near.status, ["active", "mock"]) ?? NOT_REPORTED}
          </Badge>
        </div>
        <div className="flex gap-4">
          <BigNumber value={formattedNumber(near.quotes)} label="Quotes" />
          <BigNumber value={formattedNumber(near.intentsSubmitted)} label="Intents" />
        </div>
        <div className="pt-1 border-t border-white/[0.06]">
          <MetricRow label="Solver" value={NOT_REPORTED} />
        </div>
      </div>
    </GlassPanel>
  );
}

// ---------------------------------------------------------------------------
// Row 4: Agent Layer
// ---------------------------------------------------------------------------

function AgentPackageCard({ data }: { data: SystemReply }) {
  const agentPackage = readObject(data.agentPackage) ?? {};
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">Agent Package</h3>
            <p className="text-[11px] text-white/35 mt-0.5">LLM-ready tool catalog</p>
          </div>
        </div>
        <BigNumber value={reportedNumber(agentPackage.toolCount)} label="Tools" />
        <div className="space-y-2 pt-1 border-t border-white/[0.06]">
          <MetricRow label="Version" value={reportedString(agentPackage.version)} mono />
          {agentPackage.lastUpdated !== null && agentPackage.lastUpdated !== "" && (
            <MetricRow
              label="Updated"
              value={typeof agentPackage.lastUpdated === "string" ? new Date(agentPackage.lastUpdated).toLocaleDateString() : NOT_REPORTED}
            />
          )}
        </div>
      </div>
    </GlassPanel>
  );
}

function A2AActivityCard({ data }: { data: SystemReply }) {
  const a2a = readObject(data.a2a) ?? {};
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">A2A Activity</h3>
            <p className="text-[11px] text-white/35 mt-0.5">Agent-to-agent message bus</p>
          </div>
        </div>
        <div className="flex gap-4">
          <BigNumber value={formattedNumber(a2a.conversations)} label="Convos" />
          <BigNumber value={formattedNumber(a2a.intentsProcessed)} label="Intents" />
          <BigNumber value={formattedNumber(a2a.toolCalls)} label="Tool Calls" />
        </div>
      </div>
    </GlassPanel>
  );
}

function JobsCard({ data }: { data: SystemReply }) {
  const jobs = readObject(data.jobs) ?? {};
  return (
    <GlassPanel padding="lg">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white/85 tracking-wide">Jobs</h3>
            <p className="text-[11px] text-white/35 mt-0.5">Pipeline execution state</p>
          </div>
          <Badge color={isNumber(jobs.active) && jobs.active > 0 ? "blue" : "white"}>{counted(jobs.total, "Total")}</Badge>
        </div>
        <div className="flex flex-wrap gap-2 justify-start">
          <JobBadge count={jobs.pending} label="Pending" color="yellow" />
          <JobBadge count={jobs.active} label="Active" color="blue" />
          <JobBadge count={jobs.completed} label="Done" color="green" />
          <JobBadge count={jobs.failed} label="Failed" color="red" />
        </div>
      </div>
    </GlassPanel>
  );
}

// ---------------------------------------------------------------------------
// Sponsor status strip
// ---------------------------------------------------------------------------

const SPONSOR_LABELS: Record<keyof SystemPayload["sponsors"], string> = {
  storacha: "Storacha",
  starknet: "Starknet",
  lit: "Lit Protocol",
  flow: "Flow EVM",
  near: "NEAR",
};

const SPONSOR_LINKS: Record<keyof SystemPayload["sponsors"], string> = {
  storacha: "/sponsors",
  starknet: "/sponsors",
  lit: "/sponsors",
  flow: "/sponsors",
  near: "/sponsors",
};

function SponsorStatusStrip({ sponsors: value }: { sponsors: unknown }) {
  const sponsors = readObject(value);
  const statusToColor = (s: SponsorStatus): BadgeColor => {
    if (s === "active") return "green";
    if (s === "mock") return "yellow";
    if (s === "pending") return "blue";
    return "white";
  };

  return (
    <GlassPanel padding="md">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <span className="text-[10px] text-white/30 uppercase tracking-widest flex-shrink-0">
          Sponsor Integrations
        </span>
        {sponsors ? (Object.keys(SPONSOR_LABELS) as Array<keyof SystemPayload["sponsors"]>).map((key) => {
          const status = choice(sponsors[key], ["active", "mock", "disabled", "pending", "not-deployed"]);
          return (
          <a
            key={key}
            href={SPONSOR_LINKS[key]}
            className="flex items-center gap-1.5 hover:opacity-80 transition-opacity"
          >
            <Badge color={status ? statusToColor(status) : "white"}>{status ? SPONSOR_LABELS[key] : NOT_REPORTED}</Badge>
          </a>
        ); }) : <span className="text-xs text-white/40">{NOT_REPORTED}</span>}
        <a
          href="/sponsors"
          className="ml-auto text-[10px] text-teal-400/60 hover:text-teal-300 transition-colors flex-shrink-0"
        >
          Details
          <span className="ml-1">→</span>
        </a>
      </div>
    </GlassPanel>
  );
}

// ---------------------------------------------------------------------------
// Main Page
// ---------------------------------------------------------------------------

export function SystemDashboardPage() {
  const setPageMeta = useUIStore((s) => s.setPageMeta);

  React.useEffect(() => {
    setPageMeta("System Dashboard", "Mission control — full operational overview at a glance");
  }, [setPageMeta]);

  const query = useQuery({
    queryKey: ["system", "dashboard"],
    queryFn: fetchSystemTelemetry,
    refetchInterval: 15_000,
    staleTime: 10_000,
    retry: 2,
  });

  const data = query.data;
  const isLoading = query.isLoading;

  return (
    <div className="space-y-5">
      {/* Header row */}
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-base font-semibold text-white/80">System Dashboard</h1>
          <p className="text-xs text-white/35 mt-0.5">
            Mission control — full operational overview of the PCC platform
          </p>
        </div>
        <button
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
          className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-white/[0.1] bg-white/[0.04] text-xs text-white/50 hover:text-white/80 hover:bg-white/[0.07] hover:border-white/[0.15] transition-all disabled:opacity-40"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            className={query.isFetching ? "animate-spin" : ""}
          >
            <path d="M10 6A4 4 0 112 6M10 6V3M10 6H7" />
          </svg>
          {query.isFetching ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {data && query.isError && (
        <StaleNotice what="the system overview" updatedAt={query.dataUpdatedAt} onRetry={() => void query.refetch()} />
      )}

      {!data && query.isError ? (
        <UnavailableState what="the system overview" error={query.error} onRetry={() => void query.refetch()} />
      ) : <>
      {/* ── Row 1: Protocol Economics ── */}
      <div>
        <SectionLabel>Protocol Economics</SectionLabel>
        {isLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {[...Array(2)].map((_, i) => <CardSkeleton key={i} />)}
          </div>
        ) : data ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <EscrowActivityCard data={data} />
            <MarketplaceCard data={data} />
          </div>
        ) : null}
      </div>

      {/* ── Row 2: Infrastructure ── */}
      <div>
        <SectionLabel>Infrastructure</SectionLabel>
        {isLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[...Array(3)].map((_, i) => <CardSkeleton key={i} />)}
          </div>
        ) : data ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <MultiChainCard data={data} />
            <OperatorNetworkCard data={data} />
            <GatewayCard data={data} />
          </div>
        ) : null}
      </div>

      {/* ── Row 3: Sovereign Data Stack ── */}
      <div>
        <SectionLabel>Sovereign Data Stack</SectionLabel>
        {isLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[...Array(3)].map((_, i) => <CardSkeleton key={i} />)}
          </div>
        ) : data ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <EvidencePipelineCard data={data} />
            <StorageCard data={data} />
            <NearIntentsCard data={data} />
          </div>
        ) : null}
      </div>

      {/* ── Row 4: Agent Layer ── */}
      <div>
        <SectionLabel>Agent Layer</SectionLabel>
        {isLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[...Array(3)].map((_, i) => <CardSkeleton key={i} />)}
          </div>
        ) : data ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <AgentPackageCard data={data} />
            <A2AActivityCard data={data} />
            <JobsCard data={data} />
          </div>
        ) : null}
      </div>

      {/* ── Sponsor Status Strip ── */}
      {!isLoading && data && (
        <SponsorStatusStrip sponsors={data.sponsors} />
      )}
      </>}

      {/* Footer */}
      <p className="text-[11px] text-white/20 text-center pb-2">
        Sourced from{" "}
        <span className="font-mono text-white/30">/api/telemetry/system</span>
        {data && typeof data.timestamp === "string" && ` — last updated ${new Date(data.timestamp).toLocaleTimeString()}`}
        {" "}· auto-refreshes every 15s
      </p>
    </div>
  );
}
