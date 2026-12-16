import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parseInput } from './reference.mjs';

export const copies = Object.freeze([
  'spec', 'spec-primordials', 'npm-canonicalize', 'touchstone-exact',
  'verifier-capture', 'workflow', 'dashboard-operator-capture', 'dashboard-pcc-ui',
  'pcc-node-announcement', 'pcc-node-log-capture', 'aggregator-receipt',
]);

export function loadVectors() {
  const text = readFileSync(new URL('./vectors.jsonl', import.meta.url), 'utf8');
  if (!text.endsWith('\n') || text.includes('\r')) throw new Error('vectors must use LF with a final newline');
  const vectors = text.trimEnd().split('\n').map(line => JSON.parse(line));
  const ids = new Set();
  for (const vector of vectors) {
    if (typeof vector.id !== 'string' || ids.has(vector.id)) throw new Error('missing or repeated vector id');
    ids.add(vector.id);
    if (!['serialize', 'parse'].includes(vector.stage)) throw new Error(`unknown stage: ${vector.id}`);
    if (!isDeepStrictEqual(vector.expected, { error: true }) &&
        !(Object.keys(vector.expected).length === 1 && typeof vector.expected.utf8 === 'string')) {
      throw new Error(`invalid expected outcome: ${vector.id}`);
    }
  }
  return vectors;
}

export function outcome(serialize, value) {
  let result;
  try {
    result = serialize(value);
  } catch {
    return { error: true };
  }
  if (typeof result === 'string' || result instanceof Uint8Array) {
    return { utf8: Buffer.from(result).toString('base64') };
  }
  // Returning undefined (or another non-text value) is not a refusal.
  return { invalid: typeof result };
}

export function departuresFor(serialize) {
  return loadVectors().filter(vector => vector.stage === 'serialize' &&
    !isDeepStrictEqual(outcome(serialize, parseInput(vector.input)), vector.expected))
    .map(vector => vector.id).sort();
}

function readIds(copy, first = false) {
  const text = readFileSync(new URL(`./departures/${first ? 'first/' : ''}${copy}.txt`, import.meta.url), 'utf8');
  if (text !== '' && (!text.endsWith('\n') || text.includes('\r'))) {
    throw new Error(`${copy}: departure lists must use LF with a final newline`);
  }
  return text === '' ? [] : text.slice(0, -1).split('\n');
}

export function assertDepartureIds(copy, observed, current, first, vectorIds) {
  for (const [label, ids] of [['current', current], ['first', first]]) {
    if (!isDeepStrictEqual(ids, [...new Set(ids)].sort())) {
      throw new Error(`${copy}: ${label} departure ids must be sorted and unique`);
    }
    for (const id of ids) {
      if (!vectorIds.includes(id)) throw new Error(`${copy}: unknown serializer vector ${id}`);
    }
  }
  const added = current.filter(id => !first.includes(id));
  if (added.length) throw new Error(`${copy}: departure list may only shrink; added ${added.join(', ')}`);
  const unlisted = observed.filter(id => !current.includes(id));
  const stale = current.filter(id => !observed.includes(id));
  if (unlisted.length || stale.length) {
    throw new Error(`${copy}: unlisted departures: ${unlisted.join(', ') || '(none)'}; ` +
      `listed ids that now conform: ${stale.join(', ') || '(none)'}`);
  }
}

export function compare(copy, serialize) {
  if (!copies.includes(copy)) throw new Error(`unknown canonical JSON copy: ${copy}`);
  const ids = loadVectors().filter(vector => vector.stage === 'serialize').map(vector => vector.id);
  assertDepartureIds(copy, departuresFor(serialize), readIds(copy), readIds(copy, true), ids);
}
