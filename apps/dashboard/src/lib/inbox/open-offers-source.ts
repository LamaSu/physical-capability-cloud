import type { OperatorWorkDTO, OperatorWorkItem } from "@pcc/spec";
import { authorizedFetch } from "../authorized-fetch.js";
import { clampText, type InboxLoadError } from "./inbox-model.js";

export interface OpenOffersItem {
  id: string;
  capabilityType: string | null;
  title: string | null;
  evidence: Pick<OperatorWorkItem["evidence"], "requirements" | "assuranceTier">;
  assuranceTier: OperatorWorkItem["assuranceTier"];
  acceptBy: string | null;
  deadline: string | null;
  claimAllowed: boolean;
  claimReason: string | null;
}

export type OpenOffersLoadResult =
  | { ok: true; state: "listed" | "empty" | "source_unavailable" | "no_kernels"; items: OpenOffersItem[]; notMatched: number }
  | { ok: false; error: InboxLoadError };

export interface OpenOffersSource {
  load(signal?: AbortSignal): Promise<OpenOffersLoadResult>;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";
const tier = (value: unknown): OperatorWorkItem["assuranceTier"] => value === 0 || value === 1 || value === 2 || value === 3 ? value : null;
const booleanOrNull = (value: unknown): boolean | null => typeof value === "boolean" ? value : null;

function offerItem(item: OperatorWorkItem, claim: OperatorWorkItem["actions"][number]): OpenOffersItem {
  const evidence = record(item.evidence) ? item.evidence : null;
  const requirements = record(evidence?.requirements) ? evidence.requirements : null;
  return {
    id: clampText(item.id, 200)!,
    capabilityType: clampText(item.capabilityType, 80),
    title: clampText(item.title, 200),
    evidence: {
      assuranceTier: tier(evidence?.assuranceTier),
      requirements: requirements ? {
        eventsRequired: Array.isArray(requirements.eventsRequired)
          ? requirements.eventsRequired.map((event) => clampText(event, 200)).filter((event): event is string => event !== null)
          : [],
        photosRequired: booleanOrNull(requirements.photosRequired),
        rawDataRequired: booleanOrNull(requirements.rawDataRequired),
        chainOfCustody: booleanOrNull(requirements.chainOfCustody),
        tierRequired: tier(requirements.tierRequired),
      } : null,
    },
    assuranceTier: tier(item.assuranceTier),
    acceptBy: clampText(item.acceptBy, 80),
    deadline: clampText(item.deadline, 80),
    claimAllowed: claim.allowed === true,
    claimReason: clampText(claim.reasonIfNot, 200),
  };
}

export function createOpenOffersSource(deps: {
  fetch?: (path: string, init?: RequestInit) => Promise<{ status: number; json(): Promise<unknown> }>;
} = {}): OpenOffersSource {
  const fetch = deps.fetch ?? authorizedFetch;
  return {
    async load(signal) {
      if (signal?.aborted) return { ok: false, error: "unavailable" };
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancel!: () => void;
      const timeout = new Promise<OpenOffersLoadResult>((resolve) => {
        cancel = () => {
          clearTimeout(timer);
          controller.abort();
          resolve({ ok: false, error: "unavailable" });
        };
        timer = setTimeout(cancel, 20_000);
      });
      signal?.addEventListener("abort", cancel, { once: true });
      const read = async (): Promise<OpenOffersLoadResult> => {
        try {
          let requests = 0;
          for (let restart = 0; restart <= 2; restart++) {
            if (requests >= 10) return { ok: false, error: "unavailable" };
            const items: OpenOffersItem[] = [];
            let notMatched = 0;
            let offset = 0;
            let snapshot: string | undefined;
            let listChanged = false;
            for (let page = 0; requests < 10; page++) {
              if (controller.signal.aborted) return { ok: false, error: "unavailable" };
              const path = `/api/operator/work?limit=200&offset=${offset}` +
                (page === 0 ? "" : `&snapshot=${encodeURIComponent(snapshot!)}`);
              requests++;
              const res = await fetch(path, { signal: controller.signal });
              if (controller.signal.aborted) return { ok: false, error: "unavailable" };
              if (res.status === 401) return { ok: false, error: "sign_in" };
              if (res.status === 503) return { ok: false, error: "unavailable" };
              if (res.status === 403) {
                const body = await res.json();
                return { ok: false, error: record(body) && body.error === "identity_unverified" ? "sign_in_wallet" : "failed" };
              }
              if (res.status === 409) {
                const body = await res.json();
                if (!record(body) || body.error !== "list_changed") return { ok: false, error: "failed" };
                listChanged = true;
                break;
              }
              if (res.status !== 200) return { ok: false, error: "failed" };
              const body = await res.json();
              if (!record(body) || body.schemaId !== "pcc.operator-work/v1" || !Array.isArray(body.items)) return { ok: false, error: "failed" };
              const dto = body as unknown as OperatorWorkDTO;
              if (dto.sources?.job_offer?.state !== "read") return { ok: true, state: "source_unavailable", items: [], notMatched: 0 };
              if (Array.isArray(dto.kernels) && dto.kernels.length === 0) return { ok: true, state: "no_kernels", items: [], notMatched: 0 };
              if (page === 0) snapshot = dto.snapshot;
              for (const value of dto.items) {
                if (!record(value) || value.source !== "job_offer" || value.phase !== "offered") continue;
                const claim = Array.isArray(value.actions) ? value.actions.find((action) => record(action) && action.op === "claim") : undefined;
                if (!claim || !Array.isArray(claim.kernelIds) || claim.kernelIds.length === 0) { notMatched++; continue; }
                if (typeof value.id === "string") items.push(offerItem(value as unknown as OperatorWorkItem, claim));
              }
              if (!dto.truncated || typeof dto.nextOffset !== "number") break;
              if (typeof snapshot !== "string") return { ok: false, error: "failed" };
              offset = dto.nextOffset;
            }
            if (!listChanged) return { ok: true, state: items.length ? "listed" : "empty", items, notMatched };
          }
          return { ok: false, error: "unavailable" };
        } catch {
          return { ok: false, error: "unavailable" };
        }
      };
      try {
        return await Promise.race([read(), timeout]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      }
    },
  };
}
