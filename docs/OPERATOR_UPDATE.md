# Taking this update: a page for the person who runs the server

This page is for whoever runs the server, and it assumes no programming. It lists every
setting this update needs, in the order to set them, and for each one: what happens
without it, and how to see that it is right. The last part says how to take the update
back.

It names settings only. You choose the values: an address you control, a number that
fits your server. Nothing here is a value to copy.

The first start adds one small table (`store_upgrades`) and, once, before it checks any
setting, compares eight rows about rights and corrects those of them whose rights differ
(at most five). A row that somebody changed by hand stays as it is, and the log names it.
Taking the update back needs no database step: the earlier server ignores the table, and
the corrected rows change nothing there (it loads them but never applied them). On a new database the
order matters: a start with the demo seed on (`PCC_SEED_DATA=true`) while no machine exists
writes the seed's rights rows over any you changed, so change them after such a start or keep
the seed off.

## Before the update: set these, in this order

Set each one in the hosting platform's settings for the gateway, then deploy.

| # | Setting | Without it | How you see it is right |
|---|---------|------------|-------------------------|
| 1 | `PCC_PUBLIC_URL` | In production the server does not start. Its log names `public_origin_unconfigured`. | The server starts, and signing in with a wallet on the public address works. A wallet sign-in or a passkey works only at this address; on another name of the same server it gets 401 `Domain mismatch` (see "A second host name" in `DEPLOY.md`). |
| 2 | `PCC_TRUSTED_PROXY_HOPS` | In production the server does not start. | The server starts. Limits apply to each visitor, not to everyone at once. |
| 3 | `PCC_OUTER_PROXY` (needed in production with setting 2 at 2 or more; allowed only with 2 or more) | In production with two or more proxies counted the server does not start, and its log names `PCC_OUTER_PROXY` and its three forms: `cloudflare`, the outer proxy's networks, or `any` alone (the outermost proxy trusted by its place alone, right only where nothing but that proxy can reach the one behind it; the start's log then says so once). | Each visitor has a count of their own: open any page on a computer and on a phone on a mobile network (not on the same Wi-Fi). Each answer's `RateLimit-Remaining` goes down for that device only. The start's log says how many proxies are counted and that the outer one is checked. |
| 4 | `PCC_TREASURY_ADDRESS` (and `TEMPO_RECIPIENT` if you take payments on Tempo) | Priced routes answer 503 `payments_not_configured` and charge nobody. | The agent card at `/.well-known/agent-card.json` shows your address as the recipient. |
| 5 | `PCC_SERVER_SPEND_PER_CALLER`, `PCC_SERVER_SPEND_ALL`, `PCC_SERVER_SPEND_WINDOW_MS` | Anything the server pays for itself (letters, labels, encryption keys, the faucet, identity registrations, escrow and settlement transactions, orders the server pays) answers 503 `server_spend_limits_unset`, for the administrator too (settlement releases and protocol escrows among it). | Sending a letter or label works, until a caller reaches your limit. Each kind of spend counts by itself: whoever sets 10 for everybody together gets at most 10 letters and 10 labels in one window. An attempt that the provider refuses counts too. The counts live in memory and begin again when the server starts. |
| 6 | `PCC_STORAGE_QUOTA_PER_CALLER_MB`, `PCC_STORAGE_QUOTA_TOTAL_MB` | Uploads that need new space answer 503 `storage_space_not_configured`. Files already stored can still be read. Any number of MB from 0 up is taken, fractions too; 0 refuses every upload that needs new space. | An upload works. Deleting a file does **not** free its space, because its bytes stay stored; the deletion answer says so. |
| 7 | `PCC_DIAGNOSTIC_BUNDLES_PER_OWNER`, `PCC_DIAGNOSTIC_DECRYPT_ATTEMPTS` | Uploading or fetching a diagnostic bundle answers 503 and names the missing setting. | A machine's diagnostic upload works. |
| 8 | `PCC_CAPTURE_MODELS`, `PCC_CAPTURE_RUNNER_TIMEOUT_MS` | A 3D capture run is refused by name. Other captures go on. | A 3D capture run starts. |
| 9 | `BASE_RPC_URL` | The gasless status names no address. | The gasless status shows an address. |
| 10 | `PCC_X402_ENABLED`, `PCC_X402_CHAIN`, `PCC_AGGREGATOR_TREASURY` | With the gate off, the aggregator's paid tools are free, as before. With the gate on and a chain or payee that can't be used, paid tools answer 503 `payment_gate_misconfigured`. | A paid tool asks for payment. |
| 11 | `PCC_SETTLEMENT_OPERATORS` | Nobody can move money through `/api/escrow/` and `/api/fiat-ramp/` writes, except the administrator. Other routes changed too; see "What people using the server notice". | A wallet on your list signs in and makes a key, and the answer says `settlement` was granted. To take a wallet's right away, remove it from the list. That works on its next request, without revoking its key. |
| 12 | `WAITLIST_ADMIN_TOKEN` (unchanged) | The waitlist review pages refuse. | The review pages open with your token. After 10 wrong tokens in an hour, that address is refused for an hour, and the log says so. The right token from another address always passes. |

### Which proxies count (settings 2 and 3)

Limits count each visitor by the address the proxies in front of the server report.

- **Behind Cloudflare and the hosting company's edge:** set `PCC_TRUSTED_PROXY_HOPS` to 2
  and `PCC_OUTER_PROXY` to `cloudflare`. Each visitor is then counted by their own address.
  These settings decide how calls are counted, not who may call. Instead of the word you can
  give the outer proxy's networks, separated by commas (`192.0.2.0/24, 2001:db8::/32`).
- **Only the hosting company's edge in front:** set `PCC_TRUSTED_PROXY_HOPS` to 1 and leave
  `PCC_OUTER_PROXY` unset.
- **Two or more proxies, and nothing but the outermost can reach the one behind it:** set
  `PCC_OUTER_PROXY` to `any`. The outermost proxy is then trusted by its place alone, and the
  start's log says so once. `any` stands alone; beside `cloudflare` or a network it is an entry
  that can't be read.

The server does not start, and its log names `PCC_OUTER_PROXY`, when the setting is unset in
production with `PCC_TRUSTED_PROXY_HOPS` at 2 or more, cannot be read, names no network, uses a
word other than `cloudflare` or `any`, puts `any` beside another entry, or is set while
`PCC_TRUSTED_PROXY_HOPS` is below 2. The list for `cloudflare` is kept in the code with the
day it was read, and is renewed when Cloudflare publishes a new one.

### Two allowances a minute: the pages' files and everything else

Every visitor's network (an IPv6 visitor by its /64) has two counts a minute that never touch
each other. Neither is a setting.

- **The files of the pages: 3,000 a minute.** A file or page that the dashboard serves to a
  GET or HEAD: the scripts, styles, fonts and pictures under the dashboard's folder, and the
  app's pages. A first visit to one page loads about 40 files.
- **Everything else: 200 a minute.** The API, `/mcp`, the streams, the sockets,
  `/.well-known/`, the home page `/`, every other method (POST, PUT, ...), and addresses that
  only look like a file, such as `/api/x.css`. Only the health checks are not counted.

Above either one the server answers 429 with `Retry-After`, and only that count refuses: a
visitor who loaded many pages can still use the API, and the other way round. Each counted
answer's `RateLimit-Limit` says which count it was (3000 or 200); the health checks show 200
and count in neither.

Files under `/assets/` carry their content's fingerprint in their name, so a browser keeps
them for a year without asking again (`Cache-Control: public, max-age=31536000, immutable`);
the fonts under `/fonts/` are kept for a week. Pages and other files are asked for as before.
To see it: open a page twice, and the second time the browser's network panel shows the
`/assets/` files taken from its cache.

## Bounds that protect the server's memory (optional)

These have defaults. Set one only if your server needs a different size. A value that is
not a whole number above zero stops the start, and the log names the setting.

| Setting | Default | What it bounds |
|---------|---------|----------------|
| `PCC_ANOMALY_STORE_MB` | 16 | Megabytes all anomaly reports may hold together. When full, a new report gets 429 `anomaly_store_full` until reports are resolved. |
| `PCC_RELAY_MAX_CONVERSATIONS` | 10,000 | Conversations the agent relay keeps. The oldest gives way to a new one. |
| `PCC_RELAY_MAX_QUEUED_AGENTS` | 10,000 | Offline agents the relay holds messages for. A message for one more offline agent is not queued. |
| `PCC_RELAY_MAX_HELD_MB` | 64 | Megabytes all relay messages may hold together. |
| `PCC_WRITE_AUDIT_MAX_AGE_DAYS` | keep all | Days write-audit rows are kept, the rows of wallet set-up calls (`wallet_ceremony`) among them. |
| `PCC_FEEDBACK_GLOBAL_RATE_MAX` | 600 | Feedback reports per minute, for everybody together. |
| `PCC_REGISTRY_SNAPSHOT_KEEP` | unset: all kept | Registry snapshot files kept. With a number the oldest beyond it are deleted, and their digests answer 404. |

## What your own machines need

Your printer, plate reader, robot and their programs keep working with the keys they
have. That includes old keys made with an e-mail address, or with a wallet they only
named. Heartbeats, announcements, polls, claims and job status updates go on as before.

Handing in evidence (`POST /api/operator/evidence`) needs a key for the operator's
**proven** wallet: a key made after signing in with that wallet. This is the same rule
as before this update. A key that only names a wallet gets 403 there.

Reading back what was written to the support desk needs that proof too. An older key
that only names its operator, by a wallet or by an e-mail address, can still write there,
but `pcc-node support --check` (`GET /api/operator/support/mine`) and reading one thread get
403 with the reason `operator_proof_required`. Reading that operator's notification channels
gets the same 403. A key made after signing in with the operator's wallet reads both, and so
does a signed-in session of that wallet. A machine that was registered under a sign-up
handle keeps reading both with the key of that sign-up.

Sending a letter (`POST /api/lob/letters`) takes the same proof as buying a label
(`POST /api/carrier/shipments`): a key made after signing in with the machine's operator wallet,
a signed-in session of that wallet, the key of the sign-up handle the machine is registered
under, or the administrator. An older key that only names the operator gets 403
`not_kernel_operator`, and the session cookie alone gets 403 `explicit_credential_required`.

The parameters of an agreed job (`GET /api/negotiate/session/:id`) answer 404 to every
machine's key that doesn't prove the wallet the machine is registered to, the key of a
sign-up handle included. The job's buyer reads them as before. `pcc-node` asks for the job's
settlement first, and that needs the same proof.

Notification channels are kept in the server's memory, as before this update: after a start
of the server they have to be entered again.

Whoever may run a machine, with the key its heartbeats use, may always stop it. Starting it
again needs the administrator, or a key or session made from your signed-in wallet; the
sign-in cookie alone is not enough.
The administrator's secret (`X-Admin-Key`) goes alone for the writes under `/api/escrow/` and
`/api/fiat-ramp/`, but starting a stopped machine needs a key or a sign-in beside it: alone
it gets 401 there, as before this update.
Saving a machine's policy never ends its stop. A `PUT` or `PATCH` of
`/api/operator/policy/:kernelId` that would leave a stopped machine running gets 409
`emergency_stop_kept` and changes nothing, for the administrator too; only
`POST /api/operator/emergency-resume` starts the machine again.

A robot that asks for its approved jobs (`GET /api/operator/approvals?kernelId=`) with its
own key gets 403 with the reason `operator_proof_required`, which names the missing proof.

## What people using the server notice

- A request for a record the caller has no right to gets the same answer as a record that doesn't exist (404).
- `GET /api/escrow` and one escrow by its id (the agent tools `pcc_list_escrows` and `pcc_get_escrow`) answer with the escrows the caller pays and those of jobs the caller may read. A key that proves no wallet gets 403 `identity_unverified` from both. An escrow asked for by its address on the chain (`0x…`) is read from the public chain, whoever pays it; the reads under `/api/escrow/chain/` go on.
- The notification channels of an operator answer 404 `operator_not_found` to a signed-in wallet that operates no machine.
- Three stores make room for a new entry by dropping an older one: the agent relay drops its oldest conversation, the photo store drops the oldest photo of the same owner, and the diagnostic store drops the oldest bundle of the same owner (never another owner's). Beside them, the sessions at `/mcp`, the sessions of the set-up wizard and the open sign-ins (nonces of the wallet sign-in) give a newcomer the place of the network that holds the most, its least recently used session or its oldest sign-in (the newcomer's own network gives it when it holds as many as any other). Whoever comes back to a wizard session that gave its place reads 404 `session_ended` and begins again. The sign-ins answer 503 `nonce_capacity` and the wizard 503 `wizard_sessions_full` only when nothing can be given. The store of anomaly reports drops its oldest resolved report, by count and by bytes as many as the new report needs; open reports stay, and with none resolved it still answers 429 `anomaly_store_full`. Every other full store refuses a new entry by name and keeps the older ones. One submitter can hold at most a quarter of the human verification requests, and past that gets 429 `verification_share_full`. In the same way, one address can add at most a quarter of the waitlist file's size (429 `waitlist_share_full`), and one caller at most a quarter of the feedback file's size (429 `feedback_share_full`). Each count starts again once a day passes with nothing new from that address or caller. One caller (the identity it proved, else its network) holds at most a quarter of each NEAR store, the quotes, the intents and their owners (429 `near_share_full`), and of the shared skills (429 `shared_skills_share_full`); its place comes back as its own entries run out (a quote at its `validUntil`, an intent or a skill after a day). Counts kept in memory begin again with every start of the server: these shares, the server's own spending (setting 5) and the wrong review tokens (setting 12).
- Keys with few rights (contributor, verifier, auditor, template author) reach what anybody may reach without a key, the routes about themselves, and the routes whose rule names their right. Everything else answers 403 `no_scope_rule`.
- `/onboard/snippet.json` no longer names a package to install. It says to paste the snippet into an AI chat, or to fetch it from `/snippet.md`.
- Work that names no machine can be claimed under any free name. Such a claim ends when the work doesn't begin: an hour after the claim, after the time the work can begin (`pickupReadyAt`), after the claimer's last step or after the arrival time the claimer gave with the claim (`etaMin`), whichever comes last, and at the latest a day after the later of the claim and that time. The offer is then open again, or `expired` when its own time is over (a courier job's ends 30 minutes after `pickupReadyAt`, or two hours after posting without one, unless the poster gave it a time of its own). The claimer reads the moment in `claimLapsesAt`, and holds at most 20 free-name claims that are not finished, begun ones included (409 `open_claim_limit`); delivering one, the poster cancelling one, or one lapsing before its work begins frees a place. A claim made before the update is held like a claim under a machine: it doesn't end by itself and doesn't count toward the 20. A claim under a machine that the caller runs doesn't end by itself.
- Every live stream that takes a stream place ends after 30 minutes, and the page that shows it connects again by itself; the streams of `/mcp` and of the commentary take no place and end after 30 minutes too. A stream place counts for the address and, when signed in, for the account: 20 for one address (429 `too_many_connections`), 10 for one account (429 `too_many_streams_for_account`) and 1,000 for everybody (503 `streams_full`), of which the last 250 are kept for signed-in callers (503 `streams_kept_for_signed_in`). The camera stream of a machine (`/api/relay/:kernelId/camera/stream`) takes no stream place and doesn't end by itself; the demo streams end by themselves. A stream that doesn't open is tried again once a minute, and the page says so.
- Uploading a file whose bytes are stored already answers with what the bytes show. The label, the category, the offer and the time that the first uploader set go to that uploader, the administrator and, for a file the uploader made public and linked to an offer, everybody who asks with `?public=true`; any other signed-in caller who asks `GET /api/storage/:cid/meta` reads only the cid, the size, the media type and where the bytes are kept.
- Deleting a stored file doesn't give its space back (see setting 6).
- A copy of the agent tools (`packages/mcp-server`) installed before this update may keep an older address. Its sign-in with a wallet (`pcc_buyer_sign_in`) then answers 401 `Domain mismatch`, because the message has to name the public address. Set `PCC_URL` to `https://capability.network`, or install the copy again; a new copy calls that address by default.
- Changing, cancelling, decomposing, publishing, assigning or marking a request belongs to the administrator and to whoever created it, as long as this server remembers who that was: from its start, for at most 10,000 requests; when that is full, the creator who holds the most loses its oldest. For a request made before the update, or before any later start, it is the administrator's alone. Finish what is open before you deploy, or do it afterwards as the administrator.
- A page that is open in a browser while the new version starts needs a reload: the script files that belong to it are gone, and a click that needs one of them shows an error.

## Order of the update

1. Set settings 1 to 12 above, and any bound you want to change. Set them on the test server first, with its own values, `PCC_PUBLIC_URL` with its own address among them: every merge reaches the test server by itself.
2. Deploy the new image.
3. Check the server starts. If it doesn't, its log names the missing or wrong setting. It names one at a time: with both of the first two missing, it names setting 2 first, and with setting 2 at 2 or more it names setting 3 before setting 1. `/health` says `ok` also while settings are missing; the line the log writes at the start names them.
4. Go through the "How you see it is right" column. It stays the check for each setting.

## Taking the update back

1. Put the previous image back. In this pipeline that means retagging the previous good build as `prod`; see "Rollback" in `DEPLOY.md`.
2. You can leave the settings in place. The previous version ignores the ones it does not know.
3. No database step is needed: the earlier server ignores the `store_upgrades` table, and the corrected rows change nothing there. Files uploaded meanwhile stay stored.
4. Know what comes back with the previous version:
   - Everyone who signed in with a wallet signs in again. The previous version looks a session up by its token; this one stores only the token's hash, so the previous version finds none of these sessions. A key that such a sign-in made still works there until it ends by itself, at most 12 hours after it was made.
   - A file uploaded in the meantime stays readable by its address, as the previous version reads files. Its uploader may be refused when deleting it there (403 `forbidden`): this version records the uploader as a wallet in small letters or as the key that uploaded, and the previous version deletes only for an exact match with its own name for the caller. Once the update is back, the uploader can delete it.
   - An offer claimed under a free name doesn't lapse there: the previous version lets only open offers lapse. Its poster can cancel it.
   - A release that was sent and whose receipt wasn't seen: look at the milestone on the chain before you send it again. The contract pays a milestone once. A second release is refused (`Not attested`) and costs only the network fee for the transaction, because the previous version sends a release with a fixed gas limit and doesn't try it first.
5. Know what the previous version doesn't have: the limits and refusals of this update, among them the `settlement` right and `PCC_SETTLEMENT_OPERATORS`. Go back only for as long as the repair takes.
