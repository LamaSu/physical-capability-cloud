/**
 * Offline checks for the bodies passed to create_kernel / create_capability.
 * These diagnose local problems and later quote, funding and evidence refusals;
 * they neither send requests nor establish authority or server-side validity.
 */
import {
  COMMITTED_PROGRAM_REGISTRY,
  EVIDENCE_DEVICE_TYPES,
  isValidKernelId,
  loadBuiltinCsds,
  registeredQuotePrice,
} from "@pcc/spec";

interface ListingCheck {
  name: string;
  passed: false;
  severity: "error" | "warning";
  message: string;
}

interface ListingResult {
  /** No local errors; warnings and server-side checks may still prevent use. */
  valid: boolean;
  checks: ListingCheck[];
  errors: ListingCheck[];
  warnings: ListingCheck[];
  summary: string;
}

// Local input envelope, not an onboarding config or a new gateway wire type.
interface ListingInput {
  kernel: unknown;
  capabilities: readonly unknown[];
  gatewayUrl: string;
}

const DEVICE_TYPES: ReadonlySet<string> = new Set(EVIDENCE_DEVICE_TYPES);
const KNOWN_TYPES: ReadonlySet<string> = new Set(loadBuiltinCsds().list().flatMap(csd => {
  const record = csd as Record<string, unknown>;
  if (typeof record.type === "string" && record.type.trim()) return [record.type.trim()];
  const slug = typeof record.url === "string" ? /^pcc:\/\/capabilities\/([^/]+)\//i.exec(record.url)?.[1] : undefined;
  return slug ? [slug] : [];
}));
const PRICE_FIELDS = ["currency", "baseCost", "minimum", "perMinute", "perGram", "perCm3"] as const;

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : undefined;
}

// Only inspect data fields. Do not call accessors, toJSON or caller coercions.
function own(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && descriptor.enumerable && "value" in descriptor ? descriptor.value : undefined;
}

/**
 * Check the exact request bodies before resolving/sending the pinned tools.
 * All diagnostics use fixed messages and field names, never submitted values.
 * Unknown capability types remain advisory because the gateway taxonomy is open.
 * A clean result is only a local check, never a registration or acceptance claim.
 */
export function checkListing(input: ListingInput): ListingResult {
  const checks: ListingCheck[] = [];
  const issue = (name: string, message: string, severity: ListingCheck["severity"] = "error"): void => {
    checks.push({ name, passed: false, severity, message });
  };

  const coordinates = (value: unknown, name: string, postalAddress = false): void => {
    if (value === undefined || (postalAddress && typeof value === "string")) return;
    const location = object(value);
    for (const [axis, limit] of [["lat", 90], ["lng", 180]] as const) {
      const coordinate = location && own(location, axis);
      if (typeof coordinate !== "number" || !Number.isFinite(coordinate) || Math.abs(coordinate) > limit) {
        issue(`${name}.${axis}`, `Must be a finite number between -${limit} and ${limit}; out-of-range coordinates cannot be used as a gateway location.`);
      }
    }
  };

  const kernelId = (value: unknown, name: string): void => {
    if (!isValidKernelId(value)) issue(name,
      "Cannot name this kernel in a funded deal: use 1 to 128 printable ASCII characters, without spaces or an eip155: or ed25519: prefix.");
  };

  const pricing = (value: unknown, name: string): void => {
    // CapabilityFacade.create uses this fallback for omitted/falsy pricing.
    const supplied = value || { currency: "USDC", baseCost: "0", minimum: "0" };
    // The shared helper reads properties; give it only inert data from the body.
    const record = object(supplied);
    const snapshot = record ? Object.fromEntries(PRICE_FIELDS.map(key => [key, own(record, key)])) : undefined;
    const price = registeredQuotePrice(snapshot);
    if (!price.ok) {
      switch (price.reason) {
        case "no-pricing":
          issue(name, "No usable pricing; the discovery quote refuses it (capability_price_undeclared: no-pricing).");
          break;
        case "invalid-currency":
          issue(`${name}.currency`, "Currency must be USDC; the discovery quote refuses it (capability_price_undeclared: invalid-currency).");
          break;
        case "unsupported-currency":
          issue(`${name}.currency`, "The gateway quotes only USDC, without conversion (capability_price_unsupported_currency).");
          break;
        case "invalid-price":
          issue(`${name}.baseCost`, "Must be a canonical amount with at most two decimals; the discovery quote refuses it (capability_price_undeclared: invalid-price).");
          break;
        case "zero-price":
          issue(`${name}.baseCost`, "A zero base price cannot form a discovery quote (capability_price_undeclared: zero-price).");
          break;
        case "invalid-minimum":
          issue(`${name}.minimum`, "Must be a canonical non-negative amount with at most two decimals; the discovery quote refuses it (capability_price_undeclared: invalid-minimum).");
          break;
        case "invalid-usage":
          issue(name, "A usage rate (perMinute, perGram, perCm3) must be a canonical non-negative amount with at most six decimals; the discovery quote refuses it (capability_price_undeclared: invalid-usage).");
          break;
      }
      return;
    }
    if (Object.keys(price.usage).length > 0) issue(name,
      "A non-zero usage rate is disclosed without being charged by the discovery quote; the plan path refuses it.", "warning");
    if (price.minimumCents !== null && price.cents < price.minimumCents) issue(name,
      "baseCost is below minimum; the discovery quote charges the minimum, and the plan path refuses it.", "warning");
  };

  const tiers = (value: unknown, type: unknown, name: string): void => {
    // Mirror create_capability's default, so omission does not hide tier1.
    const list = value || [0, 1];
    if (!Array.isArray(list)) {
      issue(name, "Assurance tiers must be a list of 0, 1, 2 or 3 for tier checks.");
      return;
    }
    const missing = new Set<number>();
    let invalid = false;
    for (let i = 0; i < list.length; i++) {
      const tier = own(list, String(i));
      if (typeof tier !== "number" || ![0, 1, 2, 3].includes(tier)) {
        invalid = true;
      } else if (tier > 0 && !COMMITTED_PROGRAM_REGISTRY.some(entry => entry.csd === type && entry.tier === `tier${tier}`)) {
        missing.add(tier);
      }
    }
    if (invalid) issue(name, "Only assurance tiers 0, 1, 2 and 3 can be used for tier checks.");
    if (missing.size > 0) issue(name,
      `Assurance tiers ${[...missing].sort((a, b) => a - b).join(", ")} have no committed program for this type in COMMITTED_PROGRAM_REGISTRY; funding at those tiers is refused.`, "warning");
  };

  try {
    const listing = object(input);
    if (!listing) {
      issue("listing", "Supply kernel and capability request bodies with gatewayUrl; an onboarding config is not a listing.");
      return result(checks);
    }
    const urlValue = own(listing, "gatewayUrl");
    let url: URL | undefined;
    if (typeof urlValue === "string" && !/\s|\\/.test(urlValue) && /^https?:\/\/[^/\\?#]/i.test(urlValue)
      && !urlValue.includes("?") && !urlValue.includes("#") && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*@/.test(urlValue)) {
      try { url = new URL(urlValue); } catch { /* The diagnostic never includes URL credentials. */ }
    }
    if (!url || !url.hostname || url.username || url.password || !["http:", "https:"].includes(url.protocol)) {
      issue("gatewayUrl", "Operator sessions require an http(s) gateway URL without credentials, a query or a fragment.");
    } else if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase())) {
      issue("gatewayUrl", "Operator sessions refuse plain http except to a loopback gateway (localhost, 127.0.0.1 or [::1]).");
    }

    const kernel = object(own(listing, "kernel"));
    if (!kernel) {
      issue("kernel", "Supply the create_kernel request body object, not the kit's config file.");
    } else {
      const name = own(kernel, "name");
      if (typeof name !== "string" || name.length === 0) issue("kernel.name", "The pinned create_kernel tool requires a name string.");
      const id = own(kernel, "id");
      if (id !== undefined) kernelId(id, "kernel.id");
      coordinates(own(kernel, "location"), "kernel.location", true);

      // config is opaque in the pinned tool. Check explicit evidence-source hints
      // only, without requiring kit adapters or implying registration stores config.
      const config = object(own(kernel, "config"));
      if (config) for (const container of ["devices", "adapters"] as const) {
        const devices = own(config, container);
        if (!Array.isArray(devices)) continue;
        for (let i = 0; i < devices.length; i++) {
          const device = object(own(devices, String(i)));
          if (!device) continue;
          const deviceType = own(device, "deviceType");
          if (deviceType !== undefined && (typeof deviceType !== "string" || !DEVICE_TYPES.has(deviceType))) issue(
            `kernel.config.${container}[${i}].deviceType`,
            "Not an EVIDENCE_DEVICE_TYPES member in @pcc/spec; schema-checking verifiers refuse evidence with this device type.");
        }
      }
    }

    const capabilities = own(listing, "capabilities");
    if (!Array.isArray(capabilities)) {
      issue("capabilities", "Supply a list of create_capability request body objects.");
    } else {
      const seen = new Map<string, Map<string, { first: number; count: number }>>();
      for (let i = 0; i < capabilities.length; i++) {
        const prefix = `capabilities[${i}]`;
        const capability = object(own(capabilities, String(i)));
        if (!capability) {
          issue(prefix, "Supply a create_capability request body object.");
          continue;
        }
        const id = own(capability, "kernelId");
        kernelId(id, `${prefix}.kernelId`);
        const type = own(capability, "type");
        if (typeof type !== "string" || type.length === 0) {
          issue(`${prefix}.type`, "The gateway requires kernelId and type (HTTP 400); type must be a non-empty string for the pinned tool.");
        } else {
          if (!KNOWN_TYPES.has(type)) issue(`${prefix}.type`, "No built-in CSD describes this type in the ADK; CSD-specific checks are unavailable locally.", "warning");
          if (typeof id === "string" && id.length > 0) {
            const byType = seen.get(id) ?? new Map<string, { first: number; count: number }>();
            const group = byType.get(type) ?? { first: i, count: 0 };
            group.count++;
            byType.set(type, group);
            seen.set(id, byType);
          }
        }
        coordinates(own(capability, "location"), `${prefix}.location`);
        pricing(own(capability, "pricing"), `${prefix}.pricing`);
        tiers(own(capability, "assuranceTiers"), type, `${prefix}.assuranceTiers`);
      }
      for (const byType of seen.values()) for (const group of byType.values()) if (group.count > 1) issue(
        `capabilities[${group.first}].type`,
        "More than one capability of this type on the same kernel; the discovery quote refuses an ambiguous type (capability_ambiguous).");
    }
  } catch {
    // Even hostile object traps must not escape with caller-supplied error text.
    issue("listing", "Cannot inspect the listing; supply plain JSON request body data.");
  }
  return result(checks);
}

function result(checks: ListingCheck[]): ListingResult {
  const errors = checks.filter(check => check.severity === "error");
  const warnings = checks.filter(check => check.severity === "warning");
  return {
    valid: errors.length === 0,
    checks,
    errors,
    warnings,
    summary: [
      `Local listing check: ${errors.length} errors, ${warnings.length} warnings.`,
      ...checks.map(check => `${check.name}: ${check.message}`),
    ].join("\n"),
  };
}
