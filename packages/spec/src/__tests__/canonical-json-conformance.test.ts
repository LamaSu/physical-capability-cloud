import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '../util/canonical.js';
import { canonicalJson } from '../onboarding/primordials.js';
import { assertDepartureIds, compare, copies, loadVectors } from '../../conformance/compare.mjs';
// @ts-expect-error The corpus generator is a test-only JavaScript module.
import { generateVectors } from '../../conformance/generate.mjs';

const conformance = new URL('../../conformance/', import.meta.url);

// Evaluate the shipped declarations, including pcc-ui's real dataAt helper.
// The AST locates declarations without pinning surrounding page or kit bytes.
function browserSerializer(path: string, name: string, dependencies: string[] = []): (value: unknown) => string {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const script = path.endsWith('.html')
    ? [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]).join('\n')
    : source;
  const ast = ts.createSourceFile(path, script, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const declarations = new Map<string, string>();
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name) declarations.set(node.name.text, node.getText(ast));
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const code = [...dependencies, name].map(id => {
    const declaration = declarations.get(id);
    if (!declaration) throw new Error(`shipped function ${id} missing from ${path}`);
    return declaration;
  }).join('\n');
  return new Function(`${code}\nreturn ${name};`)() as (value: unknown) => string;
}

describe('canonical-json-conformance', () => {
  it('spec canonicalize runs every serializer vector', () => compare('spec', canonicalize));
  it('spec primordials runs every serializer vector', () => compare('spec-primordials', canonicalJson));
  it('operator capture runs every serializer vector', () => compare('dashboard-operator-capture',
    browserSerializer('../../../../apps/dashboard/public/operator-capture.html', 'canonicalJSON')));
  it('pcc-ui runs every serializer vector', () => compare('dashboard-pcc-ui',
    browserSerializer('../../../../apps/dashboard/public/ui-kit/v1/pcc-ui.js', 'canonicalJson', ['dataAt'])));

  it('regenerates exactly the checked-in vector bytes from the fixed seed', () => {
    const generated = Buffer.from(generateVectors(), 'utf8');
    expect(generated).toEqual(readFileSync(new URL('vectors.jsonl', conformance)));
  });

  it('rejects parse-stage inputs before serializer comparison', async () => {
    // @ts-expect-error The oracle is a test-only JavaScript module.
    const { parseInput } = await import('../../conformance/reference.mjs');
    const vectors = loadVectors().filter(vector => vector.stage === 'parse');
    expect(vectors.length).toBeGreaterThan(0);
    for (const vector of vectors) {
      expect(vector.expected).toEqual({ error: true });
      expect(() => parseInput(vector.input), vector.id).toThrow();
    }
  });

  it('freezes the first departure lists for all eleven copies', () => {
    const directory = new URL('departures/first/', conformance);
    const files = readdirSync(directory).sort();
    expect(files).toEqual(copies.map(copy => `${copy}.txt`).sort());
    const hash = createHash('sha256');
    for (const file of files) hash.update(file + '\0').update(readFileSync(new URL(file, directory))).update('\0');
    expect(hash.digest('hex')).toBe('37aeec23b91c302b246cf8804bcc3d11ece44c584af89b9c552d547a15d0bcb3');
  });

  it('fails for missing, stale, growing, unknown and duplicate departures', () => {
    const check = (observed: string[], current: string[], first: string[], ids = ['a', 'b']) =>
      assertDepartureIds('test', observed, current, first, ids);
    expect(() => check(['a'], [], ['a'])).toThrow(/unlisted/);
    expect(() => check([], ['a'], ['a'])).toThrow(/now conform/);
    expect(() => check(['b'], ['b'], ['a'])).toThrow(/only shrink/);
    expect(() => check(['a'], ['a'], ['a'], [])).toThrow(/unknown/);
    expect(() => check(['a'], ['a', 'a'], ['a'])).toThrow(/sorted and unique/);
    expect(() => check([], [], ['a'])).not.toThrow();
  });
});
