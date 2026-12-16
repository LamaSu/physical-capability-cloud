export type Outcome = { utf8: string } | { error: true };
export interface Vector {
  id: string;
  stage: 'serialize' | 'parse';
  input: string;
  expected: Outcome;
}
export type Serializer = (value: unknown) => unknown;
export const copies: readonly string[];
export function loadVectors(): Vector[];
export function outcome(serialize: Serializer, value: unknown): Outcome | { invalid: string };
export function departuresFor(serialize: Serializer): string[];
export function assertDepartureIds(copy: string, observed: string[], current: string[], first: string[], vectorIds: string[]): void;
export function compare(copy: string, serialize: Serializer): void;
