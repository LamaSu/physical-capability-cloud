# The user's agent: from an outcome to a running request

Start here when the human says “I need this made.” Capture the outcome, files,
quantity, material, tolerances, destination, deadline and acceptance evidence
that matter to this request. Ask about unresolved choices before committing
work. A personal name or email address is not a prerequisite for discovery,
configuration or a request.

If identifying a machine becomes necessary, the agent identifies the machine
with its own model and the evidence available to it; PCC calls no model for it.
For putting an operator's machine into service, follow [where to start](./index.md)
and [adapters](./adapters.md).

Key creation is paused for now. Use an existing authorized credential where a
gateway requires one; if none is available, report the blocked action. Do not
ask for a name or email address to get past that pause. Resolve calls against
the gateway supplied for this session, including when it is a staging gateway.

## 1. Find what can be asked for

Call `list_capability_types` to learn the vocabulary the gateway exposes, then
`search_capabilities` for the built-in templates and their parameter groups.
The type list combines templates, registered listing types and registered
capability descriptions. A type's presence does not establish that an operator
is available. The template search currently returns the whole list even when
given a query, and its rows describe types rather than individual offerings.

Read actual listings with `GET /api/capabilities?type=<type>` on the configured
gateway. This route exists but has no tool in the pinned agent package today;
use your HTTP client if available. Preserve the returned capability and kernel
IDs, materials, pricing model, availability and stated evidence requirements.
Use `get_kernel` for the selected site's details. A listing or advertised tier
alone is no evidence that the machine can produce the requested outcome.

If there is no offering, or an offering misses the required material, location,
deadline or evidence, go to [record unmet demand](#5-record-unmet-demand). Do not
turn a vocabulary match into a claim that someone will take the job.

## 2. Configure before pricing

Call `get_build_options` with the selected `type`, inspect its parameter groups
and allowed values, and collect the human's selections. Pass partial selections
again when they affect the remaining options. The response contains no list of
assurance tiers: evidence expectations must come from the offering and the
human's acceptance requirements.

Call `calculate_price` with the same `type` and the completed `selections`.
Preserve any selected `profileId`. For an ad-hoc type, supply the selected
`capabilityId` to both build endpoints so they use that listing's pricing.
The gateway accepts that field, although the pinned tool schemas do not yet
describe it; a client enforcing those schemas needs the HTTP routes directly.
A `capability_not_buildable` response is a missing configuration or listing,
not permission to invent a quote.

Present the returned configuration, currency, itemized price and uncertainty
to the human. Reprice after changing the selections. Template prices and plan
estimates are not an operator's acceptance or a guaranteed completion time.

`build_contract` can turn the selections and chosen `assuranceTier` into an
unsigned contract. Check `isValid` and `validationErrors`. Despite its pinned
description, this route creates no escrow, funds nothing and starts no machine.
The current behavior is in [the build routes](../../../packages/gateway/src/routes/build.ts).

## 3. Compose or submit a request

These are two separate interfaces with different IDs. Keep the returned ID and
the input that produced it; do not substitute a composition ID for a request ID.

| Starting point | Call and review | Explicit next action |
| --- | --- | --- |
| A natural-language outcome | `pcc_submit_request` with `title`, `description`, and the human's budget, currency, deadline and urgency where known. Review the returned `request` and `decomposition`. | After the human approves the plan, use `pcc_publish_request` with `requestId`. |
| An ordered set of capability types | `propose_composition` with `outcomeType`, `steps`, `budgetUSD` and `minAssuranceTier`; add location and ranking constraints as needed. Review the steps, selected capabilities, estimates, status and `expiresAt`. | Only a nonexpired `proposed` plan can go to `execute_composition` with its `id`. |

A natural-language request normally remains `decomposed` for review. Check
every dependency, matched capability, estimate and acceptance requirement before
publishing. `pcc_update_request` changes request fields; it does not rebuild the
plan. Call `pcc_decompose_request` when a revised description needs a fresh plan,
then review it again. The gateway's model-backed request planner is optional
and currently paused; a fallback decomposition can still appear. Inspect the
result rather than assuming the planner understood the intent.

For an already selected listing, the request HTTP route also accepts
`capabilityType`, optional `capabilityId` and `kernelId`, and `quantity`. This
direct-match form publishes immediately and attempts to create job offers, so
review the selection and get the human's approval before submitting it. These
fields are absent from the pinned `pcc_submit_request` schema today; use
`POST /api/requests` directly when your tool client cannot carry them.

Publishing a request returns a `jobOffers` report. Read its `created`,
`alreadyExisted`, `failed` and optional `held` fields. A plan with unmatched
nodes or invalid commitments can be held without producing any offers, even
when the request status says `in_progress`. Report the held reason and missing
steps to the human. The returned `publishedBounties` IDs do not establish that
a funded bounty exists. See [request behavior](../../../packages/gateway/src/routes/requests.ts)
and [offer production](../../../packages/gateway/src/services/job-offer-producer.ts).

For a composition, `no_path_found` or `over_budget` is a planning result to
resolve with the human, not an executable plan. Use `get_composition` to reread
the proposal. Its candidate source depends on gateway configuration; it can
use a development candidate pool instead of live listings.

Job submission is gated. If `execute_composition` returns `feature_paused`,
report it and stop at the reviewed plan. Paid jobs stay off until PCC can pay
an operator wallet that the human confirms. A key, a quote or a proposed plan
does not satisfy that condition.

The composition executor also has a development mode that returns synthetic
success. Real job submission requires the gateway's `PCC_COMPOSE_EXECUTE_REAL`
binding. Even with that binding, an execution `completed` status means the
submissions returned successfully; it does not wait for physical completion.
See [composition behavior](../../../packages/gateway/src/routes/compose.ts).

## 4. Follow the plan and distinguish progress from completion

Use `pcc_get_request` to reread the request, `pcc_get_request_dag` to inspect its
nodes and edges, and `pcc_get_request_critical_path` to inspect the estimated
dependency chain. Estimates are planning information. Track each node's matched
offering, assignment, outstanding prerequisites and observed progress.

For each returned offer ID, read `GET /api/job-offers/<id>` on the configured
gateway. This route has no pinned tool today. Its response includes the offer
and the events visible to the caller; an authorized party can see more detail
than a public observer. An open offer is waiting for an operator. A claimed
offer records acceptance; it does not establish that a machine is running.

When a real job ID is available, use `get_job` and `get_job_telemetry`. Read
the linked evidence before describing an outcome to the human. If an evidence
bundle is referenced, `get_evidence_bundle` may return encrypted material;
access and interpretation still need to be resolved. State which steps are
waiting, accepted, reported as running, failed or supported by outcome evidence.
Do not write operator node statuses to make the plan look complete.

The pinned composition response does not expose per-step job IDs or a tool to
follow its workflow ID. If you cannot resolve a real job from the available
records, say that monitoring is blocked at that seam. Do not infer a running
machine from a workflow ID, a request status, a tier label or an execution
response. Physical execution belongs to `@pcc/kernel`; this guide provides no
local run loop.

## 5. Record unmet demand

Call `submit_demand` with an opaque `requesterId`, the wanted `capabilityType`
and a concrete `description` of the gap. Include frequency or assurance
requirements when useful. No personal name or email address is required. A
missing step in a larger request is useful demand too: retain its request and
node IDs in your own notes so the human can resume later.

Save the returned signal ID and tell the human what was recorded. Today this
signal lives in memory, demand lists and rankings are suppressed, and the call
creates no funded bounty or operator commitment. It can be lost on restart;
retain the request locally. See [demand behavior](../../../packages/gateway/src/routes/bounty.ts).

## Use the installed ADK without assuming a client it does not provide

`@pcc/adk#AGENT_TOOLS` carries the pinned tool endpoints and required fields;
`@pcc/adk#AGENT_PACKAGE_DOCS` carries their descriptions and input schemas.
`@pcc/adk#resolveToolRequest` prepares a request against your chosen gateway.
It sends no HTTP request, supplies no credentials and performs no full schema
validation. Your agent supplies the transport and reads the response. Where
this guide names an HTTP route without a tool, no corresponding ADK export is
being implied.

The remaining gaps are concrete: key creation is paused; type discovery does
not establish live supply; several listing, direct-match and offer-monitoring
fields or routes lack pinned tool coverage; model-backed request planning and
job submission are gated; composition execution can be synthetic and lacks
per-step job IDs in its response; demand capture is neither durable nor
published. Keep a reviewed request and report the missing seam when one of
those gaps prevents reaching a real running job.
