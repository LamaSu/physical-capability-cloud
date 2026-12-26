import type { FastifyInstance } from "fastify";
import { createPublicClient, http, type PublicClient } from "viem";
import { baseSepolia } from "viem/chains";
import {
  IdentityRegistryClient,
  ReputationRegistryClient,
  REGISTRY_ADDRESSES,
} from "@pcc/identity-8004";
import { getRepos } from "../db.js";
import { gateDemoRoutes, notAvailable } from "../config/demo-routes.js";
import { guardedChainRead, sendChainReadRefusal } from "../services/chain-read-guard.js";

/**
 * ERC-8004 Identity/Reputation/Validation Registry routes.
 *
 * Identity + Reputation route through @pcc/identity-8004 to the Daydreams
 * canonical singletons on Base Sepolia. Per-agent reads hit chain directly;
 * "list" endpoints iterate the gateway's own minted-agent DB rows (the only
 * agentIds we have a reliable list of without an indexer).
 *
 * Attestation / Validation reads remain mocked (the validation-registry
 * surface needs a per-requestHash key path, not a flat list). Both attestation
 * routes answer 501 not_available unless the demo flag is on (N34,
 * demoRoutesEnabled); with it, they serve the mock, tagged `source: "mock"`.
 * Until the indexer or a typed reader lands, the summary reports
 * `attestations: "not_read"` with null counts, and an entity's
 * `attestations` is a not_available state.
 *
 * Env vars (resolved lazily):
 *   IDENTITY_REGISTRY_CHAIN_ID — default 84532 (Base Sepolia)
 *   BASE_SEPOLIA_RPC / PCC_RPC_URL — default https://sepolia.base.org
 */

// ---------------------------------------------------------------------------
// Lazy client init
// ---------------------------------------------------------------------------

let _publicClient: PublicClient | undefined;
let _identityClient: IdentityRegistryClient | undefined;
let _reputationClient: ReputationRegistryClient | undefined;

function resolveChainId(): number {
  const raw = process.env.IDENTITY_REGISTRY_CHAIN_ID;
  if (raw) {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n)) return n;
  }
  return 84532;
}

function resolveRpcUrl(): string {
  return (
    process.env.BASE_SEPOLIA_RPC ??
    process.env.PCC_RPC_URL ??
    "https://sepolia.base.org"
  );
}

function getPublicClient(): PublicClient {
  if (_publicClient) return _publicClient;
  _publicClient = createPublicClient({
    chain: baseSepolia,
    transport: http(resolveRpcUrl()),
  }) as PublicClient;
  return _publicClient;
}

function getIdentityClient(): IdentityRegistryClient {
  if (_identityClient) return _identityClient;
  const chainId = resolveChainId();
  const known = REGISTRY_ADDRESSES[chainId];
  if (!known) {
    throw new Error(
      `No ERC-8004 identity registry known for chain ${chainId}. Supported: ${Object.keys(REGISTRY_ADDRESSES).join(", ")}`,
    );
  }
  _identityClient = new IdentityRegistryClient({
    publicClient: getPublicClient(),
    registryAddress: known.identityRegistry,
  });
  return _identityClient;
}

function getReputationClient(): ReputationRegistryClient {
  if (_reputationClient) return _reputationClient;
  const chainId = resolveChainId();
  const known = REGISTRY_ADDRESSES[chainId];
  if (!known) {
    throw new Error(
      `No ERC-8004 reputation registry known for chain ${chainId}. Supported: ${Object.keys(REGISTRY_ADDRESSES).join(", ")}`,
    );
  }
  _reputationClient = new ReputationRegistryClient({
    publicClient: getPublicClient(),
    registryAddress: known.reputationRegistry,
  });
  return _reputationClient;
}

/** For test isolation — drop cached clients. */
export function resetRegistryClientsForTest(): void {
  _publicClient = undefined;
  _identityClient = undefined;
  _reputationClient = undefined;
}

// ---------------------------------------------------------------------------
// DB-known agents (entries the gateway minted with onchainStatus="written")
// ---------------------------------------------------------------------------

interface DbKnownAgent {
  agentId: bigint;
}

function dbKnownAgents(): DbKnownAgent[] {
  const rows = getRepos().apiKeys.listActive();
  const out: DbKnownAgent[] = [];
  for (const row of rows) {
    if (
      row.onchainStatus === "written" &&
      row.onchainAgentId &&
      /^\d+$/.test(row.onchainAgentId)
    ) {
      out.push({
        agentId: BigInt(row.onchainAgentId),
      });
    }
  }
  return out;
}

const REGISTRY_NOT_CONFIGURED = {
  error: "registry_not_configured",
  message: "No ERC-8004 identity registry is known for this gateway's chain, so no entity was read.",
} as const;

async function readEntity(client: IdentityRegistryClient, agentId: bigint) {
  try {
    const [owner, agentURI] = await Promise.all([
      client.ownerOf(agentId),
      client.getAgentURI(agentId),
    ]);
    return {
      id: Number(agentId),
      entityType: 0,
      entityTypeName: "Agent",
      owner,
      agentURI,
      metadataHash: null as string | null,
      status: 0,
      statusName: "Active",
      role: "agent",
      source: "onchain" as const,
    };
  } catch {
    return null;
  }
}

/**
 * One entity read from the chain node, counted against the shared chain-read limit and repeated
 * from the last answer like every other caller-driven read. A missing entity is not kept.
 */
function guardedEntityRead(client: IdentityRegistryClient, agentId: bigint) {
  return guardedChainRead(`registry-entity:${resolveChainId()}:${agentId}`,
    () => readEntity(client, agentId), (e) => e !== null);
}

interface ReputationRead {
  clients: string[];
  summary: { count: number; summaryValue: string; summaryValueDecimals: number } | null;
}

/** One agent's reputation (its clients, then their summary), read and counted as one guarded read. */
function guardedReputationRead(agentId: bigint) {
  return guardedChainRead<ReputationRead>(`registry-reputation:${resolveChainId()}:${agentId}`, async () => {
    const rep = getReputationClient();
    const clients = await rep.getClients(agentId);
    if (clients.length === 0) return { clients: [], summary: null };
    const summary = await rep.getSummary(agentId, clients);
    return {
      clients: [...clients],
      summary: {
        count: Number(summary.count),
        summaryValue: summary.summaryValue.toString(),
        summaryValueDecimals: summary.summaryValueDecimals,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Attestations — still mocked (validation-registry needs per-requestHash key)
// ---------------------------------------------------------------------------

const mockAttestations = [
  {
    id: 1,
    subjectId: 2,
    validator: "0xcccccccccccccccccccccccccccccccccccccccc",
    claimHash: "0xaaa111222333444555666777888999000aaabbbcccdddeeefffaaa111222333",
    claimType: "capability",
    claimDetail: "FDM printing — PLA/PETG, 0.1mm-0.3mm layers, 256x256x256mm",
    issuedAt: "2026-02-20T15:00:00Z",
    expiresAt: "2027-02-20T15:00:00Z",
    revoked: false,
    source: "mock" as const,
  },
];

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const REGISTRY_ATTESTATIONS_NOT_AVAILABLE = notAvailable(
  "Registry attestations are not read on this gateway.",
  "Only a built-in example exists, and it is not served.",
  [],
);

export const REGISTRY_ATTESTATION_ROUTES = [
  "GET /api/registry/attestations",
  "GET /api/registry/attestations/:attestationId",
] as const;

export async function registryRoutes(app: FastifyInstance) {
  gateDemoRoutes(app, REGISTRY_ATTESTATIONS_NOT_AVAILABLE, { only: REGISTRY_ATTESTATION_ROUTES });
  // ── Identity ────────────────────────────────────────────────────────

  app.get<{ Querystring: { type?: string; owner?: string } }>(
    "/api/registry/entities",
    async (req, reply) => {
      // We don't have a server-side indexer; list from DB-known minted agents.
      const known = dbKnownAgents();
      if (known.length === 0) return { entities: [], total: 0 };
      let client: IdentityRegistryClient;
      try {
        client = getIdentityClient();
      } catch {
        return reply.code(503).send(REGISTRY_NOT_CONFIGURED);
      }
      const reads = await Promise.all(known.map((k) => guardedEntityRead(client, k.agentId)));
      const refused = reads.find((r) => !r.ok);
      if (refused && !refused.ok) return sendChainReadRefusal(reply, refused.refusal);
      const entities = reads
        .map((r) => (r.ok ? r.answer : null))
        .filter((e): e is NonNullable<typeof e> => e !== null);

      let results = entities;
      // entityType filter: only "Agent" is supported on-chain, so non-0 → empty.
      if (req.query.type) {
        const t = parseInt(req.query.type, 10);
        results = results.filter((e) => e.entityType === t);
      }
      if (req.query.owner) {
        const o = req.query.owner.toLowerCase();
        results = results.filter((e) => e.owner.toLowerCase() === o);
      }
      return { entities: results, total: results.length };
    },
  );

  app.get<{ Params: { entityId: string } }>(
    "/api/registry/entities/:entityId",
    async (req, reply) => {
      const raw = req.params.entityId;
      if (!/^\d+$/.test(raw)) {
        return reply
          .status(400)
          .send({ error: "Entity ID must be a positive integer" });
      }
      const agentId = BigInt(raw);
      let client: IdentityRegistryClient;
      try {
        client = getIdentityClient();
      } catch {
        return reply.code(503).send(REGISTRY_NOT_CONFIGURED);
      }
      const entityRead = await guardedEntityRead(client, agentId);
      if (!entityRead.ok) return sendChainReadRefusal(reply, entityRead.refusal);
      const entity = entityRead.answer;
      if (!entity) {
        return reply.status(404).send({ error: "Entity not found on-chain" });
      }

      // Reputation summary (filtered by DB-known clients only — we don't
      // have a way to enumerate every address that ever submitted feedback).
      let reputation: {
        entityId: number;
        count: number;
        summaryValue: string;
        summaryValueDecimals: number;
        source: "onchain";
      } | null = null;
      try {
        const repRead = await guardedReputationRead(agentId);
        if (!repRead.ok) return sendChainReadRefusal(reply, repRead.refusal);
        const summary = repRead.answer.summary;
        if (summary) {
          reputation = { entityId: Number(agentId), ...summary, source: "onchain" };
        }
      } catch {
        // Reputation read failure is non-fatal — entity may have no feedback yet.
      }

      const attestations = { state: "not_available", reason: "no_validation_registry_reader" } as const;

      return { entity, reputation, attestations };
    },
  );

  // ── Reputation ──────────────────────────────────────────────────────

  app.get<{ Params: { entityId: string } }>(
    "/api/registry/reputation/:entityId",
    async (req, reply) => {
      const raw = req.params.entityId;
      if (!/^\d+$/.test(raw)) {
        return reply
          .status(400)
          .send({ error: "Entity ID must be a positive integer" });
      }
      const agentId = BigInt(raw);
      try {
        const repRead = await guardedReputationRead(agentId);
        if (!repRead.ok) return sendChainReadRefusal(reply, repRead.refusal);
        const { clients, summary } = repRead.answer;
        if (!summary) {
          return reply
            .status(404)
            .send({ error: "No feedback on-chain for this agent" });
        }
        return {
          reputation: {
            entityId: Number(agentId),
            ...summary,
            clients,
            source: "onchain" as const,
          },
        };
      } catch (err) {
        return reply.status(502).send({
          error: "Reputation read failed",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.get("/api/registry/reputation/leaderboard", async (_req, reply) => {
    const known = dbKnownAgents();
    const reads = await Promise.all(
      known.map(async (k) => {
        try {
          return { agentId: k.agentId, read: await guardedReputationRead(k.agentId) };
        } catch {
          return null;
        }
      }),
    );
    const refused = reads.find((r) => r !== null && !r.read.ok);
    if (refused && !refused.read.ok) return sendChainReadRefusal(reply, refused.read.refusal);
    const rows = reads.map((r) => {
      if (r === null || !r.read.ok || r.read.answer.summary === null) return null;
      return { entityId: Number(r.agentId), ...r.read.answer.summary };
    });
    const sorted = rows
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .sort((a, b) => {
        // Compare summaryValue/decimals — bigger first.
        const av = BigInt(a.summaryValue);
        const bv = BigInt(b.summaryValue);
        if (av === bv) return 0;
        return av > bv ? -1 : 1;
      });
    return { leaderboard: sorted, source: "onchain" as const };
  });

  // ── Validation / Attestations (mock — pending indexer) ──────────────

  app.get<{ Querystring: { subjectId?: string; claimType?: string } }>(
    "/api/registry/attestations",
    async (req) => {
      let results = [...mockAttestations];
      if (req.query.subjectId) {
        const sid = parseInt(req.query.subjectId, 10);
        if (Number.isFinite(sid)) {
          results = results.filter((a) => a.subjectId === sid);
        }
      }
      if (req.query.claimType) {
        results = results.filter((a) => a.claimType === req.query.claimType);
      }
      return { attestations: results, total: results.length, source: "mock" };
    },
  );

  app.get<{ Params: { attestationId: string } }>(
    "/api/registry/attestations/:attestationId",
    async (req, reply) => {
      const id = parseInt(req.params.attestationId, 10);
      const att = mockAttestations.find((a) => a.id === id);
      if (!att) return reply.status(404).send({ error: "Attestation not found" });
      return { attestation: att };
    },
  );

  // ── Summary ─────────────────────────────────────────────────────────

  app.get("/api/registry/summary", async () => {
    const known = dbKnownAgents();
    return {
      totalEntities: known.length,
      byType: {
        agents: known.length, // Only Agents on the IdentityRegistry surface.
      },
      totalAttestations: null,
      activeAttestations: null,
      averageReputation: null as number | null, // requires per-agent summary fetch
      source: { entities: "db", attestations: "not_read" } as const,
    };
  });
}
