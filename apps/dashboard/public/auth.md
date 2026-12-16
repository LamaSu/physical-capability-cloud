# PCC Agent Authentication

PCC uses API keys for programmatic access and SIWE for wallet login. This document uses the WorkOS agent-auth walkthrough order while documenting PCC's implemented API-key flow. Only the endpoints named below are part of this flow.

## Discover

The API description is available at `GET https://capability.network/openapi.json`. The tool catalog is available at `GET https://capability.network/agent-package.json`. Protected REST calls use the gateway base URL `https://capability.network` and an HTTP Bearer credential.

## Pick a method

For an autonomous HTTP client, protected requests require a valid PCC API key. Key creation is paused for now; `POST /api/auth/provision` returns `409` with `error: feature_paused` until it reopens. If a protected step needs a key you do not have, stop there. Do not ask for a name or email to continue.

## Register

`POST /api/auth/provision` remains documented, but key creation is paused for now. It returns `409` with `error: feature_paused` until key creation reopens; do not send an onboarding request during the pause.

```http
POST /api/auth/provision HTTP/1.1
Host: capability.network
Content-Type: application/json
```

The documented provisioning fields are `email`, `walletAddress`, `name`, `capability`, and `publicKey`. Supplying any of them does not bypass the pause. Never send a wallet private key.

## Claim

Key creation is paused for now, so `POST /api/auth/provision` returns `409` with `error: feature_paused` and issues no credential until it reopens. After reopening, a successful provisioning response returns the new API credential as `api_key`; save it immediately because the raw key is shown once. The response also identifies the created key record. The gateway stores an Ed25519 signing public key only when you send `publicKey`; otherwise no signing key is on file. The gateway never generates or returns a private signing key. There is no additional claim URL and no browser redirect to follow.

## Use the credential

Send the API key on protected requests:

```http
GET /api/capabilities HTTP/1.1
Host: capability.network
Authorization: Bearer pcc_live_REDACTED
```

Never put the key in a URL, capability description, job parameter, log, public issue, or chat message. With an API key, `GET /api/auth/keys` lists only that key, which gives you its ID for revocation. A wallet sign-in (SIWE) session for the address, or a session key minted from one, lists every key of that address.

## Errors

- `400` means the identifier or another field is missing or malformed. Correct the request; do not retry it unchanged.
- `401` means the protected request has no valid credential. Stop before protected steps if a valid credential is unavailable; key creation is paused for now.
- `404` during revocation means the key does not exist, or it is not the calling key and the caller has no wallet sign-in for its address.
- `409` from `POST /api/auth/provision` with `error: feature_paused` means key creation is paused for now, until it reopens. During revocation, `409` means the key was already revoked.
- `429` means a rate limit was reached. Respect `Retry-After` when present and back off instead of rotating identities. After key creation reopens, provisioning's `429` `too_many_keys` indicates the existing-key cap rather than a rate limit.
- `5xx` means the gateway could not complete the operation. Retry idempotent reads with bounded exponential backoff; do not blindly repeat physical or settlement writes.

## Revocation

Revoke a key with itself: send the DELETE with that key's own `Authorization` header. Find its `id` with `GET /api/auth/keys`, sent with the same key. Another key provisioned for the same email or wallet cannot revoke it (`404`). A wallet sign-in (SIWE) session for the address, or a session key minted from one, can revoke any key of that address. The gateway admin can revoke any key.

```http
DELETE /api/auth/keys/<keyId> HTTP/1.1
Host: capability.network
Authorization: Bearer pcc_live_REDACTED
```

Revocation is permanent for that key. Key creation is paused for now: `POST /api/auth/provision` returns `409` with `error: feature_paused` until it reopens, so rotation or replacement that needs a new key must wait. If a key leaked, revoke it with itself; a replacement cannot be provisioned during the pause. After key creation reopens, rotate a key by provisioning its replacement, moving clients to it, then revoking the old key with its own header before discarding it. An expired key can't authenticate, so it can't revoke itself; a wallet sign-in (SIWE) session can revoke any key of its address, and otherwise ask the gateway admin. After a key revokes itself, every protected request with it answers `401`, a repeated DELETE included (public reads such as `GET /api/health` ignore the key); that `401` confirms the revocation.
