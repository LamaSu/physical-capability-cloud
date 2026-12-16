# Bind machine-native files to a capability kit

Use this guide when a setup needs CAD, a labware definition or a deck layout.
Each file is an artifact referenced by a kit manifest. Return to [the entry
guide](index.md) for operator onboarding and [the adapter guide](adapters.md) for
device integration. The agent identifies a machine with its own model; PCC calls
no model for it. Key creation is paused for now. Preparing these files and
checking the examples requires no credential or physical execution.

## Describe the bytes the kit binds

For every file, add an entry to the manifest's `artifacts` array with:

| Field | Meaning |
| --- | --- |
| `role` | What consumes the file: `labware-definition` for labware geometry, `deck-layout` for placement, or `cad` for a part design. Use `method` or `adapter` for the implementation. |
| `name` | A safe relative POSIX path within the kit. Each segment contains only ASCII letters, digits, dots, underscores or hyphens. No leading slash, backslash, empty segment, single-dot segment or double-dot segment is allowed. The whole name has at most 200 characters. |
| `mediaType` | The file's media type, such as `application/json` or `model/stl`. A provenance recipe uses `application/vnd.pcc.provenance-recipe+json;v=1`. |
| `digest` | SHA-256 of the file's bytes, written as `sha256:` followed by 64 lowercase hexadecimal characters. For a JSON file, hash its canonical form instead of its original formatting. |

Use `canonicalize` and `sha256` from `@pcc/spec` for JSON:

```ts
import { canonicalize, sha256 } from "@pcc/spec";

const digest = await sha256(canonicalize(JSON.parse(jsonText)));
```

For a non-JSON artifact, preserve the exact bytes, including newlines and any
byte-order mark. The examples below contain only UTF-8 text, so `sha256(text)`
hashes those original UTF-8 bytes. Binary CAD must be hashed as its original byte
array with SHA-256; decoding and re-encoding it as text can change the content.
Do not hash a filename, a download URL, or a JSON serialization of the file text.
An optional `source` tells a consumer where to obtain bytes; the digest is what
binds their content. The examples carry the bytes in the shipped snapshot.

The manifest also names a capability in `capabilities`, using its `csdUrl` and
`capabilityContractDigest`. The kit checks test only the form of that capability
digest; they do not resolve the CSD or establish that the digest belongs to it.
For a real kit, obtain the bound CSD's digest using `computeContractDigest` from
`@pcc/spec`, defined in
`packages/spec/src/csd/capability-contract-identity.ts`, after resolving its
inheritance. A URL alone can change content. Both example manifests explicitly
label their capability digest as a stand-in, not the digest of a resolved CSD.

## Supply a complete reusable kit

Machine-native files accompany an implementation; they do not supply one by
themselves. A kit needs an `adapter` or `method`, `tests`, an `install-recipe`, a
`provenance-recipe`, and an allowed license. The implementation, tests and the two
recipes must have distinct content digests across those required roles.
`KIT_REQUIRED_ROLES` in `packages/spec/src/types/capability-kit.ts` lists the three
required supporting roles. These examples use the allowed `Apache-2.0` license
in `economics.spdxLicense`.

The gateway's publish checks in
`packages/gateway/src/services/kit-registry.ts` apply `normalizeKitManifest` first,
then `validateKitCompleteness`. Both functions come from `@pcc/spec` and can be
used offline. Normalization validates the manifest and sorts its unordered lists.
Completeness examines the declared roles, license and distinct required digests.
Read a refusal as follows:

| Refusal | What to correct |
| --- | --- |
| Manifest schema error from `normalizeKitManifest` | Correct the reported field: schema, version, role, name, digest syntax or other shape constraint. Remove unknown fields, duplicate artifact role/name pairs, duplicate capability URLs and duplicate set entries. Text must be Unicode NFC. |
| `implementation` | Add an artifact with role `adapter` or `method`. |
| `role:tests` | Add the implementation's test artifact. |
| `role:install-recipe` | Add instructions for installing this setup. |
| `role:provenance-recipe` | Add the recipe describing emitted evidence primitives and the evidence required for the tiers it targets. Use the provenance media type above. |
| `license` | Supply an expression accepted by `isAllowedLicenseExpression` in `economics.spdxLicense`. The checker also accepts an `economics.rightsTermsHash`; its presence alone does not resolve the referenced rights terms. |
| `distinct-artifacts` | Required roles share a digest across the implementation, tests or recipes. Supply separate content for each required group; renaming identical bytes does not fix it. |
| Artifact digest mismatch in a consumer's content check | Obtain the intended bytes, hash JSON canonically and other content exactly, and correct the reference. The publish completeness check does not read artifact files or detect this mismatch. |

Passing these structural checks does not show that a method runs, tests pass,
installation works, a provenance recipe emits its declared evidence or a design
fits a device. Review the files and perform those checks separately before use.
Reading or hashing this kit neither publishes it nor authorizes machine motion.

## Read and check the shipped examples

[kit-passes.json](native-files/kit-passes.json) binds
[labware.json](native-files/labware.json),
[deck-layout.json](native-files/deck-layout.json) and
[prism.stl](native-files/prism.stl), a small ASCII STL. It also binds
[method.json](native-files/method.json), [tests.json](native-files/tests.json),
[install.md](native-files/install.md) and
[provenance.json](native-files/provenance.json), each with its own bytes and
digest. The labware and part names are invented. These are illustrative files
for the kit checks, not instructions to operate equipment.

[kit-fails.json](native-files/kit-fails.json) is the same kit without the tests,
install recipe and provenance recipe. It also deliberately hashes the deck
layout's original formatted bytes instead of its canonical JSON. Its shape is
accepted, but its completeness result is exactly
`["role:tests", "role:install-recipe", "role:provenance-recipe"]`. A separate
artifact digest check finds only `deck-layout.json` mismatched. The passing kit
is complete and all its artifact digests match.

With only the installed ADK, use `@pcc/adk#contextFile` to read the guide,
manifests and artifact files from the generated snapshot. No filesystem or
network access is performed by the helper or these checks:

```ts
import { contextFile } from "@pcc/adk";
import { canonicalize, normalizeKitManifest, sha256, validateKitCompleteness } from "@pcc/spec";

const guide = contextFile("context/native-files.md").text;
const kit = normalizeKitManifest(JSON.parse(
  contextFile("context/native-files/kit-passes.json").text,
));
const completeness = validateKitCompleteness(kit);
const mismatches: string[] = [];
for (const artifact of kit.artifacts) {
  const text = contextFile(`context/native-files/${artifact.name}`).text;
  const mediaType = artifact.mediaType.replace(/;.*/, "");
  const isJson = mediaType === "application/json" || mediaType.endsWith("+json");
  const digest = await sha256(isJson ? canonicalize(JSON.parse(text)) : text);
  if (digest !== artifact.digest) mismatches.push(artifact.name);
}
// completeness.complete is true; mismatches is empty.
// Change kit-passes.json to kit-fails.json to inspect the refusals above.
```

The snapshot's per-file `sha256` hashes its exact copied text. For a formatted
JSON artifact that snapshot hash can differ from the canonical JSON digest in
the manifest; recompute the artifact digest as shown above. Snapshot paths begin
with `context/native-files/`; artifact names are relative to that example folder.
The code checks these UTF-8 fixtures and does not fetch optional artifact sources.
