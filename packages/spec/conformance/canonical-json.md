# Canonical JSON conformance

One corpus exercises eleven shipped serializers. This change records their existing
behavior; it does not change the canonical form any product emits. PR 887's head
could not be fetched in the implementation environment, so these files were written
from the brief.

| Copy / departure file stem | Shipped function and file | Owning test package |
| --- | --- | --- |
| `spec` | `canonicalize`, `packages/spec/src/util/canonical.ts` | spec |
| `spec-primordials` | `canonicalJson`, `packages/spec/src/onboarding/primordials.ts` | spec |
| `npm-canonicalize` | default export of the installed `canonicalize` package, used by `packages/a2a-signing/src/sign-card.ts` and `verify-card.ts` | a2a-signing |
| `touchstone-exact` | `canonicalize`, `packages/touchstone/src/verifier-exact.ts` | touchstone |
| `verifier-capture` | `canonicalJSON`, `packages/verifier/src/capture/verifier.ts` | verifier |
| `workflow` | `canonicalJSON`, `packages/workflow/src/shared/canonical-json.ts` | workflow |
| `dashboard-operator-capture` | `canonicalJSON`, `apps/dashboard/public/operator-capture.html` | spec |
| `dashboard-pcc-ui` | `canonicalJson`, `apps/dashboard/public/ui-kit/v1/pcc-ui.js` | spec |
| `pcc-node-announcement` | `_announcement_payload`, `packages/pcc-node/pcc_node/crypto.py` | pcc-node |
| `pcc-node-log-capture` | `canonicalize`, `packages/pcc-node/pcc_node/log_capture.py` | pcc-node |
| `aggregator-receipt` | `canonicalReceiptBody`, `packages/aggregator/src/receipt-signer.ts` | aggregator |

Each TypeScript package has a `canonical-json-conformance.test.ts` in its test
directory; Python uses `packages/pcc-node/tests/test_canonical_json_conformance.py`.
Browser functions are private declarations: the spec test finds their declarations
in the shipped source with the TypeScript parser and evaluates that actual text,
including pcc-ui's real `dataAt` helper. It does not maintain a replacement
serializer or pin the surrounding page's bytes. The Python announcement test calls
the real `_announcement_payload` for every serializer vector, including non-dict
values that it refuses. It never substitutes `json.dumps` for that function.

## Form and input boundary

The reference form applies to parsed JSON trees: recursively sort member names by
UTF-16 code units, preserve array order, emit no whitespace, preserve null, and
use ECMAScript string escaping and binary64 number formatting. Negative zero
becomes `0`. Nonfinite numbers and integers outside the safe range
`[-9007199254740991, 9007199254740991]` are refused, following spec's number policy.
An escaped lone surrogate is accepted and emitted as a JSON escape; it must not
be encoded directly as malformed UTF-8. Unicode is not normalized.

`reference.mjs` is an independent test oracle. It imports no product serializer.
The corpus covers transportable JSON inputs, rather than JavaScript-only values
such as functions, undefined, cyclic objects, accessors or sparse arrays; existing
package tests cover those boundaries.

`vectors.jsonl` contains 197 LF-terminated JSON records: 185 serializer vectors
and 12 parse-stage vectors. Each record has:

- `id`: stable identifier used by departure lists.
- `stage`: `serialize` or `parse`.
- `input`: base64 of the original JSON input bytes, preserving numeric spelling,
  repeated members and malformed UTF-8 without changing the JSONL container.
- `expected`: either `{ "utf8": "<base64 canonical bytes>" }` or `{ "error": true }`.

TypeScript parses serializer inputs as ECMAScript JSON, whose numbers are binary64.
Python uses native `json.loads` semantics (integers remain arbitrary precision;
fractional and exponent tokens become floats). Differences in the resulting
serializer bytes are departures. Refusals are compared by outcome, without
depending on exception classes or messages. Returning a non-text value is not
a refusal. Python log output is encoded as strict UTF-8 before byte comparison.

Repeated object member names and malformed UTF-8 belong **only to the parse
stage**. Ordinary JSON parsers discard earlier repeated members; permissive
UTF-8 decoders replace malformed bytes. Comparing a serializer after either
transformation would conceal what the raw input contained. These 12 vectors
are excluded from all eleven serializer comparisons. The separate JS and Python
parse-stage tests require strict UTF-8 and reject repeated decoded member names,
including escaped spellings and names repeated in nested objects. This is a test
input boundary, not a claim that product parsers already reject these inputs.

## Generation and departures

`generate.mjs` combines explicit boundary cases with 120 xorshift32-generated
trees, starting from the fixed seed `0x50434331`. It has no clock, randomness,
network or product-code dependency. Its default stdout is the complete JSONL
byte stream. `--write` replaces `vectors.jsonl`; `--check` compares the bytes.
The spec test calls the generator afresh and compares its UTF-8 bytes to the committed file.

`departures/<copy>.txt` is a sorted, unique list of currently differing serializer
vector ids, one per LF-terminated line (an empty file means full conformance).
Every own-package test runs all 185 serializer vectors and requires its observed
departures to equal that file exactly. Both an unlisted departure and a listed
vector that now conforms fail. When a serializer improves, remove the newly
conforming ids from its current list in that change.

`departures/first/` freezes the eleven initial lists. Current lists must be
subsets of these first lists, and all ids must identify serializer vectors.
The spec test pins the aggregate SHA-256 of the first filenames and bytes,
preventing an expanded first list from silently permitting new departures.
The tests also exercise the missing, stale, added and malformed-list failures.
Only files in this conformance set are byte-pinned. Keep the first lists frozen;
new vectors must conform for every copy unless a separately reviewed corpus
version explicitly establishes a new baseline.

## Verify

Run these commands from the repository root:

```sh
pnpm --filter '@pcc/spec...' --filter '@pcc/verifier...' --filter '@pcc/a2a-signing...' --filter '@pcc/touchstone...' --filter '@pcc/workflow...' --filter '@pcc/aggregator...' build
node packages/spec/conformance/generate.mjs --check
pnpm -r --workspace-concurrency=1 --filter '@pcc/spec' --filter '@pcc/verifier' --filter '@pcc/a2a-signing' --filter '@pcc/touchstone' --filter '@pcc/workflow' --filter '@pcc/aggregator' exec vitest run canonical-json-conformance --pool forks --maxWorkers 1 --minWorkers 1
python3 -m pytest -q packages/pcc-node/tests/test_canonical_json_conformance.py
```

Fixtures are synthetic; card URLs use `example.test`. No identity or signing
material is needed to exercise announcement payload bytes or receipt body bytes.
