# Deploy Pipeline — Build-Once, Deploy-Many

PCC uses an artifact-promotion model: every merge to `master` produces **one** Docker image that is then retagged through `staging` → `prod` without rebuilding. Deploy time drops from ~10 min (rebuild-per-env) to seconds (manifest retag).

## Settings to set before this release runs, in order

The same list for the person who runs the server, with how to check each setting and how to take the update back, is in [`OPERATOR_UPDATE.md`](./OPERATOR_UPDATE.md).

Set these in the environment first, then deploy. Each line says what the server does without the setting.

1. `PCC_PUBLIC_URL` — the public origin of this installation, e.g. `https://<public host>`. Sign-in messages must name its host. Production without it (or with a value that is not an origin) refuses to start (`public_origin_unconfigured`).
2. `PCC_TRUSTED_PROXY_HOPS` — how many proxies sit in front of the gateway, a whole number from 0 to 8. The caller's address for limits is read that many hops back. Production without it refuses to start; outside production it is 0.
3. `PCC_OUTER_PROXY` — needed in production with `PCC_TRUSTED_PROXY_HOPS` of 2 or more, and allowed only with 2 or more: `cloudflare`, the outer proxy's networks separated by commas (`192.0.2.0/24, 2001:db8::/32`), or `any` alone. The outermost counted proxy is then trusted only when its address, as reported by the proxy behind it, lies in those networks; otherwise that address is the caller's. Behind Cloudflare and the hosting edge set it to `cloudflare` with 2 hops. These settings decide how calls are counted, not who may call. `any` trusts the outer proxy by its place alone, right only where nothing but that proxy can reach the one behind it, and the start's log says so. Unset in production with 2 or more hops, an unreadable or empty list, an unknown word, `any` beside another entry, or the setting with fewer than 2 hops refuses the start by name; the refusal of an unset setting names its three forms. Outside production an unset setting with 2 or more hops trusts the outer proxy by its place alone.
4. `PCC_TREASURY_ADDRESS` (and `TEMPO_RECIPIENT` for the Tempo network) — the address paid routes are paid to, a checksummed address the owner controls. There is no default recipient any more: without a usable address (or with a zero-range, repeated-digit or public test account) paid routes answer 503 `payments_not_configured`.
5. `PCC_SERVER_SPEND_PER_CALLER`, `PCC_SERVER_SPEND_ALL`, `PCC_SERVER_SPEND_WINDOW_MS` — how many spends of the server's own account (letters, labels, Lit usage keys, faucet, …) one caller and everybody together may start in one window, whole numbers above zero chosen by the owner (the window in milliseconds). Each kind of spend counts by itself: whoever sets 10 for everybody together gets at most 10 letters and 10 labels in one window. Without all three, those spends answer 503 `server_spend_limits_unset`.
6. `PCC_STORAGE_QUOTA_PER_CALLER_MB`, `PCC_STORAGE_QUOTA_TOTAL_MB` — space one owner and all owners together may store, numbers of MB from 0 up chosen by the owner (fractions too; 0 refuses every upload that needs new space). Without them, uploads that need new space answer 503 `storage_space_not_configured`; reads of stored files go on.
7. `PCC_DIAGNOSTIC_BUNDLES_PER_OWNER`, `PCC_DIAGNOSTIC_DECRYPT_ATTEMPTS` — diagnostic bundles one owner may hold, and retrieval-code guesses per bundle, whole numbers above zero chosen by the owner. Without them, upload or retrieval answers 503 naming the missing setting.
8. `PCC_CAPTURE_MODELS`, `PCC_CAPTURE_RUNNER_TIMEOUT_MS` — the capture models the 3D runner may load, and how long one run may take (milliseconds). Without them, a 3D capture run is refused by name; other captures go on.
9. `BASE_RPC_URL` — the Base RPC the gasless status reads, a URL the owner chooses. Without it the gasless status names no address.
10. `PCC_X402_ENABLED`, `PCC_X402_CHAIN`, `PCC_AGGREGATOR_TREASURY` — the payment gate of the aggregator's paid tools: `true` to turn it on, the chain (`base-mainnet`, `base` or `base-sepolia`; unset is `base-sepolia`), and the payee address the owner controls. With the gate off, paid tools are called free as before. With the gate on and a chain or payee that is not usable, paid tools answer 503 `payment_gate_misconfigured` and are not called; free tools go on.
11. Optional, each with a built-in value: `PCC_WRITE_AUDIT_MAX_AGE_DAYS` (days write-audit rows are kept; unset keeps them all; a value that is not a whole number of days refuses the start), `PCC_FEEDBACK_GLOBAL_RATE_MAX` (feedback reports per minute for everybody, default 600), `PCC_REGISTRY_SNAPSHOT_KEEP` (registry snapshot files kept; unset keeps them all; with a number the oldest beyond it are deleted, and their digests answer 404).
12. Optional bounds that protect the server's memory, each with a default: `PCC_ANOMALY_STORE_MB` (16), `PCC_RELAY_MAX_CONVERSATIONS` (10,000), `PCC_RELAY_MAX_QUEUED_AGENTS` (10,000), `PCC_RELAY_MAX_HELD_MB` (64). A value that is not a whole number above zero stops the start and names the setting.
13. `WAITLIST_ADMIN_TOKEN` is unchanged; it is now compared in constant time. After 10 wrong tokens in an hour from one address (an IPv6 address by its /64), the review routes answer 429 `review_token_locked` to that address for an hour, and the log says so. The right token from another address always passes.

Set them on the test server first, with its own values, `PCC_PUBLIC_URL` with its own address among them: every merge to `master` reaches it by itself. `/health` says `ok` also while settings are missing; the `[settings]` line the log writes at the start names every setting without which a route answers 503 (the server-spend limits, the storage space limits, the diagnostic limits, the payment recipient while payments are on, `LIT_API_KEY`, `COINBASE_APP_ID`, `DEPLOYER_PRIVATE_KEY` or `PCC_GATEWAY_PRIVATE_KEY`, the carrier and letter settings and the two webhook secrets), or says that none is missing, and the check for each stays the one in [`OPERATOR_UPDATE.md`](./OPERATOR_UPDATE.md). The first start adds one small table (`store_upgrades`) and, once, before it checks any setting, compares eight rows about rights and corrects those of them whose rights differ (at most five); a row that somebody changed by hand stays as it is, and the log names it. Taking the update back needs no database step: the earlier server ignores the table, and the corrected rows change nothing there. Counts kept in memory (shares of limits, the server's own spending, wrong review tokens) begin again with every start.

What a current user notices after this release:
- A key that only names a wallet or an e-mail address (an older key that never proved it) keeps running its own machine: heartbeats, announcements, polls, claims, job status updates, the emergency stop and messages to the support desk. Evidence pushed to `POST /api/operator/evidence` needs the operator's proven wallet. Such a key reads or decides nothing else: support thread reads, storage of another owner, operator decisions and paid spends need a signed-in wallet or a key proven for it. The key of a sign-up is different: it reads and decides for the machines that are registered under the handle of that sign-up.
- Whoever may run a machine, with the key its heartbeats use, may always stop it. Starting it again needs the administrator, or a key or session made from the operator's signed-in wallet; the sign-in cookie alone is not enough.
- A robot that asks for its approved jobs (`GET /api/operator/approvals?kernelId=`) with its own key gets 403 with the reason `operator_proof_required`, which names the missing proof.
- Keys with few rights (contributor, verifier, auditor, template author) reach what anybody may reach without a key, the routes about themselves, and the routes whose rule names their right. Everything else answers 403 `no_scope_rule`.
- Someone with no right to a record gets the answer for a record that does not exist (404), also for kernels, stored files and offers.
- Kernel answers show the operator only when it is a wallet address.
- Changing, cancelling, decomposing, publishing, assigning or marking a request is the administrator's and, while this server remembers who created the request (from its start, for at most 10,000 requests; when that is full, the creator who holds the most loses its oldest), its creator's; after a restart only the administrator can. Verifying a marketplace listing and server-paid orders are the administrator's.
- Lists, streams and stores have an end: a full store refuses a new entry by name instead of dropping an old one, except for the stores that make room as `OPERATOR_UPDATE.md` ("What people using the server notice") names them. The anomaly store also holds a bounded number of bytes (429 `anomaly_store_full` until reports are resolved), and the agent relay keeps a bounded history and bounded queues.
- `GET /api/aggregator/agntcy/status` is the administrator's (403 for everybody else).
- Telemetry stats count `eventsPerMinute` over the kept events of the last ten minutes, for every caller alike, and list the jobs whose oldest events were dropped as `cutOffJobs`; a job's timeline says `cutOff: true` when that is so.
- MCP sessions at `/mcp` are counted per network: an IPv4 address, or an IPv6 address by its /64. When a network holds its own limit (20), its new session ends that network's least recently used one. When the whole server is full (100), the place comes from the network that holds the most sessions, its least recently used one first (the newcomer's own network gives it when it holds as many as any other). A session with a call in flight or an open event stream (`GET /mcp`) is ended only when its network has no other. Only places held by sessions that are still starting can't be given; when nothing else is left the new session is refused (429 at the network's limit, 503 when the server is full).
- An anomaly report is resolved by its reporter or the administrator; the agent it accuses reads it and gets 403 `not_reporter` when it tries to resolve it.
- An operator registered under a sign-up handle reads and edits its notification channels with the key that holds the handle.
- While sign-ups are paused, the wizard's machine onboarding writes no registration, like `POST /api/onboard/register`.
- On the agent relay, a registered kernel's id is a name only for whoever runs that kernel, and a wallet address is a name only for a caller who proved that wallet; other names go to the first caller as before.

## Contract source-vs-deployed divergence — V3 Mode-A (2026-07-09)

`approveAndRelease` (V3 Mode-A: the oracle-free, fee-free payer-approval release) and its `PayerApprovedRelease` event were **removed from the contract source** (`packages/contracts/src/MilestoneEscrowV3.sol`, plus its V3 test coverage) on 2026-07-09, per the standing settlement directive — everything settles through the oracle; income is oracle-attested Mode-B only (see `ai/research/pcc-wiki/settlement-decisions.md` D1–D3).

**The deployed bytecode is unchanged.** The live prod V3 factory `0x786E85B17B288115E2F9230868e0BC94cBff5534` and every clone it has already minted **STILL carry `approveAndRelease`** — deployed bytecode is immutable. Mode-A is therefore **not on-chain-impossible** until the **O5 redeploy** ships a new `PCCProtocolV3` factory built from the trimmed source and new escrows are cut over to it. Until then the Mode-A rejection is enforced off-chain only (the gateway call path was removed in #194), not by the bytecode.

Implications:
- Do **not** assume the live factory lacks Mode-A because the source does. Verify the live surface with `cast` before asserting.
- `packages/contracts/ts/abi/MilestoneEscrowV3.ts` deliberately RETAINS the `approveAndRelease` / `PayerApprovedRelease` ABI members so the gateway can still encode/decode against the live contract. Regenerate it without them only after the O5 redeploy.
- O5 redeploy = deploy a fresh `PCCProtocolV3` factory from current source, then cut new escrows over to it. The old factory and its clones stay on-chain (no upgrade/destroy mechanism, same as the V2 rollback note in `docs/V2_DEPLOY.md`) but should no longer be used.

## Rollout Progress (as of 2026-04-15)

The pipeline is **running end-to-end**. Remaining steps, in order:

- [x] PR #1 merged (2026-04-15) — workflow files + release-please config + docs + CLAUDE.md rules on master.
- [x] GitHub environments `staging` + `production` created (no protection rules; manual workflow_dispatch is the prod gate).
- [x] Railway `staging` environment duplicated from `production` (runs the GHCR `:staging` image, checked 2026-11-06 by /api/health's buildArg PCC_BUILD_SHA; secrets cloned from prod).
- [x] Lockfile sync (`fix(deps):` commit `e8c664a`) — unblocked `pnpm install --frozen-lockfile`.
- [x] Dockerfile: COPY kernel-sdk/package.json (commit `2d9b4b6`) — unblocked `turbo build` of kernel-sdk inside the image.
- [x] GHCR lowercase image refs in retag steps (commit `97c489f`) — Docker image names must be lowercase; `${{ github.repository }}` returns `LamaSu/...`.
- [x] Full-SHA tag format via `format=long` (commit `0e59f16`) — aligned `docker/metadata-action` (was short SHA) with `${{ github.sha }}` (full SHA) so the retag source is findable.
- [x] **First green CI run** on master (`0e59f16`, run `24445868832`) — all 4 jobs success. `ghcr.io/lamasu/physical-capability-cloud:<full-sha>`, `:latest`, and `:staging` tags now exist on GHCR.
- [x] **Swap Railway `staging` source** from Dockerfile → Docker Image. **CLI does NOT work on existing envs** — `railway environment edit --service-config pcc-gateway source.image ...` silently no-ops when `source.repo`/`source.branch` are already set (tried dot-path, JSON-object, empty-string-then-set — all ignored). Do it in the Railway UI: project `diplomatic-compassion` → environment `staging` → service `pcc-gateway` → Settings → Source → switch to "Docker Image" → `ghcr.io/lamasu/physical-capability-cloud:staging` → enable "Redeploy on image change" → Save. Confirm staging boots via its own address. (done; checked 2026-11-06: /api/health reports buildArg PCC_BUILD_SHA)
- [x] Run the **Deploy to Prod** workflow manually (GitHub → Actions → Deploy to Prod → Run workflow → paste master SHA — **full 40-char SHA**, not short). Confirms `:prod` tag is produced and `capability.network/api/health` still returns 200. (done; checked 2026-11-06: Deploy to Prod runs by workflow_dispatch)
- [x] Swap Railway `production` service source Dockerfile → Docker Image `ghcr.io/lamasu/physical-capability-cloud:prod` via the Railway UI (same path as staging — CLI doesn't work here either). This is the "live" cutover; verify `capability.network` stays green. (done; checked 2026-11-06: /api/health reports buildArg PCC_BUILD_SHA)
- [ ] Delete stale Dockerfile builder config from Railway once GHCR-pull is proven stable (leave `railway.toml` as-is — Railway ignores it when service source is Image).

### Nice-to-haves (not blocking)

- [ ] Rotate `staging` secrets so the env has its own DEPLOYER_PRIVATE_KEY, LIT_API_KEY, Storacha token, etc. — the Railway duplicate cloned prod secrets. Low urgency on Sepolia testnet, but do this before staging hits a public URL anyone else consumes.
- [ ] Set repo variable `STAGING_URL=<staging-railway-url>` → enables the `deploy-staging` smoke check step that's currently skipped.
- [ ] Bump `actions/checkout@v4` / `actions/setup-node@v4` / `pnpm/action-setup@v4` to v5 once those exist (GitHub Actions annotation warned Node 20 runners are deprecated June 2026).
- [ ] If a reviewer-gated environment becomes worth $4/mo: upgrade to GH Pro, add required-reviewer rule to `production`, move `deploy-prod` job back into `ci.yml` with `environment: production`.
- [ ] First merged feature/fix commit on master after lockfile is green → verify release-please opens a "chore: release 0.1.0" PR with auto-generated CHANGELOG.

### Pending follow-ups (block consumer adoption)

- [ ] **Configure Railway volume + `WORKFLOW_DB_PATH` before any consumer of `@pcc/workflow` ships.** The new `@pcc/workflow` package (branch `feat/workflow-runtime`) writes to a SQLite file. Railway's default filesystem is ephemeral — every redeploy wipes it and we lose in-flight workflow state, idempotency dedup, and the ALCOA+ audit log. Mount a volume at `/app/data` (or wherever you choose) on `pcc-gateway` in **both** `staging` and `production` environments, then set `WORKFLOW_DB_PATH=/app/data/workflow.sqlite` alongside the existing `PCC_DB_PATH`. Until this is done, do NOT merge the Phase 1 escrow-as-Activity migration PR — it will work locally and silently lose data on Railway. See `docs/WORKFLOW_RUNTIME.md` §5.1 for the rationale.
- [ ] **Set `PCC_TRUSTED_PROXY_HOPS` before deploying:** the number of proxies in front of the gateway (a whole number, 0 to 8). In production the gateway does not start without it; it decides which `X-Forwarded-For` entry counts as the client address (`packages/gateway/src/middleware/rate-limiter.ts`). With 2 or more it does not start without `PCC_OUTER_PROXY` either: behind Cloudflare and the hosting edge set `PCC_OUTER_PROXY=cloudflare`.
- [ ] **Two rate allowances per client network (an IPv6 client by its /64), per minute, fixed in `packages/gateway/src/middleware/rate-limiter.ts`:** 3,000 for the files of the pages (a GET or HEAD answered by the dashboard's static handler or its page fallback, decided by the matched route) and 200 for everything else (the API, `/mcp`, streams, sockets, `/.well-known/`, `/`, every other method, and look-alikes such as `/api/x.css`). Health checks are not counted. The two counts are separate; each refuses with 429 and `Retry-After`, and `RateLimit-Limit` names the allowance that counted the call (health checks show 200 and count in neither). With `SERVE_DASHBOARD=true`, files under `/assets/` answer `Cache-Control: public, max-age=31536000, immutable` and under `/fonts/` `public, max-age=604800`; a CDN in front may cache them as long. Other files keep the static handler's `public, max-age=0`, and pages answer as before.

## Pipeline at a glance

```
merge to master
    │
    ▼
┌───────────────┐   docker/build-push-action
│  build-image  │   ───► ghcr.io/lamasu/pcc:<sha>, :latest
└───────┬───────┘       (ONE build, ONE push)
        │
        ▼
┌──────────────────┐   buildx imagetools create
│  deploy-staging  │   ───► retag <sha> → :staging
│  [env: staging]  │        Railway(staging) pulls :staging, redeploys
│  smoke /health   │        curl loop up to 3 min
└────────┬─────────┘
         │
         ▼  ┌─── Manual gate (reel 2: "continuous delivery") ───┐
         │  │  Run the "Deploy to Prod" workflow from Actions  │
         │  │  and pass the SHA. Clicking "Run" IS the gate.    │
         │  └────────────────────────────────────────────────────┘
         ▼
┌──────────────────┐   buildx imagetools create
│  deploy-prod     │   ───► retag <sha> → :prod
│  [workflow_      │        Railway(prod) pulls :prod, redeploys
│   dispatch]      │        https://capability.network/api/health
└──────────────────┘
```

The **same Docker manifest** flows through every stage. `:sha`, `:staging`, and `:prod` are aliases for the same underlying layers — no rebuild, no drift between environments.

## Verifying what is served

`GET /api/health` (and its bare alias `GET /health`) reports which source the running gateway was built from:

```bash
curl -s https://capability.network/api/health
# {"status":"ok","timestamp":"…","version":"0.1.0","commit":"<40-char sha>","commitSource":"build_argument",
#  "buildArg":"PCC_BUILD_SHA","sourceDigest":"sha256:<64 hex>","sourceDigestSpec":"pcc.source-digest/v1",
#  "deployMetadata":{"railwayGitCommitSha":null}}
# commit and buildArg are JSON null when commitSource is "unknown"
```

Every field except `deployMetadata` comes **only** from `/app/BUILD_INFO.json`, a file the Dockerfile writes into the image at build time. No runtime variable can change it.

| Field | Meaning |
|---|---|
| `commit`, `commitSource: "build_argument"` | The full 40-hex SHA a **build argument** named: `PCC_BUILD_SHA` (CI's `build-image` job passes `github.sha`; `:staging` and `:prod` are retags of that image) or `RAILWAY_GIT_COMMIT_SHA` (Railway passes it when it builds the Dockerfile). `buildArg` says which. Whoever runs a build chooses its arguments, so on its own this is a **claim**. |
| `commitSource: "unknown"` | No build argument named a commit (for example a local build without one). `commit` and `buildArg` are `null`; the gateway never guesses. |
| `sourceDigest` | `sha256:` digest of the source the image was built from, computed inside the build right after `COPY . .` and before anything is built (`scripts/source-digest.sh`, spec `pcc.source-digest/v1`: `packages/`, `apps/`, `docs/` and the root build files including `Dockerfile` and `.dockerignore`, without `node_modules`, `dist`, `.git` or the contract build directories). This is what binds `commit` to the code. |
| `deployMetadata.railwayGitCommitSha` | Railway's **runtime** `RAILWAY_GIT_COMMIT_SHA`, if set. Deploy metadata, not proof of the code served; never reported as `commit`. |

**How `commit` is bound to the code:**
- **CI (every image in GHCR):** `build-image` builds the image once, reads its `BUILD_INFO.json`, and fails unless it records `github.sha` **and** the digest of its own checkout of `github.sha`. Only then does it push that same image. An image whose `/api/health` would misreport its source never reaches GHCR.
- **Any served gateway, any time:** from a clone that has the commit, run `sh scripts/verify-build-source.sh <commit> https://capability.network`. It rebuilds the digested tree with `git archive <commit>` and compares both the digest and the recorded commit. `source MATCHES` means the image was built from exactly that commit's source, in the digest's scope. A Railway Dockerfile build of a commit verifies the same way.
- A build from a working tree with local or ignored files in scope (for example `.turbo` logs) gets a different digest. That is intended: its source is not exactly the commit's.

**What the logs and statistics keep, after an update to the test server:**
1. Send one request with a made-up word in its query: `curl -s "https://<test-server>/api/health?probe=TEST_zebra"`.
2. In the hosting's log of the gateway service, find its line with `"msg":"request completed"`. It must show the method, the route pattern (`"url":"/api/health"`), `statusCode` and `responseTime`, and neither `TEST_zebra` nor any IP address.
3. File one made-up report: `curl -s -X POST -H 'content-type: application/json' --data '{"type":"comment","message":"TEST_zebra deploy check"}' https://<test-server>/api/feedback` (answer 201 with an `id`).
4. While nobody else is filing reports (a report written between the two commands would be lost), remove it in the directory of `PCC_DB_PATH` (here `/app/data`): `grep -v TEST_zebra /app/data/feedback.jsonl > /app/data/feedback.jsonl.new && mv /app/data/feedback.jsonl.new /app/data/feedback.jsonl`; then `grep -c TEST_zebra /app/data/feedback.jsonl` prints `0`. Its write-audit row (route `/api/feedback`) stays until the age setting removes it.
5. Statistics are off when neither `POSTHOG_API_KEY` nor `VITE_POSTHOG_KEY` is set on the service; its start log then has no line `[posthog] Server-side analytics initialised`.

**What this cannot prove.**
- Whoever controls the deployment (the container's files, mounts or image) can serve different code and a different `BUILD_INFO.json`, including a copied digest. `/api/health` reports what the image's build recorded; it is not proof against the deployment operator.
- `sourceDigest` says which source files entered the build, not what the build then did with them. CI builds with the commit's own `Dockerfile` (which is inside the digest), but a build run with a different recipe (for example `docker build -f other.Dockerfile`) could record a matching digest and still change the code it builds.
- Trust therefore rests on the CI pipeline above and on who can build and deploy.

Build rules (Dockerfile, tested by `dockerfile-build-info.test.ts`):
- A **non-empty** build argument that is not a full 40-hex SHA **fails the build**, whether or not the other argument is valid. A 7-character prefix could be ambiguous, and anything else is not a commit.
- If both arguments are given and differ, **the build fails** rather than bake a stale commit.
- With no argument, `commit` is `null`. `BUILD_INFO.json` is always written (it always carries `sourceDigest`), after any earlier copy is removed. A missing or malformed source digest fails the build.
- `version` is a static literal (`"0.1.0"`; release-please does not bump it) and does not identify a deploy.

Once Railway serves the GHCR `:prod` image, `commit` after a Deploy to Prod run should equal the SHA you promoted, and `verify-build-source.sh` against production should report `MATCHES` for it.

## Semver + CHANGELOG automation

`release-please` watches Conventional Commits on `master` and maintains a rolling release PR. Merging it:

1. Bumps the version in `package.json` and `.release-please-manifest.json`
2. Generates/updates `CHANGELOG.md` from commit messages (`feat:`, `fix:`, etc.)
3. Creates a GitHub release + `vX.Y.Z` git tag
4. A follow-up job retags `ghcr.io/lamasu/pcc:<sha>` → `ghcr.io/lamasu/pcc:vX.Y.Z`

Your commits should follow Conventional Commits (`feat:`, `fix:`, `feat(scope)!:`, etc.) for release-please to classify them correctly.

## One-time setup (required before this pipeline works)

### 1. GitHub environments & manual prod trigger

`staging` environment: already created (no protection rules needed). Add a repo variable `STAGING_URL` (e.g. `https://<staging host>`) if you want the staging smoke test to run; omit it to skip the smoke check.

`production` environment: exists for audit/activity logging only. **GitHub Free on private repos cannot enforce required-reviewer rules**, so prod promotion runs as a separate manual-dispatch workflow (`Deploy to Prod`) instead. The "Run workflow" click IS the gate.

To promote a build to prod:
1. Find the SHA you want to promote in the staging deploy run (it's the commit SHA of the master push).
2. GitHub → Actions → **Deploy to Prod** → **Run workflow** → paste the SHA → **Run**.
3. The workflow checks the sha input, verifies the image exists, retags it as `:prod`, forces a Railway redeploy and waits for the new deployment's SUCCESS, then polls https://capability.network/api/health until it serves the promoted commit with buildArg PCC_BUILD_SHA, failing after 3 minutes otherwise.

If you upgrade to GitHub Pro ($4/mo) later, you can add a required-reviewer rule to the `production` environment and move the deploy-prod job back into `ci.yml` as an automatic push-to-master job — the Dockerfile/YAML is ready for that switch.

### 2. Railway services

In the Railway project for `pcc-gateway`:

1. **Change the production service's source** from `Dockerfile` to `Docker Image`:
   - Image: `ghcr.io/lamasu/physical-capability-cloud:prod`
   - Enable "Redeploy on image change" (Railway watches the manifest digest).
2. **Duplicate the production service** into a new **staging** environment:
   - Image: `ghcr.io/lamasu/physical-capability-cloud:staging`
   - Copy env vars (swap any prod-only secrets for test values).
   - Attach a staging-only domain (the platform provides one by default).

### 3. GHCR pull access

If the image is **private**, Railway needs a Personal Access Token with `read:packages`. Add it as a registry credential in Railway. If the image is **public** (typical for open-source projects), no credential is needed.

### 4. Remove `railway.toml` DOCKERFILE builder

Once Railway is pulling from GHCR, `railway.toml` is no longer the build source. You can delete the `[build]` section or leave it — Railway ignores it when the service is set to `Docker Image` source.

## Rollback

Rollback is retagging:

```bash
# Find the previous good SHA
gh run list --workflow=ci.yml --branch=master --limit=5

# Retag any prior SHA as :prod
docker buildx imagetools create \
  --tag ghcr.io/lamasu/physical-capability-cloud:prod \
  ghcr.io/lamasu/physical-capability-cloud:<prev-sha>
```

Railway sees the manifest digest change and redeploys in seconds. No git revert, no rebuild.

## Going back to the copy before an update

A version that opens the database for the first time keeps a whole copy of it beside the file before it changes
anything: `pcc.db.before-<first 12 characters of its commit>` (only when `/api/health` reports a `commit`). The start
log says `[store] copy before the update: <name> (<bytes> bytes, <ms> ms)`, or why none was made (too little room: it
needs twice the file with its `-wal` file, plus 64 MiB free). The two newest copies stay; none stays longer than 30 days.

To go back to the state before the version `<sha>`:

1. Stop the gateway. Then, in the database's folder, list the machines stopped or started again since the update
   (their rows in `operator_policies` that differ from the copy; `stopped` 1 is a stop, 0 a resume):

   ```bash
   sqlite3 pcc.db "ATTACH 'pcc.db.before-<first 12 of sha>' AS copy; SELECT kernel_id, json_extract(policy, '$.emergencyStop') AS stopped, updated_at, updated_by FROM (SELECT * FROM operator_policies EXCEPT SELECT * FROM copy.operator_policies);"
   ```

   Keep the list. The copy would undo each of these stops and resumes: a machine stopped since the update would be
   told `"emergencyStop":"clear"` and handed its queued jobs, and one started again would be stopped.
2. Move the database with those of its `-wal` and `-shm` files that are there (`pcc.db`, `pcc.db-wal`, `pcc.db-shm`)
   into one folder, `moved-away/` beside it, under the same names.
3. Copy `pcc.db.before-<first 12 of sha>` to `pcc.db`. Keep the copy itself until the old version runs. When
   `<sha>` is started again later, it makes a fresh copy under the same name, with what the old version wrote meanwhile.
   Then write the listed rows into it, so the old version starts with every stop and resume of the list:

   ```bash
   sqlite3 pcc.db "ATTACH 'moved-away/pcc.db' AS updated; INSERT OR REPLACE INTO operator_policies SELECT * FROM updated.operator_policies EXCEPT SELECT * FROM operator_policies;"
   ```

   Both versions keep a machine's stop in the same row and field, so the row is taken over whole. To check:
   `sqlite3 pcc.db "SELECT kernel_id, json_extract(policy, '$.emergencyStop') FROM operator_policies;"` shows each
   machine of the list as the list shows it.
4. Start the version that ran before `<sha>` (Rollback above). A later version would update the file again.

Everything else written since the update is gone. Stored files (`blobs/`, `feedback.jsonl`, `waitlist.jsonl` and the like)
and `workflow.sqlite` are not in the copy; they stay as they are. The copy sits on the same disk as the database: it
does not help when that disk is lost, so it is no backup.

## The right to settle (`PCC_SETTLEMENT_OPERATORS`)

Writes under `/api/escrow/` and `/api/fiat-ramp/` need a key with the `settlement` scope or the administrator's; the `operator` scope and keys with `"*"` get 403 there (a `"*"` key with `reason: "wildcard_not_settlement"`) and keep every other route, so machines keep their heartbeats, announcements, polls, claims and results. `PCC_SETTLEMENT_OPERATORS` is a comma-separated list of wallet addresses chosen by the owner: `POST /api/auth/provision` adds `settlement` to a new key only when the call proves one of them by a wallet sign-in (the answer's `settlement` field says whether it was granted and why not). Unset or empty, nobody receives it; with an entry that is not an address, nobody does either (`setting_malformed`). An e-mail sign-up, a wallet that is only named, a session key and an existing key never receive it; the administrator's key keeps working. A key holds the right only while its wallet stays on the list: taking the wallet off, or clearing the setting, ends it on the next request without revoking the key. The scope opens the routes and nothing more: the escrow writes that sign on chain still need the gateway admin secret. The scope checker judges the key a request carries, so a request that sends the admin secret together with an `operator` or `"*"` key gets 403 at these writes, as at `/api/admin/`; send the secret without a key. `GET /api/admin/keys/wildcard-audit` lists the unrevoked `"*"` keys by id for the administrator, to narrow or revoke them. The first step of a sign-in, `GET /api/auth/nonce`, now answers 429 `nonce_rate_limited` after 60 nonces a minute from one address (read through `PCC_TRUSTED_PROXY_HOPS`) and 503 `nonce_capacity` while 10,000 nonces are live.

## Public address of the gateway (`PCC_PUBLIC_URL`)

**Required in production.** `PCC_PUBLIC_URL` names the one address at which people and agents reach this installation: the scheme, host and port they type. A path isn't supported: a value with one (`https://example.test/pcc`) refuses the start with `public_origin_unconfigured: PCC_PUBLIC_URL may not carry a path, …; set it to https://example.test`, while a closing slash alone is fine. The older name `PCC_GATEWAY_URL`, read while `PCC_PUBLIC_URL` is empty, is refused the same way and by its own name. The gateway reads it from the setting and never from a request header (`Host`, `X-Forwarded-Host`, `X-Forwarded-Proto`).

```
PCC_PUBLIC_URL=https://gateway.example
```

What it is for:

- **Wallet sign-in.** The signed message's domain and URI must name this host and origin, so a message signed for another site is refused (`401 Domain mismatch`).
- **Passkeys.** The WebAuthn relying-party id is its host name, and the expected origin is its origin.
- **Links the gateway hands out**: agent packages, onboarding replies, context packs, contributor links, the URL of a paid request that the payment gate checks, and the wallet-link proofs.

`PCC_GATEWAY_URL` is the older name and is read only when `PCC_PUBLIC_URL` is empty. Provisioning and the identity sweeper write this one public address on chain as the gateway's address.

**Without it.** With `NODE_ENV=production` (the image's default) the gateway refuses to start: `start()` throws `public_origin_unconfigured: PCC_PUBLIC_URL must name this installation's public origin in production`, and nothing listens. A value that is not an `http(s)` URL without credentials refuses the start too, with `public_origin_unconfigured: PCC_PUBLIC_URL is not an http(s) origin without credentials`. Outside production the default is `http://localhost:$PORT`.

**A second host name.** The gateway answers for exactly one host. If the same deployment is also reachable under another name (the hosting platform's own host name next to the public domain, or a `www.` alias), then:

- a wallet sign-in made on the other name is refused with `401 Domain mismatch`, because the dashboard signs for the host in the address bar;
- a passkey registered on one name does not work on the other;
- links still point at the configured name.

So set `PCC_PUBLIC_URL` to the name users actually open, and redirect every other name to it at the edge. If it names the platform's host instead of the public domain, every sign-in from the public domain is refused. Check the value in each environment (staging and production) before promoting an image.

## Workflow runtime SQLite path

The `@pcc/workflow` package (`packages/workflow/`, branch `feat/workflow-runtime`) embeds a SQLite-backed durable execution runtime inside the Fastify monolith. It writes idempotency rows, the ALCOA+ event log, step memoization cache, workflow run state, and data-port lineage to **one SQLite file**. The package itself reads no env vars — the consuming service decides where the file lives.

### Required env var (gateway)

`WORKFLOW_DB_PATH` — absolute path passed to `openSqliteStore({ path })` in `packages/gateway/src/bootstrap.ts` (or wherever the gateway constructs its store handle). Recommended default:

```
WORKFLOW_DB_PATH=/app/data/workflow.sqlite
```

Sit it alongside the existing `PCC_DB_PATH` so both DBs share the same persistent volume.

### Railway volume mount (REQUIRED before any `@pcc/workflow` consumer ships)

Railway's default filesystem is ephemeral — every redeploy mints a fresh container with an empty disk. If `WORKFLOW_DB_PATH` points anywhere outside a mounted volume:

- in-flight workflow runs are lost on every deploy,
- the idempotency dedup cache is wiped (operator retries can double-spend),
- the hash-chained ALCOA+ event log is lost (compliance evidence: gone).

**Required setup**, both `staging` and `production` services:

1. Railway UI → project `diplomatic-compassion` → environment `<env>` → service `pcc-gateway` → Settings → Volumes → **Add volume**.
2. Mount path: `/app/data` (or any path that does NOT collide with the build output).
3. Set env var `WORKFLOW_DB_PATH=/app/data/workflow.sqlite`.
4. Optionally set `PCC_DB_PATH=/app/data/pcc.sqlite` to share the same volume (no functional change to PCC's existing DB; just consolidates persistent state).
5. Redeploy — confirm the file appears via `railway run ls /app/data`.

**Until both Railway volumes are mounted, do NOT merge the Phase 1 escrow-as-Activity migration PR** (or any other PR that adds a consumer of `@pcc/workflow`). The package works locally with ephemeral disk, so the failure is silent — no log line, no error — and we'd lose every in-flight workflow on the next redeploy.

### Backup

Treat `workflow.sqlite` as production data:

```bash
# Hot backup (consistent with WAL mode, no process pause)
sqlite3 /app/data/workflow.sqlite ".backup '/tmp/workflow.sqlite.bak'"
```

Ship to S3/Storacha on a daily cron. Whole-file size stays under 100 MB even with months of history (typical PCC workload: 10k runs/month × ~15 events × ~1 KB ≈ 150 MB/month of `events` growth — see `docs/WORKFLOW_RUNTIME.md` §5.3).

### Reference

Full rationale, growth math, vacuum guidance, and recovery semantics: [`docs/WORKFLOW_RUNTIME.md`](./WORKFLOW_RUNTIME.md) §5 (Operational notes). Public API: [`packages/workflow/README.md`](../packages/workflow/README.md).

## Local job dispatch on the production image (self-hosted labs)

The image sets `NODE_ENV=production` (Dockerfile). **In production the gateway never runs a submitted job on a device it hosts.** It holds no kernel signing key: its own kernel's evidence emitter has only the test-only zero-address key. So in production a job that passes every check below is queued too, with reason `no_kernel_signer`, for a node that signs with the kernel's registered key to pick up. A job that fails a check keeps that check's reason.

Outside production, a gateway runs a submitted job on a device it hosts only when ALL of these hold. Every other submitted job is queued for a remote node to pick up.

1. **Queue-only is off.** Outside production that's the default: only an exact `PCC_JOB_SUBMIT_QUEUE_ONLY=true` turns it on. In production it's the reverse: an unset variable or any value but an exact `false` means queue-only, and its reason, `queue_only`, comes before `no_kernel_signer` (a gateway with no explicit kernel config, items 2 and 3, reports `no_configured_local_kernel` first).
2. **An explicit kernel config:** `KERNEL_CONFIG` (the config JSON, inline) or `KERNEL_CONFIG_FILE` (a path to a JSON file). If both are set, `KERNEL_CONFIG` wins. With neither, the gateway generates a mock config, and a generated config never authorizes a local job.
3. **The config's `kernelId` isn't the placeholder `kernel_dev_001`.**
4. **The job is for that `kernelId`,** and that kernel's emergency stop reads clear. A stop that is engaged, or that can't be read, queues the job instead.

A submit can also send `queueOnly: true` to queue a job that would otherwise run locally.

`KERNEL_ID` names the generated mock config's kernel (default `kernel_dev_001`), and the setup routes use it when they generate or validate a config that names no kernel. It never turns local dispatch on by itself.

Enable local dispatch only on a gateway that untrusted callers can't reach.

Outside production, a lab that runs its devices in the gateway process sets an explicit kernel config, for example `KERNEL_CONFIG_FILE=/app/data/kernel-config.json`. In production its jobs wait in the queue for a node that signs with the kernel's registered key. pcc-node registers its signing key when it starts, but it takes no jobs yet (`pcc-node start` says so), so it doesn't run them.

To check the effective policy:
- The boot log prints `[jobs] Effective local dispatch policy` with `queueOnly`, `localDispatch` and, when local dispatch is off, the `reason`. In production, when the checks above pass, the reason is `no_kernel_signer`.
- `GET /api/setup/detect` (API key required) returns `jobs: { queueOnly, localDispatch }`. Its `localDispatch` is true only when the checks above pass for the config's own kernel AND at least one machine device has a loaded runner. In production it's false.

## Demo surfaces in production

In production the gateway serves no demo routes and starts no demo agent. The pizza demo's routes (`/api/demo/*` and `/sse/demo/*`) aren't registered, and the agent bridge starts its user and broker agents without its demo kernel agent, `kernel-gateway`. The dashboard's demo pages (`order.html`, `operator.html`, `driver.html`, `operator-capture.html` and the `pizza-*.html` pages) call those routes, so in production they don't work.

`PCC_DEMOS_ENABLED=true`, exactly, turns both back on in production, for a demo deployment. Unset, or any other value, leaves them off. Outside production they're on, whatever the variable says. The gateway reads it at boot.

## Buyer-funding V-next record: operator-approved live window

On production, keep all three variables **unset**: `PCC_VNEXT_RECORD_NETWORK`,
`PCC_VNEXT_ALLOW_TESTNET_RECORD`, and `PCC_VNEXT_TESTNET_BUYERS`. Leaving them unset
keeps testnet-record activation disabled; do not configure them as persistent production settings.

For **one operator-approved live window**, with an explicit go, set all three:

- `PCC_VNEXT_RECORD_NETWORK=base-sepolia` selects the pinned canonical deployment record.
- `PCC_VNEXT_ALLOW_TESTNET_RECORD=1` opts into a testnet-only record; only exact `1` works.
- `PCC_VNEXT_TESTNET_BUYERS=<list>` supplies the closed comma-separated buyer allow-list.

List entries must be lowercase Ethereum addresses or correctly EIP-55 checksummed addresses:
`0x` and 40 hex digits, written all in lowercase or exactly in the address's EIP-55 checksum case.
Any other entry invalidates the **entire** list: a bad checksum, an all-uppercase entry (unless
that spelling happens to be its checksum), an empty entry, whitespace, or an invalid address.
An empty or unset list permits nobody. A testnet-only activation for a verified buyer the list
does not allow is refused; once the record's own checks pass, the refusal is
`testnet_buyer_not_allowed`. After the live window, **unset all three variables** again; do not
leave the opt-in on production.

Keep `PCC_VNEXT_RECORD_LABEL` unset as well. If it is set to anything, even an empty value, the
reader refuses every record without a warning.

When the reader refuses a record it has read, the gateway logs one warning for that read,
`vnext_record_refused <code>`, naming the first rule the record fails. No funding then binds or
activates, because the expected chain is unavailable:

- `R-a`: the record's `specVersion` is not 2.
- `R-b`: `scheduleTestnetOnly` is missing or not a boolean, or it is true on a chain other than
  84532 or 31337.
- `R-c`: the record is testnet-only and `PCC_VNEXT_ALLOW_TESTNET_RECORD` is not exactly `1`.
- `R-d`: the file is not a JSON object; or a field the gateway reads fails its check (`mode`,
  `label`, `canonical`, `doNotPin`, `broadcast`, `factory`, `implementation`, `usdc`, `chainId`,
  `blockNumber`); or the schedule is not exactly one of the schema's two tuples: `scheduleId` is
  unknown, or `scheduleTestnetOnly` or a window (`challengeWindowSec`, `appealWindowSec`,
  `backupWindowSec`, `emergencyReviewWindowSec`, `minReclaimDelaySec`, `maxReclaimDelaySec`)
  differs from that `scheduleId`'s tuple; or `chainId` is not the chain of the
  `PCC_VNEXT_RECORD_NETWORK` directory.

The reader also refuses, with no warning, when `PCC_VNEXT_RECORD_NETWORK` is unset or is not
`base`, `base-sepolia`, `anvil` or `chain-<id>`; when the gateway cannot find the `@pcc/contracts`
package; or when the record file or one of its directories is missing, unreadable, a symlink, or
not a regular file or directory.

The `escrow_funding` and `funding_prepares` tables start empty. A scope activates through this path only when its kernel's operator policy selects buyer funding (`vnextBuyerFunding`), the deployment record and RPC settings are set for the window, the buyer prepares and funds, and the sweep verifies the funding.

### Buyer-funding verifier sweep (S1.2)

One run first retries activation for finalized funding records whose scopes are awaiting funding
inside their window. It then verifies eligible served or expired prepares, oldest first, at a
finalized chain block. Each pass handles at most 25 rows. Funding evidence, the escrow's funded
status and its milestones commit together; activation runs after that commit and is retried if
it fails while the window remains open.

The sweep starts only outside tests, when the deployment record resolves through the record
opt-ins and the RPC URL is valid. With the record variables unset (the production default), it
starts nothing, reads nothing and writes nothing.

`PCC_VNEXT_RPC_URL` has no default. Use HTTPS, or HTTP on `127.0.0.1`, `[::1]` or `localhost`.
Credentials in the user part and any `#` are refused. This is the window's fourth setting: unset
it along with `PCC_VNEXT_RECORD_NETWORK`, `PCC_VNEXT_ALLOW_TESTNET_RECORD` and
`PCC_VNEXT_TESTNET_BUYERS` after the window.

The endpoint must serve full block history (archive state is not needed). A verify of a funded prepare reads block headers at any height, back to block 0, to find the block at the prepare's creation time, then reads the escrow's `Funded` logs from that block on. With a node that has dropped old blocks, every such verify refuses, normally with `chain_read_failed`, and records nothing. A funded prepare that can't be proven can be searched in full again on every pass until its scope closes, so give the endpoint a request budget for a whole pass of such searches.

Select buyer funding in the kernel's operator policy with `vnextBuyerFunding: "dry-run-unit-testnet-v1"`.
The buyer uses `POST /api/buyer-funding/scopes/:scopeId/prepare` and
`GET /api/buyer-funding/scopes/:scopeId/prepare`; the operator uses
`GET /api/operator/scopes/:scopeId/funding-prepare` and
`POST /api/operator/scopes/:scopeId/funding-prepare/signature` to sign offline.
Every route answers 503 `buyer_funding_unavailable` while the record or RPC URL is unset.

`PCC_VNEXT_FUNDING_SWEEP_INTERVAL_SEC` is optional: a decimal integer from 60 to 180 seconds,
default 60. The `escrows.version` value `vnext-buyer` marks a buyer-funded V-next row.

For a `vnext-buyer` row, `POST /api/escrow/chain/:address/fund` answers HTTP 409
`escrow_buyer_funded`, and the settlement crank answers `blocked` with that reason.
The EAS release and attestation routes also answer HTTP 409 `escrow_buyer_funded` for these rows.
An unrecognized escrow version answers HTTP 409 `escrow_version_unknown` on those EAS routes.

## Temporary compatibility flags

### `PCC_KERNEL_LEGACY_SIGNING_PROOF` (kernel registration's static proof)

- **Default: off.** `POST /api/kernels` binds a signing key only with a fresh registration challenge (`POST /api/kernels/registration-challenges`, then `registrationProof: {challengeId, signature}`). A static `signingProof` answers 403 `legacy_signing_proof_disabled`. The boot log states the flag's value.
- **`PCC_KERNEL_LEGACY_SIGNING_PROOF=allow`** (that exact value) accepts the static `signingProof` again, the signature over `pcc-kernel-signing-key:<kernelId>`. Use it only while a static-proof sender is still in service:
  - the kernel SDK's `registerKernel(..., { signingKey })`;
  - `scripts/register-print-kernel.mjs`;
  - `scripts/rehearse-loop.mjs`.
- **While it is `allow`, the static proof is a credential.** Ed25519 and RFC 6979 ECDSA signatures are deterministic, so that proof never changes. Anyone who has seen it can present it again, and it authorizes profile writes on its kernel (name, location, assurance tier, a location opt-out) from any API key. Treat it as a secret while the flag is on.
- **It does not help two-step senders.** A sender that creates a kernel without a proof and binds its key in a second request (pcc-node before its registrationProof release, and the starter runbook's old order) is refused whatever the flag says. Those senders move to `registrationProof` before this registration change deploys.
- **Sunset:** the flag and its code path are removed in the first gateway release at least 30 days after the registration challenge reaches production, and only once the senders above send `registrationProof`. Never set it in production after that release ships.

## What this does NOT yet include

- **Canary / weighted rollout** — would require Cloudflare Workers or a Railway replica layer to split traffic. Skipped until capability.network has enough traffic to warrant it.
- **Auto-rollback on error rate** — Sentry + Railway API could wire this up as a follow-up.
- **Multi-region** — single Railway region for now.
- **A limit on the server's spending in money.** `PCC_SERVER_SPEND_PER_CALLER` and `PCC_SERVER_SPEND_ALL` count attempts of each kind, not dollars, in the memory of one process: they start again at every start of the server, an update included, and a second gateway process counts by itself. Run exactly one gateway process, and set the money ceiling in each provider's own account.
