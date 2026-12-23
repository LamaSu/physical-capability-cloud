import React from "react";
import { GlassPanel } from "@pcc/ui";
import { onIdentityChange } from "../../stores/auth-store.js";
import type { InboxLoadError } from "../../lib/inbox/inbox-model.js";
import {
  createOpenOffersSource,
  type OpenOffersItem,
  type OpenOffersLoadResult,
  type OpenOffersSource,
} from "../../lib/inbox/open-offers-source.js";

const defaultSource = createOpenOffersSource();
const ERROR_COPY: Record<InboxLoadError, string> = {
  sign_in: "Sign in to see your inbox.",
  sign_in_wallet: "Sign in with your wallet to see your inbox.",
  unavailable: "Your inbox could not be read just now, so nothing is shown. Try again shortly.",
  failed: "Your inbox could not be read.",
};
const STATE_COPY = {
  empty: "No open offers match your kernels right now.",
  source_unavailable: "Open offers could not be read, so none are shown.",
  no_kernels: "You have no kernels, so no offers can match.",
};
const reported = (value: string | number | null) => value ?? "not reported";
const required = (value: boolean | null) => value === null ? "not reported" : value ? "required" : "not required";

function OfferCard({ item }: { item: OpenOffersItem }) {
  const requirements = item.evidence.requirements;
  return (
    <GlassPanel padding="md" className="space-y-3">
      <h3 className="text-sm font-medium text-white/80 break-words min-w-0">{item.title ?? "Open offer"}</h3>
      <div className="space-y-1 text-xs text-white/50 break-words">
        <p>Capability: {reported(item.capabilityType)}</p>
        {requirements ? <>
          <p>Evidence events: {requirements.eventsRequired.length ? requirements.eventsRequired.join(", ") : "none required"}</p>
          <p>Photos: {required(requirements.photosRequired)}; raw data: {required(requirements.rawDataRequired)}; chain of custody: {required(requirements.chainOfCustody)}</p>
          <p>Required evidence tier: {reported(requirements.tierRequired)}</p>
        </> : <p>Evidence requirements: not reported</p>}
        <p>Evidence assurance tier: {reported(item.evidence.assuranceTier)}</p>
        <p>Assurance tier: {reported(item.assuranceTier)}</p>
      </div>
      <div className="flex flex-wrap gap-3 text-xs text-white/40">
        <span>Accept by: {reported(item.acceptBy)}</span>
        <span>Deadline: {reported(item.deadline)}</span>
      </div>
      <p className="text-xs text-white/50">{item.claimAllowed ? "You can claim this from the API" : item.claimReason}</p>
    </GlassPanel>
  );
}

export function OpenOffersPanel({ source = defaultSource }: { source?: OpenOffersSource }) {
  const [result, setResult] = React.useState<OpenOffersLoadResult | null>(null);
  React.useEffect(() => {
    let controller: AbortController | undefined;
    const read = async () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      setResult(null);
      try {
        const loaded = await source.load(current.signal);
        if (!current.signal.aborted) setResult(loaded);
      } catch {
        if (!current.signal.aborted) setResult({ ok: false, error: "unavailable" });
      }
    };
    const stop = onIdentityChange(() => { void read(); });
    void read();
    return () => {
      stop();
      controller?.abort();
    };
  }, [source]);

  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium text-white/70">Open offers for your kernels</h2>
      {result === null && <GlassPanel padding="md"><p className="text-sm text-white/40">Loading open offers...</p></GlassPanel>}
      {result !== null && !result.ok && <GlassPanel padding="md"><p role="status" className="text-sm text-gold-300/80">{ERROR_COPY[result.error]}</p></GlassPanel>}
      {result?.ok && <>
        {result.state === "listed" ? result.items.map((item) => <OfferCard key={item.id} item={item} />) :
          <GlassPanel padding="md"><p className="text-sm text-white/40">{STATE_COPY[result.state]}</p></GlassPanel>}
        {result.notMatched > 0 && <p className="text-xs text-white/50">{result.notMatched} open offers need a capability none of your kernels offers.</p>}
      </>}
    </section>
  );
}
