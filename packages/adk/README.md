# @pcc/adk

The PCC Agent Development Kit (**working name**): the one package for building, publishing and running capabilities on PCC (ledger R4).

**Status:** interface work. The package is `"private": true` until the operator decides npm publishing and the public name (operator queue 36, D1 and D2). Nothing here publishes anything.

## What it depends on

Only the public `@pcc/spec` and `@pcc/kernel-sdk`, and their third-party dependencies (today `tweetnacl`, `@noble/hashes` and `zod`). `scripts/clean-install-check.mjs` checks this when it runs. It is not in CI yet; what it checks is listed under [Clean external install](#clean-external-install-scriptsclean-install-checkmjs).

## Public surface today

The surface is an explicit list. A test pins it, so any new export is a reviewed change.

- `buildManifest` from `@pcc/kernel-sdk`: a pure builder for a digital kernel's manifest.
- **Pinned onboarding context:** `ADK_CONTEXT` contains a deeply frozen `{ sha256, files }` snapshot of every `starter/runbook/*.md` and `*.json` file, plus `starter/AGENTS.md` and `starter/CLAUDE.md`. Each file has its path relative to `starter/`, the SHA-256 of its exact bytes, and its text. The snapshot's SHA-256 covers the UTF-8 bytes of `JSON.stringify(files)`, sorted by path. `contextFile(path)` returns a fresh `{ path, sha256, text }` copy and throws for an unknown path. These exports read no files, network or environment at runtime; they ship inside `dist/`.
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
- **Operator sessions:** `buildOperatorSignInMessage`, `mintOperatorSessionKey`, `createOperatorSessionKeeper`, and `OperatorSessionError` provide origin-bound wallet sign-in and in-memory session key renewal.
- **Local listing checks:** `checkListing` checks the request bodies for `create_kernel` and `create_capability` before the caller sends them.
- **Adapter examples:** `@pcc/adk/templates` (`./templates`) exports `GenericHttpAdapter`, `GenericSensorAdapter`, `GenericCameraAdapter`, `OutstandingWork` and their supporting types for authors to read and adapt.

Not in the kit yet: `@pcc/kernel-sdk`'s registration client and job handler.

Next, per the reconciliation note (`returns/pcc-adk.md`):

- the provenance planner (D2, `planProvenance` in `@pcc/spec`, PR #406);
- the CapabilityProject driver (D4);
- economics helpers (D6).

An agent with only the installed ADK can read the runbook and its failure index:

```ts
import { ADK_CONTEXT, contextFile } from "@pcc/adk";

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

const gatewayUrl = "https://capability.network";
const kernel = {
  id: "kernel_workshop_west", // optional gateway body field; no generated ID lookup
  name: "West workshop",
  location: { lat: 37.77, lng: -122.42 },
};
const capabilities = [{
  kernelId: kernel.id,
  type: "fdm",
  name: "Workshop printer",
  pricing: { currency: "USDC", baseCost: "25.00" },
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

Only device-reported outcomes end a run: mapped error/offline states, reported completion progress, or mapped idle after a stop request. Failed reads and commands retain the run and continue polling. Stop is forwarded whenever the device job is known, including during start, and can be retried after failure. The first stop request or unreadable outcome starts `cancelConfirmMs` (default 20000 ms); retries never extend it. If no terminal state arrives, the deadline emits `execution_failed` with `origin: "device"` and ends polling, as the kernel's cancel contract requires. Keep this deadline plus a request and poll interval within the caller's `cancelWindowMs`.

Each example uses `OutstandingWork` for `quiesceEvidence()`: it waits until loops and requests that can emit evidence have finished, including the HTTP run's terminal emission, so the kernel can safely move to the next job. A second call with no new work resolves immediately. Every device request, including its response body, has a `requestTimeoutMs` limit (default 5000 ms). Disposal refuses new work and waits for bounded requests; the HTTP example also requests stop and waits for terminal confirmation or its deadline. Mock mode sends no requests and marks every emitted event's payload with `mock: true`; it does not prove physical execution. Tests stub `fetch` and never contact equipment. The examples depend only on `@pcc/spec` types and their relative helper; local adapter interfaces mirror the kernel contract without importing the kernel runtime. The root export list is unchanged.

## Operator session keys

`createOperatorSessionKeeper` obtains a public nonce, builds a fixed EIP-4361 message for the gateway's **public origin** (including its Host port), asks your operator wallet to sign the message with EIP-191 `personal_sign`, verifies that signature, and requests a session-scoped API key. Each renewal signs in on a **fresh session** before the current key becomes unusable. The gateway, not the kit, establishes authority and grants scopes. Session keys prove the signer wallet only on a gateway version that actually proves session-key SIWE addresses; their scopes alone do not confer decision authority.

Bring your own wallet library and signing capability: the kit has no wallet, chain client, or signer dependency. A viem *local account* can supply a callback (the wallet itself must be secured by the host):

```ts
import { createOperatorSessionKeeper } from "@pcc/adk";

// `account` is a viem LocalAccount supplied and secured by your host.
const keeper = createOperatorSessionKeeper({
  baseUrl: "https://gw.example:8443", // your trusted gateway deployment's public origin
  address: account.address,
  chainId: 84532,
  signMessage: (message) => account.signMessage({ message }),
});

// During startup, race readiness against YOUR startup deadline / shutdown signal.
const firstKey = await Promise.race([
  keeper.ready(),
  new Promise<null>(resolve => setTimeout(() => resolve(null), 15_000)),
]);
if (firstKey === null) {
  await keeper.stop();
  throw new Error("operator session unavailable before startup deadline");
}

// For EACH request, acquire the current key; never cache it across renewal.
const key = keeper.key();
if (key === null) {
  // Do not send a request while there is no usable key.
} else {
  const hostKernelId = "your-host-kernel-id";
  const reply = await fetch(`https://gw.example:8443/api/operator/jobs?kernelId=${encodeURIComponent(hostKernelId)}`, {
    redirect: "error",
    headers: { Authorization: `Bearer ${key.apiKey}` },
  });
  if (reply.status === 401) keeper.invalidate(key.keyId);
  // Never invalidate for 403: a scope/proof refusal is not key expiry.
}

// During graceful shutdown:
await keeper.stop();
```

Use the same trusted, authenticated public HTTPS gateway origin for your own job requests; the helper binds **its** requests to `baseUrl`, but does not make your other HTTP clients origin-safe. Plain HTTP is accepted only for loopback development (`localhost`, `127.0.0.1`, `[::1]`). The helper never sends the minted API key itself: your host sends it only in `Authorization: Bearer <key>` on your own requests. Never write keys to disk, logs, telemetry or exception messages; keep them in memory. The helper does not log, persist secrets or hold a chain client.

Run **one keeper per host**, with a separate sign-in session per keeper; never share a session token between hosts, since re-minting on the same session revokes that session's prior keys. A keeper retains its session privately so `stop()` can log out and revoke its active key, and can log out an invalidated key. `invalidate(key.keyId)` is appropriate only after a **401 from a request that carried that exact key**, not after a 403 or a late 401 for an older key. When the keeper has no usable key, `key()` returns `null`; `ready()` waits across retries and is not itself a startup timeout.

`mintOperatorSessionKey` is the one-shot alternative. It returns a key but does **not** keep its SIWE session, so that key **cannot be revoked through this helper** and instead lives until its expiry. Use the keeper if your host needs timely renewal and revocation. The sign-in statement is fixed to `Sign in to Physical Capability Cloud as an operator host.` and a host's scoped signer may pin that exact text. The host clock must not lag the gateway by more than five minutes: the gateway rejects older SIWE messages. A crash can leave the last key active for **up to 12 hours**, and the gateway allows **at most five active API keys per operator**. Plan restarts and monitoring accordingly.

## Scripts

| Script | What it does |
|---|---|
| `pnpm --filter '@pcc/adk...' --filter '@pcc/kernel...' build` | Builds the installed workspace packages needed by the ADK and kernel tests. |
| `pnpm --filter @pcc/adk test` | Verifies the ADK, including local listing checks and the pinned root export list. |
| `pnpm --filter @pcc/adk generate` | Regenerates the pin, routing table and package documentation together in `src/generated/agent-pin.ts` from `apps/dashboard/public/agent-package.json`, plus `src/generated/context.ts` from the onboarding context in `starter/`. |
| `pnpm --filter @pcc/adk check:generated` | Regenerates both modules in memory and exits 1 on any difference. The unit tests check the same thing, and CI's build-and-test job runs the unit tests. |
| `pnpm --filter @pcc/adk check:clean-install` | The clean external install (below). |

**When the agent package changes, regenerate the pin and documentation in the same PR.** The generated-file check and the test `is generated from the package the dashboard serves, byte for byte` fail until you do, including when only the instructions, a description or a schema changes.

**When `starter/` changes, regenerate the context in the same PR.** The context test compares the generated module with the current source bytes and file list, including added or removed runbook files.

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
