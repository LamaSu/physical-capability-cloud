import { isFeatureEnabled, featurePaused } from "../services/feature-switches.js";
/**
 * Setup agent endpoints.
 *
 * GET  /api/setup/detect          — auto-detect current config state
 * POST /api/setup/generate-config — generate KERNEL_CONFIG JSON from device descriptions
 * POST /api/setup/validate        — validate a kernel config
 * POST /api/setup/check-identification — check an agent's machine finding for human confirmation
 * POST /api/setup/register-device — register a device via the DB
 * POST /api/setup/test-job        — submit a test job to verify the pipeline
 * GET  /api/setup/status          — comprehensive setup status
 */

import type { FastifyInstance } from "fastify";
import { v4 as uuidv4 } from "uuid";
import { getRepos } from "../db.js";
import { getKernelFacade, getJobFacade } from "../facades/index.js";
import { getKernelService, type LocalRunQueueReason } from "../services/kernel-service.js";
import { jobSubmitQueueOnly, localJobDispatchDecision } from "../services/local-job-dispatch.js";
import { authorityOf, refuseKernelAction } from "../auth/kernel-authority.js";
import { refuseDeviceBinding } from "../services/device-binding-authority.js";
import { emergencyStopState } from "./device-relay.js";
import { trackServerEvent } from "../services/posthog-service.js";
import { auditService } from "../services/audit-service.js";
import { recordOperatorStage } from "../services/funnel-tracker.js";
import { isExecutingAdapter } from "../facades/job.facade.js";
import type { KernelConfig, DeviceConfig, AdapterType, DeviceRole } from "@pcc/kernel";
import { z } from "zod";
import { EmitterDeclSchema, type EmitterDecl } from "@pcc/spec";

// ---------------------------------------------------------------------------
// Valid adapter types and device roles
// ---------------------------------------------------------------------------

// Every adapter the kernel's factory can build (kernel-config.ts AdapterType).
// opentrons and hamilton were missing, so liquid handlers could not be
// registered through setup (D17, kits #2613).
const VALID_ADAPTER_TYPES: AdapterType[] = [
  "octoprint",
  "modbus",
  "opcua",
  "sila",
  "ipp",
  "opentrons",
  "hamilton",
  "generic-http",
  "mock",
];

const VALID_DEVICE_ROLES: DeviceRole[] = ["machine", "sensor", "camera"];

// ---------------------------------------------------------------------------
// Environment variables that the detect endpoint checks
// ---------------------------------------------------------------------------

const ENV_VAR_CHECKS = [
  // Chain/Network
  { name: "PCC_NETWORK", category: "chain" },
  { name: "PCC_GATEWAY_PRIVATE_KEY", category: "chain", sensitive: true },
  { name: "ESCROW_CONTRACT_ADDRESS", category: "chain" },
  // ERC-4337
  { name: "ENTRY_POINT_ADDRESS", category: "chain" },
  { name: "KERNEL_FACTORY_ADDRESS", category: "chain" },
  { name: "PAYMASTER_ADDRESS", category: "chain" },
  // Gateway/Server
  { name: "PORT", category: "gateway" },
  { name: "NODE_ENV", category: "gateway" },
  { name: "PCC_DB_PATH", category: "database" },
  // Kernel Runtime
  { name: "KERNEL_CONFIG", category: "kernel" },
  { name: "KERNEL_CONFIG_FILE", category: "kernel" },
  { name: "KERNEL_ID", category: "kernel" },
  // Evidence Storage
  { name: "EVIDENCE_STORAGE", category: "storage" },
  { name: "STORACHA_PROOF", category: "storage", sensitive: true },
  { name: "STORACHA_SPACE_DID", category: "storage" },
  // Lit Protocol
  { name: "LIT_PROTOCOL_REAL", category: "lit" },
  // Starknet
  { name: "STARKNET_ACCOUNT_ADDRESS", category: "starknet" },
  { name: "STARKNET_PRIVATE_KEY", category: "starknet", sensitive: true },
  { name: "STARKNET_NETWORK", category: "starknet" },
  // x402
  { name: "X402_ENABLED", category: "payments" },
  { name: "X402_FACILITATOR_URL", category: "payments" },
  // Dashboard
  { name: "SERVE_DASHBOARD", category: "dashboard" },
];

// ---------------------------------------------------------------------------
// Body / Params interfaces
// ---------------------------------------------------------------------------

interface DeviceDescription {
  name: string;
  type: DeviceRole;
  adapterType: AdapterType;
  url?: string;
  apiKey?: string;
  host?: string;
  port?: number;
}

interface GenerateConfigBody {
  kernelId?: string;
  devices: DeviceDescription[];
  mockMode?: boolean;
}

interface ValidateBody {
  config?: string;
}

interface RegisterDeviceBody {
  kernelId: string;
  deviceId: string;
  type: string;
  model?: string;
  adapterType: string;
  adapterConfig?: Record<string, unknown>;
  capabilities?: string[];
  /** Supply-side evidence emitter manifest — which primitives this device can
   *  emit (bounded vocabulary; same grammar as CSD refs). Validated against
   *  EmitterDeclSchema and persisted on the device row. A MATCHING artifact —
   *  it never mints tier; the oracle verifies instances at settlement. */
  emits?: EmitterDecl[];
  /** Operator-reported firmware version string. Trimmed and capped at 64
   *  chars; non-string values are ignored. Stored as "unknown" when the
   *  sanitized value is absent or empty. */
  firmware?: string;
}

interface TestJobBody {
  kernelId?: string;
  deviceId?: string;
  assuranceTier?: number;
  queueOnly?: unknown;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * Sanitize an operator-supplied firmware string: non-strings are ignored
 * (returns undefined), whitespace is trimmed, and the result is capped at
 * 64 chars. An empty result after trimming is treated as absent.
 */
function sanitizeFirmware(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, 64);
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildDeviceConfig(desc: DeviceDescription, kernelId: string, index: number): DeviceConfig {
  const id = `dev_${slugify(desc.name)}_${String(index).padStart(3, "0")}`;
  const cfg: Record<string, unknown> = { kernelId };

  switch (desc.adapterType) {
    case "octoprint":
      if (desc.url) cfg.url = desc.url;
      if (desc.apiKey) cfg.apiKey = desc.apiKey;
      break;
    case "opcua":
      if (desc.url) cfg.endpoint = desc.url;
      if (desc.host) cfg.endpoint = `opc.tcp://${desc.host}:${desc.port ?? 4840}`;
      break;
    case "modbus":
      if (desc.host) cfg.host = desc.host;
      if (desc.port) cfg.port = desc.port;
      break;
    case "sila":
      if (desc.url) cfg.url = desc.url;
      break;
    case "ipp":
      if (desc.url) cfg.uri = desc.url;
      else if (desc.host) cfg.uri = `ipp://${desc.host}:${desc.port ?? 631}/ipp/print`;
      if (desc.name) cfg.name = desc.name;
      cfg.mockMode = false;
      break;
    case "opentrons":
      // The robot server's HTTP API; the kernel defaults to http://localhost:31950.
      if (desc.url) cfg.url = desc.url;
      else if (desc.host) cfg.url = `http://${desc.host}:${desc.port ?? 31950}`;
      break;
    case "hamilton":
      // Credentials are not taken here; supply them in the kernel's own config.
      if (desc.url) cfg.url = desc.url;
      else if (desc.host) cfg.url = `http://${desc.host}${desc.port ? `:${desc.port}` : ""}`;
      break;
    case "generic-http":
      if (desc.url) cfg.url = desc.url;
      break;
    case "mock":
    default:
      cfg.jobDurationMs = 5000;
  }

  return { id, type: desc.type, adapterType: desc.adapterType, config: cfg };
}

function validateAdapterConfig(
  device: DeviceConfig,
): Array<{ name: string; status: "pass" | "warn" | "fail"; message: string }> {
  const checks: Array<{ name: string; status: "pass" | "warn" | "fail"; message: string }> = [];
  const cfg = device.config;

  switch (device.adapterType) {
    case "octoprint": {
      if (!cfg.url) {
        checks.push({
          name: `device:${device.id}:url`,
          status: "fail",
          message: `OctoPrint adapter "${device.id}" requires a url`,
        });
      } else {
        checks.push({
          name: `device:${device.id}:url`,
          status: "pass",
          message: `OctoPrint URL set: ${String(cfg.url)}`,
        });
      }
      if (!cfg.apiKey) {
        checks.push({
          name: `device:${device.id}:apiKey`,
          status: "warn",
          message: `OctoPrint adapter "${device.id}" has no apiKey set`,
        });
      }
      break;
    }
    case "modbus": {
      checks.push({
        name: `device:${device.id}:host`,
        status: cfg.host ? "pass" : "warn",
        message: cfg.host
          ? `Modbus host: ${String(cfg.host)}`
          : `Modbus adapter "${device.id}" has no host set (will default to localhost)`,
      });
      break;
    }
    case "opcua": {
      checks.push({
        name: `device:${device.id}:endpoint`,
        status: cfg.endpoint ? "pass" : "warn",
        message: cfg.endpoint
          ? `OPC-UA endpoint: ${String(cfg.endpoint)}`
          : `OPC-UA adapter "${device.id}" has no endpoint set`,
      });
      break;
    }
    case "opentrons": {
      checks.push({
        name: `device:${device.id}:url`,
        status: cfg.url ? "pass" : "warn",
        message: cfg.url
          ? `Opentrons robot URL: ${String(cfg.url)}`
          : `Opentrons adapter "${device.id}" has no url set (will default to http://localhost:31950)`,
      });
      break;
    }
    case "hamilton": {
      checks.push({
        name: `device:${device.id}:url`,
        status: cfg.url ? "pass" : "warn",
        message: cfg.url
          ? `Hamilton URL: ${String(cfg.url)}`
          : `Hamilton adapter "${device.id}" has no url set (will default to http://localhost)`,
      });
      if (!cfg.username || !cfg.password) {
        checks.push({
          name: `device:${device.id}:credentials`,
          status: "warn",
          message: `Hamilton adapter "${device.id}" has no username/password set`,
        });
      }
      break;
    }
    case "sila": {
      checks.push({
        name: `device:${device.id}:url`,
        status: cfg.url ? "pass" : "warn",
        message: cfg.url
          ? `SiLA URL: ${String(cfg.url)}`
          : `SiLA adapter "${device.id}" has no url set (mock mode)`,
      });
      break;
    }
    case "ipp": {
      const uri = cfg.uri as string | undefined;
      if (!uri) {
        checks.push({
          name: `device:${device.id}:uri`,
          status: "fail",
          message: `IPP adapter "${device.id}" requires a uri (e.g. ipp://host:631/ipp/print)`,
        });
      } else if (!/^ipps?:\/\//.test(uri)) {
        checks.push({
          name: `device:${device.id}:uri`,
          status: "fail",
          message: `IPP adapter "${device.id}" uri must start with ipp:// or ipps://: ${uri}`,
        });
      } else {
        checks.push({
          name: `device:${device.id}:uri`,
          status: "pass",
          message: `IPP URI: ${uri}`,
        });
      }
      break;
    }
    default:
      checks.push({
        name: `device:${device.id}:adapter`,
        status: "pass",
        message: `Device "${device.id}" uses ${device.adapterType} adapter`,
      });
  }

  return checks;
}

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

export async function setupRoutes(app: FastifyInstance) {
  const kernelFacade = getKernelFacade();
  const jobFacade = getJobFacade();
  // ── GET /api/setup/detect ────────────────────────────────────────────────

  app.get("/api/setup/detect", async (_req, _reply) => {
    // Check env vars
    const envVars = ENV_VAR_CHECKS.map((v) => {
      const value = process.env[v.name];
      return {
        name: v.name,
        category: v.category,
        set: Boolean(value),
        // Don't expose sensitive values
        value: value && !v.sensitive ? value : undefined,
      };
    });

    // Check DB state — kernels + jobs via facades, devices stay inline (no facade method)
    let dbState = { kernels: 0, devices: 0, jobs: 0, initialized: false };
    const kernelResult = await kernelFacade.list();
    const jobResult = await jobFacade.list();
    if (kernelResult.success && jobResult.success) {
      const kernelList = kernelResult.data;
      const deviceCount = kernelList.reduce(
        (acc, k) => acc + (Array.isArray((k as any).devices) ? (k as any).devices.length : 0),
        0,
      );
      dbState = {
        kernels: kernelList.length,
        devices: deviceCount,
        jobs: jobResult.data.total,
        initialized: true,
      };
    }

    // Check KernelService
    let kernelServiceReady = false;
    let localDispatch = false;
    let kernelServiceDevices: Array<{ id: string; type: string; adapterType: string; healthy: boolean }> = [];
    try {
      const svc = getKernelService();
      kernelServiceReady = true;
      const devices = await svc.listDevices();
      localDispatch = localJobDispatchDecision(svc.kernelId, svc.kernelId, svc.hasExplicitConfig, undefined, svc.usesTestSigner).ok
        && devices.some((d) => d.type === "machine" && svc.hasRunner(d.id));
      kernelServiceDevices = devices.map((d) => ({
        id: d.id,
        type: d.type,
        adapterType: d.adapterType,
        healthy: d.healthStatus === "healthy",
      }));
    } catch {
      // Not initialized
    }

    // Summarize chain config
    const chainConfigured =
      Boolean(process.env.PCC_NETWORK) && Boolean(process.env.PCC_GATEWAY_PRIVATE_KEY);

    // Summarize storage config
    const storageType = process.env.EVIDENCE_STORAGE ?? "local";
    const storageConfigured =
      storageType === "local" ||
      storageType === "helia" ||
      (storageType === "storacha" &&
        Boolean(process.env.STORACHA_PROOF) &&
        Boolean(process.env.STORACHA_SPACE_DID));

    // Summarize identity
    const identityConfigured = Boolean(process.env.STARKNET_ACCOUNT_ADDRESS);

    return {
      envVars,
      db: dbState,
      kernelService: {
        ready: kernelServiceReady,
        devices: kernelServiceDevices,
      },
      jobs: { queueOnly: jobSubmitQueueOnly(), localDispatch },
      chain: {
        connected: chainConfigured,
        network: process.env.PCC_NETWORK ?? null,
      },
      storage: {
        type: storageType,
        configured: storageConfigured,
      },
      identity: {
        configured: identityConfigured,
        accountAddress: process.env.STARKNET_ACCOUNT_ADDRESS ?? null,
      },
      litProtocol: {
        real: process.env.LIT_PROTOCOL_REAL === "true",
      },
    };
  });

  // ── POST /api/setup/generate-config ──────────────────────────────────────

  app.post<{ Body: GenerateConfigBody }>(
    "/api/setup/generate-config",
    async (req, reply) => {
      const { kernelId, devices, mockMode } = req.body;

      if (!devices || !Array.isArray(devices) || devices.length === 0) {
        return reply.code(400).send({ error: "devices_required" });
      }

      // Validate device descriptions
      for (const d of devices) {
        if (!d.name || !d.type || !d.adapterType) {
          return reply.code(400).send({ error: "device_missing_required_fields" });
        }
        if (!VALID_DEVICE_ROLES.includes(d.type)) {
          return reply.code(400).send({
            error: "invalid_device_type",
            message: `Invalid type "${d.type}". Valid: ${VALID_DEVICE_ROLES.join(", ")}`,
          });
        }
        if (!VALID_ADAPTER_TYPES.includes(d.adapterType)) {
          return reply.code(400).send({
            error: "invalid_adapter_type",
            message: `Invalid adapterType "${d.adapterType}". Valid: ${VALID_ADAPTER_TYPES.join(", ")}`,
          });
        }
      }

      const resolvedKernelId =
        kernelId ?? `kernel_${slugify(process.env.KERNEL_ID ?? "shop")}_${Date.now()}`;

      const deviceConfigs: DeviceConfig[] = devices.map((desc, i) =>
        buildDeviceConfig(desc, resolvedKernelId, i),
      );

      const config: KernelConfig = {
        kernelId: resolvedKernelId,
        devices: deviceConfigs,
        ...(mockMode ? { mockMode: true } : {}),
      };

      const configJson = JSON.stringify(config, null, 2);
      const configInline = JSON.stringify(config);
      const envLine = `KERNEL_CONFIG='${configInline}'`;

      return { config, envLine, configJson };
    },
  );

  // ── POST /api/setup/validate ─────────────────────────────────────────────

  app.post<{ Body: ValidateBody }>("/api/setup/validate", async (req, reply) => {
    const checks: Array<{ name: string; status: "pass" | "warn" | "fail"; message: string }> = [];
    const errors: string[] = [];
    const warnings: string[] = [];

    // Parse config
    let config: KernelConfig | null = null;
    const source = req.body?.config ?? process.env.KERNEL_CONFIG;

    if (!source) {
      // Fall back to default mock config
      checks.push({
        name: "config_source",
        status: "warn",
        message:
          "No config provided and KERNEL_CONFIG env var not set. Using default mock config.",
      });
      config = {
        kernelId: process.env.KERNEL_ID ?? "kernel_dev_001",
        mockMode: true,
        devices: [],
      };
    } else {
      try {
        config = JSON.parse(source) as KernelConfig;
        checks.push({
          name: "config_parseable",
          status: "pass",
          message: "Config JSON is valid",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        checks.push({
          name: "config_parseable",
          status: "fail",
          message: `Config JSON parse error: ${msg}`,
        });
        errors.push(`JSON parse error: ${msg}`);
        return { valid: false, checks, errors, warnings };
      }
    }

    // Check kernelId
    if (!config.kernelId) {
      checks.push({ name: "kernel_id", status: "fail", message: "kernelId is required" });
      errors.push("Missing kernelId");
    } else {
      checks.push({
        name: "kernel_id",
        status: "pass",
        message: `kernelId: ${config.kernelId}`,
      });
    }

    // Check devices
    if (!config.devices || config.devices.length === 0) {
      checks.push({
        name: "devices_defined",
        status: "warn",
        message: "No devices defined in config",
      });
      warnings.push("No devices defined");
    } else {
      checks.push({
        name: "devices_defined",
        status: "pass",
        message: `${config.devices.length} device(s) defined`,
      });

      // Validate each device
      for (const device of config.devices) {
        // Required fields
        if (!device.id) {
          checks.push({
            name: `device:missing_id`,
            status: "fail",
            message: "A device is missing the required 'id' field",
          });
          errors.push("Device missing id");
          continue;
        }
        if (!VALID_DEVICE_ROLES.includes(device.type)) {
          checks.push({
            name: `device:${device.id}:type`,
            status: "fail",
            message: `Device "${device.id}" has invalid type "${device.type}"`,
          });
          errors.push(`Device ${device.id}: invalid type`);
          continue;
        }
        if (!VALID_ADAPTER_TYPES.includes(device.adapterType)) {
          checks.push({
            name: `device:${device.id}:adapterType`,
            status: "fail",
            message: `Device "${device.id}" has invalid adapterType "${device.adapterType}"`,
          });
          errors.push(`Device ${device.id}: invalid adapterType`);
          continue;
        }

        // Adapter-specific config checks
        const adapterChecks = validateAdapterConfig(device);
        checks.push(...adapterChecks);
        for (const c of adapterChecks) {
          if (c.status === "fail") errors.push(c.message);
          if (c.status === "warn") warnings.push(c.message);
        }
      }
    }

    // Check mockMode flag
    if (config.mockMode) {
      checks.push({
        name: "mock_mode",
        status: "warn",
        message:
          "mockMode is enabled — all adapters will use mock implementations regardless of adapterType",
      });
      warnings.push("mockMode is true");
    }

    const valid = errors.length === 0;
    return { valid, checks, errors, warnings };
  });

  // ── POST /api/setup/check-identification ─────────────────────────────────

  const identificationAdapterTypes = VALID_ADAPTER_TYPES.filter((type) => type !== "mock");
  const identificationSchema = z.object({
    vendor: z.string().trim().min(1).max(200),
    model: z.string().trim().min(1).max(200),
    firmware: z.string().trim().min(1).max(64).nullish(),
    mappedAdapterType: z.string().refine((value) =>
      identificationAdapterTypes.some((type) => type === value),
    ),
    confidence: z.number().finite().min(0).max(1),
  });

  app.post<{ Body: unknown }>("/api/setup/check-identification", async (req, reply) => {
    const parsed = identificationSchema.safeParse(req.body);
    if (!parsed.success) {
      const errors = parsed.error.flatten();
      const fields = (errors.formErrors.length > 0
        ? ["confidence", "mappedAdapterType", "model", "vendor"]
        : Object.keys(errors.fieldErrors)).sort();
      return reply.code(400).send({
        valid: false,
        error: "invalid_identification",
        fields,
        manualEntry: true,
        registered: false,
      });
    }

    const { vendor, model, firmware, mappedAdapterType, confidence } = parsed.data;
    return {
      valid: true,
      finding: { make: vendor, model, firmware: firmware ?? null, adapterType: mappedAdapterType, confidence },
      requiresConfirmation: true,
      registered: false,
    };
  });

  // ── POST /api/setup/register-device ──────────────────────────────────────

  app.post<{ Body: RegisterDeviceBody }>(
    "/api/setup/register-device",
    async (req, reply) => {
      // An absent or null body still gets the missing-fields 400 (astra pack 111 MEDIUM 5).
      const body = (req.body ?? {}) as RegisterDeviceBody;
      const { kernelId, deviceId, type, model, adapterType, adapterConfig, capabilities, emits, firmware } =
        body;

      if (!kernelId || !deviceId || !type || !adapterType) {
        const missing: string[] = [];
        if (!kernelId) missing.push("kernelId");
        if (!deviceId) missing.push("deviceId");
        if (!type) missing.push("type");
        if (!adapterType) missing.push("adapterType");
        return reply.code(400).send({
          error: "missing_required_fields",
          missing,
          message: `Missing required field(s): ${missing.join(", ")}. Note: deviceId is operator-chosen and must stay stable across re-registrations (example: "sim-pr1-0001").`,
        });
      }

      const sanitizedFirmware = sanitizeFirmware(firmware);

      if (!VALID_ADAPTER_TYPES.includes(adapterType as AdapterType)) {
        return reply.code(400).send({
          error: "invalid_adapter_type",
          message: `Invalid adapterType. Valid: ${VALID_ADAPTER_TYPES.join(", ")}`,
        });
      }

      // Validate the optional supply-side emitter manifest. A malformed manifest
      // is rejected here (a matching artifact must be well-formed); absent = none.
      let validatedEmits: EmitterDecl[] | undefined;
      if (emits !== undefined) {
        const parsed = z.array(EmitterDeclSchema).safeParse(emits);
        if (!parsed.success) {
          return reply.code(400).send({
            error: "invalid_emits",
            message: parsed.error.errors
              .map((e) => `${e.path.join(".")}: ${e.message}`)
              .join("; "),
          });
        }
        validatedEmits = parsed.data;
      }

      const refusal = refuseDeviceBinding(req, kernelId, deviceId);
      if (refusal) return reply.code(refusal.status).send(refusal.body);

      try {
        const repos = getRepos();

        // Verify kernel exists
        const kernel = repos.kernels.findById(kernelId);
        if (!kernel) {
          return reply.code(400).send({ error: "kernel_not_found" });
        }

        // Idempotent upsert — never 409 a re-registration. If the device
        // exists, update its mutable fields; otherwise insert.
        const existing = repos.kernels.findDeviceById(deviceId);
        const now = new Date().toISOString();
        let device: any;
        let action: "created" | "updated";
        if (existing) {
          device = repos.kernels.updateDevice(deviceId, {
            kernelId,
            type,
            model: model ?? existing.model ?? "unknown",
            status: existing.status ?? "idle",
            contributesToCapabilities: capabilities ?? existing.contributesToCapabilities ?? [],
            lastUpdated: now,
            adapterType,
            adapterConfig: adapterConfig
              ? JSON.stringify(adapterConfig)
              : existing.adapterConfig,
            capabilities: capabilities ?? existing.capabilities ?? [],
            healthStatus: existing.kernelId !== kernelId ? "unknown" : existing.healthStatus ?? "healthy",
            ...(existing.kernelId !== kernelId ? { lastHealthCheck: null } : {}),
            // Supply-side emitter manifest — update when provided, else preserve.
            emits: validatedEmits ?? existing.emits ?? undefined,
            // Firmware — update when provided, else preserve the existing value.
            firmware: sanitizedFirmware ?? existing.firmware,
          });
          action = "updated";
        } else {
          device = repos.kernels.insertDevice({
            id: deviceId,
            kernelId,
            type,
            model: model ?? "unknown",
            firmware: sanitizedFirmware ?? "unknown",
            status: "idle",
            contributesToCapabilities: capabilities ?? [],
            lastUpdated: now,
            adapterType,
            adapterConfig: adapterConfig ? JSON.stringify(adapterConfig) : undefined,
            capabilities: capabilities ?? [],
            healthStatus: "healthy",
            // Supply-side emitter manifest (bounded vocabulary), if declared.
            emits: validatedEmits,
          });
          action = "created";
        }

        // Wire the device into the running KernelService runtime so the
        // very next test-job lands on THIS device, not a fallback mock.
        // Failure here is non-fatal — DB write already succeeded.
        try {
          getKernelService().refreshDeviceFromDb(deviceId);
        } catch (e) {
          // Service may not be initialized in some test paths; ignore.
          const msg = e instanceof Error ? e.message : String(e);
          (req as any).log?.warn?.({ err: msg, deviceId }, "kernel-service refresh failed");
        }

        // Auto-create capability rows for each capability the device contributes to
        if (Array.isArray(capabilities)) {
          for (const capType of capabilities) {
            if (typeof capType !== "string" || capType === "") continue;
            const capId = `cap-${kernelId}-${capType}`;
            // Only insert if it doesn't already exist
            const existingCap = repos.capabilities.findById(capId);
            if (!existingCap) {
              try {
                repos.capabilities.insert({
                  id: capId,
                  kernelId,
                  type: capType,
                  name: `${model ?? "Device"} — ${capType}`,
                  description: `Auto-registered from device ${deviceId}`,
                  materials: [],
                  assuranceTiers: [0, 1],
                  pricing: { currency: "USDC", baseCost: "0", minimum: "0" },
                  availability: {},
                  location: { lat: 0, lng: 0 },
                } as any);
              } catch (_capErr) {
                // Non-fatal — capability may already exist from another device
              }
            }
          }
        }

        trackServerEvent("device_registered", {
          deviceId,
          kernelId,
          type,
          adapterType,
          model,
          action,
          capabilitiesRegistered: capabilities?.length ?? 0,
        }, (req as any).operatorId ?? (req as any).apiKeyId);
        auditService.log({
          eventType: action === "created" ? "device.registered" : "device.updated",
          actor: (req as any).operatorId ?? (req as any).apiKeyId,
          resourceType: "device",
          resourceId: deviceId,
          action: action === "created" ? "create" : "update",
          metadata: {
            kernelId, type, adapterType, model,
            ...(existing && existing.kernelId !== kernelId ? { previousKernelId: existing.kernelId } : {}),
          },
          ip: req.ip,
          userAgent: req.headers["user-agent"],
        });

        // Operator-onboarding funnel (ADK track item 4): device_registered.
        // Fires on both create and update — recordOperatorStage dedupes
        // per (kernelId, stage) so a re-registration is a no-op after the
        // first. Telemetry must never break device registration.
        try {
          recordOperatorStage(kernelId, "device_registered", {
            deviceId,
            operatorId: (req as unknown as { operatorId?: string | null }).operatorId ?? null,
          });
        } catch {
          /* funnel tracking must never break device registration */
        }

        return reply.code(!existing || existing.kernelId !== kernelId ? 201 : 200).send({
          device,
          registered: true,
          action,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        return reply.code(500).send({ error: "upsert_failed", message });
      }
    },
  );

  // ── POST /api/setup/test-job ──────────────────────────────────────────────

  app.post<{ Body: TestJobBody }>("/api/setup/test-job", async (req, reply) => {
    if (!isFeatureEnabled("job_submission")) return reply.code(409).send(featurePaused("job_submission"));
   try {
    const { kernelId, deviceId, assuranceTier = 0, queueOnly } = req.body ?? {};

    // N59 (board) / ADK item 8: a test job must exercise the OPERATOR's own
    // machine, or say plainly that it did not. So it is owner-gated and honest:
    //   - kernelId is required (no "kernel_dev_001" fallback);
    //   - the caller must be the kernel's recorded operator;
    //   - a device on that kernel must be named and loaded in THIS gateway's
    //     runtime — otherwise the gateway cannot run it and says so;
    //   - a deviceless self-attestation is never reported as a pass.
    // The reply carries ran/passed. `ran` is true only when the device's
    // adapter executed in this gateway. `passed` is true only when that run
    // completed AND the adapter it ran on was not serving simulation
    // (jobRanSimulated, read after the run). Neither proves which physical
    // machine is attached: the route checks recorded ownership and local
    // dispatch. A run verified against the kernel's registered key (D4a, #428)
    // will tighten `passed` when it lands; this route never loosens it.
    if (!kernelId || typeof kernelId !== "string") {
      return reply.code(400).send({
        error: "kernel_id_required",
        message: "kernelId is required: a test job must name the operator kernel it exercises.",
        ran: false,
        passed: false,
      });
    }

    const repos = getRepos();
    const kernel = repos.kernels.findById(kernelId);
    if (!kernel) {
      return reply.code(404).send({
        error: "kernel_not_found",
        message: `No kernel "${kernelId}" is registered.`,
        ran: false,
        passed: false,
      });
    }

    // Owner check: the authenticated principal apiGate resolved must be the
    // kernel's operator. Both identities are trimmed (N59 F3: a whitespace
    // principal must not match a whitespace/legacy operatorAddress), a
    // normalized-empty principal is rejected, and the zero address is matched
    // case-insensitively as an unowned placeholder.
    const principal = (
      (typeof req.userId === "string" && req.userId) ||
      (typeof req.operatorId === "string" && req.operatorId) ||
      ""
    ).trim();
    const operatorAddress = (kernel.operatorAddress ?? "").trim();
    const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
    const isUnowned = operatorAddress === "" || operatorAddress.toLowerCase() === ZERO_ADDRESS;
    if (!principal || isUnowned || operatorAddress !== principal) {
      return reply.code(403).send({
        error: "not_kernel_operator",
        message: "Only this kernel's operator may run its test job.",
        ran: false,
        passed: false,
      });
    }

    let svc;
    try {
      svc = getKernelService();
    } catch {
      // Preserve the existing device checks before the service-not-ready reply.
    }
    if (svc?.hasExplicitConfig === true && svc.kernelId === kernelId && kernelId !== "kernel_dev_001") {
      const refusal = refuseKernelAction(req, authorityOf(req), kernelId, "decide");
      if (refusal) return reply.code(refusal.status).send({ ...refusal.body, ran: false, passed: false });
    }

    // The test must name a device on this kernel.
    if (!deviceId || typeof deviceId !== "string") {
      return reply.code(400).send({
        error: "device_id_required",
        message: "deviceId is required: name the device on this kernel to exercise.",
        ran: false,
        passed: false,
      });
    }
    const deviceRow = repos.kernels.findDeviceById(deviceId);
    if (!deviceRow || deviceRow.kernelId !== kernelId) {
      return reply.code(404).send({
        error: "device_not_on_kernel",
        message: `Device "${deviceId}" is not registered on kernel "${kernelId}".`,
        ran: false,
        passed: false,
      });
    }

    if (!svc) {
      return reply.code(503).send({
        error: "kernel_service_not_ready",
        message: "KernelService is not initialized",
        ran: false,
        passed: false,
      });
    }

    // N59 F1 (CRITICAL): the gateway runs jobs only for its OWN in-process
    // kernel. The runner map is keyed by device id alone, so without this a
    // device-id that collides with another kernel's loaded device could be
    // actuated by this kernel's owner. Bind the run to the service's kernel
    // identity before anything is loaded or dispatched.
    if (svc.kernelId !== kernelId) {
      return reply.code(409).send({
        error: "gateway_does_not_run_this_kernel",
        message:
          `This gateway runs kernel "${svc.kernelId}", not "${kernelId}". Run the test job on ` +
          "the node that operates this kernel (for example `pcc-node`), which submits real " +
          "evidence back to the gateway.",
        kernelId,
        ran: false,
        passed: false,
      });
    }

    // Refuse a kernel this gateway does not run. The gateway executes jobs on
    // the adapters loaded in its own in-process runtime; a remote operator node
    // runs its own. Try to load this device from the DB; if no runner results,
    // the operator must run the test on their own node (e.g. `pcc-node`), not
    // here. This is the honest replacement for the old mock-fallback that made
    // every test-job "complete" on a gateway mock regardless of kernel.
    if (!svc.hasRunner(deviceId)) {
      try {
        svc.refreshDeviceFromDb(deviceId);
      } catch {
        // fall through to the not-runnable answer below
      }
    }
    const notRunnableHere = () => reply.code(409).send({
      error: "device_not_runnable_here",
      message:
        `This gateway does not run device "${deviceId}" on kernel "${kernelId}". ` +
        "Run the test job on the node that operates this kernel (for example `pcc-node`), " +
        "which submits real evidence back to the gateway.",
      kernelId,
      deviceId,
      ran: false,
      passed: false,
    });
    if (!svc.hasRunner(deviceId)) return notRunnableHere();

    const jobId = `test-job-${uuidv4()}`;
    const stepId = `setup-test-${Date.now()}`;
    const resolvedKernelId = kernelId;
    const startTime = Date.now();
    const queuedResponse = (reason: LocalRunQueueReason) => ({
      jobId,
      deviceId: null,
      status: "queued",
      reason,
      ran: false,
      passed: false,
      duration: Date.now() - startTime,
    });
    // A stopped or unreadable test must leave no claimable job to run on resume.
    const stopState = emergencyStopState(kernelId);
    if (stopState !== "clear") {
      return queuedResponse(stopState === "stopped" ? "emergency_stop" : "policy_unavailable");
    }

    // Insert a job record into the DB so status polling works
    try {
      let capabilityId: string | undefined;
      try {
        const caps = repos.capabilities.findByKernel(resolvedKernelId);
        capabilityId = caps[0]?.id;
      } catch {
        // No capability found — that's okay for a test job
      }
      if (capabilityId) {
        repos.jobs.insert({
          id: jobId,
          stepId,
          cwmId: `cwm-${uuidv4()}`,
          capabilityId,
          kernelId: resolvedKernelId,
          status: "queued",
          assignedDevices: deviceId ? [deviceId] : [],
          startedAt: new Date().toISOString(),
          progress: 0,
          // F8 — persist the requested tier (defaults to 0 above).
          assuranceTier: typeof assuranceTier === "number" ? assuranceTier : 0,
        });
      }
    } catch {
      // DB insert is best-effort for test jobs
    }

    // A deviceless kernel has nothing to exercise, so a self-attested bundle is
    // never reported as a passing test job (N59). We reach this route only with
    // a device that is loaded in the runtime (checked above), so submit and run
    // it for real; there is no self-attest fallback.

    // Submit the job
    // A setup test is also a physical job: queue-only mode, the kernel's
    // emergency stop and, in production, the kernel's signer (N267) apply
    // before entering the in-process runtime.
    const dispatch = localJobDispatchDecision(svc.kernelId, kernelId, svc.hasExplicitConfig, queueOnly, svc.usesTestSigner);
    if (!dispatch.ok) return queuedResponse(dispatch.reason);

    let submitResult: Awaited<ReturnType<typeof svc.submitJob>>;
    try {
      submitResult = await svc.submitJob({
        jobId,
        kernelId,
        stepId,
        localRunAuthority: "decide",
        deviceId,
        assuranceTier: assuranceTier as 0 | 1 | 2 | 3,
      });
    } catch (err) {
      return reply.code(500).send({
        error: "job_submission_failed",
        message: err instanceof Error ? err.message : "Unknown error",
        jobId,
        ran: false,
        passed: false,
        duration: Date.now() - startTime,
      });
    }
    if (submitResult.status === "refused") {
      if (submitResult.reason === "program_hash_required") return reply.code(409).send({ error: "program_hash_required", message: `Nothing was sent to device "${deviceId}" on kernel "${kernelId}": a job runs on this gateway only with a program hash of the form sha256: followed by 64 lowercase hex digits, and this test job carries none.`, kernelId, deviceId, ran: false, passed: false });
      return notRunnableHere();
    }
    // The runtime repeats the guard after its asynchronous admission check.
    if (submitResult.status === "queued") return queuedResponse(submitResult.reason);

    // Poll for completion (up to 10 seconds)
    const POLL_INTERVAL_MS = 250;
    const MAX_WAIT_MS = 10_000;
    const deadline = Date.now() + MAX_WAIT_MS;

    let finalStatus: string = submitResult.status;
    let evidenceBundleId: string | undefined;
    let consecutiveUnknown = 0;

    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

      try {
        const statusResult = await svc.getJobStatus(jobId);
        finalStatus = statusResult.status;
        if (statusResult.evidenceBundleId) {
          evidenceBundleId = statusResult.evidenceBundleId;
        }
        if (finalStatus === "completed" || finalStatus === "failed") {
          break;
        }
        // "unknown" means the job ran without DB tracking (no capability found).
        // After 2 consecutive "unknown" responses, assume the job completed.
        if (finalStatus === "unknown") {
          consecutiveUnknown++;
          if (consecutiveUnknown >= 2) break;
        } else {
          consecutiveUnknown = 0;
        }
      } catch {
        // continue polling
      }
    }

    // The device's adapter ran here (ran:true). It passes only when that run
    // reached "completed" AND the adapter it ran on was not serving simulation.
    // N59 F2: a mock, mockMode or downgraded adapter's completion is not a
    // hardware pass. This is judged now, after the run, on the adapter
    // instance the job was dispatched to (not one a refresh installed since),
    // from its source.simulated marker; an adapter that leaves the marker out
    // counts as real only if it is a built-in known to set it whenever it
    // simulates (see adapterIsSimulated). "failed", "unknown" (ran without DB
    // tracking) and a poll timeout are not passes either.
    const simulated = deviceRow.adapterType === "mock" || svc.jobRanSimulated(jobId);
    const passed = finalStatus === "completed" && !simulated;

    // Operator-onboarding funnel (ADK track item 4): test_job_passed, only for
    // a job this route reports as passed (N59's rule above: completed AND not
    // simulated), so the funnel never counts what the reply calls simulated.
    // Only the real device path can reach here (the deviceless self-attest
    // branch returns earlier, above); still gate on a non-empty
    // submitResult.deviceId, and — critically — on the CALLER having
    // supplied kernelId explicitly (never the "kernel_dev_001" default),
    // per the stage inventory's self-attest/shared-placeholder trap.
    // The job must have run on a real-adapter device that belongs to that very
    // kernel, the kernel must exist, and the caller must be authenticated:
    // otherwise a completed job on a mock device, or on another kernel's device,
    // would count (#469 round 1). Ownership of the kernel is WP-C's guard (#445).
    try {
      const operatorId = (req as unknown as { operatorId?: string | null }).operatorId ?? null;
      if (passed && kernelId && operatorId && submitResult.deviceId) {
        const repos = getRepos();
        const device = repos.kernels.findDeviceById(submitResult.deviceId);
        if (repos.kernels.findById(kernelId) && device?.kernelId === kernelId && isExecutingAdapter(device.adapterType)) {
          recordOperatorStage(kernelId, "test_job_passed", { deviceId: submitResult.deviceId, jobId, operatorId });
        }
      }
    } catch {
      /* funnel tracking must never break the test-job response */
    }

    return {
      jobId,
      deviceId: submitResult.deviceId,
      status: finalStatus,
      ran: true,
      passed,
      simulated,
      passReason: simulated
        ? "simulated: a mock/simulator run is not a hardware pass (real verification is D4a)"
        : finalStatus === "completed"
          ? null
          : `not completed: status ${finalStatus}`,
      evidenceBundleId: evidenceBundleId ?? null,
      duration: Date.now() - startTime,
    };
   } catch (err) {
     // N59 F4: every reply from this route carries ran/passed, even an
     // unexpected internal error, so no caller reads a bare Fastify 500 as
     // an ambiguous result.
     return reply.code(500).send({
       error: "test_job_error",
       message: err instanceof Error ? err.message : String(err),
       ran: false,
       passed: false,
     });
   }
  });

  // ── GET /api/setup/status ────────────────────────────────────────────────

  app.get("/api/setup/status", async (_req, _reply) => {
    const categories: Array<{
      name: string;
      status: "ready" | "partial" | "unconfigured";
      details: string;
    }> = [];

    // Gateway category
    categories.push({
      name: "gateway",
      status: "ready",
      details: `Gateway running on port ${process.env.PORT ?? "3200"}`,
    });

    // Database category
    let dbStatus: "ready" | "partial" | "unconfigured" = "unconfigured";
    let dbDetails = "Database not initialized";
    const dbKernelResult = await kernelFacade.list();
    if (dbKernelResult.success) {
      const kernelCount = dbKernelResult.data.length;
      if (kernelCount > 0) {
        dbStatus = "ready";
        dbDetails = `${kernelCount} kernel(s) registered`;
      } else {
        dbStatus = "partial";
        dbDetails = "Database initialized but no kernels registered";
      }
    }
    categories.push({ name: "database", status: dbStatus, details: dbDetails });

    // Adapters category
    let adaptersStatus: "ready" | "partial" | "unconfigured" = "unconfigured";
    let adaptersDetails = "KernelService not initialized";
    try {
      const svc = getKernelService();
      const devices = await svc.listDevices();
      if (devices.length > 0) {
        const realAdapters = devices.filter((d) => d.adapterType !== "mock");
        if (realAdapters.length > 0) {
          adaptersStatus = "ready";
          adaptersDetails = `${devices.length} device(s) configured (${realAdapters.length} real)`;
        } else {
          adaptersStatus = "partial";
          adaptersDetails = `${devices.length} device(s) configured (all mock)`;
        }
      } else {
        adaptersStatus = "unconfigured";
        adaptersDetails = "No devices configured";
      }
    } catch {
      adaptersStatus = "unconfigured";
      adaptersDetails = "KernelService not initialized";
    }
    categories.push({ name: "adapters", status: adaptersStatus, details: adaptersDetails });

    // Chain category
    const hasNetwork = Boolean(process.env.PCC_NETWORK);
    const hasKey = Boolean(process.env.PCC_GATEWAY_PRIVATE_KEY);
    const hasEscrow = Boolean(process.env.ESCROW_CONTRACT_ADDRESS);
    let chainStatus: "ready" | "partial" | "unconfigured";
    let chainDetails: string;
    if (hasNetwork && hasKey && hasEscrow) {
      chainStatus = "ready";
      chainDetails = `Chain: ${process.env.PCC_NETWORK}, escrow configured`;
    } else if (hasNetwork || hasKey || hasEscrow) {
      chainStatus = "partial";
      const missing: string[] = [];
      if (!hasNetwork) missing.push("PCC_NETWORK");
      if (!hasKey) missing.push("PCC_GATEWAY_PRIVATE_KEY");
      if (!hasEscrow) missing.push("ESCROW_CONTRACT_ADDRESS");
      chainDetails = `Missing: ${missing.join(", ")}`;
    } else {
      chainStatus = "unconfigured";
      chainDetails = "No chain config set — running in mock settlement mode";
    }
    categories.push({ name: "chain", status: chainStatus, details: chainDetails });

    // Storage category
    const storageType = process.env.EVIDENCE_STORAGE ?? "local";
    let storageStatus: "ready" | "partial" | "unconfigured";
    let storageDetails: string;
    if (storageType === "local" || storageType === "helia") {
      storageStatus = "ready";
      storageDetails = `Evidence storage: ${storageType}`;
    } else if (storageType === "storacha") {
      const hasProof = Boolean(process.env.STORACHA_PROOF);
      const hasDid = Boolean(process.env.STORACHA_SPACE_DID);
      if (hasProof && hasDid) {
        storageStatus = "ready";
        storageDetails = "Storacha w3up configured";
      } else {
        storageStatus = "partial";
        const missing: string[] = [];
        if (!hasProof) missing.push("STORACHA_PROOF");
        if (!hasDid) missing.push("STORACHA_SPACE_DID");
        storageDetails = `Storacha missing: ${missing.join(", ")}`;
      }
    } else {
      storageStatus = "partial";
      storageDetails = `Unknown storage type: ${storageType}`;
    }
    categories.push({ name: "storage", status: storageStatus, details: storageDetails });

    // Identity category
    const hasStarknet = Boolean(process.env.STARKNET_ACCOUNT_ADDRESS);
    let identityStatus: "ready" | "partial" | "unconfigured";
    let identityDetails: string;
    if (hasStarknet) {
      identityStatus = "ready";
      identityDetails = `Starknet identity: ${process.env.STARKNET_ACCOUNT_ADDRESS}`;
    } else {
      identityStatus = "unconfigured";
      identityDetails = "No on-chain identity configured";
    }
    categories.push({ name: "identity", status: identityStatus, details: identityDetails });

    // Compute overall status
    const statuses = categories.map((c) => c.status);
    let overall: "ready" | "partial" | "unconfigured";
    if (statuses.every((s) => s === "ready")) {
      overall = "ready";
    } else if (statuses.every((s) => s === "unconfigured")) {
      overall = "unconfigured";
    } else {
      overall = "partial";
    }

    return { overall, categories };
  });
}
