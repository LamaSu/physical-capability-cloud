import type { RoleTagKey } from "../payouts.js";
import type { RefusalCode } from "./refusals.js";

// Synthetic amounts produced by compileEconomics and checked by economics-illustrative.test.ts.
type IllustrativeCase =
  | {
      readonly id: string;
      readonly title: string;
      readonly gross: string;
      readonly parties: readonly { readonly id: string; readonly label: string; readonly role: RoleTagKey | null }[];
      readonly amounts: readonly { readonly partyId: string; readonly amount: string }[];
    }
  | { readonly id: string; readonly title: string; readonly refusal: RefusalCode };

export const ILLUSTRATIVE_ECONOMICS = [
  {
    id: "two-party",
    title: "One job paid to its operator",
    gross: "100000000",
    parties: [
      { id: "buyer", label: "Buyer", role: null },
      { id: "operator", label: "Operator", role: "operator" },
    ],
    amounts: [{ partyId: "operator", amount: "100000000" }],
  },
  {
    id: "nested",
    title: "A licence distribution and verification",
    gross: "100000000",
    parties: [
      { id: "buyer", label: "Buyer", role: null },
      { id: "model-author", label: "Model author", role: "model-author" },
      { id: "dataset-contributor", label: "Dataset contributor", role: "dataset-contributor" },
      { id: "verifier", label: "Verifier", role: "verifier" },
      { id: "operator", label: "Operator", role: "operator" },
    ],
    amounts: [
      { partyId: "dataset-contributor", amount: "300000" },
      { partyId: "model-author", amount: "2700000" },
      { partyId: "operator", amount: "92000000" },
      { partyId: "verifier", amount: "5000000" },
    ],
  },
  {
    id: "plain-party",
    title: "An operator shares with a hardware designer",
    gross: "50000000",
    parties: [
      { id: "buyer", label: "Buyer", role: null },
      { id: "operator", label: "Operator", role: "operator" },
      { id: "hardware-designer", label: "Hardware designer", role: null },
    ],
    amounts: [
      { partyId: "hardware-designer", amount: "1000000" },
      { partyId: "operator", amount: "49000000" },
    ],
  },
  {
    id: "rounding-share",
    title: "Whole base units before the residual",
    gross: "10000001",
    parties: [
      { id: "buyer", label: "Buyer", role: null },
      { id: "upstream-licensor", label: "Upstream licensor", role: "model-author" },
      { id: "residual-party", label: "Residual party", role: "operator" },
    ],
    amounts: [
      { partyId: "residual-party", amount: "6667001" },
      { partyId: "upstream-licensor", amount: "3333000" },
    ],
  },
  {
    id: "rounding-tie",
    title: "An exact half: the extra unit goes to the share, not the residual",
    gross: "10000001",
    parties: [
      { id: "buyer", label: "Buyer", role: null },
      { id: "upstream-licensor", label: "Upstream licensor", role: "model-author" },
      { id: "residual-party", label: "Residual party", role: "operator" },
    ],
    amounts: [
      { partyId: "residual-party", amount: "5000000" },
      { partyId: "upstream-licensor", amount: "5000001" },
    ],
  },
  {
    id: "rounding-thirds",
    title: "Equal weights with a deterministic extra unit",
    gross: "100",
    parties: [
      { id: "buyer", label: "Buyer", role: null },
      { id: "member-a", label: "Member A", role: null },
      { id: "member-b", label: "Member B", role: null },
      { id: "member-c", label: "Member C", role: null },
    ],
    amounts: [
      { partyId: "member-a", amount: "34" },
      { partyId: "member-b", amount: "33" },
      { partyId: "member-c", amount: "33" },
    ],
  },
  {
    id: "refused-licence-payment",
    title: "A required licence payment is missing",
    refusal: "LICENSE_PAYMENT_MISSING",
  },
  {
    id: "refused-remainder",
    title: "A remainder has no recipient",
    refusal: "UNALLOCATED_REMAINDER",
  },
  {
    id: "refused-over-allocated",
    title: "Fixed payments exceed the job amount",
    refusal: "OVER_ALLOCATED",
  },
] as const satisfies readonly IllustrativeCase[];
