/**
 * The settings that are missing at the start and whose routes therefore answer 503, by name, taken from the code
 * that refuses: the server-spend limits (services/server-spend.ts), the storage space settings
 * (services/cid-blob-storage.ts), the diagnostic settings (routes/diagnostic-logs.ts) and the payment recipient
 * while payments are on (middleware/x402-gate.ts), the Lit account key (routes/lit-provision.ts), card checkout and
 * the faucet's signing key (routes/fiat-ramp.ts), the carrier and letter gates (routes/carrier.ts, routes/lob.ts) and
 * the two webhook secrets. One line in the log at the start lists them, or says that none
 * is missing. Only names are written, never a value.
 */
import { missingServerSpendSettings } from "./server-spend.js";
import { storageSpaceLimits } from "./cid-blob-storage.js";
import { missingDiagnosticSettings } from "../routes/diagnostic-logs.js";
import { paymentGateSettings } from "../middleware/x402-gate.js";
import { missingCarrierSettings } from "../routes/carrier.js";
import { missingLobSettings } from "../routes/lob.js";

const unset = (name: string): boolean => (process.env[name] ?? "").trim() === "";

export function missingSettingsThatRefuse(): string[] {
  const missing = new Set<string>(missingServerSpendSettings());
  const storage = storageSpaceLimits();
  if (!storage.ok) for (const name of storage.missing) missing.add(name);
  for (const name of missingDiagnosticSettings()) missing.add(name);
  const payments = paymentGateSettings();
  if (payments.enabled && !payments.recipient) {
    missing.add(payments.mppSecret && (process.env.TEMPO_RECIPIENT ?? "").trim() !== "" ? "TEMPO_RECIPIENT" : "PCC_TREASURY_ADDRESS");
  }
  for (const name of ["LIT_API_KEY", "COINBASE_APP_ID", "EASYPOST_WEBHOOK_SECRET", "LOB_WEBHOOK_SECRET"]) if (unset(name)) missing.add(name);
  if (unset("DEPLOYER_PRIVATE_KEY") && unset("PCC_GATEWAY_PRIVATE_KEY")) missing.add("DEPLOYER_PRIVATE_KEY");
  // The gates list what they need with a reason in brackets; the line keeps the name.
  for (const need of [...missingCarrierSettings(), ...missingLobSettings()]) missing.add(need.split(" (")[0]);
  return [...missing].sort();
}

/** Writes the one line of the start. */
export function logMissingSettings(log: { info(message: string): unknown; warn(message: string): unknown }): void {
  const missing = missingSettingsThatRefuse();
  if (missing.length === 0) log.info("[settings] No setting that a route needs is missing.");
  else log.warn(`[settings] Missing, so their routes answer 503: ${missing.join(", ")}.`);
}
