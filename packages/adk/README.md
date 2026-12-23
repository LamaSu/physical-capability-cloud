# @pcc/adk

The PCC Agent Development Kit (**working name**): the one package for building, publishing and running capabilities on PCC (ledger R4).

**Status:** interface work. The package is `"private": true` until the operator decides npm publishing and the public name (operator queue 36, D1 and D2). Nothing here publishes anything.

## Start with the guides

Read [where to start](context/index.md) for the intent-to-phase map and current
blocks. It takes an operator's agent toward a machine in service and routes a
user's agent to [requesting work](context/users.md). For device integration,
read [adapters, evidence, testing and protocols](context/adapters.md).
Read [binding machine-native files to a kit](context/native-files.md) for CAD, labware definitions, deck layouts and shipped passing and failing examples, available through `contextFile("context/native-files.md")`.

The agent identifies a machine with its own model; PCC calls no model for it.
Key creation is paused for now, and these guides require no human name or email
address. Paid jobs stay off until PCC can pay a wallet the human confirms. The
onboarding test also waits for a server-enforced queue-only submission. Each guide
states what works and what remains blocked.

With only the installed ADK, start at `contextFile("context/index.md")`. The
snapshot also carries `context/adapters.md` and `context/users.md`; source links
are for readers with a repository checkout. Without the repository, send phase
reports through the `pcc_report_attempt` tool.

## What it depends on

Only the public `@pcc/spec` and `@pcc/kernel-sdk`, and their third-party dependencies (today `tweetnacl`, `@noble/hashes` and `zod`). `scripts/clean-install-check.mjs` checks this when it runs. It is not in CI yet; what it checks is listed under [Clean external install](#clean-external-install-scriptsclean-install-checkmjs).

## Public surface today

The surface is an explicit list. A test pins it, so any new export is a reviewed change.

- `buildManifest` from `@pcc/kernel-sdk`: a pure builder for a digital kernel's manifest.
- **Pinned onboarding context:** `ADK_CONTEXT` contains a deeply frozen `{ sha256, files }` snapshot of the three `context/*.md` guides, every `starter/runbook/*.md` and `*.json` file, plus `starter/AGENTS.md` and `starter/CLAUDE.md`. Guide keys are `context/index.md`, `context/adapters.md` and `context/users.md`; starter keys remain relative to `starter/`. Each file has its snapshot path, the SHA-256 of its exact bytes, and its text. The snapshot's SHA-256 covers the UTF-8 bytes of `JSON.stringify(files)`, sorted by path. `contextFile(path)` returns a fresh `{ path, sha256, text }` copy and throws for an unknown path. These exports read no files, network or environment at runtime; they ship inside `dist/`.
- **The pinned agent package.** The ADK carries no hand-written tool JSON (#2392):
  - `AGENT_PACKAGE_PIN`: `{ schema, version, toolCount, sha256 }` of the exact `agent-package.json` bytes the dashboard serves.
  - `AGENT_TOOLS`: each tool's `{ method, path, required }`, generated.
  - `AGENT_PACKAGE_DOCS`: `{ instructions, tools }`, generated in the same run. `instructions` is the served package's `system_prompt`; each tool name maps to its complete `{ description, input_schema }`. Schemas preserve nested data, optional keywords and array order.

    All three are deeply frozen. `resolveToolRequest` and `checkAgentPackage` use private copies of the pin and routing table taken at load.
  - `resolveToolRequest(name, input, { baseUrl })`: a tool call becomes `{ method, url, body? }` against the configured gateway. It is pure: no network and **no credentials**, so the caller decides where a key may go. It refuses:
    - tools whose endpoint is not a gateway path (the `http://localhost:3200/...` class), or not a well-formed one (an unknown method, a query, fragment, backslash, percent-escape or dot segment in the path, a malformed placeholder);
    - input that is not plain JSON data: accessors, class instances, `toJSON`, symbols, holes, cycles, non-finite numbers;
    - `.` or `..` as a path parameter;
    - a base URL that is not plain http(s).

    It reads the input once into a plain snapshot. The required check, the path parameters, the query and the body all come from that snapshot. Path parameters are URL-encoded.
  - `checkAgentPackage(text)`: compares a live `/agent-package.json` with the pin (sha256, version and tool count). A match says the bytes are the pinned ones. It does not authenticate the server that sent them, because anyone can serve these public bytes, so a match is no reason to send that server a key.
- **Operator session interfaces:** `buildOperatorSignInMessage`, `mintOperatorSessionKey`, `createOperatorSessionKeeper`, and `OperatorSessionError` remain exported. Key creation is paused; their presence is not an instruction to mint a key or bypass that pause.
- **Local listing checks:** `checkListing` checks the request bodies for `create_kernel` and `create_capability` before the caller sends them.
- **Worked adapters at `./templates`:** `GenericHttpAdapter`, `GenericSensorAdapter`, `GenericCameraAdapter` and `OutstandingWork` are available from `@pcc/adk/templates`, with their configuration and command types.

Not in the kit yet: `@pcc/kernel-sdk`'s registration client and job handler.

Next, per the reconciliation note (`returns/pcc-adk.md`):

- the provenance planner (D2, `planProvenance` in `@pcc/spec`, PR #406);
- the CapabilityProject driver (D4);
- economics helpers (D6).

An agent with only the installed ADK can read the entry guide, runbook and failure index:

```ts
import { ADK_CONTEXT, contextFile } from "@pcc/adk";

const start = contextFile("context/index.md").text;
const adapters = contextFile("context/adapters.md").text;
const users = contextFile("context/users.md").text;
const paths = ADK_CONTEXT.files.map(file => file.path);
const rules = contextFile("AGENTS.md").text;
const runbook = JSON.parse(contextFile("runbook/runbook.json").text);
const failures = JSON.parse(contextFile("runbook/index.json").text);
const prerequisites = contextFile("runbook/00-prerequisites.md").text;
```

The installed ADK also supplies the agent package's standing instructions and each tool's documentation:

```ts
import { AGENT_PACKAGE_DOCS, AGENT_TOOLS } from "@pcc/adk";

const instructions = AGENT_PACKAGE_DOCS.instructions;
const { description, input_schema } = AGENT_PACKAGE_DOCS.tools.setup_validate;
const endpoint = AGENT_TOOLS.setup_validate;
```

The documentation is advisory: reading it executes nothing. `resolveToolRequest` still checks required inputs and builds a request; it does not perform full JSON Schema validation or send the request.

## Check listing request bodies before sending

`checkListing({ kernel, capabilities, gatewayUrl })` takes the actual tool inputs, **not** an onboard-kit config file: `kernel.name`, optional `kernel.id` and `kernel.location`, and an array of capability bodies with `kernelId` and `type`. Capability bodies may include the gateway's `pricing` object (amounts as strings or numbers) and `assuranceTiers` (defaulting to `[0, 1]`). It reads no network, files or environment and sends nothing.

The result is `{ valid, checks, errors, warnings, summary }`. Each issue has a field path in `name`, `passed: false`, a `severity` and a `message` describing the refusal without echoing input values. `valid` means there are no local errors; it does not predict server authorization or prove registration. Warnings still need review.

Checks cover the spec's kernel ID restrictions for funded principals, coordinate ranges for usable locations, `registeredQuotePrice` and duplicate capability types per kernel for discovery quotes, and `COMMITTED_PROGRAM_REGISTRY` for funding an advertised assurance tier. Unknown capability types warn using only `@pcc/spec`'s `loadBuiltinCsds`; the gateway also supports types outside that local catalog. Tiers without a committed program and price settings that the plan path refuses also warn. Plain HTTP is allowed only for a loopback gateway (`localhost`, `127.0.0.1`, `[::1]`).

An explicitly declared `deviceType` in `kernel.config.devices[]` or `kernel.config.adapters[]` is checked against `EVIDENCE_DEVICE_TYPES` for later evidence-schema refusal. The pinned tool describes `config` as an opaque object, and gateway registration does not persist it. These checks describe different lifecycle stages, rather than promising that every issue causes an HTTP registration refusal. They do not apply scaffold rules for source identifiers, environment variable names or reserved names, or look up existing server listings.

Use the same reviewed bodies to build the requests:

```ts
import { checkListing, resolveToolRequest } from "@pcc/adk";

const gatewayUrl = trustedGatewayUrl; // supplied by your host for this attempt
const kernel = {
  id: "kernel_workshop_west", // optional gateway body field; no generated ID lookup
  name: "West workshop",
  location: { lat: 37.77, lng: -122.42 },
};
const capabilities = [{
  kernelId: kernel.id,
  type: "fdm",
  name: "Workshop printer",
  pricing: operatorReviewedPricing, // supplied by the operator, never defaulted
  assuranceTiers: [0],
}];

const review = checkListing({ kernel, capabilities, gatewayUrl });
if (!review.valid || review.warnings.length > 0) {
  // Review field paths and refusal messages, then correct the bodies and recheck.
  console.log(review.checks);
} else {
  const requests = [
    resolveToolRequest("create_kernel", kernel, { baseUrl: gatewayUrl }),
    ...capabilities.map(body =>
      resolveToolRequest("create_capability", body, { baseUrl: gatewayUrl })),
  ];
  // Your host decides when to send these requests and handles server responses.
}
```

## Check kit provenance offline

`checkKitProvenance({ roots, known, authors?, limits? })` checks kit manifests and follows their parents using only the digest-keyed manifests the caller supplies in `known`. It returns `{ ok, kits, gaps, truncated }`; each gap has a stable code, fixed detail text, a `blocking` flag and a `nextAction`. `ok` is false when any gap blocks. Missing licenses, evidence recipes, parents, invalid digests and conflicting bases block; other completeness gaps and unknown authors remain advisory. The check is pure and offline.

```ts
import { checkKitProvenance } from "@pcc/adk";

const report = await checkKitProvenance({ roots: [kitManifest], known: kitsByDigest });
for (const gap of report.gaps) console.log(gap.code, gap.nextAction);
```

`limits.maxDepth` defaults to 16 and `limits.maxKits` to 64. Integer limits are clamped to 1–256; other values use the defaults. A stopped walk sets `truncated` and reports a blocking `walk-limit` gap.

## Worked adapter examples

`@pcc/adk/templates` contains examples to read and adapt: `GenericHttpAdapter`, `GenericSensorAdapter`, `GenericCameraAdapter`, and their `OutstandingWork` evidence helper. The operator's agent reads these worked adapters and writes its own device integration. Nothing in the ADK generates code; these are not a generator. The operator's kernel, not PCC, runs the machine.

```ts
import {
  GenericHttpAdapter,
  GenericSensorAdapter,
  GenericCameraAdapter,
  OutstandingWork,
  type GenericHttpAdapterConfig,
} from "@pcc/adk/templates";
```

The HTTP example declares its accepted commands. `prepare` stages the exact input bytes after checking their SHA-256 and returns `{ jobId, inputHash, deviceJobId }`; it never moves, heats or otherwise runs the machine. Adapt `endpoints.loadProgram` to a device API that only stages input, returns its own `deviceJobId`, and accepts the example's raw bytes and job/hash headers. `start` requires that staged job's acknowledgement and sends its `deviceJobId`. The kernel records `method_loaded` from the acknowledgement; the example emits execution events bound to that device job.

A failed or unclear read keeps the HTTP run tracked and polling; full progress alone does not establish completion. A refused pause or resume also keeps the run. A start whose connection fails remains uncertain until a device state resolves it, and stop can still reach that job. Stop waits for an in-flight start to settle before it is sent. After the device accepts stop, `cancelConfirmMs` bounds the wait for a terminal device state, as the kernel's cancel contract requires; an expired deadline emits terminal failure and drains evidence, while a later stop still reaches a job whose device-reported end is unknown. Healthy reads do not clear that cancel deadline. The kernel contract bounds polling after cancel, not the lifetime of an uncertain run after a failed read. Adapt the status mapping to the device's documented terminal states.

All three examples bound device requests with `requestTimeoutMs`, so disposal can drain stalled requests within a bounded time. HTTP disposal preserves an accepted stop's cancel-confirm deadline; without a confirmed device end or that deadline, the unresolved run keeps `quiesceEvidence()` pending.

Each example uses `OutstandingWork` for `quiesceEvidence()`: it waits until loops and requests that can emit evidence have finished, so the kernel can safely move to the next job. A second call with no new work resolves immediately. Mock mode sends no requests and marks every emitted event's payload with `mock: true`; it does not prove physical execution. Tests stub `fetch` and never contact equipment. The examples depend only on `@pcc/spec` types and their relative helper; local adapter interfaces mirror the kernel contract without importing the kernel runtime. The root export list is unchanged.

## Operator session interfaces and the key pause

Key creation is paused for now. Use an existing authorized host credential where
one is available; otherwise report the authenticated step blocked. Do not use an
alternative route or the exported session interfaces to work around the pause.
The retained interfaces build origin-bound sign-in messages and support
in-memory session renewal when that flow is available; no key-creation example
is part of the current onboarding path. No human name or email address is a
condition for following the guides.

## Scripts

| Script | What it does |
|---|---|
| `pnpm --filter '@pcc/adk...' --filter '@pcc/kernel...' build` | Builds the installed workspace packages needed by the ADK and kernel tests. |
| `pnpm --filter @pcc/adk test` | Verifies the ADK, including local listing checks and the pinned root export list. |
| `pnpm --filter @pcc/adk generate` | Regenerates the pin, routing table and package documentation together in `src/generated/agent-pin.ts` from `apps/dashboard/public/agent-package.json`, plus `src/generated/context.ts` from `context/*.md` and the onboarding context in `starter/`. |
| `pnpm --filter @pcc/adk check:generated` | Regenerates both modules in memory and exits 1 on any difference. The unit tests check the same thing, and CI's build-and-test job runs the unit tests. |
| `pnpm --filter @pcc/adk check:clean-install` | The clean external install (below). |

**When the agent package changes, regenerate the pin and documentation in the same PR.** The generated-file check and the test `is generated from the package the dashboard serves, byte for byte` fail until you do, including when only the instructions, a description or a schema changes.

**When `context/` or `starter/` changes, regenerate the context in the same PR.** The context test compares the generated module with the current source bytes and file list, including added or removed runbook files. It checks guide tool names against `AGENT_TOOLS`, ADK exports against the public source modules, and repository references against existing paths.

## Verify a guide change

Build the installed workspace dependencies, then run the generated-file and ADK
checks. The kernel and dashboard checks below preserve compatibility with the
kit's retained `AGENT_INSTRUCTIONS.md`, which those tests still read.

```bash
pnpm --filter '@pcc/adk...' --filter '@pcc/kernel...' build
pnpm --filter @pcc/adk check:generated
pnpm --filter @pcc/adk test
pnpm --filter @pcc/kernel exec vitest run src/__tests__/run-gate.test.ts
pnpm --filter @pcc/dashboard exec vitest run src/lib/__tests__/served-copy-fees.test.ts
```

## Clean external install (`scripts/clean-install-check.mjs`)

This proves an operator's project can install and use the kit without npm and without this workspace.

1. **Clean build.** Delete the `dist/` of `@pcc/spec`, `@pcc/kernel-sdk` and `@pcc/adk` in this workspace, and rebuild them, so no stale build output can be packed.
2. **Pack** each one. `pnpm pack` rewrites `workspace:*` to real versions.
3. **Boundary gate** on every tarball. The rules live in `scripts/boundary-policy.mjs` and are unit-tested in `src/__tests__/boundary-policy.test.ts`. It fails on any of these:
   - `workspace:` left anywhere, or a bundled dependency;
   - a dependency spec that is not a registry range (`file:`, `link:`, git, a URL, …);
   - a dependency that is an `@pcc/*` package outside the packed set or private in the workspace, or a chain client (`viem`, `ethers`, `wagmi`, the `@ethersproject/*` family, …). An `npm:` alias is checked by its target too. The one exception is an optional peer that `scripts/boundary-policy.mjs` lists, with its reason, for the package that declares it, and that `peerDependenciesMeta` marks optional (today only `viem`, for `@pcc/spec`); any other optional peer fails;
   - any payload file other than `package.json`, README, LICENSE, and `dist/` build output that has a matching `src/` source;
   - payload text that looks like a secret: a private key block, a PCC, AWS, GitHub, Stripe or Slack token, or a secret-valued key field.
4. **Install.** Create a consumer project **outside the workspace** (under `$TMPDIR`) that depends on the adk tarball, with `pnpm.overrides` pointing `@pcc/spec` and `@pcc/kernel-sdk` at their tarballs. Install it **offline** from the local pnpm store, so no network is used.
5. **Installed graph.** Check every package in the consumer's pnpm store, by the name in its own `package.json`, for chain clients and for `@pcc/*` packages outside the kit. This covers transitive dependencies. Each listed optional peer must be absent, and no module reached from an entry of `@pcc/adk`'s `exports` map may import it: `scripts/import-graph.mjs` follows the JavaScript and the type declarations into `@pcc/spec`, `@pcc/kernel-sdk` and every other installed package.
6. **Import** the kit from plain Node ESM, and **type-check** a TypeScript consumer against the installed declarations. The import check also fails if the kit exports a registration client or a kernel handler.

The chain-client list and the secret patterns are lists of known names and shapes. They catch those, not every possible chain client or secret.

Run it like this. Pass `--keep` to keep the temp project.

```
PNPM_STORE_DIR=/path/to/pnpm-store TMPDIR=/some/tmp pnpm --filter @pcc/adk check:clean-install
```

It is not in CI yet. Adding a CI step is a `ci.yml` change, which needs operator approval.
