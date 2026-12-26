import posthog from "posthog-js";
import * as Sentry from "@sentry/react";
import { matchPath } from "react-router-dom";

// ---------------------------------------------------------------------------
// Config — all values read from VITE_ env vars at build/runtime.
// If an env var is missing/empty, that service is silently disabled.
// ---------------------------------------------------------------------------

const POSTHOG_KEY = import.meta.env.VITE_POSTHOG_KEY || "";
const POSTHOG_HOST =
  import.meta.env.VITE_POSTHOG_HOST || "https://us.i.posthog.com";
const GA_MEASUREMENT_ID = import.meta.env.VITE_GA_MEASUREMENT_ID || "";
const SENTRY_DSN = import.meta.env.VITE_SENTRY_DSN || "";
const IS_PROD = import.meta.env.PROD;

/** Request and link IDs remain in wallet API paths, and public polling can expose accountId; omit the /api/wallets family from network telemetry. */
function isWalletLinkUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const path = new URL(value, "https://pcc.invalid").pathname;
    return path === "/api/wallets" || path.startsWith("/api/wallets/") ||
      path === "/api/buyer-funding" || path.startsWith("/api/buyer-funding/") ||
      /^\/api\/jobs\/[^/]+\/funding\/?$/.test(path);
  } catch {
    return false;
  }
}

/**
 * Origins that may receive beacons the egress guard can't read synchronously:
 * the PostHog host, when PostHog is on. Its SDK wraps every beacon body in a
 * Blob (lib/gateway-base.ts, installKeyEgressGuard).
 */
export function telemetryBeaconOrigins(): string[] {
  if (!POSTHOG_KEY) return [];
  try {
    return [new URL(POSTHOG_HOST).origin];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// initTelemetry — call once before ReactDOM.createRoot()
// ---------------------------------------------------------------------------

export function initTelemetry(): void {
  // --- PostHog ---
  if (POSTHOG_KEY) {
    posthog.init(POSTHOG_KEY, {
      api_host: POSTHOG_HOST,
      capture_pageview: false, // We handle SPA page views via usePageTracking
      capture_pageleave: false, // an automatic leave event carries the full address, ids included
      before_send: (event) => scrubEventAddresses(event),
      save_campaign_params: false, // campaign values come from the query
      // Only named events with counted values: no automatic capture of clicks or
      // page content, and no recording of sessions or console messages.
      autocapture: false,
      disable_session_recording: true,
      enable_recording_console_log: false,
      enable_heatmaps: false,
      capture_dead_clicks: false,
      capture_performance: false,
      session_recording: {
        recordCrossOriginIframes: true,
        // Never record request or response headers and bodies, whatever the
        // PostHog project's settings say (N50): requests carry the API key,
        // and responses carry newly issued keys and recovery phrases. The
        // client can only switch these off; the project settings switch them on.
        recordHeaders: false,
        recordBody: false,
        maskCapturedNetworkRequestFn: (request) => isWalletLinkUrl(request.name) ? null : request,
      },
      loaded: (ph) => {
        ph.register({
          app: "pcc-dashboard",
          environment: IS_PROD ? "production" : "development",
        });
      },
    });
  }

  // --- Sentry ---
  if (SENTRY_DSN) {
    Sentry.init({
      dsn: SENTRY_DSN,
      environment: IS_PROD ? "production" : "development",
      integrations: [
        Sentry.browserTracingIntegration({
          shouldCreateSpanForRequest: (url) => !isWalletLinkUrl(url),
        }),
      ],
      beforeBreadcrumb: (breadcrumb) => isWalletLinkUrl(breadcrumb.data?.url) ? null : breadcrumb,
      tracesSampleRate: 1.0, // 100% — event night, capture everything
      // No session recording: an error report never carries what was on screen.
    });
  }

  // --- GA4 — dynamically inject gtag.js so we only load it when the ID is set ---
  if (GA_MEASUREMENT_ID) {
    const script = document.createElement("script");
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`;
    document.head.appendChild(script);

    window.dataLayer = window.dataLayer || [];
    // eslint-disable-next-line prefer-rest-params
    window.gtag = function gtag() {
      // eslint-disable-next-line prefer-rest-params
      window.dataLayer.push(arguments);
    };
    window.gtag("js", new Date());
    // send_page_view: false — the SPA handles page views via usePageTracking
    // The address GA4 would add by itself is the page's declared pattern, never the address bar.
    window.gtag("config", GA_MEASUREMENT_ID, { send_page_view: false, page_location: patternAddress(window.location.href) ?? window.location.origin, page_referrer: "" });
  }
}

// ---------------------------------------------------------------------------
// trackPageView — call on every route change
// ---------------------------------------------------------------------------

/**
 * The patterns the app declares for its pages (App.tsx: the shell's own pages first, then its
 * routes, literal before parameter). A page view goes out only as one of these: never an id, never
 * a query, never what somebody typed.
 */
const PAGE_PATTERNS = [
  "/", "/login", "/link", "/wallets", "/jobs/flow", "/start", "/earn", "/whitepaper", "/protocols/specs", "/go",
  "/onboard/chat", "/operator/mobile", "/app", "/app/*", "/spatial", "/legacy/*", "/fund/:jobId",
  "/dashboard", "/discover", "/build", "/build/new-device", "/build/:type", "/workflow", "/jobs", "/jobs/:jobId",
  "/kernels", "/kernels/leaderboard", "/kernels/:kernelId", "/escrow", "/settlement", "/wallet", "/agents", "/settings",
  "/onboard", "/onboard/kit", "/onboard/wizard", "/onboard/wizard/:step", "/marketplace", "/marketplace/roi",
  "/marketplace/:classId", "/spaces", "/spaces/:spaceId", "/operator", "/operator/revenue", "/operator/:machineId",
  "/sensors", "/sensors/:kernelId", "/batches", "/batches/:batchId", "/evidence", "/evidence/:bundleId", "/logs",
  "/logistics", "/logistics/shipments/:shipmentId", "/logistics/bookings", "/logistics/bookings/:bookingId",
  "/logistics/installations", "/logistics/installations/:installationId", "/orchestrator", "/orchestrator/:kernelId",
  "/protocols", "/protocols/new", "/protocols/:templateId", "/protocols/:templateId/edit", "/protocol-runs",
  "/protocol-runs/:runId", "/subnet", "/depin", "/swf/*", "/telemetry", "/traces", "/setup", "/setup/agent",
  "/negotiate", "/negotiate/session", "/batch-board", "/agent-package", "/economics", "/ip", "/sponsors", "/system",
  "/analytics", "/contributors/schedules/publish", "/contributors/schedules/:hash",
];

/** The declared pattern of an address's page, without query or fragment; null when no page declares it. */
export function pagePattern(address: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(address, "https://pcc.invalid").pathname;
  } catch {
    return null;
  }
  return PAGE_PATTERNS.find((pattern) => matchPath({ path: pattern, end: true }, pathname)) ?? null;
}

/** An address as it may leave: the origin and the page's declared pattern, or nothing. */
function patternAddress(address: unknown): string | null {
  if (typeof address !== "string" || address === "") return null;
  const pattern = pagePattern(address);
  return pattern === null ? null : window.location.origin + pattern;
}

/**
 * Address properties PostHog adds by itself: `$current_url`, `$pathname`, `$referrer`, and their
 * `$initial_`, `$session_entry_` and `$prev_pageview_` forms. Each is a `$` key ending in url,
 * pathname or referrer; `$initial_person_info` holds the first address and referrer as a whole.
 */
const isPosthogAddressKey = (key: string): boolean => key.startsWith("$") && /(url|pathname|referrer)$/.test(key);
/** The rest of PostHog's `$initial_` and `$session_entry_` properties are values from the query (campaign tags); only the host and referring domain stay. */
const isPosthogQueryKey = (key: string): boolean => /^\$(initial|session_entry)_/.test(key) && !/(host|referring_domain)$/.test(key);

/**
 * PostHog's last step before sending: each address it added is replaced by its page's declared
 * pattern (a path property by the bare pattern), and removed when no page declares it.
 */
export function scrubEventAddresses<E extends { properties?: Record<string, unknown>; $set?: Record<string, unknown>; $set_once?: Record<string, unknown> } | null>(event: E): E {
  if (!event) return event;
  for (const bag of [event.properties, event.$set, event.$set_once]) {
    if (!bag) continue;
    delete bag.$initial_person_info;
    for (const key of Object.keys(bag)) {
      if (isPosthogQueryKey(key) && !isPosthogAddressKey(key)) delete bag[key];
      if (!isPosthogAddressKey(key)) continue;
      const address = patternAddress(bag[key]);
      if (address === null) delete bag[key];
      else bag[key] = key.endsWith("pathname") ? address.slice(window.location.origin.length) : address;
    }
  }
  return event;
}

export function trackPageView(path: string): void {
  const pattern = pagePattern(path);
  if (pattern === null) return; // an address no page declares isn't sent
  // PostHog
  if (POSTHOG_KEY) {
    posthog.capture("$pageview", {
      $current_url: window.location.origin + pattern,
    });
  }

  // GA4: it adds the page's address and the referrer to each event by itself; both are set to the pattern.
  if (GA_MEASUREMENT_ID && typeof window.gtag === "function") {
    window.gtag("set", { page_location: window.location.origin + pattern, page_referrer: "" });
    window.gtag("event", "page_view", {
      page_path: pattern,
      page_title: document.title,
    });
  }
}

// ---------------------------------------------------------------------------
// trackEvent — custom event across PostHog and GA4
// ---------------------------------------------------------------------------

export function trackEvent(
  name: string,
  properties?: Record<string, unknown>,
): void {
  if (POSTHOG_KEY) {
    posthog.capture(name, properties);
  }
  if (GA_MEASUREMENT_ID && typeof window.gtag === "function") {
    window.gtag("event", name, properties as Record<string, unknown>);
  }
}

// ---------------------------------------------------------------------------
// identifyUser — tie a user identity to the analytics services (never to error reports)
// ---------------------------------------------------------------------------

export function identifyUser(
  userId: string,
  traits?: Record<string, unknown>,
): void {
  if (POSTHOG_KEY) {
    posthog.identify(userId, traits);
  }
  if (GA_MEASUREMENT_ID && typeof window.gtag === "function") {
    window.gtag("set", { user_id: userId });
  }
  // Error reports stay without the signed-in identity: no Sentry.setUser.
}

// ---------------------------------------------------------------------------
// Re-export service clients for direct use
// ---------------------------------------------------------------------------

export { posthog, Sentry };
