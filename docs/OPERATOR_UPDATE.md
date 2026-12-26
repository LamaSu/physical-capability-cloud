# Taking this update: a page for the person who runs the server

This page is for whoever runs the server, and it assumes no programming. It lists every
setting this update needs, in the order to set them, and for each one: what happens
without it, and how to see that it is right. The last part says how to take the update
back.

It names settings only. You choose the values: an address you control, a number that
fits your server. Nothing here is a value to copy.

The first start adds one small table (`store_upgrades`) and corrects up to eight rows
about rights once, before it checks any setting. A row that somebody changed by hand stays
as it is, and the log names it. Taking the update back needs no database step, because
the earlier server reads neither.

## Before the update: set these, in this order

Set each one in the hosting platform's settings for the gateway, then deploy.

| # | Setting | Without it | How you see it is right |
|---|---------|------------|-------------------------|
| 1 | `PCC_PUBLIC_URL` | In production the server does not start. Its log names `public_origin_unconfigured`. | The server starts, and signing in with a wallet on the public address works. |
| 2 | `PCC_TRUSTED_PROXY_HOPS` | In production the server does not start. | The server starts. Limits apply to each visitor, not to everyone at once. |
| 3 | `PCC_OUTER_PROXY` (optional; needs setting 2 at 2 or more) | With two or more proxies counted, the outermost one is trusted by its place alone, and the start's log says so once. Set it wherever the hosting company's own address answers from outside too. | Each visitor has a count of their own: open any page on a computer and on a phone on a mobile network (not on the same Wi-Fi). Each answer's `RateLimit-Remaining` goes down for that device only. The start's log says how many proxies are counted and that the outer one is checked. |
| 4 | `PCC_TREASURY_ADDRESS` (and `TEMPO_RECIPIENT` if you take payments on Tempo) | Priced routes answer 503 `payments_not_configured` and charge nobody. | The agent card at `/.well-known/agent-card.json` shows your address as the recipient. |
| 5 | `PCC_SERVER_SPEND_PER_CALLER`, `PCC_SERVER_SPEND_ALL`, `PCC_SERVER_SPEND_WINDOW_MS` | Anything the server pays for itself (letters, labels, encryption keys, the faucet) answers 503 `server_spend_limits_unset`. | Sending a letter or label works, until a caller reaches your limit. |
| 6 | `PCC_STORAGE_QUOTA_PER_CALLER_MB`, `PCC_STORAGE_QUOTA_TOTAL_MB` | Uploads answer 503 `storage_space_not_configured`. Files already stored can still be read. | An upload works. Deleting a file does **not** free its space, because its bytes stay stored; the deletion answer says so. |
| 7 | `PCC_DIAGNOSTIC_BUNDLES_PER_OWNER`, `PCC_DIAGNOSTIC_DECRYPT_ATTEMPTS` | Uploading or fetching a diagnostic bundle answers 503 and names the missing setting. | A machine's diagnostic upload works. |
| 8 | `PCC_CAPTURE_MODELS`, `PCC_CAPTURE_RUNNER_TIMEOUT_MS` | A 3D capture run is refused by name. Other captures go on. | A 3D capture run starts. |
| 9 | `BASE_RPC_URL` | The gasless status names no address. | The gasless status shows an address. |
| 10 | `PCC_X402_ENABLED`, `PCC_X402_CHAIN`, `PCC_AGGREGATOR_TREASURY` | With the gate off, the aggregator's paid tools are free, as before. With the gate on and a chain or payee that can't be used, paid tools answer 503 `payment_gate_misconfigured`. | A paid tool asks for payment. |
| 11 | `PCC_SETTLEMENT_OPERATORS` | Nobody can move money through `/api/escrow/` and `/api/fiat-ramp/` writes, except the administrator. Every other route goes on. | A wallet on your list signs in and makes a key, and the answer says `settlement` was granted. To take a wallet's right away, remove it from the list. That works on its next request, without revoking its key. |
| 12 | `WAITLIST_ADMIN_TOKEN` (unchanged) | The waitlist review pages refuse. | The review pages open with your token. After 10 wrong tokens in an hour, that address is refused for an hour, and the log says so. The right token from another address always passes. |

### Which proxies count (settings 2 and 3)

Limits count each visitor by the address the proxies in front of the server report.

- **Behind Cloudflare and the hosting company's edge:** set `PCC_TRUSTED_PROXY_HOPS` to 2
  and `PCC_OUTER_PROXY` to `cloudflare`. A call through Cloudflare is then counted by the
  visitor's address. A call to the hosting company's own address of the server, which
  answers without Cloudflare, is counted by the caller's own address, not by what the
  caller wrote into a header. A call that comes from the outer proxy's own networks is
  counted by what that proxy reports. These settings decide how calls are counted, not who
  may call: to let in only what comes through the outer proxy, restrict the hosting
  company's address to it. Instead of the word you can give the outer proxy's networks,
  separated by commas (`192.0.2.0/24, 2001:db8::/32`).
- **Only the hosting company's edge in front:** set `PCC_TRUSTED_PROXY_HOPS` to 1 and leave
  `PCC_OUTER_PROXY` unset.

The server does not start, and its log names `PCC_OUTER_PROXY`, when the setting cannot be
read, names no network, uses a word other than `cloudflare`, or is set while
`PCC_TRUSTED_PROXY_HOPS` is below 2. The list for `cloudflare` is kept in the code with the
day it was read; a network Cloudflare adds later makes the visitors behind it share one
count until the list is updated, and never lets anybody choose theirs.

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
| `PCC_WRITE_AUDIT_MAX_AGE_DAYS` | keep all | Days write-audit rows are kept. |
| `PCC_FEEDBACK_GLOBAL_RATE_MAX` | 600 | Feedback reports per minute, for everybody together. |
| `PCC_REGISTRY_SNAPSHOT_KEEP` | 500 | Registry snapshot files kept. |

## What your own machines need

Your printer, plate reader, robot and their programs keep working with the keys they
have. That includes old keys made with an e-mail address, or with a wallet they only
named. Heartbeats, announcements, polls, claims and job status updates go on as before.

Handing in evidence (`POST /api/operator/evidence`) needs a key for the operator's
**proven** wallet: a key made after signing in with that wallet. This is the same rule
as before this update. A key that only names a wallet gets 403 there.

Reading back what was written to the support desk needs that proof now too. An older key
that only names its operator, by a wallet or by an e-mail address, can still write there,
but `pcc-node support --check` (`GET /api/operator/support/mine`) and reading one thread get
403 with the reason `operator_proof_required`. Reading that operator's notification channels
gets the same 403. A key made after signing in with the operator's wallet reads both, and so
does a signed-in session of that wallet. A machine that was registered under a sign-up
handle keeps reading both with the key of that sign-up.

The parameters of an agreed job (`GET /api/negotiate/session/:id`) answer 404 to every
machine's key that doesn't prove the wallet the machine is registered to, the key of a
sign-up handle included. The job's buyer reads them as before. `pcc-node` asks for the job's
settlement first, and that needed the same proof before this update already.

Notification channels are kept in the server's memory, as before this update: after a start
of the server they have to be entered again.

Whoever may run a machine, with the key its heartbeats use, may always stop it. Starting it
again needs the administrator, or a key or session made from your signed-in wallet; the
sign-in cookie alone is not enough.
The administrator's secret (`X-Admin-Key`) needs a key or a sign-in beside it there: alone
it gets 401, as before this update.

A robot that asks for its approved jobs (`GET /api/operator/approvals?kernelId=`) with its
own key gets 403 with the reason `operator_proof_required`, which names the missing proof.
No approved job ran this way before this update either.

## What people using the server notice

- A request for a record the caller has no right to gets the same answer as a record that doesn't exist (404).
- `GET /api/escrow` and one escrow by its id (the agent tools `pcc_list_escrows` and `pcc_get_escrow`) answer with the escrows the caller pays and those of jobs the caller may read. Before this update they answered with every escrow. A key that proves no wallet gets 403 `identity_unverified` from both. An escrow asked for by its address on the chain (`0x…`) is read from the public chain, whoever pays it; the reads under `/api/escrow/chain/` go on.
- The notification channels of an operator answer 404 `operator_not_found` to a signed-in wallet that operates no machine; before this update it got an empty list.
- Three stores make room for a new entry by dropping an older one: the agent relay drops its oldest conversation, the photo store drops the oldest photo of the same owner, and the diagnostic store drops the oldest bundle of the same owner (never another owner's). Beside them, the sessions at `/mcp` and the open sign-ins (nonces of the wallet sign-in) give a newcomer the place of the network that holds the most, its least recently used session or its oldest sign-in (the newcomer's own network gives it when it holds as many as any other); the sign-ins answer 503 `nonce_capacity` only when nothing can be given. The store of anomaly reports drops its oldest resolved report, by count and by bytes as many as the new report needs; open reports stay, and with none resolved it still answers 429 `anomaly_store_full`. Every other full store refuses a new entry by name and keeps the older ones. One submitter can hold at most a quarter of the human verification requests, and past that gets 429 `verification_share_full`. In the same way, one address can add at most a quarter of the waitlist file's size (429 `waitlist_share_full`), and one caller at most a quarter of the feedback file's size (429 `feedback_share_full`). Each count starts again once a day passes with nothing new from that address or caller. Counts kept in memory begin again with every start of the server: these shares, the server's own spending (setting 5) and the wrong review tokens (setting 12).
- Keys with few rights (contributor, verifier, auditor, template author) reach what anybody may reach without a key, the routes about themselves, and the routes whose rule names their right. Everything else answers 403 `no_scope_rule`.
- `/onboard/snippet.json` no longer names a package to install. It says to paste the snippet into an AI chat, or to fetch it from `/snippet.md`.
- Deleting a stored file doesn't give its space back (see setting 6).
- A copy of the agent tools (`packages/mcp-server`) installed before this update calls the hosting company's address unless `PCC_URL` says otherwise. Everything goes on there except the sign-in with a wallet (`pcc_buyer_sign_in`): the copy signs a message naming the address it calls, and the server answers 401 `Domain mismatch` to every message that doesn't name its public address. Set `PCC_URL` to `https://capability.network`, or install the copy again; a new copy calls that address by default.

## Order of the update

1. Set settings 1 to 12 above, and any bound you want to change. Set them on the test server first, with its own values, `PCC_PUBLIC_URL` with its own address among them: every merge reaches the test server by itself.
2. Deploy the new image.
3. Check the server starts. If it doesn't, its log names the missing or wrong setting. It names one at a time: with both of the first two missing, it names setting 2 first. `/health` says `ok` also while settings are missing; the line the log writes at the start names them.
4. Go through the "How you see it is right" column. It stays the check for each setting.

## Taking the update back

1. Put the previous image back. In this pipeline that means retagging the previous good build as `prod`; see "Rollback" in `DEPLOY.md`.
2. You can leave the settings in place. The previous version ignores the ones it does not know.
3. No database step is needed: the earlier server reads neither the `store_upgrades` table nor the corrected rows.
4. Know what comes back with the previous version. It doesn't read `PCC_SETTLEMENT_OPERATORS`. Its money writes under `/api/escrow/` and `/api/fiat-ramp/` are again open to every key with the `operator` right or with all rights, and the `settlement` right means nothing to it. The other refusals of this update go away too.
