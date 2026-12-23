/**
 * @pcc/adk — the PCC Agent Development Kit (working name; ledger R4).
 *
 * One public package for building, publishing and running capabilities on
 * PCC. It depends only on the public @pcc/spec and @pcc/kernel-sdk, and it
 * installs in a project outside this workspace (scripts/clean-install-check.mjs).
 *
 * Public surface today, as an explicit list (verdict 101): a new export is a
 * reviewed change, and src/__tests__/verdict-101.test.ts pins the list.
 *   - buildManifest and type ManifestBuilderInput from @pcc/kernel-sdk;
 *   - the pinned onboarding context: ADK_CONTEXT and contextFile;
 *   - the pinned agent package: AGENT_PACKAGE_PIN, AGENT_TOOLS, AGENT_PACKAGE_DOCS,
 *     resolveToolRequest (tool call -> gateway request, pure),
 *     checkAgentPackage (live package vs the pin), and AdkToolError;
 *   - agent-package types: AdkToolErrorCode, AgentPackageCheck, AgentToolEndpoint,
 *     AgentToolName, and ToolRequest;
 *   - operator-session interfaces: buildOperatorSignInMessage,
 *     mintOperatorSessionKey, createOperatorSessionKeeper, and OperatorSessionError;
 *   - operator-session types: OperatorMessageSigner, OperatorSessionErrorCode,
 *     OperatorSessionEvent, OperatorSessionKey, OperatorSessionKeeper,
 *     OperatorSessionKeeperOptions, OperatorSessionOptions, and OperatorSignInFields;
 *   - checkListing for offline checks of listing request bodies;
 *   - checkKitProvenance for offline kit parent-chain gap reports, with types
 *     CheckKitProvenanceInput, KitProvenanceLimits, KitProvenanceCode,
 *     KitProvenanceKit, KitProvenanceGap, and KitProvenanceReport.
 * Worked adapters are available separately at @pcc/adk/templates; their runtime
 * exports and the package export map are pinned by template-surface.test.ts.
 *
 * Not re-exported: @pcc/kernel-sdk's registration client and job handler.
 * The kit offers neither until it has versions bound to a trusted gateway
 * origin and to an authority-issued, job-bound delegation.
 *
 * Coming, per the reconciliation note (returns/pcc-adk.md, D1-D6): the
 * provenance planner re-export (D2), the CapabilityProject driver (D4) and
 * economics helpers (D6).
 */

export { buildManifest } from "@pcc/kernel-sdk";
export type { ManifestBuilderInput } from "@pcc/kernel-sdk";

export { ADK_CONTEXT, contextFile } from "./context.js";

export { checkListing } from "./listing-checks.js";

export { checkKitProvenance } from "./kit-provenance.js";
export type {
  CheckKitProvenanceInput,
  KitProvenanceLimits,
  KitProvenanceCode,
  KitProvenanceKit,
  KitProvenanceGap,
  KitProvenanceReport,
} from "./kit-provenance.js";

export {
  AGENT_PACKAGE_DOCS,
  AGENT_PACKAGE_PIN,
  AGENT_TOOLS,
  AdkToolError,
  checkAgentPackage,
  resolveToolRequest,
} from "./agent-package.js";
export type {
  AdkToolErrorCode,
  AgentPackageCheck,
  AgentToolEndpoint,
  AgentToolName,
  ToolRequest,
} from "./agent-package.js";

export {
  OperatorSessionError,
  buildOperatorSignInMessage,
  createOperatorSessionKeeper,
  mintOperatorSessionKey,
} from "./operator-session.js";
export type {
  OperatorMessageSigner,
  OperatorSessionErrorCode,
  OperatorSessionEvent,
  OperatorSessionKey,
  OperatorSessionKeeper,
  OperatorSessionKeeperOptions,
  OperatorSessionOptions,
  OperatorSignInFields,
} from "./operator-session.js";
