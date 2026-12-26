import { initSentry, Sentry } from "./sentry.js";
import { buildReportHint, decorateWithReportHint } from "./report-hint.js";
// Must be called before any other imports so Sentry patches HTTP/fetch/Fastify
initSentry();

import { initPostHog, shutdownPostHog } from "./services/posthog-service.js";
import { writeAuditHook, startWriteAuditRetention } from "./services/write-audit-hook.js";
import { GATEWAY_LOGGER_OPTIONS, telemetryLookalikeHook, isWalletRequest } from "./services/telemetry-privacy.js";
import { walletsRoutes } from "./routes/wallets.js";
import { walletFaucetRoutes } from "./routes/wallet-faucet.js";
initPostHog();
import { randomBytes } from "node:crypto";

import Fastify from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import { createOperationIdTransform } from "./openapi/operation-id.js";
import websocket from "@fastify/websocket";
import { initStore, closeStore, getRepos, getStore } from "./db.js";
import { resolveListenHost } from "./config/listen-host.js";
import { isAdminCaller } from "./auth/admin-caller.js";
import { isTenantEnforceOn } from "./config/tenant-enforce.js";
import { shouldSeedDemoData, warnInvalidSeedDataOverride } from "./config/seed-policy.js";
import { capabilityRoutes } from "./routes/capabilities.js";
import { graphSearchRoutes } from "./routes/graph-search.js";
import { buildRoutes } from "./routes/build.js";
import { jobRoutes } from "./routes/jobs.js";
import { jobFundingRoutes } from "./routes/job-funding.js";
import { kernelRoutes } from "./routes/kernels.js";
import { escrowRoutes } from "./routes/escrow.js";
import { settlementReadRoutes } from "./routes/settlement-read.js";
import { pccProtocolRoutes } from "./routes/pcc-protocol.js";
import { agentRoutes } from "./routes/agents.js";
import { onboardRoutes } from "./routes/onboard.js";
import { waitlistRoutes } from "./routes/waitlist.js";
import { onboardChatRoutes } from "./routes/onboard-chat.js";
import { passkeyRoutes } from "./routes/passkey.js";
import { snippetRoutes } from "./routes/snippet.js";
import { startRoutes } from "./routes/start.js";
import { marketplaceRoutes } from "./routes/marketplace.js";
import { spaceRoutes } from "./routes/spaces.js";
import { operatorRoutes } from "./routes/operator.js";
import { kernelPayoutRoutes } from "./routes/kernel-payout.js";
import { operatorWorkRoutes } from "./routes/operator-work.js";
import { productHomeRoutes } from "./routes/product-home.js";
import { operatorsPublicRoutes } from "./routes/operators-public.js";
import { operatorChannelsRoutes } from "./routes/operator-channels.js";
import { operatorStatusRoutes } from "./routes/operator-status.js";
import { capabilityAvailabilityRoutes } from "./routes/capability-availability.js";
import { captureRoutes } from "./routes/capture.js";
import { toolCatalogRoutes } from "./routes/tool-catalog.js";
import { kitRoutes } from "./routes/kits.js";
import { operatorBindingRoutes } from "./routes/operator-binding.js";
import { composeRoutes } from "./routes/compose.js";
import { agentPlanRoutes } from "./routes/agent-plans.js";
import { registrySnapshotRoutes } from "./routes/registry-snapshot.js";
import { skillsRoutes } from "./routes/skills.js";
import { artifactsRoutes } from "./routes/artifacts.js";
import { capture3dRoutes } from "./routes/capture-3d.js";
import { captureSimRoutes } from "./routes/capture-sim.js";
import { pizzaDemoRoutes } from "./routes/pizza-demo.js";
import { negotiationRoutes } from "./routes/negotiation.js";
import { buyerFundingRoutes } from "./routes/buyer-funding.js";
import { a2aTasksRoutes } from "./routes/a2a-tasks.js";
import { kernelAgentPackageRoutes } from "./routes/kernel-agent-package.js";
import { sdkRoutes } from "./routes/sdk.js";
import { sensorRoutes } from "./routes/sensors.js";
import { batchRoutes } from "./routes/batches.js";
import { evidenceEncryptedRoutes } from "./routes/evidence-encrypted.js";
import { storageRoutes } from "./routes/storage.js";
// import { evidenceSearchRoutes } from "./routes/evidence-search.js"; // TODO: Agent B — file not created yet
import { zkProofRoutes } from "./routes/zk-proofs.js";
import { logisticsRoutes } from "./routes/logistics.js";
import { orchestratorRoutes } from "./routes/orchestrator.js";
import { protocolRoutes } from "./routes/protocols.js";
import { rewardRoutes } from "./routes/rewards.js";
import { authRoutes } from "./routes/auth.js";
import { registryRoutes } from "./routes/registry.js";
import { agentChatRoutes } from "./routes/agent-chat.js";
import { settlementRoutes } from "./routes/settlement.js";
import { bountyRoutes } from "./routes/bounty.js";
import { poolRoutes } from "./routes/pool.js";
import { wellKnownRoutes, unimplementedWellKnownBody } from "./routes/well-known.js";
import { wellKnownAeoRoutes } from "./routes/well-known-aeo.js";
import { appsHttpMcpRoutes, httpMcpRoutes } from "./mcp/http-mcp-server.js";
import { docsHttpMcpRoutes } from "./mcp/docs-mcp-server.js";
import { jwksRoutes } from "./routes/jwks.js";
import { settlementRecheckKitRoutes } from "./routes/settlement-recheck-kit.js";
import { initSigningKey } from "./signing-key.js";
import { feedbackRoutes } from "./routes/feedback.js";
import { identifyDeviceRoutes } from "./routes/identify-device.js";
import { telemetryRoutes } from "./routes/telemetry.js";
import { traceRoutes } from "./routes/traces.js";
import { jobSubmitRoutes } from "./routes/job-submit.js";
import { pgtrRelayRoutes } from "./routes/pgtr-relay.js";
import { tmpTaskRoutes } from "./routes/tmp-tasks.js";
import { FsTmpTaskStore } from "./services/tmp-task-store.js";
import { setupRoutes } from "./routes/setup.js";
import { unbrowseRoutes } from "./routes/unbrowse.js";
import { csdRoutes } from "./routes/csd.js";
import { discoverRoutes } from "./routes/discover.js";
import { ipRoutes } from "./routes/ip.js";
import { contributorRoutes } from "./routes/contributors.js";
import { economicsRoutes } from "./routes/economics.js";
import { swfRoutes } from "./routes/swf.js";
import { docRoutes } from "./routes/docs.js";
import { statusRoutes } from "./routes/status.js";
import { healthRoutes } from "./routes/health.js";
import { subnetRoutes } from "./routes/subnet.js";
import { photoVerificationRoutes } from "./routes/photo-verification.js";
import { humanVerificationRoutes } from "./routes/human-verification.js";
import { fiatRampRoutes } from "./routes/fiat-ramp.js";
import { carrierRoutes } from "./routes/carrier.js";
import { initCarrierShipmentStore } from "./services/carrier-shipment-store.js";
import { isCarrierProductionEnv, setDefaultCommitmentSigner } from "./services/easypost-client.js";
import { gatewayCommitmentSigner } from "./services/commitment-signer.js";
import { lobRoutes } from "./routes/lob.js";
import { anomalyRoutes } from "./routes/anomaly.js";
import { requestRoutes } from "./routes/requests.js";
import { adminDemandRoutes, startDemandSnapshotCron } from "./routes/admin-demand.js";
import { courierJobsRoutes } from "./routes/courier-jobs.js";
import { printAndMailRoutes } from "./routes/print-and-mail.js";
import { jobOffersRoutes } from "./routes/job-offers.js";
import { initJobOffersStore } from "./services/job-offers-store.js";
import { startJobOffersSweeper } from "./services/job-offers-sweeper.js";
// Note: courier-jobs-store is now a shim over job-offers-store; the legacy
// courier-jobs-sweeper still ships but is a no-op since the generic sweeper
// covers all capability types. Kept imports only for source-compat.
import { assetOutboundRoutes } from "./routes/asset-outbound.js";
import { toolSearchRoutes, prewarmToolIndex } from "./routes/tool-search.js";
import { intentIngestRoutes } from "./routes/intent-ingest.js";
import { dhtWebSocketRoutes } from "./routes/dht-ws.js";
import { siweAuthPlugin } from "./auth/siwe-auth.js";
import { x402Gate } from "./middleware/x402-gate.js";
import { aegisGate } from "./middleware/aegis-gate.js";
import { provisionRoutes } from "./routes/provision.js";
import { agentIntrospectionRoutes } from "./routes/agent-introspection.js";
import { auditRoutes } from "./routes/audit.js";
import { gaslessRoutes } from "./routes/gasless.js";
import { contextPackRoutes } from "./routes/context-pack.js";
import { nearRoutes } from "./routes/near.js";
import { litProvisionRoutes } from "./routes/lit-provision.js";
import { ot2LegacyGoneRoutes } from "./routes/ot2-legacy-gone.js";
import { deviceRelayRoutes } from "./routes/device-relay.js";
import { paidJobFlowRoutes } from "./routes/paid-job-flow.js";
import { operatorRelayRoutes } from "./routes/operator-relay.js";
import { settlementReceiptRoutes } from "./routes/settlement-receipts.js";
import { diagnosticLogRoutes } from "./routes/diagnostic-logs.js";
import { supportMessageRoutes } from "./routes/support-messages.js";
import { analyticsRoutes } from "./routes/analytics.js";
import { securityMonitorPlugin } from "./middleware/security-monitor.js";
import { corsDelegator, irCorsReadProjection, securityHeaders } from "./middleware/security-hardening.js";
import { logProxyTrust, PAGE_FILE_MARK, type PageFileMark, proxyTrustOf, rateLimiter } from "./middleware/rate-limiter.js";
import { isRelayGateOpen, rejectRelayWithoutAdminKey } from "./middleware/relay-admin-gate.js";
import { dlpRedactor } from "./middleware/dlp-redactor.js";
import { scopeChecker, hasAdminScope } from "./middleware/scope-checker.js";
import { templateRoutes } from "./routes/templates.js";
import { nlQueryRoutes } from "./routes/nl-query.js";
import { complianceTemplateRoutes } from "./routes/compliance-templates.js";
import { getAnalyticsService } from "./services/analytics-service.js";
import { wizardRoutes } from "./routes/wizard.js";
import { complianceRoutes } from "./routes/compliance.js";
import { touchstoneRoutes } from "./routes/touchstone.js";
import { aggregatorRoutes } from "./routes/aggregator/index.js";
import { identitySessionRoutes } from "./routes/identity-session.js";
import { kernelMarketplaceRoutes } from "./routes/kernel-marketplace.js";
import { reputationRoutes } from "./routes/reputation.js";
import { templateSessionRoutes } from "./routes/template-session.js";
import { orchestratorTemplatesRoutes } from "./routes/orchestrator-templates.js";
import { physicalOperatorAgent, dataProductStubAgent } from "./routes/template-agents.js";
import { commentaryRoutes } from "./routes/commentary.js";
import { visualizerEvents } from "./routes/visualizer-events.js";
import { apiGate } from "./middleware/api-gate.js";
import { rejectNonCanonicalTarget } from "./middleware/canonical-request-target.js";
import { tenantContext } from "./middleware/tenant-context.js";
import { traceIdPlugin } from "./middleware/trace-id.js";
import { agentFeedbackRoutes } from "./routes/agent-feedback.js";
import { funnelTrackerPlugin } from "./services/funnel-tracker.js";
import { adminObservabilityRoutes } from "./routes/admin-observability.js";
import { adminPostureRoutes } from "./routes/admin-posture.js";
import { adminKeyAuditRoutes } from "./routes/admin-key-audit.js";
import { adminFeatureRoutes } from "./routes/admin-features.js";
import { logBootPosture } from "./services/posture.js";
import { publicOrigin } from "./services/public-origin.js";
import { setSessionStore } from "@pcc/orchestrator-sdk";
import { OrchestratorSessionStore } from "./services/orchestrator-session-store.js";
import { startEventBusOtelBridge } from "./services/event-bus-otel-bridge.js";
import { initAgentBridge, getAgentStatus, getConversations, getRecentMessages, getAgentCards, isAgentBridgeReady } from "./agent-bridge.js";
import { a2aRelayRoutes } from "@pcc/a2a";
import { checkMemoryBoundSettings, relayBoundsFromSettings } from "./config/memory-bounds.js";
import { logMissingSettings } from "./services/missing-settings.js";
import { relayNameOwner, relayPrincipal } from "./auth/ws-principal.js";
import { notificationSSE } from "./sse/notifications.js";
import { topicSSE } from "./sse/topic-sse.js";
import { ProducerManager } from "./sse/producers.js";
import { getOrCreateSession } from "./session.js";
import { jobSubmitQueueOnly, localJobDispatchDecision } from "./services/local-job-dispatch.js";

export async function createGateway(port = 3200) {
  const host = resolveListenHost(process.env.PCC_LISTEN_HOST);
  warnInvalidSeedDataOverride(process.env.PCC_SEED_DATA, process.env.NODE_ENV);
  // A bound or retention setting that isn't a whole number above zero stops the start by its name.
  checkMemoryBoundSettings();
  // Seed outside production by default; exact true/false overrides always win.
  initStore({ seed: shouldSeedDemoData(process.env.PCC_SEED_DATA, process.env.NODE_ENV) });

  // Initialize KernelService (mock mode by default)
  const { initKernelService } = await import("./services/kernel-service.js");
  const kernelService = initKernelService();

  const proxyTrust = proxyTrustOf(); // refuses a bad PCC_TRUSTED_PROXY_HOPS or PCC_OUTER_PROXY by name
  const app = Fastify({
    // Default pino logger; each request is logged by method and route pattern only, never its query, IP or host.
    logger: GATEWAY_LOGGER_OPTIONS,
    bodyLimit: 1_048_576, // 1 MB body limit (prevents oversized payload attacks)
    trustProxy: proxyTrust.trust, // Exactly the proxies in front of the gateway (PCC_TRUSTED_PROXY_HOPS, PCC_OUTER_PROXY)
  });
  logProxyTrust(app.log, proxyTrust);

  // Every route this server registers, as registered (the route table's test walks this list).
  const routes: Array<{ method: string | string[]; url: string }> = [];
  app.addHook("onRoute", (route) => { routes.push({ method: route.method, url: route.url }); });

  app.log.info(isRelayGateOpen()
    ? "[relay] The device relay is open."
    : "[relay] The device relay is admin-only.");
  const dispatch = localJobDispatchDecision(kernelService.kernelId, kernelService.kernelId, kernelService.hasExplicitConfig, undefined, kernelService.usesTestSigner);
  app.log.info({ queueOnly: jobSubmitQueueOnly(), localDispatch: dispatch.ok, reason: dispatch.ok ? undefined : dispatch.reason },
    "[jobs] Effective local dispatch policy");
  logBootPosture(app.log);
  logMissingSettings(app.log);

  // Sentry error handler — captures Fastify errors and attaches request context
  // Must be registered before other error handlers
  try {
    Sentry.setupFastifyErrorHandler(app);
  } catch {
    // Sentry not initialised (no DSN) — safe to ignore
  }

  // Global error handler — intercepts known client errors (malformed bodies, etc.)
  // and returns a clean 4xx reply instead of letting them bubble as 500s to Sentry.
  // Registered after Sentry so Sentry's onError hook still fires for 500s.
  app.setErrorHandler((error, request, reply) => {
    if (isWalletRequest(request.url)) {
      const status = (error.statusCode ?? 500) >= 500 ? 500 : 400;
      return reply.status(status).send({ error: status === 500 ? "internal_error" : "invalid_request" });
    }
    // FST_ERR_CTP_BODY_TOO_LARGE: the body is over the route's limit
    if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return reply.status(413).send({
        error: "payload_too_large",
        message: "Request body is too large",
      });
    }
    // FST_ERR_CTP_INVALID_CONTENT_LENGTH or another Content-Length mismatch
    if (
      error.code === "FST_ERR_CTP_INVALID_CONTENT_LENGTH" ||
      error.code === "FST_ERR_CTP_BODY_SIZE_MISMATCH" ||
      (error.message && (error.message.includes("Content-Length") || error.message.includes("body size")))
    ) {
      return reply.status(400).send({
        error: "invalid_request",
        message: "Request body size did not match Content-Length header",
      });
    }
    // FST_ERR_CTP_INVALID_MEDIA_TYPE
    if (error.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
      return reply.status(415).send({
        error: "unsupported_media_type",
        message: error.message,
      });
    }
    // For 5xx errors, report to Sentry before responding
    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 500) {
      Sentry.captureException(error, { extra: { url: request.url, method: request.method } });
    }
    const body: Record<string, unknown> = {
      error: statusCode >= 500 ? "internal_error" : "request_error",
      message: statusCode >= 500 ? "Internal Server Error" : error.message,
    };
    // Auto-feedback (agent DX): on a 5xx, tell the agent — AT the failure site —
    // exactly how to report it, pre-filled with its journey trace. buildReportHint
    // returns null for client-fixable 4xx, so those are NOT decorated. Cold agents
    // have no key; /api/feedback is public. Additive only. This covers thrown 5xx
    // (the "unexplained 500" where an agent is most stuck); explicitly-sent 5xx are
    // a follow-up onSend decorator. See ai/research/agent-feedback-auto-design.md.
    const reportHint = buildReportHint({
      url: request.url,
      method: request.method,
      statusCode,
      errorCode: error.code,
      traceId:
        (request as unknown as { traceId?: string }).traceId ??
        (request.headers["x-pcc-trace-id"] as string | undefined) ??
        null,
    });
    if (reportHint) body.report_hint = reportHint;
    return reply.status(statusCode).send(body);
  });

  // Auto-feedback completeness: setErrorHandler only sees THROWN errors. Many routes
  // return `reply.status(500).send(...)` explicitly, which never reach it — so this
  // onSend hook decorates every JSON 5xx that isn't already carrying a report_hint,
  // making the package's "any 5xx carries report_hint" contract actually true. The
  // status gate is cheap (only 5xx pay the parse cost) and it skips /api/feedback
  // itself. See ai/research/agent-feedback-auto-design.md.
  app.addHook("onSend", async (request, reply, payload) => {
    if (isWalletRequest(request.url)) return payload;
    if (typeof payload !== "string" || reply.statusCode < 500 || reply.statusCode >= 600) return payload;
    return decorateWithReportHint(payload, {
      statusCode: reply.statusCode,
      contentType: String(reply.getHeader("content-type") ?? ""),
      url: request.url,
      method: request.method,
      traceId:
        (request as unknown as { traceId?: string }).traceId ??
        (request.headers["x-pcc-trace-id"] as string | undefined) ??
        null,
    });
  });

  // Close the DB, IPFS node, and batch settlement when the server shuts down
  app.addHook("onClose", async () => {
    closeStore();
    const { stopEvidenceStorage } = await import("./services.js");
    await stopEvidenceStorage();
    const { stopBatchSettlement } = await import("./contracts/batch-settlement.js");
    stopBatchSettlement();
    // Flush any remaining Sentry events before the process exits
    try {
      await Sentry.close(2000);
    } catch {
      // Non-fatal
    }
    // Flush PostHog queue before exit
    await shutdownPostHog();
  });

  // The request-target guard (N105) is the FIRST onRequest hook: before the relay admin gate, CORS,
  // the rate limiter, apiGate, scopeChecker and every other decision, so the path they judge is
  // the path the router routes.
  app.addHook("onRequest", rejectNonCanonicalTarget);
  // SECOND onRequest hook, directly after the request-target guard: non-canonical relay targets get
  // the guard's 400 before any authorization decision. A refused relay request runs no later
  // request-stage hook, parser or handler. Response hooks (onSend, onResponse, the write audit)
  // still run; see middleware/relay-admin-gate.ts.
  app.addHook("onRequest", rejectRelayWithoutAdminKey);

  // CORS: explicit allowlist replaces origin:true (CRIT-01 fix — prevents CSRF from any origin).
  // Per request (corsDelegator): the credentialed allowlist exactly as before, plus credential-less
  // GET access to the closed IR's public read routes for the governed GenUI view (row 37).
  await app.register(cors, { delegator: corsDelegator });
  // ...and such a wildcard response is the server-side IR projection, never the raw body
  // (astra #562 r1 F1). This is a ROOT hook, so it wraps every route registered below.
  app.addHook("onSend", irCorsReadProjection);

  // Security response headers (X-Frame-Options, CSP, HSTS, etc.)
  await securityHeaders(app);

  // Rate limiter — token bucket per API key with weighted endpoint costs
  await app.register(rateLimiter);
  // HMAC-sign session cookies to detect tampering (red team #52)
  // COOKIE_SECRET must be set in production; without it the secret is random per process (never a fixed text).
  const cookieSecret =
    process.env.COOKIE_SECRET ||
    (process.env.NODE_ENV === "production"
      ? (() => {
          app.log.error("[security] COOKIE_SECRET is not set in production: sign-in cookies use a random per-process secret and end at each restart.");
          return randomBytes(32).toString("hex");
        })()
      : randomBytes(32).toString("hex"));
  await app.register(cookie, { secret: cookieSecret });
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

  // OpenAPI 3.x spec generator — MUST register BEFORE any route plugins so the
  // onRoute hook captures their schema declarations. Spec exposed at
  // GET /openapi.json (raw JSON) and GET /docs (Swagger UI). Required for
  // APIs.guru / Smithery / mcp.so submission per docs/AGENT_NETWORK_RUNBOOK.md.
  await app.register(fastifySwagger, {
    // Stamps a stable, unique operationId onto every operation (derived from
    // method + URL when a route doesn't declare one explicitly). Required for
    // ChatGPT GPT Actions import and other OpenAPI-driven tooling that needs
    // operationId — see openapi/operation-id.ts.
    transform: createOperationIdTransform(),
    // The server's address is the one public address, read when the document is first made.
    transformObject: (document) => {
      if (!("openapiObject" in document)) return document.swaggerObject;
      const base = publicOrigin().baseUrl;
      const spec = document.openapiObject as Record<string, any>;
      return {
        ...spec,
        servers: [{ url: base }],
        "x-payment-info": { ...spec["x-payment-info"], discovery: `${base}/api/x402/routes` },
      };
    },
    openapi: {
      info: {
        title: "Physical Capability Cloud Gateway",
        version: process.env.npm_package_version ?? "0.1.0",
        description:
          "Agent-native API for discovering and invoking physical capabilities. " +
          "See /agent-package.json for the agent package.",
      },
      components: {
        securitySchemes: {
          bearer: {
            type: "http",
            scheme: "bearer",
            description:
              "PCC API key (pcc_live_...). Provision at POST /api/auth/provision.",
          },
        },
      },
      ...({
        "x-payment-info": {
          description:
            "Machine-payment metadata for deployment-configured paid routes. MPP is the current default; x402 v2 remains a real legacy opt-in transport.",
          x402: {
            version: 2,
            status: "legacy-opt-in",
            network: "eip155:84532",
            currency: "USDC",
            requestHeader: "PAYMENT-SIGNATURE",
            challengeHeader: "PAYMENT-REQUIRED",
          },
          mpp: {
            status: "default-when-configured",
            challengeHeader: "WWW-Authenticate",
            credentialHeader: "Authorization",
          },
        },
      } as Record<string, unknown>),
    },
  });
  await app.register(async (swaggerApp) => {
    // Swagger's static wildcard serves oauth2-redirect.html, which has inline
    // JavaScript. The plugin exposes no route config option for its static files.
    swaggerApp.addHook("onRoute", (route) => {
      if (route.url === "/docs/api/static/*") {
        route.config = { ...route.config, cspInlineScripts: true };
      }
    });
    await swaggerApp.register(fastifySwaggerUi, {
      routePrefix: "/docs/api",
      uiConfig: {
        docExpansion: "list",
        deepLinking: true,
      },
    });
  });

  // Expose the raw OpenAPI JSON document. PUBLIC — referenced by directory
  // submissions and external tooling (APIs.guru, Smithery, mcp.so).
  app.get("/openapi.json", async (_req, reply) => {
    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Cache-Control", "public, max-age=300");
    return app.swagger();
  });

  // Decorate request with userId (set by requireAuth / optionalAuth hooks)
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);

  // Automatic write-operation audit hook (services/write-audit-hook.ts) — logs all
  // POST/PUT/PATCH/DELETE requests to the audit log. The public telemetry sink's
  // audit rows omit the caller's IP and User-Agent (#458 round 1).
  app.addHook("onResponse", writeAuditHook);
  startWriteAuditRetention();
  // An unrouted lookalike of the public telemetry sink gets a fixed 404 before the
  // default not-found handler can log its raw URL (#458 round 3).
  app.addHook("onRequest", telemetryLookalikeHook);

  // SIWE auth routes (nonce, verify, me, logout, sessions)
  await app.register(siweAuthPlugin);

  // Trace-ID middleware — agent-onboarding observability piece 1.
  // Registers an onRequest hook that mints / echoes x-pcc-trace-id so
  // every per-agent onboarding journey can be correlated across calls.
  // Registered BEFORE the session decorator so req.traceId is available
  // to every other middleware + route.
  await app.register(traceIdPlugin);

  // Onboarding funnel tracker — observability piece 4. Registered right after
  // the trace-id plugin so req.traceId is populated. Non-encapsulated, so its
  // onResponse hook fires for every route. INERT unless PCC_FUNNEL_ENABLED=true.
  await app.register(funnelTrackerPlugin);

  // Session middleware
  app.decorateRequest("pccSession", null);
  app.addHook("onRequest", async (req) => {
    const sessionId = req.headers["x-pcc-session"] as string | undefined;
    (req as unknown as { pccSession: unknown }).pccSession = getOrCreateSession(sessionId);
  });

  // A2A v1.0 §8.4 — load the agent-card signing key at boot. No-op if
  // PCC_AGENT_CARD_SIGNING_KEY is unset (gateway falls back to unsigned).
  await initSigningKey();
  // Carrier ShipmentCommitments are attested with the same key (null-safe:
  // unsigned, visibly, when PCC_AGENT_CARD_SIGNING_KEY is unset).
  setDefaultCommitmentSigner(gatewayCommitmentSigner);

  // ERC-8004 domain verification + A2A agent card (public, before auth)
  await app.register(wellKnownRoutes);
  // AEO/API/MCP/NLWeb discovery (public, before the API auth gate)
  await app.register(wellKnownAeoRoutes);
  // Streamable HTTP MCP transport — the FULL agent/dev surface (public, before
  // the API auth gate)
  await app.register(httpMcpRoutes);
  // Server-enforced READ-ONLY MCP surface at /mcp/apps — only read-only tools are
  // advertised AND dispatchable (the read-only gen-UI launch surface; public,
  // before the API auth gate)
  await app.register(appsHttpMcpRoutes);
  // Second MCP surface — read-only PCC documentation as resources + a
  // search_docs tool (public, before the API auth gate; docs are public)
  await app.register(docsHttpMcpRoutes);
  // A2A v1.0 JWKS endpoint (public, before auth, serves the verification
  // key for the agent card's JWS signature)
  await app.register(jwksRoutes);
  await app.register(settlementRecheckKitRoutes);
  // Agent context pack (public, before auth — this is the primary product)
  await app.register(contextPackRoutes);
  // Bug reports / feedback (public, before auth)
  await app.register(feedbackRoutes);
  // Agent friction reports — observability piece 3 (public, before auth)
  await app.register(agentFeedbackRoutes);
  await app.register(identifyDeviceRoutes);

  // Agent introspection — what can THIS key reach, and where does this operator
  // stand. Read-only, no settlement path. Registered here (after the public
  // feedback routes, before the auth-gated block) because both endpoints do
  // their own resolveApiKey and return a named 401 rather than relying on a
  // global auth hook: an agent that cannot read the refusal cannot recover
  // from it.
  await app.register(agentIntrospectionRoutes);

  // Health check: GET /api/health + bare /health alias (routes/health.ts)
  await app.register(healthRoutes);

  // Security monitor — attack detection, honeypots, rate tracking, fingerprinting
  // Must be registered early so the onRequest hook fires before route handlers
  await app.register(securityMonitorPlugin);

  // NOTE: statusRoutes and analyticsRoutes are registered AFTER apiGate below
  // (they expose DB data + audit logs + security events — must be authenticated)

  // Auth routes (before other routes so session is available)
  await app.register(authRoutes);

  // API key provisioning routes (under /api/auth/ — must be before apiGate)
  await app.register(provisionRoutes);

  // Public waitlist + beta-tester intake (mounted before apiGate so signup needs no key)
  await app.register(waitlistRoutes);

  // AEGIS content scanning gate (before payment + REST routes — scans request bodies)
  const aegisEnabled = process.env.PCC_AEGIS_ENABLED !== "false";
  if (aegisEnabled) {
    await app.register(aegisGate);
  }

  // API key gate — requires API key or session on all /api/* routes
  await app.register(apiGate);

  // Tenant context — attaches req.tenantId from API key operatorId or SIWE
  // session. T1.9 — mounted after apiGate so the auth fields it relies on
  // are already populated. Wave 4 RLS migration will use this to scope
  // findAll() queries.
  await app.register(tenantContext);

  // Wave 4.3 — wire SQLite-backed orchestrator-sdk session store. Replaces
  // the SDK's default in-memory Map so onboarding sessions resume across
  // gateway restarts. Must run before any onboarding routes register so
  // the SDK is ready by the time requests arrive.
  setSessionStore(new OrchestratorSessionStore(getRepos().orchestratorSessions));
  app.log.info("orchestrator-sdk session store: SQLite-backed");

  // Wave 4.4 — bridge orchestrator-sdk's eventBus into PCC's existing OTel
  // pipeline (otel.ts). Every emit() becomes a one-shot span. Bridge runs
  // for the lifetime of the process; no explicit unsubscribe needed since
  // the SDK is GC'd at shutdown.
  startEventBusOtelBridge();
  app.log.info("orchestrator-sdk event-bus → OTel bridge: active");

  // Wave 5 — internal demand-intel hourly/daily snapshot cron.
  // Persists DemandSnapshots into materializedViews. Auth-gated read via
  // /api/admin/demand/*. NOT a public oracle.
  startDemandSnapshotCron({
    info: (msg) => app.log.info(msg),
    warn: (msg) => app.log.warn(msg),
  });

  // Job-offers — generic /api/job-offers/* matching primitive. Replaces
  // the courier-specific store wiring with a category-agnostic version that
  // every PCC adapter (pcc-courier, pcc-dominos, pcc-hamilton, pcc-kdense,
  // pcc-opentrons, ...) shares. The legacy /api/courier-jobs/* routes also
  // route here — courier-jobs-store.ts is now a thin shim translating the
  // v0.2 courier shape to/from the generic JobOffer shape.
  //
  // Per coord bulletin #207, this lives in the gateway so the matching
  // surface inherits auth, observability, and catalog discovery. The store
  // uses the same SQLite file (via @pcc/store -> drizzle .$client raw
  // handle) for write-through persistence across restart. Tables are
  // created by db/src/migrate.ts.
  try {
    // Pull the raw better-sqlite3 handle from drizzle (.$client). We use a
    // structural cast (no better-sqlite3 type import) so the gateway's
    // dependency surface stays unchanged.
    const rawSqlite = (getStore().db as unknown as {
      $client?: import("./services/job-offers-store.js").SqliteDatabaseLike;
    }).$client;
    initJobOffersStore(rawSqlite ? { sqlite: rawSqlite } : {});
    startJobOffersSweeper({
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
    });
  } catch (err) {
    // Best-effort wiring — if the store handle is shaped differently in some
    // environments (e.g. tests that build the app without initStore), fall
    // back to a pure in-memory job-offers store so routes still respond.
    app.log.warn(
      `[job-offers] could not attach SQLite (${err instanceof Error ? err.message : String(err)}); falling back to in-memory`,
    );
    initJobOffersStore({});
    startJobOffersSweeper({
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
    });
  }

  // Carrier shipments (print-and-mail physical-provenance oracle input) —
  // same write-through SQLite handle as job-offers; tables created by
  // db/src/migrate.ts (carrier_shipments, carrier_webhook_events). A pre-
  // execution commitment must survive a restart or the carrier's genuine
  // scan webhook has nothing to match against, and a lost reservation
  // re-charges the operator (sol #297 findings 8, NEW-2/6/7).
  //
  // NEVER a boot failure (#316 platform decision): a carrier-store problem is a
  // CAPABILITY problem, not a process problem. On any failure here the store falls
  // back to memory, isDurable stays false, and carrier.ts's request-time config gate
  // 503s every money/evidence route ("durable carrier store" in the missing list)
  // while the rest of the gateway serves. Strict hydration (refusing corrupt rows)
  // follows the same fail-closed classification as the request gate — unset or
  // mistyped NODE_ENV counts as production (sol #316 review, finding 2).
  {
    const strict = isCarrierProductionEnv();
    try {
      const rawSqlite = (getStore().db as unknown as {
        $client?: import("./services/carrier-shipment-store.js").SqliteDatabaseLike;
      }).$client;
      initCarrierShipmentStore(rawSqlite ? { sqlite: rawSqlite, strictHydration: strict } : {});
      if (!rawSqlite) {
        app.log[strict ? "error" : "warn"](
          "[carrier] no SQLite handle; shipment commitments are in-memory only — in production classification the carrier capability will 503 as unconfigured (durable store missing)",
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      app.log[strict ? "error" : "warn"](
        `[carrier] could not attach SQLite (${msg}); falling back to in-memory. In production classification the carrier capability will 503 as unconfigured rather than serve from a store that failed strict hydration.`,
      );
      initCarrierShipmentStore({});
    }
  }

  // BigTool-style retrieval substrate — pre-warm the tool index at boot so
  // the first /api/tools/search call doesn't pay the load+parse cost. Safe
  // to call if agent-package.json is missing (index just stays empty).
  prewarmToolIndex({
    info: (msg) => app.log.info(msg),
    warn: (msg) => app.log.warn(msg),
  });

  // Scope-based RBAC — onRequest after apiGate, before body parsing and route-level hooks.
  // A limited API key can be refused here before DHT announce's route-level 501.
  await app.register(scopeChecker);

  // DLP redaction — role-aware field-level response filtering (onSend hook)
  await app.register(dlpRedactor);

  // Analytics service — subscribes to event bus, persists events + updates views
  getAnalyticsService();

  await app.register(x402Gate);

  // Service status + analytics — AFTER apiGate (they expose DB data, audit logs, security events)
  await app.register(statusRoutes);
  await app.register(analyticsRoutes);

  // Audit log routes
  await app.register(auditRoutes);

  // Admin observability views — piece 5 troubleshooting-view bridge. AFTER
  // apiGate (caller is authenticated) + admin-allowlisted. 404 unless
  // PCC_FUNNEL_ENABLED=true.
  await app.register(adminObservabilityRoutes);
  await app.register(adminPostureRoutes);
  await app.register(adminKeyAuditRoutes);
  await app.register(adminFeatureRoutes);

  // REST routes
  await app.register(capabilityRoutes);
  // Capability graph search — Dijkstra over the capability graph (under
  // /api/capabilities/*). Registered right after capabilityRoutes so the
  // static graph-search/graph-stats paths sit alongside the capability
  // discovery routes.
  await app.register(graphSearchRoutes);
  await app.register(buildRoutes);
  await app.register(jobRoutes);
  await app.register(jobFundingRoutes);
  await app.register(kernelRoutes);
  await app.register(escrowRoutes);
  // Settlement READ routes (#573) — receipt/lifecycle/provenance to gen-UI
  // contract v1.4. Answers 503 INDEX_NOT_READY until a SettlementUnitReader is
  // registered.
  await app.register(settlementReadRoutes);
  await app.register(pccProtocolRoutes);
  await app.register(agentRoutes);
  await app.register(onboardRoutes);
  // Conversational no-code onboarding chat (coord dc4d1ec8). Layperson-facing
  // chat backed by the v3 agent-pack system_prompt. Registered after
  // onboardRoutes so the chat tool execution can self-inject against the
  // /api/onboard/* surface.
  await app.register(onboardChatRoutes);
  await app.register(passkeyRoutes);
  // /snippet.md, /onboard/snippet, /onboard/snippet.json — copy-paste prompt for
  // any tool-using LLM (Claude.ai, ChatGPT, Gemini, Cursor). Owner ask #178.
  await app.register(snippetRoutes);
  // /start, /quickstart/* — three-card landing for Claude Max users.
  // Claude Max front-door reframe (2026-06-19).
  await app.register(startRoutes);
  await app.register(marketplaceRoutes);
  await app.register(toolCatalogRoutes);
  // Capability Kit registry (kits K1 slice 1): write-once, verified, durable-volume backed.
  await app.register(kitRoutes);
  await app.register(operatorBindingRoutes);
  await app.register(composeRoutes);
  // R9: externally authored plans. Validate is a live read; accept is money-path (the scope checker
  // default-denies it) and answers 503 until the R13 store, #349, the evidence map, the fee policy and
  // escrow's encoder are wired.
  await app.register(agentPlanRoutes);
  // D2 compiler-ABI: GET /api/compose/registry-snapshot(/:registryDigest). Static
  // path so find-my-way prefers it over composeRoutes' parametric /api/compose/:id.
  await app.register(registrySnapshotRoutes);
  await app.register(spaceRoutes);
  await app.register(operatorRoutes);
  await app.register(kernelPayoutRoutes);
  await app.register(walletsRoutes);
  await app.register(walletFaucetRoutes);
  await app.register(operatorWorkRoutes);
  await app.register(productHomeRoutes);
  await app.register(operatorsPublicRoutes);
  await app.register(operatorChannelsRoutes);
  await app.register(operatorStatusRoutes);
  // N83 (rehearsal R0 G11): the owner sets a capability's availability.
  await app.register(capabilityAvailabilityRoutes);
  await app.register(captureRoutes);
  await app.register(skillsRoutes);
  // On-Ramp UI artifact registry — POST/GET/PUT/DELETE /api/artifacts + the
  // render shell GET /a/:slug. Mutations require Bearer (self-checked +
  // apiGate); GET /a/:slug is non-/api so it is ungated (public per the
  // artifact's visibility), like the context pack.
  await app.register(artifactsRoutes);
  await app.register(capture3dRoutes);
  await app.register(captureSimRoutes);
  await app.register(pizzaDemoRoutes);
  await app.register(operatorRelayRoutes);
  await app.register(settlementReceiptRoutes);
  await app.register(diagnosticLogRoutes);
  await app.register(supportMessageRoutes);
  await app.register(negotiationRoutes);
  await app.register(buyerFundingRoutes);
  // A2A v1.0 JSON-RPC adapter — POST /a2a/tasks/send
  await app.register(a2aTasksRoutes);
  await app.register(kernelAgentPackageRoutes);
  await app.register(sdkRoutes);

  await app.register(sensorRoutes);
  await app.register(batchRoutes);
  await app.register(evidenceEncryptedRoutes);
  await app.register(storageRoutes);
  // await app.register(evidenceSearchRoutes); // TODO: Agent B — file not created yet
  await app.register(zkProofRoutes);
  await app.register(logisticsRoutes);
  await app.register(orchestratorRoutes);
  await app.register(protocolRoutes);
  await app.register(rewardRoutes);
  await app.register(registryRoutes);
  await app.register(agentChatRoutes);
  await app.register(settlementRoutes);
  await app.register(fiatRampRoutes);
  await app.register(carrierRoutes);
  await app.register(lobRoutes);
  await app.register(bountyRoutes);
  await app.register(poolRoutes);
  await app.register(telemetryRoutes);
  await app.register(traceRoutes);
  await app.register(jobSubmitRoutes);
  await app.register(pgtrRelayRoutes);
  // TMP tasks are owner-bound (E11e). This gateway cannot resolve a milestone's poster yet, so only an
  // admin key creates them (#6182, the N55 precedent; the deploy consequence is operator item 134). Each
  // task is durable and write-once on this gateway's volume, beside pcc.db (E11f, #6309).
  await app.register(tmpTaskRoutes, { isAdmin: hasAdminScope, store: new FsTmpTaskStore() });
  await app.register(setupRoutes);
  await app.register(unbrowseRoutes);
  await app.register(csdRoutes);
  await app.register(discoverRoutes);
  await app.register(ipRoutes);
  await app.register(contributorRoutes);
  await app.register(economicsRoutes);
  await app.register(docRoutes);
  await app.register(photoVerificationRoutes);
  await app.register(humanVerificationRoutes);
  await app.register(anomalyRoutes);
  await app.register(requestRoutes);
  await app.register(adminDemandRoutes);
  // Generic /api/job-offers/* surface — every PCC adapter shares this.
  await app.register(jobOffersRoutes);
  // Legacy /api/courier-jobs/* shim — kept for backward compat through the
  // pcc-courier migration window (target: 30 days from 2026-06-19).
  await app.register(courierJobsRoutes);
  // document.print-and-mail HANDOFF leg — the gig worker (a courier.dispatch
  // driver) claims via the courier-jobs claim route above, then submits
  // print-and-seal handoff evidence here. Dovetails with the carrier leg
  // (feat/carrier-integration) on jobId + commitment hash; see
  // services/print-and-mail-handoff-store.ts for the post-merge bridge wiring.
  await app.register(printAndMailRoutes);
  await app.register(assetOutboundRoutes);
  await app.register(toolSearchRoutes);
  await app.register(intentIngestRoutes);
  await app.register(swfRoutes);
  await app.register(subnetRoutes);
  await app.register(gaslessRoutes);
  await app.register(nearRoutes);

  // Lit Protocol key provisioning
  await app.register(litProvisionRoutes);

  // The legacy OT-2 relay (/api/ot2/{tool-call,tool-result,scope,chat,camera})
  // is retired (N4b-gw item 1): every /api/ot2/* request answers 410 Gone with
  // the /api/relay/:kernelId/... route that replaces it.
  await app.register(ot2LegacyGoneRoutes);

  // Generic device relay -- works for any device type, namespaced by kernelId.
  // Default-deny, per kernel (N4b-gw item 4; see RELAY_ROUTE_ACCESS).
  await app.register(deviceRelayRoutes);

  // Wizard sessions + compliance
  await app.register(wizardRoutes);
  await app.register(complianceRoutes);

  // ERP patterns foundation — templates, NL query, compliance templates
  await app.register(templateRoutes);
  await app.register(nlQueryRoutes);
  await app.register(complianceTemplateRoutes);

  // Touchstone statistical enforcement + ephemeral session keys
  await app.register(touchstoneRoutes);
  await app.register(identitySessionRoutes);

  // Universal Tool Aggregator (Phase 1) — ingest + search + invoke + receipts
  await app.register(aggregatorRoutes);

  // Third-party digital kernel marketplace
  await app.register(kernelMarketplaceRoutes);

  // Reputation propagation through compositions — per-step attribution +
  // dispute layer that gates payment in agentic-composition workflows.
  await app.register(reputationRoutes);

  // ── Tier-0 orchestrator routes ────────────────────────────────────────────
  // Repair-tier0-routes wired the eight backend routes the orchestrator chat
  // console at apps/dashboard/src/routes/orchestrator/[slug]/chat/index.tsx
  // calls. The two global routes (templates list + match) plus two mounts of
  // the generic templateSessionRoutes plugin (one per template).
  //
  // Mount order is intentional: mount the public template-directory routes
  // first so they're discoverable even if a template-session mount errors.
  await app.register(orchestratorTemplatesRoutes);
  // physical-operator session driver (real OnboarderAgent backing).
  await app.register(templateSessionRoutes, {
    routePrefix: "/api/onboard",
    template: "physical-operator",
    agentFactory: physicalOperatorAgent,
  });
  // data-product session driver (stub — full flow lands in Wave 2.5).
  await app.register(templateSessionRoutes, {
    routePrefix: "/api/orchestrator/data-product",
    template: "data-product",
    agentFactory: dataProductStubAgent,
  });

  // Paid job flow — end-to-end: discovery -> negotiation -> escrow -> execution -> settlement
  await app.register(paidJobFlowRoutes);

  // Sports-commentator LLM narration over event streams
  await app.register(commentaryRoutes);

  // The administrator's SSE fan-out for the substrate visualizer
  // (apps/dashboard/public/visualizer.html); see routes/visualizer-events.ts.
  await app.register(visualizerEvents);

  // A2A relay — WebSocket + REST relay for networked agent-to-agent messaging
  // Its bounds come from PCC_RELAY_MAX_CONVERSATIONS, PCC_RELAY_MAX_QUEUED_AGENTS and PCC_RELAY_MAX_HELD_MB.
  await app.register(a2aRelayRoutes, { resolvePrincipal: relayPrincipal, nameOwner: relayNameOwner, bounds: relayBoundsFromSettings() });

  // DHT — distributed capability discovery (WebSocket gossip + REST fallback)
  await app.register(dhtWebSocketRoutes);

  // SSE endpoints
  await app.register(notificationSSE);
  await app.register(topicSSE);

  // Mock SSE producers: ON by default in dev, OFF by default in production.
  // Override with ENABLE_MOCK_STREAMING=true|false in either environment.
  const enableMockStreaming =
    process.env.NODE_ENV !== "production"
      ? process.env.ENABLE_MOCK_STREAMING !== "false"
      : process.env.ENABLE_MOCK_STREAMING === "true";
  let producerManager: ProducerManager | null = null;
  if (enableMockStreaming) {
    producerManager = new ProducerManager();
  }

  // Producer status endpoint
  app.get("/api/producers/status", async () => ({
    enabled: enableMockStreaming,
    producers: producerManager?.getStatus() ?? [],
  }));

  // Agent bridge status endpoint
  app.get("/api/agents/status", async () => getAgentStatus());
  app.get("/api/agents/cards", async () => ({ cards: getAgentCards() }));
  // Admins only: 403 before any read. Under TENANT_ENFORCE every caller receives 403.
  app.get("/api/agents/live/conversations", async (req, reply) => {
    if (isTenantEnforceOn() || !isAdminCaller(req)) return reply.code(403).send({ error: "forbidden" });
    return {
      conversations: getConversations(),
      source: isAgentBridgeReady() ? "live" : "mock",
    };
  });
  app.get("/api/agents/live/messages", async (req, reply) => {
    if (isTenantEnforceOn() || !isAdminCaller(req)) return reply.code(403).send({ error: "forbidden" });
    const limit = parseInt((req.query as Record<string, string>).limit ?? "50", 10);
    return {
      messages: getRecentMessages(limit),
      source: isAgentBridgeReady() ? "live" : "mock",
    };
  });

  // Clean up producers on shutdown
  app.addHook("onClose", async () => {
    producerManager?.stopAll();
  });

  // Serve dashboard static files in production
  if (process.env.SERVE_DASHBOARD === "true") {
    const { resolve, relative, sep } = await import("node:path");
    const dashboardPath = resolve(process.env.DASHBOARD_PATH ?? "./apps/dashboard/dist");

    // The static routes are registered in their own scope, whose onRoute hook marks each of
    // them as a file of the pages: the rate limiter counts those in their own allowance.
    await app.register(async (pages) => {
      pages.addHook("onRoute", (route) => {
        route.config = { ...(route.config ?? {}), [PAGE_FILE_MARK]: true satisfies PageFileMark };
      });
      await pages.register(fastifyStatic, {
        root: dashboardPath,
        prefix: "/",
        decorateReply: true,
        wildcard: false,
        // index:false so the bare "/" is NOT auto-served the SPA index here — the
        // explicit GET "/" route below owns the root (serves the AEO landing page).
        // Directory index behaviour is preserved by the setNotFoundHandler fallback.
        index: false,
        // Called only for a file that is being sent, before the plugin's own default
        // (public, max-age=0), which then stays for every other file.
        setHeaders: (res, filePath) => {
          const inDist = relative(dashboardPath, filePath).split(sep).join("/");
          // The build names every file under assets/ by its content hash: it never changes.
          if (inDist.startsWith("assets/")) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          else if (inDist.startsWith("fonts/")) res.setHeader("Cache-Control", "public, max-age=604800");
        },
      });
    });

    // SPA fallback — serve index.html for all non-API/SSE routes
    // Only if the requested path isn't a real file in dist/
    const { readFileSync, existsSync, createReadStream, statSync } = await import("node:fs");
    const { join, extname } = await import("node:path");
    const indexHtml = readFileSync(join(dashboardPath, "index.html"), "utf-8");

    // AEO marketing landing at the root path "/". The React dashboard app stays
    // reachable at all its own routes (/dashboard, /jobs, /kernels, …) via the SPA
    // fallback below — only the bare "/" serves the static, crawlable landing page
    // (rich server-rendered content + OpenGraph + JSON-LD for AI answer engines).
    // Falls back to the SPA index if landing.html is absent from the build, so a
    // missing file degrades gracefully instead of breaking the root route.
    let landingHtml: string | null = null;
    try {
      landingHtml = readFileSync(join(dashboardPath, "landing.html"), "utf-8");
    } catch {
      landingHtml = null;
    }
    app.get<{ Querystring: { mode?: string } }>("/", {
      config: { cspStaticHtmlPath: landingHtml !== null ? "/landing.html" : "/index.html" },
    }, async (req, reply) => {
      if (req.query.mode === "agent") {
        // This server's own public address, the way the agent card names it (services/public-origin.ts).
        let base: string;
        try {
          base = publicOrigin().baseUrl;
        } catch {
          return reply.status(503).send({ error: "public_origin_unconfigured" });
        }
        reply.header("Cache-Control", "public, max-age=300");
        return reply.type("application/json").send({
          schema: "pcc-agent-view/1.0",
          name: "Physical Capability Cloud",
          description:
            "Turn abilities and inventions into trusted, economically callable capacity that other agents can immediately build on. Public beta: payments settle on a test network.",
          apiBase: base,
          auth: {
            method: "api-key",
            provision: {
              method: "POST",
              url: `${base}/api/auth/provision`,
              requiredIdentifier: "email or walletAddress",
              optionalFields: ["name", "capability"],
            },
            use: "Authorization: Bearer pcc_live_...",
            guide: `${base}/auth.md`,
          },
          keyCapabilities: [
            "Discover physical manufacturing, laboratory, and logistics capabilities",
            "Build and price capability contracts",
            "Submit and monitor physical jobs",
            "Verify cryptographic evidence against assurance tiers",
            "Settle outcome-based jobs through milestone escrow",
            "Onboard operators and publish machine capabilities",
          ],
          discovery: {
            naturalLanguage: `${base}/ask`,
            capabilities: `${base}/api/capabilities`,
            openapi: `${base}/openapi.json`,
            documentation: `${base}/docs`,
            agentPackage: {
              url: `${base}/agent-package.json`,
            },
            a2aAgentCard:
              `${base}/.well-known/agent-card.json`,
            agentSkills:
              `${base}/.well-known/agent-skills/index.json`,
            mcp: {
              transport: "stdio",
              discovery: `${base}/.well-known/mcp`,
              serverCard:
                `${base}/.well-known/mcp/server-card.json`,
            },
          },
          pricing: `${base}/pricing.md`,
        });
      }
      return reply.type("text/html").send(landingHtml ?? indexHtml);
    });

    // Minimal extension → MIME type map for static file serving
    const MIME_TYPES: Record<string, string> = {
      ".html": "text/html", ".js": "application/javascript", ".mjs": "application/javascript",
      ".css": "text/css", ".json": "application/json", ".png": "image/png",
      ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
      ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff": "font/woff",
      ".woff2": "font/woff2", ".ttf": "font/ttf", ".map": "application/json",
      ".txt": "text/plain", ".md": "text/markdown", ".xml": "application/xml",
      ".webp": "image/webp", ".avif": "image/avif",
    };

    const { resolve: resolvePath } = await import("node:path");
    const resolvedDashboardRoot = resolvePath(dashboardPath);

    // The fallback answers a page or a file for every unmatched path except the API, the
    // streams, /mcp and /.well-known/: those stay in the rate limiter's allowance of the API.
    const NOT_PAGES = ["/api", "/sse", "/mcp", "/.well-known"];
    const fallbackPageFile: PageFileMark = (path) =>
      !NOT_PAGES.some((prefix) => path === prefix || path.startsWith(prefix + "/"));
    // Fastify reads `config` for the not-found handler as for a route; its types list only the hooks.
    const fallbackOptions = { config: { [PAGE_FILE_MARK]: fallbackPageFile } } as Record<string, unknown>;

    app.setNotFoundHandler(fallbackOptions, async (req, reply) => {
      if (req.url.startsWith("/api/") || req.url.startsWith("/sse/")) {
        return reply.status(404).send({ error: "not_found" });
      }
      // Check if a real static file exists (strip query string)
      const cleanPath = req.url.split("?")[0];
      const filePath = resolvePath(join(dashboardPath, cleanPath));

      // Path traversal guard — resolved path must stay within dashboard root
      if (!filePath.startsWith(resolvedDashboardRoot)) {
        return reply.status(400).send({ error: "invalid_path" });
      }

      if (existsSync(filePath) && !filePath.endsWith("/") && statSync(filePath).isFile()) {
        const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
        return reply.type(mime).send(createReadStream(filePath));
      }
      // Check for index.html in subdirectories (e.g. /docs/ → /docs/index.html)
      const indexPath = resolvePath(join(dashboardPath, cleanPath, "index.html"));
      if (indexPath.startsWith(resolvedDashboardRoot) && existsSync(indexPath)) {
        return reply.type("text/html").send(readFileSync(indexPath, "utf-8"));
      }
      // Unimplemented /.well-known/* must 404, NOT fall through to the SPA.
      //
      // A 200 carrying HTML is WORSE than a 404 here: a 404 says "not
      // implemented", while a 200 tells a discovery client the document EXISTS
      // and then hands it markup. Conformance checkers score the 200 as present.
      // Measured on prod 2026-08-26: /.well-known/ai-agent.json and
      // /.well-known/mcp.json both returned 200 text/html from this line.
      //
      // This is the SAME failure mode already carved out for bare /health above
      // (see the SPA-fallback note earlier in this file) — it was simply never
      // extended to /.well-known. Placed AFTER the static-file and directory-
      // index checks on purpose, so every path that genuinely resolves today
      // (/.well-known/agent-card.json, /.well-known/mcp/server-card.json,
      // /.well-known/agent-skills/index.json) returns before reaching here, as
      // do all registered routes, which never hit setNotFoundHandler at all.
      const wellKnown404 = unimplementedWellKnownBody(cleanPath);
      if (wellKnown404) {
        return reply.status(404).type("application/json").send(wellKnown404);
      }
      // A script or style file this version does not have answers 404, never the page: a cache in
      // front would otherwise keep the page under the file's name.
      if (cleanPath.startsWith("/assets/")) {
        return reply.status(404).header("Cache-Control", "no-store").type("application/json").send({ error: "not_found" });
      }
      return reply.type("text/html").send(indexHtml);
    });

    console.log(`[gateway] Serving dashboard from ${dashboardPath}`);
  }

  return {
    app,
    routes,
    start: async () => {
      // Sign-in, passkeys and generated links name this origin; production refuses to start without it.
      publicOrigin();

      // Initialize agent bridge in background (non-blocking)
      initAgentBridge().catch((err) =>
        console.warn("[gateway] Agent bridge init failed:", err),
      );

      // Initialize ERC-4337 batch settlement in background (non-blocking)
      import("./contracts/batch-settlement.js")
        .then(({ initBatchSettlement }) => initBatchSettlement())
        .catch((err) =>
          console.warn("[gateway] Batch settlement init failed:", err),
        );

      // Start ERC-8004 identity write retry sweeper (no-op if write disabled)
      import("./services/erc8004-identity-sweeper.js")
        .then(({ startIdentitySweeper }) => startIdentitySweeper())
        .catch(() =>
          console.warn("[gateway] ERC-8004 sweeper init failed:", { code: "unknown" }),
        );

      // Start mock streaming producers
      producerManager?.startAll();

      // Start kernel + capability TTL sweeper (feat/ed25519-keys-and-kernel-ttl).
      // Runs on KERNEL_SWEEP_INTERVAL_SEC (default 300s = 5min) and marks
      // expired rows so the catalog stops returning ghost capabilities.
      // The interval timer is unref'd so it doesn't keep the process alive
      // by itself.
      try {
        const { startKernelTtlSweeper } = await import(
          "./services/kernel-ttl-sweeper.js"
        );
        const handle = startKernelTtlSweeper(() => getRepos());
        console.log(
          `[gateway] kernel-ttl-sweeper started (interval=${handle.intervalSec}s)`,
        );
      } catch (err) {
        console.warn("[gateway] kernel-ttl-sweeper start failed:", err);
      }

      // Start the settlement keeper (settlement pivot Step 2). OPT-IN via
      // SETTLEMENT_KEEPER_ENABLED=true; no-op otherwise (and in test / when write
      // is disabled). It periodically drives Attested-past-window milestones
      // through the settlement crank so the permissionless challenge-window
      // release finishes itself instead of hanging on an absent completer.
      // Interval timer is unref'd so it never keeps the process alive alone.
      try {
        const { startSettlementKeeper } = await import(
          "./services/settlement-keeper.js"
        );
        const handle = startSettlementKeeper(() => getRepos(), {
          info: (m) => app.log.info(`[settlement-keeper] ${m}`),
          warn: (m) => app.log.warn(`[settlement-keeper] ${m}`),
        });
        if (process.env.SETTLEMENT_KEEPER_ENABLED === "true") {
          console.log(
            `[gateway] settlement-keeper started (interval=${handle.intervalSec}s)`,
          );
        }
      } catch (err) {
        console.warn("[gateway] settlement-keeper start failed:", err);
      }

      try {
        const { startBuyerFundingSweep } = await import(
          "./services/buyer-funding-sweep.js"
        );
        const handle = startBuyerFundingSweep({
          info: (m) => app.log.info(`[buyer-funding-sweep] ${m}`),
          warn: (m) => app.log.warn(`[buyer-funding-sweep] ${m}`),
        });
        if (handle.started) {
          console.log(
            `[gateway] buyer-funding-sweep started (interval=${handle.intervalSec}s)`,
          );
        }
      } catch {
        console.warn("[gateway] buyer-funding-sweep start failed");
      }

      const address = await app.listen({ port, host });
      console.log(`PCC Gateway listening on ${address}`);
      return address;
    },
  };
}

// Auto-start when run directly
import { fileURLToPath } from "node:url";
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const port = parseInt(process.env.PORT ?? "3200", 10);
  console.log(`[gateway] Starting PCC Gateway on port ${port} (pid=${process.pid})...`);
  createGateway(port)
    .then(({ start }) => start())
    .catch((err) => {
      console.error("[gateway] FATAL: Failed to start gateway:", err);
      process.exit(1);
    });
}

// Catch unhandled rejections and uncaught exceptions so the process
// never exits silently. Railway needs log output to diagnose failures.
process.on("unhandledRejection", (reason) => {
  console.error("[gateway] Unhandled rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[gateway] Uncaught exception:", err);
  process.exit(1);
});
