import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseInput, reference } from './reference.mjs';

// xorshift32; its state and consumption order are part of this corpus version.
export const SEED = 0x50434331;
const vectorFile = new URL('./vectors.jsonl', import.meta.url);

export function generateVectors() {
  const vectors = [];
  const ids = new Set();
  const add = (id, raw, stage = 'serialize') => {
    if (ids.has(id)) throw new Error('Repeated vector id: ' + id);
    ids.add(id);
    const input = Buffer.from(raw).toString('base64');
    let expected;
    try {
      expected = { utf8: Buffer.from(reference(parseInput(input)), 'utf8').toString('base64') };
    } catch {
      expected = { error: true };
    }
    if (stage === 'parse' && !expected.error) throw new Error('Parse vector must fail: ' + id);
    vectors.push({ id, stage, input, expected });
  };
  const value = (id, item) => add(id, JSON.stringify(item));

  for (const [id, raw] of [
    ['null', 'null'], ['false', 'false'], ['true', 'true'],
    ['empty-string', '""'], ['empty-object', '{}'], ['empty-array', '[]'],
    ['whitespace', ' \n { "z" : [ true , null ], "a" : 0 } \t'],
    ['recursive-order', '{"z":{"y":2,"a":1},"a":[{"z":false,"a":true},null]}'],
    ['numeric-members', '{"9":9,"2":2,"10":10,"01":1,"0":0,"-1":-1}'],
    ['numeric-members-nested', '{"outer":{"11":11,"3":3,"20":20,"2":2}}'],
    ['prototype-member', '{"z":true,"__proto__":{"z":false,"a":null},"a":0}'],
    ['prototype-member-nested', '[{"constructor":{"prototype":false},"__proto__":null}]'],
    ['same-member-different-objects', '{"a":{"x":1},"b":{"x":2}}'],
    ['empty-member', '{"z":0,"":true,"a":null}'],
    ['escaped-member', '{"z":0,"\\u0061":1,"b":2}'],
    ['array-order', '[3,2,1,0,-1]'],
    ['array-mixed', '[null,false,true,"",{},[],{"z":0,"a":1}]'],
    ['array-nested', '[[[null]],[[false,true]],[],[{}]]'],
    ['negative-zero', '-0'], ['negative-zero-decimal', '-0.0'],
    ['integer-decimal', '4.000'], ['integer-exponent', '4e0'],
    ['fraction-exponent', '12.5e-2'], ['leading-exponent-zero', '1e-07'],
    ['positive-exponent-sign', '1e+2'], ['long-fraction', '0.1234567890123456789012345'],
    ['safe-integer-upper', '9007199254740991'], ['safe-integer-lower', '-9007199254740991'],
    ['unsafe-integer-upper', '9007199254740992'], ['unsafe-integer-lower', '-9007199254740992'],
    ['unsafe-rounded-integer', '9007199254740993'], ['unsafe-exponent', '1e21'],
    ['unsafe-large-finite', '1.7976931348623157e308'],
    ['nonfinite-positive', '1e400'], ['nonfinite-negative', '-1e400'],
    ['unsafe-member', '{"a":9007199254740992}'], ['unsafe-array', '[0,-9007199254740992]'],
    ['nonfinite-member', '{"a":1e400}'], ['nonfinite-array', '[1,-1e400]'],
    ['smallest-subnormal', '5e-324'], ['negative-smallest-subnormal', '-5e-324'],
    ['subnormal-rounded', '2e-324'], ['smallest-normal', '2.2250738585072014e-308'],
    ['fixed-fraction-boundary', '0.000001'], ['exponent-fraction-boundary', '0.0000001'],
    ['fraction-rounding', '333333333.33333329'], ['decimal-rounding', '4.50'],
    ['exponent-fraction', '1.234567890123456e-20'],
    ['lone-high-surrogate', '"\\ud800"'], ['lone-low-surrogate', '"\\udfff"'],
    ['lone-surrogate-members', '{"\\udfff":0,"\\ud800":1,"z":2}'],
    ['paired-surrogates', '"\\ud83d\\ude80"'],
    ['surrogate-sequence', '"\\ud800a\\udfff\\ud83d\\ude80"'],
  ]) add(id, raw);

  value('ascii-escapes', '"\\/\b\f\n\r\t');
  value('controls', Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join(''));
  value('unicode-values', ['é', 'e\u0301', '\u2028', '\u2029', '\ufeff', '\uffff', '🚀', '𐀀']);
  value('unicode-member-order', Object.fromEntries(['\ue000', '𐀀', '\uffff', '🚀', 'é', 'e\u0301', '\u2028', 'a'].map((member, i) => [member, i])));
  value('control-member-order', Object.fromEntries(['\r', '\n', '\t', '\u0000', '\\', '"', '/'].map((member, i) => [member, i])));
  value('case-member-order', { z: 0, a: 1, Z: 2, A: 3, _: 4 });
  value('unicode-normalization-distinct', { 'é': 'composed', 'e\u0301': 'decomposed' });
  value('long-string', 'ab\n🚀'.repeat(64));
  value('wide-object', Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['member' + (31 - i), i])));
  let nested = { z: [], a: null };
  for (let i = 0; i < 24; i++) nested = { z: [nested], a: i };
  value('deep-object-array', nested);
  value('agent-card-basic', {
    url: 'https://example.test/agent',
    protocolVersion: '0.3.0',
    capabilities: { streaming: true, pushNotifications: false },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['application/json'],
  });
  value('agent-card-unicode', {
    url: 'https://example.test/capture',
    description: 'Capture\n🚀',
    capabilities: { extensions: [{ uri: 'https://example.test/extension', required: false }], streaming: false },
    supportsAuthenticatedExtendedCard: false,
  });

  let state = SEED;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const strings = ['', 'plain', 'é', 'e\u0301', '🚀', '\u2028', '\u0000', 'quote"slash\\', '\ud800', '\udfff'];
  const numbers = [0, -0, 1, -1, 0.125, -3.25, 1e-7, 0.000001, 5e-324, 9007199254740991];
  const members = ['z', 'a', '10', '2', '01', '', '__proto__', 'é', 'e\u0301', '\ue000', '𐀀', '\ud800'];
  const tree = (depth) => {
    const choice = next() % (depth ? 7 : 5);
    if (choice === 0) return null;
    if (choice === 1) return Boolean(next() & 1);
    if (choice === 2) return numbers[next() % numbers.length];
    if (choice === 3 || choice === 4) return strings[next() % strings.length];
    if (choice === 5) return Array.from({ length: next() % 5 }, () => tree(depth - 1));
    const object = Object.create(null);
    const count = next() % 6;
    for (let i = 0; i < count; i++) object[members[next() % members.length]] = tree(depth - 1);
    return object;
  };
  for (let i = 0; i < 120; i++) {
    // Alternating envelopes guarantee nested containers as well as primitives.
    const generated = tree(4);
    value('seeded-' + String(i).padStart(3, '0'), i % 3 === 0 ? { z: generated, a: [tree(2), tree(1)] } : generated);
  }

  for (const [id, raw] of [
    ['parse-repeated-member', '{"a":1,"a":2}'],
    ['parse-repeated-member-nested', '{"outer":{"a":1,"a":2}}'],
    ['parse-repeated-member-array', '[{"a":1,"a":2}]'],
    ['parse-repeated-member-escaped', '{"a":1,"\\u0061":2}'],
    ['parse-repeated-prototype-member', '{"__proto__":null,"__proto__":false}'],
    ['parse-repeated-empty-member', '{"":0,"":1}'],
  ]) add(id, raw, 'parse');
  for (const [id, bytes] of [
    ['parse-utf8-isolated-continuation', [0x22, 0x80, 0x22]],
    ['parse-utf8-truncated', [0x22, 0xe2, 0x82, 0x22]],
    ['parse-utf8-overlong', [0x22, 0xc0, 0xaf, 0x22]],
    ['parse-utf8-surrogate', [0x22, 0xed, 0xa0, 0x80, 0x22]],
    ['parse-utf8-out-of-range', [0x22, 0xf4, 0x90, 0x80, 0x80, 0x22]],
    ['parse-utf8-invalid-member', [0x7b, 0x22, 0xff, 0x22, 0x3a, 0x30, 0x7d]],
  ]) add(id, Buffer.from(bytes), 'parse');
  return vectors.map((vector) => JSON.stringify(vector)).join('\n') + '\n';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const output = generateVectors();
  if (process.argv.includes('--check')) {
    if (!readFileSync(vectorFile).equals(Buffer.from(output))) {
      process.stderr.write('vectors.jsonl differs from the fixed-seed generator\n');
      process.exitCode = 1;
    }
  } else if (process.argv.includes('--write')) writeFileSync(vectorFile, output);
  else process.stdout.write(output);
}
