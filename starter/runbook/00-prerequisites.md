# Phase 0: prerequisites

**Goal:** a working gateway address, pcc-node with signing support, and an API key that never appears in a log.

Run every command from the folder you are onboarding in. Onboarding state lives in `./.pcc/` so it survives shells that forget variables. The node's private signing key lives separately at the default `~/.pcc-node/keys.json`, or at `PCC_NODE_KEY_PATH` when set, outside every source checkout; ignoring a key in git does not make its location safe.

## 1. The gateway: PCC_BASE
Use the PCC gateway you were given. There is no default. At an event, a rehearsal or a staging gateway, **never call production** (`https://capability.network`) unless you were told to.

**Ask the human** (class C) only if no gateway was given: "Which PCC gateway should this machine join? I need its URL."

pcc-node talks to a gateway only over **https**, or over plain http to **127.0.0.1** or **[::1]** on this machine. It refuses `http://localhost` and plain http to any other host, because the operator key would cross the network in clear text.

```bash
umask 077 && mkdir -p .pcc && chmod 700 .pcc    # chmod repairs a .pcc made earlier with looser modes
printf '%s\n' "http://127.0.0.1:4310" >| .pcc/base    # the gateway you were given
curl -sf "$(cat .pcc/base)/api/health" && echo " gateway OK"
```
**Check:** `/api/health` answers 200 with JSON. If not, stop and report `prerequisites blocked`. Don't guess another address.

**The gateway must enforce operator ownership checks.** The kernel-authority `operate` rule (board N85 for job polling, job status and heartbeat; #579 for the kernel heartbeat) permits the kernel's recorded operator identity, its proven operator wallet, or the gateway admin secret. `POST /api/kernels` records the registering caller as `operatorAddress`. Keep using a key for that same identity for these three calls; another identity gets 403 even if its key has `scopes: ["*"]`. The emergency stop uses the shared `stop_or_submit` rule, which also permits the kernel's own identity. Until your gateway carries these checks, onboard only on a private gateway that no other tenant uses, and tell the human why.

**Evidence needs proven authority.** `POST /api/operator/evidence` takes `decide`, so a matching claimed operator key gets 403 `operator_proof_required`. Evidence takes decide, per DECISIONS 2026-10-04 01:25 (N31c). Evidence is posted with the kernel's proven operator wallet authority (`decide`).

Operator identity proof for operate is completed by WP-A (DECISIONS items 136 and 138).

## 2. pcc-node, with the crypto extra
pcc-node runs next to the device. It registers the kernel and signs its evidence; its daemon takes no jobs. The `crypto` extra (pynacl) is **not optional**: without it the node cannot register a signing key or sign evidence, so its work can never verify.

```bash
python3 -m pip install 'pcc-node[crypto] @ git+https://github.com/LamaSu/physical-capability-cloud@4212785f20ce8cebb564d257bc8a2ae34e848eff#subdirectory=packages/pcc-node'
```
Install this pinned commit, not a release from PyPI: phase 5 calls `register_kernel_signed`, which no PyPI release has yet.
**Check:**
```bash
python3 -c "from pcc_node.register import register_kernel_signed, is_feature_paused" && echo "pcc-node OK"
python3 -c "import nacl.signing" && echo "signing OK"
```
If the check fails after an earlier pcc-node install, pip kept that copy, because both report the same version: run the install line again with `--force-reinstall --no-deps` after `install`, then the check.

## 3. The node's signing key, made here and never sent
The node signs its evidence with an Ed25519 key. Make it now, on this machine, and give PCC only its public half so its signatures can be verified. Without `publicKey`, the API key has no signing key on file; the gateway never generates or returns a private signing key.

Key persistence is supported on **Linux only**, where pcc-node can check the filesystem and its aliases. Use the default `~/.pcc-node/keys.json`, or set `PCC_NODE_KEY_PATH` (or the fallback `PCC_NODE_KEYS_FILE`) to an absolute path outside this folder and every source checkout. Use the same location in this phase and phase 5; keep the override set for both if you need one. Your home and the key directory must be outside every source checkout. pcc-node checks the location, creates an owner-only directory and a `0600` key file, and refuses unsafe ownership, permissions or ancestry. Do not work around a refusal with `.gitignore` or by changing the key's permissions.

Passing the path explicitly keeps phases 0 and 5 on the same key file; this flow never creates `./pcc-keys.json`. A refused location can leave an empty `0700` directory.
```bash
umask 077
python3 - <<'EOF' >| .pcc/node-public-key
import os
import nacl.signing                                 # refuses here if the crypto extra is missing
from pcc_node.crypto import load_or_create_keys
key_path = os.environ.get("PCC_NODE_KEY_PATH") or os.environ.get("PCC_NODE_KEYS_FILE") or os.path.expanduser("~/.pcc-node/keys.json")
if not os.path.isabs(key_path) or os.path.realpath(key_path).startswith(os.path.realpath(".") + os.sep):
    raise SystemExit("The node key location must be an absolute path outside this folder and every source checkout")
os.makedirs(os.path.dirname(key_path), mode=0o700, exist_ok=True)  # owner-only key directory
public_hex, _ = load_or_create_keys(key_path)        # explicit: the same key file in phases 0 and 5
print(public_hex, end="")
EOF
```
**Check:** `.pcc/node-public-key` holds 64 hex characters. The selected key file holds the private half; never print it or copy it anywhere.

## 4. An operator API key, captured without logging it
**Ask the human** (class C): "Which email should this operator account be registered under?"

**Payouts: tell, don't ask.** PCC does not yet pay a wallet you name. Settlement pays only the gateway's own signer, and nothing lets you bind or check another destination. So this runbook takes no job that carries money, and no money moves in phases 6 and 7. On the current gateway it runs no job at all: the test job waits for a queue-only submission (phase 6). Tell the human that, don't ask for a payout wallet, and promise no payouts. Paid operation waits for a gateway that pays a wallet the human confirms (a gateway row).

Write the human's answer into `.pcc/operator.json` with your file-writing tool, not with `echo` or `printf`: a command's text can be read by other users of this machine while it runs (`ps`). For example: `{"email": "operator@example.org", "name": "Bench plate reader"}`. The request below is built from that file, sent from a private file, and deleted.

The response contains your **API key**. Write it straight to a private file, and **never print it, echo it, or paste it into the conversation**.

```bash
umask 077
python3 - <<'EOF' >| .pcc/provision-request.json
import json
operator = json.load(open(".pcc/operator.json"))
print(json.dumps({"publicKey": open(".pcc/node-public-key").read().strip(),
                  "email": operator["email"], "name": operator["name"]}))
EOF
rm -f .pcc/provision.json .pcc/provision.status
curl -s -X POST "$(cat .pcc/base)/api/auth/provision" -H 'Content-Type: application/json' \
  --data-binary @.pcc/provision-request.json -o .pcc/provision.json -w '%{http_code}' > .pcc/provision.status
rm -f .pcc/provision-request.json
python3 - <<'EOF' &&
import json
import unicodedata
try:
    status = open(".pcc/provision.status").read().strip()
    data = json.load(open(".pcc/provision.json"))
except (OSError, ValueError):
    raise SystemExit(1)
if not isinstance(data, dict):
    raise SystemExit(1)
message = data.get("message")
if (status == "409" and data.get("error") == "feature_paused"
        and isinstance(message, str) and message
        and not any(unicodedata.category(char) == "Cc" for char in message)):
    raise SystemExit(message)
key = data.get("api_key")
if not isinstance(key, str) or not key:
    raise SystemExit(1)
open(".pcc/api-key", "w").write(key)
open(".pcc/auth.header", "w").write("Authorization: Bearer " + key + "\n")
EOF
chmod 600 .pcc/api-key .pcc/auth.header .pcc/provision.json
```

If the block stops and prints only a message, PCC has paused that feature (HTTP 409, error `feature_paused`). Tell the human the message. Don't retry it unless the human asks, and don't try another endpoint to get round the pause. An API key the operator already has still works.

Node calls that use the operator API key send it with `curl -H @.pcc/auth.header`. That keeps it off the command line, where other users of this machine could read it (`ps`). The key can do everything the account can, so treat it like a password. Keep `.pcc/` out of any repository or chat. Delete `.pcc/provision.json` once `.pcc/api-key` is written.

**Check:**
```bash
curl -s "$(cat .pcc/base)/api/auth/validate" -H @.pcc/auth.header
# → {"valid": true, ...}
```

## 5. Open the attempt and report
Every phase ends with one report, whether it worked or not. The first call creates `.pcc/attempt.json`, holding this attempt's `sessionId`.
```bash
export PCC_HARNESS=claude-code      # or codex, pcc-hosted, other
bin/pcc-report prerequisites ok "gateway healthy, pcc-node with crypto, key valid"
```
If something failed, report it with `failed` or `blocked` and what you saw. Then stop or continue as the phase says. Reports never block the onboarding.

On the current gateway, `/api/feedback` keeps only each report's summary and detail. The phase, outcome and attempt fields are stored once painpoints' #458 merges, so write summaries that make sense on their own.

**Next:** [identify](01-identify.md).
