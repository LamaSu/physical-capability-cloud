import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const PATTERNS: [string, RegExp][] = [
  ["MOCK_* constant", /\bMOCK_[A-Z0-9_]+/g],
  ["mock* identifier", /\bmock[A-Z][A-Za-z0-9]*/g],
  ["fixture generator", /\b(makeMock\w*|generateMock\w*|makeFallbackData)\b/g],
  ["mock module import", /from\s+['"][./]+(?:api\/)?mock-(?:data|onboarding-data|revenue-data)(?:\.js)?['"]/g],
  ["fallback-to-mock comment", /(?:keep|fall ?back to|falls back to|fallback to|fall through to)\s+mock|(?<!\bno\s)mock\s+fallback/gi],
  ["mock/fallback flag", /\busing(?:Mock|Fallback)\b/g],
  ["mock adapter registration", /\b(?:adapterType|adapterKind|adapter)\s*[:=]\s*["'`]mock["'`]/g],
  ["dev kernel id", /\bkernel_dev_\w+/g],
  ["authoritative prop literal", /\s(?:kernelsOnline|activeJobs|networkStatus|blockNumber|balance|usdcBalance|walletBalance|walletAddress|address)=(?:\{\s*(?:-?\d|["'`]|true|false)|["'])/g],
  ["connected default", /\bnetworkStatus\s*=\s*["'`]connected/g],
  ["placeholder address", /0x1234567890abcdef/gi],
  ["fixtures module import", /from\s+['"](?:\.{1,2}\/)+(?:(?!demo\/)[\w-]+\/)*fixtures(?:\.js)?['"]/g],
  ["Math.random", /\bMath\.random\b/g],
];

const DEBT: Record<string, "PX-3b" | "PX-3c"> = {
  "pages/TelemetryPage.tsx": "PX-3b",
  "pages/TracesPage.tsx": "PX-3b",
  "pages/KernelDetailPage.tsx": "PX-3b",
  "pages/ProcessLogsPage.tsx": "PX-3b",
  "api/mock-data.ts": "PX-3c",
  "api/mock-onboarding-data.ts": "PX-3c",
  "pages/AgentLogPage.tsx": "PX-3c",
  "pages/EvidenceExplorerPage.tsx": "PX-3c",
  "pages/InstallationDetailPage.tsx": "PX-3c",
  "pages/LandingPage.tsx": "PX-3c",
  "pages/MarketplaceDetailPage.tsx": "PX-3c",
  "pages/MarketplacePage.tsx": "PX-3c",
  "pages/NegotiationPage.tsx": "PX-3c",
  "pages/ROICalculatorPage.tsx": "PX-3c",
  "pages/ShipmentDetailPage.tsx": "PX-3c",
  "pages/SpaceBookingsPage.tsx": "PX-3c",
  "pages/SpaceDetailPage.tsx": "PX-3c",
  "pages/SpaceFinderPage.tsx": "PX-3c",
  "pages/SubnetStatusPage.tsx": "PX-3c",
  "pages/onboard/Step2_Documentation.tsx": "PX-3c",
  "pages/onboard/Step4_PhysicalSpace.tsx": "PX-3c",
  "pages/onboard/Step5_Pricing.tsx": "PX-3c",
  "pages/onboard/Step6_Operator.tsx": "PX-3c",
  "routes/operator/OperatorA2APage.tsx": "PX-3c",
  "ui:layout/StatusBar.tsx": "PX-3c",
};

const NOT_DATA: Record<string, { hits: number; reason: string }> = {
  "components/CdpFundedKeyOnramp.tsx": { hits: 2, reason: "MOCK_CARD_NOTICE is the copy for a wallet the gateway reports as a mock wallet" },
  "lib/api.ts": { hits: 1, reason: "mockMode is a field of the setup reply" },
  "pages/SponsorTelemetryPage.tsx": { hits: 6, reason: "mockUSDC is the reply's token address; mockCount counts sponsors the reply reports as mock" },
  "pages/SetupAgentPage.tsx": { hits: 1, reason: "Math.random makes a message id" },
  "routes/orchestrator/[slug]/chat/index.tsx": { hits: 1, reason: "Math.random makes a message id" },
  "ui:layout/ParticleBackground.tsx": { hits: 7, reason: "Math.random drives the background animation" },
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "__tests__") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.tsx?$/.test(entry.name) && !/\.(?:test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

function matches(source: string) {
  return PATTERNS.flatMap(([pattern, regex]) => [...source.matchAll(regex)].map((match) => ({
    pattern,
    line: source.slice(0, match.index).split("\n").length,
    match: match[0],
  })));
}

const roots = [[SRC, ""], [join(SRC, "../../../packages/ui/src"), "ui:"]] as const;
const scanned = new Map(roots.flatMap(([root, prefix]) => files(root).map((path) => [
  prefix + relative(root, path).split("\\").join("/"),
  matches(readFileSync(path, "utf8")),
] as const)));

it("R1: every source file that matches a made-up-data pattern is listed with the slice that clears it", () => {
  const unlisted = [...scanned].filter(([key, hits]) => hits.length && !(key in DEBT) && !(key in NOT_DATA));
  const details = unlisted.flatMap(([key, hits]) => hits.map((hit) => `${key}:${hit.line}: ${hit.pattern}: ${hit.match}`));
  expect(details, details.join("\n")).toEqual([]);
});

it("R2: every listed file still matches, so the list only shrinks", () => {
  for (const key of Object.keys(DEBT)) {
    const path = key.startsWith("ui:") ? join(roots[1][0], key.slice(3)) : join(SRC, key);
    expect(existsSync(path), key).toBe(true);
    expect(scanned.get(key)?.length ?? 0, key).toBeGreaterThan(0);
  }
  for (const [key, { hits, reason }] of Object.entries(NOT_DATA)) {
    const path = key.startsWith("ui:") ? join(roots[1][0], key.slice(3)) : join(SRC, key);
    expect(existsSync(path), key).toBe(true);
    expect(scanned.get(key)?.length, `${key}: ${reason}`).toBe(hits);
  }
});

it("R3: the settlement and system pages match no made-up-data pattern", () => {
  for (const key of ["pages/SettlementPage.tsx", "pages/SystemDashboardPage.tsx"]) {
    expect(scanned.get(key), key).toEqual([]);
    expect(key in DEBT, key).toBe(false);
    expect(key in NOT_DATA, key).toBe(false);
  }
});

it("R4: each pattern matches its own sample, and a plain read matches none", () => {
  const samples = [
    "const MOCK_TOTAL = 3;",
    "const mockTotal = 3;",
    "const total = makeFallbackData();",
    'import { total } from "../api/mock-data.js";',
    "// keep mock",
    "const usingFallback = true;",
    'const config = { adapterType: "mock" };',
    'const id = "kernel_dev_printer";',
    '<Status activeJobs={3} />',
    'const networkStatus = "connected";',
    'const address = "0x1234567890abcdef";',
    'import { total } from "../data/fixtures.js";',
    "const id = Math.random();",
  ];
  expect(samples).toHaveLength(PATTERNS.length);
  PATTERNS.forEach(([label, regex], index) => {
    expect([...samples[index].matchAll(regex)], label).toHaveLength(1);
  });
  expect(matches("const total = reply.escrow.totalVolume;")).toEqual([]);
});
