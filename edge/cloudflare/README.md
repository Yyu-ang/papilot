# Papilot Cloudflare Edge

Worker + 3 Durable Objects that terminate public MCP/OAuth for Papilot and
relay tool calls to an enrolled workstation over an outbound WSS link. The
authorization and device-registration rules follow the whshang/herdr-mcp
edge design, reimplemented with zero third-party dependencies (WebCrypto
only).

```text
edge/cloudflare/
├── wrangler.toml               dev config (workers.dev, no routes)
├── wrangler.user.example.toml  deployment template (copy to wrangler.user.toml)
├── tsconfig.json
├── src/core.ts                 all rules; KV/link injected, Node-testable
├── src/index.ts                Worker + OAuthStoreDO / DeviceRegistryDO / WorkstationDO
└── tests/edge.test.mjs         node --test, fake KV + fake link socket
```

Durable Objects: `OAuthStoreDO` (singleton `oauth-v1`) owns OAuth/connector
state, `DeviceRegistryDO` (singleton `devices-v1`) owns device/pairing/
challenge state, `WorkstationDO` (one per `workstation_id`) holds the
hibernating link WebSocket, the tools catalog from `hello`, and pending
tool calls. Migrations use `new_sqlite_classes`; cron is `*/10 * * * *`
(the 30-day connector inactivity sweep runs on the 03:00 UTC tick).

## Configuration

Vars (wrangler.toml `[vars]`):

| Var | Meaning |
|---|---|
| `OAUTH_ISSUER` | Fixed canonical issuer origin, e.g. `https://papilot-edge.<account>.workers.dev`. Never derived from the request Host; missing/invalid fails closed. Resource/audience is `<issuer>/mcp`. |
| `DEFAULT_WORKSTATION_ID` | Optional legacy single-workstation id for the `LINK_SHARED_SECRET` fallback. |
| `DEVICE_AUTH_MODE` | `off` (bearer only), `accept` (default; bearer + Ed25519), `enforce` (Ed25519 only, pairing must be `direct_only`). Invalid values fail closed. |
| `EDGE_ENV` / `EDGE_PROJECT` / `EDGE_VERSION` | Identity labels; `EDGE_PROJECT@EDGE_ENV` is the pairing `worker_context`. |
| `LINK_UPSTREAM_ORIGIN` | Optional workers.dev origin returned on pairing consume for link fallback. |

Secrets (`wrangler secret put …`, never in git):

| Secret | Meaning |
|---|---|
| `LINK_SHARED_SECRET` | One secret, three uses: legacy link fallback (only for the unregistered `DEFAULT_WORKSTATION_ID`), HMAC pepper for pairing codes, HMAC key for connector approval codes. |
| `STATIC_MCP_BEARER_SECRET` | Operator bearer: `/mcp` access **and** fleet-admin (can approve connectors, create pairings, revoke). |
| `STATIC_MCP_BEARER_EXPIRES_AT_MS` | Optional absolute Unix-ms expiry for the static bearer. Unset = never expires; invalid or past = the static-bearer path is fully disabled. |
| `DEV_MCP_BEARER_SECRET` | Optional second operator bearer, same authority. |

There is **no** `OAUTH_JWT_PRIVATE_PEM`: the RS256 signing key is generated
by `OAuthStoreDO` itself and persisted at `signing:key:v1` (kid is a claim,
not a header). Deleting that record rotates the key and invalidates
outstanding access tokens.

## Deploy (workers.dev bootstrap, then optional Custom Domain)

```sh
cd edge/cloudflare
cp wrangler.user.example.toml wrangler.user.toml   # set OAUTH_ISSUER to the workers.dev origin
npx wrangler secret put LINK_SHARED_SECRET --config wrangler.user.toml
npx wrangler secret put STATIC_MCP_BEARER_SECRET --config wrangler.user.toml
npx wrangler deploy --config wrangler.user.toml
curl -s https://papilot-edge.<account>.workers.dev/health
```

workers.dev is a fully supported final endpoint. If the account has an
active zone, attach a Custom Domain (see the commented block in
`wrangler.user.example.toml`) **before** registering OAuth/MCP clients, and
freeze `OAUTH_ISSUER` to that origin — changing the issuer later invalidates
issued tokens and connector grants.

First device (bootstrap): with the operator bearer, create a pairing with
`require_empty_fleet: true` (409 `first_fleet_not_empty` once any
non-revoked device exists), then the workstation consumes it:

```sh
curl -s -X POST $EDGE/devices/pairings -H "Authorization: Bearer $STATIC" \
  -H 'content-type: application/json' -d '{"require_empty_fleet":true,"name":"desk"}'
# -> {pairing_id: "pair_<64hex>", code: "123456", expires_at_ms}  (shown once, TTL 600s)
curl -s -X POST $EDGE/devices/pairings/consume -H 'content-type: application/json' \
  -d '{"pairing_id":"pair_…","code":"123456","name":"desk"}'
# -> {device_id: "dev_<ULID>", workstation_id: <same>, credential_id: "cred_…",
#     device_secret: "devsec_…"}  (secret shown once; only its SHA-256 is stored)
```

## OAuth + connector approval

Discovery: `/.well-known/oauth-authorization-server` (+ `/mcp` and
openid-configuration aliases), `/.well-known/oauth-protected-resource`
(+ `/mcp`), `/.well-known/mcp.json`. Scope is exactly `mcp` everywhere:
metadata advertises only `mcp`, authorize/token reject anything else.

- `POST /oauth/register` (DCR) only registers a client (`dcr-<16hex>`,
  43-char secret stored as hash, 1–32 https or loopback-http redirect URIs,
  unapproved clients capped at 256 with 1h TTL). Registration never grants
  access.
- `GET /oauth/authorize` requires PKCE S256 and creates a pending approval
  (request_id = 43-char base64url, 6-digit code, TTL 10 min, 5 wrong codes
  lock it, code stored only as deployment-secret HMAC; global pending cap
  128, per-client 4; an identical retry returns an "already pending" page).
  Every fresh authorization needs approval — there is no skip.
- The approval page shows the 6-digit code and tells the owner to approve
  in Papilot Settings → MCP (the `papilot connector approve <request-id>`
  CLI stays as an alternative), and polls `GET /oauth/authorize/poll?request_id&resume_token`
  every 1.5s (pending `202`, approved `{status, redirect}` with
  `code`+`iss`+`state`, re-pollable until expiry, locked `423`, bad resume
  `403`, expired `410`).
- Approval is fleet-admin only: `POST /connectors/approve {request_id, code}`
  with an operator bearer or any active enrolled device credential
  (`x-herdr-workstation` header + `devsec_` bearer or Ed25519 challenge).
  OAuth connectors themselves never gain fleet-admin.
- `POST /oauth/token`: authorization-code (5-min, single-use, consumed
  before validation) and refresh grants; also `client_secret_post` /
  `client_secret_basic` for managed/DCR confidential clients and ChatGPT
  CIMD `private_key_jwt` (RS256 assertion verified against
  `{client origin}/oauth/jwks.json`). CIMD clients (`client_id` is an https
  URL) are fetched with SSRF guards (https only, port 443, no
  localhost/.local/.internal/IP literals, no redirects, ≤64KiB JSON,
  `client_id` must match, `token_endpoint_auth_method` must be `none`).
- Access tokens are 24h RS256 JWTs, header `{alg: RS256, typ: at+jwt}` (no
  kid header), claims `key_id`, `connector_id` (`conn_` + 22 chars),
  `grant_generation`, `client_id`, `scope: mcp`, `iss`, `aud = <issuer>/mcp`,
  `sub = client_id`, `jti` (16-byte hex), `iat`, `exp`. `/mcp` re-checks the
  connector is still active at the same `grant_generation` on every call,
  so revocation is immediate. `last_used_at` updates at most once per 24h.
- Refresh tokens are 43-char, stored as `refresh:` + SHA-256 of
  `herdr-mcp-oauth:<token>`, 30-day TTL, rotated on every use (old token
  deleted first; client mismatch also burns it).
- `POST /oauth/revoke` (RFC 7009): presenting a refresh/access token
  revokes its connector instance.
- Connector admin (fleet-admin): `GET /connectors` (connectors, pending,
  audit), `POST /connectors/inspect`, `/connectors/cancel`,
  `/connectors/revoke` with exactly one of `connector_id` (exact instance)
  or `client_id` (client-wide ban via tombstone `revocation_scope: client`),
  and managed clients `GET|POST /connectors/clients`,
  `/connectors/clients/inspect|rotate|revoke` (`ocl_` ids).
- Connectors idle 30 days (activity = max(approved, last token issued, last
  used)) are recycled by the daily 03:00 UTC sweep (≤64/run,
  `revoked_by: worker:inactivity_gc`, reason `inactive_30d`,
  grant_generation +1). Records and audit entries (approve / revoke /
  revoke-client / cancel / recycle, with name and approve/last-used/revoke
  times) are retained.

## Devices, pairing, Ed25519

Device record: `device_id = dev_<ULID>`, `workstation_id` (equals the
device_id for paired devices), `authorization: active|suspended|revoked`,
`scheduling: enabled|draining|paused`, optional bound Ed25519 public key +
SHA-256 fingerprint. There is no public suspend route.

- `POST /devices/pairings` (fleet-admin): returns `pair_<64hex>` pairing_id
  + 6-digit code once. TTL default 600s, allowed 60–600s. At most one
  unconsumed pairing per Worker (creating a new one atomically deletes the
  old). Storage key is `pairing:` + SHA-256(pairing_id); the code is stored
  only as `HMAC(LINK_SHARED_SECRET, "herdr-pairing-v1:{pairing_id}:{worker_context}:{code}")`.
- `POST /devices/pairings/consume {pairing_id, code, name, public_key?,
  public_key_proof?}`: code travels in the body only, one-time, 5 wrong
  codes lock it, failures uniformly `401 pairing_rejected`. Returns
  device_id / workstation_id / `cred_` credential_id / `devsec_` secret
  once (stored as SHA-256 under `credential:{cred_id}`).
- `transport_policy: "direct_only"` pairing: consume must present
  `public_key` + `public_key_proof` and issues **no** devsec_
  (`credential_id: null`). Proof signature text (UTF-8, LF-joined, no
  trailing LF):

  ```text
  herdr-direct-pair-pop-v1
  host=<bound host, lowercase>
  worker_context=<EDGE_PROJECT@EDGE_ENV>
  pairing_id=<pair_…>
  public_key=<base64url raw 32-byte Ed25519 key>
  ```

- `POST /devices/self-claim`: dual presentation (existing `devsec_` bearer
  + Ed25519 challenge signed by the new key) binds a public key to an
  already-paired device; a different already-bound key returns 409.
- `GET /devices` (fleet-admin), `POST /devices/revoke` (fleet-admin),
  `POST /devices/revoke-self`, `POST /devices/rename-self` (device's own
  credential).
- Challenge auth: `POST /auth/challenge {workstation_id, purpose,
  ttl_seconds}` with purpose `authenticate|ws_link|self_claim`, TTL default
  60s (15–120), at most 8 live challenges per workstation (oldest evicted),
  returns `chl_<32hex>` + nonce. Challenges are single-use and host-bound;
  unregistered workstation ids get an identically shaped synthetic
  challenge with zero storage writes. Present the signature via headers
  `x-herdr-auth-scheme: ed25519-v1`, `x-herdr-auth-challenge: chl_…`,
  `x-herdr-auth-signature: <base64url 64-byte signature>`, or on the WS
  upgrade via subprotocol `herdr-sig.v1.<chl_id>.<signature>`. Signature
  input (UTF-8, LF-joined, no trailing LF):

  ```text
  herdr-device-auth-v1
  purpose=<authenticate|ws_link|self_claim>
  host=<host, lowercase>
  method=<HTTP method, uppercase>
  path=<path + query>
  workstation_id=<id>
  challenge_id=<chl_…>
  nonce=<nonce from challenge response>
  body_sha256=<lowercase hex SHA-256 of request body; empty body = e3b0c442…b855>
  ```

## Link + MCP

- `GET /ws/:workstationId` (WSS upgrade): subprotocol `herdr-link.v1` is
  required, plus one credential presentation — `Authorization: Bearer
  devsec_…`, subprotocol `herdr-auth.<hex of UTF-8 secret>`, or the Ed25519
  headers / `herdr-sig.v1.…` subprotocol. Mixing bearer and Ed25519 is
  rejected. The legacy `LINK_SHARED_SECRET` is accepted only for the
  unregistered `DEFAULT_WORKSTATION_ID` (and never in `enforce` mode).
  First frame must be `hello` with `protocol_version: 1` and matching
  `workstation_id`; `hello.tools` is cached as the catalog. Edge replies
  `hello_ack`. Exactly one active link per workstation.
- `POST /mcp`: OAuth JWT or operator static bearer (with expiry check).
  Unauthenticated requests get `401` with
  `WWW-Authenticate: Bearer resource_metadata="…", scope="mcp"`.
  `initialize` and `tools/list` are answered at the Edge (catalog from the
  selected workstation's hello); `tools/call` is forwarded over WSS as
  `tool_request{request_id, tool, args, connector_id}` and awaits
  `tool_result` / `tool_error`, with `workstation_offline` and
  `tool_timeout` error results. Select a device with the
  `x-papilot-workstation` header (`x-herdr-workstation` also accepted);
  default is the unique online device.
- `GET /health`, `GET /info`, `GET /status/:workstationId`.

## Tests

```sh
cd edge/cloudflare
npm test   # tsc + node --test tests/*.test.mjs (no wrangler/miniflare)
```

Tests inject a fake KV and a fake link socket into `createEdgeFromKv` from
`src/core.ts` and cover the full DCR → approve → token → refresh → revoke
flow, pairing bootstrap/lockout, client ban, 30-day recycle audit, operator
bearer rules, MCP forwarding, Ed25519 pairing/challenge/self-claim, CIMD,
and managed clients.
