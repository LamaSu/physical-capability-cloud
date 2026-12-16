# Start here: intent to a machine in service, or a request in progress

Use this entry point with the installed ADK or a repository checkout. An operator's
agent follows the onboarding phases below; a user's agent starts with the
[user guide](users.md). Read the [adapter guide](adapters.md) when the device needs
an integration. These guides describe the interfaces that exist today and mark
where progress must wait.
For CAD, labware definitions and deck layouts, read [binding machine-native files to a kit](native-files.md); this additional guide and its examples also ship through `@pcc/adk#contextFile`.

The agent identifies a machine with its own model, using the device's API,
manual, nameplate or photo as evidence. PCC calls no model for it. Cross-check
identity and firmware with a read-only device probe or manual, state uncertainty,
and get the human's confirmation before configuring or registering the device.
Unknown firmware stays null.

**Key creation is paused for now.** Use an already authorized credential supplied
by the host for actions that require one; if none exists, report that phase blocked
and continue only with independent research or local work. Do not try another
key-creation route or session helper to get around the pause. A human name or email
address is not required to use these guides. The older runbook's prerequisite
key-creation commands and identity questions are historical; skip them while this
pause holds.

**Paid jobs stay off until PCC can pay a wallet the human confirms.** Today the
onboarding runbook cannot bind and check that payout destination. Do not solicit a
wallet as if supplying one fixes the gap, and do not promise a payout. Discovery,
local checks and a published listing do not establish that a machine can accept
paid work. Evidence and observed results are reports, not a claim that PCC has
verified the machine or its work.

## Read the guides without a repository

`@pcc/adk#contextFile` and `@pcc/adk#ADK_CONTEXT` carry these three guides, the
runbook, its failure index and the starter's agent instructions. No filesystem or
network access is needed to read them:

```ts
import { ADK_CONTEXT, contextFile } from "@pcc/adk";

const start = contextFile("context/index.md").text;
const adapters = contextFile("context/adapters.md").text;
const users = contextFile("context/users.md").text;
const runbook = JSON.parse(contextFile("runbook/runbook.json").text);
const failureIndex = JSON.parse(contextFile("runbook/index.json").text);
const availableFiles = ADK_CONTEXT.files.map(file => file.path);
```

Paths passed to the helper are snapshot keys. Repository links in these documents
point to source for agents with a checkout; their corresponding runbook content
is available under the snapshot's runbook keys.

## Choose the next step from the intent

Follow operator phases in order, using the done-when checks and failure events in
[the runbook graph](../../../starter/runbook/runbook.json) and
[failure index](../../../starter/runbook/index.json). Resume at the earliest
incomplete phase. The key pause above applies throughout.

| Intent | Phase and guide | ADK exports and tools to use |
|---|---|---|
| “Connect this machine to PCC” | 0, [prerequisites](../../../starter/runbook/00-prerequisites.md): use the gateway the human supplied, check reachability, reuse existing authority | `@pcc/adk#AGENT_PACKAGE_DOCS`, `@pcc/adk#AGENT_TOOLS`, `@pcc/adk#checkAgentPackage`; key creation remains paused |
| “What is this device?” | 1, [identify](../../../starter/runbook/01-identify.md): identify with your own model, read-only probes and sources, then obtain confirmation | `@pcc/adk#contextFile` for the phase; no remote identification service is needed |
| “What must I ask the operator?” | 2, [intake](../../../starter/runbook/02-intake.md): batch facts you cannot find, with a reason for each | `@pcc/adk#contextFile`; do not default money or safety limits |
| “Find its interface and limits” | 3, [research](../../../starter/runbook/03-research.md): record units and citations | `@pcc/adk#contextFile` and the [adapter guide](adapters.md) |
| “Write the integration” | 4, [build](../../../starter/runbook/04-build.md): typed operations and a human-confirmed safety envelope | [Adapter guide](adapters.md), `@pcc/adk/templates#GenericHttpAdapter`, `@pcc/adk/templates#GenericSensorAdapter`, `@pcc/adk/templates#GenericCameraAdapter`; `setup_validate` checks config fields only |
| “List what this site can do” | 5, [register](../../../starter/runbook/05-register.md): register only confirmed identity and reviewed capability bodies | Run `@pcc/adk#checkListing` immediately before sending a listing; then `@pcc/adk#resolveToolRequest` for `create_kernel` and `create_capability`, and `setup_register_device` for the confirmed device |
| “Prove it stops; try a job” | 6, [verify](../../../starter/runbook/06-verify.md): get permission for the physical stop drill; record the result | [Adapter guide](adapters.md); no ADK run driver. The test job remains blocked until a server-enforced queue-only submission exists |
| “Keep it in service” | 7, [operate](../../../starter/runbook/07-operate.md): enforce typed operations, safety, device status and honest evidence | [Adapter guide](adapters.md); `get_operator_status` for missing operating slots, `kernel_heartbeat` for liveness. Runtime execution belongs to `@pcc/kernel` |
| “Share the setup” | 8, [publish](../../../starter/runbook/08-publish.md): optional, only if the human chooses | `@pcc/adk#contextFile`; the ADK has no kit-publishing driver, and this step does not enable payouts |
| “Finish or stop this attempt” | 9, [session](../../../starter/runbook/09-session.md): report a roll-up even if blocked | `pcc_report_attempt`, resolved with `@pcc/adk#resolveToolRequest` |
| “I need this made” | [User guide](users.md): discover, configure, price, compose or submit, follow the plan, record unmet demand | `@pcc/adk#AGENT_PACKAGE_DOCS`, `@pcc/adk#resolveToolRequest`; use only tools in `@pcc/adk#AGENT_TOOLS` |

If you are building a digital capability's manifest, `@pcc/adk#buildManifest` is a
pure builder; it neither registers a physical device nor runs it. The ADK does not
export a job runner or a physical execution authorization helper. Follow
`@pcc/kernel`'s runtime and acceptance contract for that boundary, as explained in
the [adapter guide](adapters.md).

## Check locally before sending a listing

`@pcc/adk#checkListing` is available in this ADK. Give it the actual kernel and
capability request bodies and the selected gateway URL, immediately before
building the requests to send. This is an offline check, not an onboard-kit config
validator or a server registration. Resolve every error and review every warning,
then check the corrected bodies again. Send exactly the reviewed bodies; a server
response still determines whether registration succeeded. See
[the ADK reference](../README.md#check-listing-request-bodies-before-sending).

Creating a kernel listing does not bind its node signing key. Phase 5 also
requires signed registration and a read-back showing the kernel's public signing
key. Follow that phase's existing-key proof and checks; if the necessary key or
authority is unavailable during the creation pause, report registration blocked.
Do not describe a listing record alone as a machine ready to operate.

Use the gateway the human supplied; there is no production default. The host owns
networking and credentials. `@pcc/adk#resolveToolRequest` only returns a method,
URL and optional JSON body; it sends nothing, supplies no credentials, and does
not do full input-schema validation. Consult `@pcc/adk#AGENT_PACKAGE_DOCS` for each
tool's schema. `@pcc/adk#checkAgentPackage` compares served package bytes to the pin;
a match does not authenticate a gateway or authorize sending it a secret.

## Report every phase, including a block

With the repository, the runbook's reporting wrapper is
[starter/bin/pcc-report](../../../starter/bin/pcc-report). **Without the
repository, phase reports go through the `pcc_report_attempt` tool.** Its schema
ships in `@pcc/adk#AGENT_PACKAGE_DOCS`; do not invent report fields. Keep one UUID
sessionId per attempt and increase seq from zero. Send each phase's outcome, then
a final session roll-up even when stopping early. Send concise observed facts and
the blocking reason, never a transcript, personal identity details or credentials.
A reporting failure does not grant permission to run a blocked job.

## Limits to reaching a running machine today

The entry point gets you through research, integration, local checks and whatever
registration your existing authority permits. It must report a block where the
gateway cannot safely continue: key creation is paused, the onboarding test lacks
queue-only submission, paid operation lacks a confirmed payout destination, and
the ADK has no general operating-agent driver. Do not substitute a built-in mock
job for a test on the operator's machine. The [user guide](users.md) separately
explains the request paths and their current execution limits.
