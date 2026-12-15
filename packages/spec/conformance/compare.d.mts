export type Rule = "number-not-finite" | "number-too-large" | "lone-surrogate"
  | "utf8-malformed" | "byte-order-mark" | "repeated-name" | "not-json";
export type Result = { canonical: string; refused?: never } | { refused: Rule; canonical?: never };
export type Vector = { id: string; group: string; sha256?: string }
  & ({ text: string; hex?: never } | { hex: string; text?: never }) & Result;
export type Implementation = (value: any) => unknown;
export const conformanceDir: string;
export const repoRoot: string;
export const names: readonly string[];
export const randomGroups: readonly string[];
export const rfcNumbers: readonly (readonly [string, string])[];
export const rfcSamples: readonly { text: string; printed: string }[];
export const edges: readonly string[];
export function generate(options?: { full?: boolean }): string;
export function needsHash(vector: Vector): boolean;
export function reference(input: string | Uint8Array): Result;
export function parseInput(input: string | Uint8Array): unknown;
export function canonicalText(value: unknown): string;
export function loadVectors(): Vector[];
export function loadDepartures(name: string, first?: boolean): string[];
export function parseVector(vector: Vector): any;
export function isDeparture(vector: Vector, implementation: Implementation): boolean;
export function compareVectors(vectors: readonly Vector[], implementation: Implementation): string[];
export function assertDepartures(name: string, implementation: Implementation, vectors?: readonly Vector[]): string[];
export function dashboardCopy(name: string): Implementation;
