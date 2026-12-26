// @vitest-environment node

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PCC_BETA_STATUS, PCC_BRAND, PCC_THESIS } from "../positioning.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

// Surfaces that say in one line what PCC is: to a visitor, a search or answer
// engine, or an agent. Each carries the thesis (the claims check makes sure the
// public-beta status sits beside it).
const THESIS_SURFACES = [
  "apps/dashboard/public/landing.html",
  "apps/dashboard/index.html",
  "apps/dashboard/public/about.html",
  "apps/dashboard/public/about.md",
  "apps/dashboard/public/index.md",
  "apps/dashboard/public/llms.txt",
  "apps/dashboard/public/.well-known/ai-agent.json",
  "apps/dashboard/public/unbrowse-skills.json",
  "packages/gateway/src/routes/start.ts",
  "packages/gateway/src/routes/docs.ts",
  "packages/gateway/src/routes/context-pack.ts",
  "packages/gateway/src/server.ts",
  "docs/quickstart/README.md",
];

// What people and agents are sent to: each names the one public host, never the hosting
// company's own address of production (it reaches the gateway around the outer proxy).
const PUBLISHED_SURFACES = [
  ...readdirSync(join(REPO_ROOT, ".claude/commands"))
    .filter((name) => name.startsWith("pcc-") && name.endsWith(".md"))
    .map((name) => `.claude/commands/${name}`),
  "AGENT-SKILLS.md",
  "docs/E2E_RUNBOOK.md",
  "docs/UNBROWSE_INTEGRATION.md",
  "apps/dashboard/public/unbrowse-skills.json",
  "nanoclaw-config.json",
  "apps/dashboard/src/pages/LandingPage.tsx",
  "packages/mcp-server/README.md",
  "packages/mcp-server/src/api.ts",
  "packages/mcp-server/src/index.ts",
  "packages/agent-kernel/src/nanoclaw-agent.ts",
  "scripts/register-unbrowse.ts",
  "packages/gateway/src/routes/well-known.ts",
];
const HOSTING_PRODUCTION_ADDRESS = /pcc-gateway-production\.up\.railway\.app/;

describe("PCC positioning", () => {
  it("keeps the operator's thesis word for word", () => {
    expect(PCC_THESIS).toBe(
      "Turn abilities and inventions into trusted, economically callable capacity that other agents can immediately build on.",
    );
    expect(PCC_BETA_STATUS).toBe("Public beta: payments settle on a test network.");
  });

  it.each(THESIS_SURFACES.map((path) => [path]))("%s states the thesis", (path) => {
    // Prose can lower-case the first word ("PCC: turn abilities…").
    expect(read(path).toLowerCase()).toContain(PCC_THESIS.toLowerCase());
  });

  it("lists at least the command pages among the published surfaces", () => {
    expect(PUBLISHED_SURFACES.filter((p) => p.startsWith(".claude/commands/")).length).toBeGreaterThan(5);
  });

  it.each(PUBLISHED_SURFACES.map((path) => [path]))("%s sends nobody to the hosting company's production address", (path) => {
    expect(read(path)).not.toMatch(HOSTING_PRODUCTION_ADDRESS);
  });

  it("titles the dashboard with the name and the brand handle", () => {
    expect(read("apps/dashboard/index.html")).toContain(
      `<title>Physical Capability Cloud — ${PCC_BRAND}</title>`,
    );
  });

  it("keeps the brand handle in the landing hero label, directly above the H1", () => {
    const label = /<p class="label[^"]*">([^<]*)<\/p>\s*<h1\b/.exec(read("apps/dashboard/public/landing.html"));
    expect(label, "landing.html: expected a label paragraph directly above the hero <h1>").not.toBeNull();
    expect(label![1].toLowerCase()).toBe(PCC_BRAND);
  });
});
