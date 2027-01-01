import assert from "node:assert/strict";
import { WorkstationDO } from "../dist/index.js";
import { test } from "node:test";
import {
  MemoryLinkDirectory,
  buildDeviceAuthSigningInput,
  buildDirectPairPopSigningInput,
  base64urlEncode,
  createEdgeFromKv,
  EMPTY_BODY_SHA256,
} from "../dist/core.js";

const ISSUER = "https://edge.example.test";
const LINK_SECRET = "link-secret-for-tests";
const STATIC_BEARER = "operator-bearer-for-tests";

function makeEdge(overrides = {}) {
  let clock = overrides.startMs ?? Date.UTC(2026, 0, 1, 3, 0, 0);
  const edge = createEdgeFromKv({
    config: {
      oauthIssuer: ISSUER,
      linkSharedSecret: LINK_SECRET,
      staticMcpBearerSecret: STATIC_BEARER,
      edgeProject: "papilot-edge",
      edgeEnv: "prod",
      defaultWorkstationId: "legacy-ws",
      ...(overrides.config ?? {}),
    },
    links: overrides.links ?? new MemoryLinkDirectory(),
    fetchFn: overrides.fetchFn,
    now: () => clock,
  });
  return {
    ...edge,
    advance(ms) {
      clock += ms;
    },
    nowMs: () => clock,
    req(path, init = {}) {
      return edge.fetch(new Request(`${ISSUER}${path}`, init));
    },
    json(path, body, headers = {}) {
      return edge.fetch(
        new Request(`${ISSUER}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
      );
    },
  };
}

const operator = { authorization: `Bearer ${STATIC_BEARER}` };

async function pairDevice(edge, { name = "desk", requireEmpty = false } = {}) {
  const created = await edge.json(
    "/devices/pairings",
    { name, ...(requireEmpty ? { require_empty_fleet: true } : {}) },
    operator,
  );
  assert.equal(created.status, 200, await created.clone().text());
  const pairing = await created.json();
  assert.match(pairing.pairing_id, /^pair_[0-9a-f]{64}$/);
  assert.match(pairing.code, /^[0-9]{6}$/);
  const consumed = await edge.json("/devices/pairings/consume", {
    pairing_id: pairing.pairing_id,
    code: pairing.code,
    name,
  });
  assert.equal(consumed.status, 200, await consumed.clone().text());
  const device = await consumed.json();
  assert.match(device.device_id, /^dev_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(device.workstation_id, device.device_id);
  assert.match(device.credential_id, /^cred_[0-9a-f]{32}$/);
  assert.match(device.device_secret, /^devsec_[0-9a-f]{64}$/);
  return { pairing, device };
}

function deviceHeaders(device) {
  return {
    authorization: `Bearer ${device.device_secret}`,
    "x-herdr-workstation": device.workstation_id,
  };
}

async function pkce() {
  const verifier = "test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz-ABCD";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64urlEncode(new Uint8Array(digest)) };
}

async function registerClient(edge, name = "Test Client") {
  const res = await edge.json("/oauth/register", {
    redirect_uris: ["https://client.example.test/callback"],
    client_name: name,
    token_endpoint_auth_method: "none",
  });
  assert.equal(res.status, 201, await res.clone().text());
  const client = await res.json();
  assert.match(client.client_id, /^dcr-[0-9a-f]{16}$/);
  assert.equal(client.client_secret.length, 43);
  return client;
}

async function authorize(edge, clientId, challenge, state = "state-1") {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "https://client.example.test/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "mcp",
    state,
  });
  const res = await edge.req(`/oauth/authorize?${params}`);
  assert.equal(res.status, 200, await res.clone().text());
  const html = await res.text();
  const requestId = /papilot connector approve ([A-Za-z0-9_-]{43})/.exec(html)?.[1];
  const code = /class="code">([0-9]{6})</.exec(html)?.[1];
  const resumeToken = /const resumeToken="([A-Za-z0-9_-]{43})"/.exec(html)?.[1];
  assert.ok(requestId && code && resumeToken, html);
  return { requestId, code, resumeToken, html };
}

async function approveAndExchange(edge, device, client, challenge, verifier) {
  const { requestId, code, resumeToken } = await authorize(edge, client.client_id, challenge);
  const approved = await edge.json(
    "/connectors/approve",
    { request_id: requestId, code },
    deviceHeaders(device),
  );
  assert.equal(approved.status, 200, await approved.clone().text());
  const poll = await edge.req(
    `/oauth/authorize/poll?request_id=${requestId}&resume_token=${resumeToken}`,
  );
  assert.equal(poll.status, 200);
  const { redirect } = await poll.json();
  const authCode = new URL(redirect).searchParams.get("code");
  assert.ok(authCode);
  assert.equal(new URL(redirect).searchParams.get("iss"), ISSUER);
  const tokenRes = await edge.fetch(
    new Request(`${ISSUER}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code: authCode,
        redirect_uri: "https://client.example.test/callback",
        code_verifier: verifier,
      }),
    }),
  );
  assert.equal(tokenRes.status, 200, await tokenRes.clone().text());
  return { requestId, tokens: await tokenRes.json() };
}

function jwtPayload(token) {
  const part = token.split(".")[1];
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}
function jwtHeader(token) {
  return JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
}

test("DCR -> authorize -> wrong code -> device approve -> poll -> token -> refresh -> revoke", async () => {
  const links = new MemoryLinkDirectory();
  const edge = makeEdge({ links });
  const { device } = await pairDevice(edge, { requireEmpty: true });
  const linkFrames = [];
  const feed = links.attach(device.workstation_id, { send(data) { linkFrames.push(JSON.parse(data)); }, close() {} });
  feed(JSON.stringify({ type: "hello", protocol_version: 1, workstation_id: device.workstation_id, tools: [] }));
  const client = await registerClient(edge);
  const { verifier, challenge } = await pkce();

  const { requestId, code, resumeToken } = await authorize(edge, client.client_id, challenge);

  // Poll before approval: 202 pending; wrong resume token: 403.
  const pending = await edge.req(
    `/oauth/authorize/poll?request_id=${requestId}&resume_token=${resumeToken}`,
  );
  assert.equal(pending.status, 202);
  const badResume = await edge.req(
    `/oauth/authorize/poll?request_id=${requestId}&resume_token=${"x".repeat(43)}`,
  );
  assert.equal(badResume.status, 403);
  for (const headers of [{}, { authorization: "Bearer not-issued" }]) {
    const denied = await edge.json("/mcp", { jsonrpc: "2.0", id: 9, method: "tools/list" }, headers);
    assert.equal(denied.status, 401, "unapproved or missing bearer is refused");
  }

  // Wrong approval code is refused (403 invalid_code), right code approves.
  const wrongCode = code === "000000" ? "000001" : "000000";
  const wrong = await edge.json(
    "/connectors/approve",
    { request_id: requestId, code: wrongCode },
    deviceHeaders(device),
  );
  assert.equal(wrong.status, 403);
  assert.equal((await wrong.json()).code, "invalid_code");

  // An OAuth-shaped / unknown bearer cannot approve.
  const stranger = await edge.json(
    "/connectors/approve",
    { request_id: requestId, code },
    { authorization: "Bearer not-a-device" },
  );
  assert.equal(stranger.status, 401);

  const approved = await edge.json(
    "/connectors/approve",
    { request_id: requestId, code },
    deviceHeaders(device),
  );
  assert.equal(approved.status, 200, await approved.clone().text());
  const approvedBody = await approved.json();
  assert.match(approvedBody.connector_id, /^conn_[A-Za-z0-9_-]{22}$/);

  const poll = await edge.req(
    `/oauth/authorize/poll?request_id=${requestId}&resume_token=${resumeToken}`,
  );
  assert.equal(poll.status, 200);
  const { status, redirect } = await poll.json();
  assert.equal(status, "approved");
  const redirectUrl = new URL(redirect);
  assert.equal(redirectUrl.searchParams.get("state"), "state-1");
  assert.equal(redirectUrl.searchParams.get("iss"), ISSUER);
  const authCode = redirectUrl.searchParams.get("code");
  assert.equal(authCode.length, 43);

  const exchange = (codeValue) =>
    edge.fetch(
      new Request(`${ISSUER}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: client.client_id,
          code: codeValue,
          redirect_uri: "https://client.example.test/callback",
          code_verifier: verifier,
        }),
      }),
    );
  const tokenRes = await exchange(authCode);
  assert.equal(tokenRes.status, 200, await tokenRes.clone().text());
  const tokens = await tokenRes.json();
  assert.equal(tokens.expires_in, 86400);
  assert.equal(tokens.scope, "mcp");
  assert.equal(tokens.refresh_token.length, 43);
  assert.deepEqual(jwtHeader(tokens.access_token), { alg: "RS256", typ: "at+jwt" });
  const claims = jwtPayload(tokens.access_token);
  assert.equal(claims.iss, ISSUER);
  assert.equal(claims.aud, `${ISSUER}/mcp`);
  assert.equal(claims.scope, "mcp");
  assert.equal(claims.client_id, client.client_id);
  assert.equal(claims.sub, client.client_id);
  assert.equal(claims.connector_id, approvedBody.connector_id);
  assert.equal(claims.grant_generation, 1);
  assert.match(claims.jti, /^[0-9a-f]{32}$/);
  assert.equal(claims.exp - claims.iat, 86400);
  assert.ok(claims.key_id);

  // Auth code is single-use.
  const replay = await exchange(authCode);
  assert.equal(replay.status, 400);

  // Refresh rotates: new pair issued, old refresh token burned.
  const refresh = (rt) =>
    edge.fetch(
      new Request(`${ISSUER}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: client.client_id,
          refresh_token: rt,
        }),
      }),
    );
  const refreshed = await refresh(tokens.refresh_token);
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  const tokens2 = await refreshed.json();
  assert.notEqual(tokens2.refresh_token, tokens.refresh_token);
  const replayRefresh = await refresh(tokens.refresh_token);
  assert.equal(replayRefresh.status, 400);

  // /mcp accepts the access token; revoking the refresh token kills the
  // connector immediately (grant-generation fence).
  const mcpInit = (token) =>
    edge.json(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { authorization: `Bearer ${token}` },
    );
  assert.equal((await mcpInit(tokens2.access_token)).status, 200);
  const revoke = await edge.fetch(
    new Request(`${ISSUER}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.client_id, token: tokens2.refresh_token }),
    }),
  );
  assert.equal(revoke.status, 200);
  assert.equal((await mcpInit(tokens2.access_token)).status, 401);
  const afterRevokeRefresh = await refresh(tokens2.refresh_token);
  assert.equal(afterRevokeRefresh.status, 400, 'revoked refresh token cannot refresh');
  assert.ok(linkFrames.some(frame => frame.type === 'connector_revoked' && frame.connector_id === approvedBody.connector_id), 'revocation notifies enrolled workstation');
});

test("pairing: first-device bootstrap, second device, one-time consume, lockout", async () => {
  const edge = makeEdge();
  const first = await pairDevice(edge, { name: "first", requireEmpty: true });

  // require_empty_fleet now conflicts.
  const conflict = await edge.json(
    "/devices/pairings",
    { require_empty_fleet: true },
    operator,
  );
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "first_fleet_not_empty");

  // Second device pairs normally; the same pairing cannot be consumed twice.
  const second = await pairDevice(edge, { name: "second" });
  const reuse = await edge.json("/devices/pairings/consume", {
    pairing_id: second.pairing.pairing_id,
    code: second.pairing.code,
  });
  assert.equal(reuse.status, 401);
  assert.equal((await reuse.json()).code, "pairing_rejected");

  // A new pairing invalidates the previous unconsumed one.
  const a = await (await edge.json("/devices/pairings", {}, operator)).json();
  const b = await (await edge.json("/devices/pairings", {}, operator)).json();
  const stale = await edge.json("/devices/pairings/consume", {
    pairing_id: a.pairing_id,
    code: a.code,
  });
  assert.equal(stale.status, 401);

  // Five wrong codes lock the pairing; even the right code then fails.
  const wrong = b.code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i++) {
    const res = await edge.json("/devices/pairings/consume", {
      pairing_id: b.pairing_id,
      code: wrong,
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).code, "pairing_rejected");
  }
  const locked = await edge.json("/devices/pairings/consume", {
    pairing_id: b.pairing_id,
    code: b.code,
  });
  assert.equal(locked.status, 401);

  // Fleet list shows both devices; revoke-self works with the device secret.
  const list = await edge.req("/devices", { headers: deviceHeaders(first.device) });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).devices.length, 2);
  const revokeSelf = await edge.json(
    "/devices/revoke-self",
    { workstation_id: second.device.workstation_id },
    deviceHeaders(second.device),
  );
  assert.equal(revokeSelf.status, 200);
  const after = await edge.req("/devices", { headers: operator });
  const devices = (await after.json()).devices;
  assert.equal(devices.find((d) => d.device_id === second.device.device_id).authorization, "revoked");
});

test("revoke-client bans the client_id; connector revoke is exact", async () => {
  const edge = makeEdge();
  const { device } = await pairDevice(edge);
  const client = await registerClient(edge);
  const { verifier, challenge } = await pkce();
  const { tokens } = await approveAndExchange(edge, device, client, challenge, verifier);

  const both = await edge.json(
    "/connectors/revoke",
    { connector_id: "conn_abcdefghijklmnopqrstuv", client_id: client.client_id },
    operator,
  );
  assert.equal(both.status, 400);

  const revoked = await edge.json("/connectors/revoke", { client_id: client.client_id }, operator);
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).revoked_connectors, 1);

  // Existing access token dies at the fence.
  const mcp = await edge.json(
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { authorization: `Bearer ${tokens.access_token}` },
  );
  assert.equal(mcp.status, 401);

  // Future authorize for the banned client_id is denied at redirect.
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: "https://client.example.test/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "mcp",
    state: "s2",
  });
  const res = await edge.req(`/oauth/authorize?${params}`);
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get("location")).searchParams.get("error"), "access_denied");

  const inventory = await (await edge.req("/connectors", { headers: operator })).json();
  assert.ok(inventory.audit.some((a) => a.action === "revoke-client" && a.client_id === client.client_id));
  assert.equal(inventory.connectors[0].status, "revoked");
});

test("30-day inactivity recycle keeps audit record", async () => {
  const edge = makeEdge();
  const { device } = await pairDevice(edge);
  const client = await registerClient(edge, "Sleepy Client");
  const { verifier, challenge } = await pkce();
  await approveAndExchange(edge, device, client, challenge, verifier);

  edge.advance(31 * 24 * 60 * 60_000); // lands on 03:00 UTC again
  await edge.scheduled(edge.nowMs());

  const inventory = await (await edge.req("/connectors", { headers: operator })).json();
  const connector = inventory.connectors[0];
  assert.equal(connector.status, "revoked");
  assert.equal(connector.revocation_reason, "inactive_30d");
  assert.equal(connector.revoked_by, "worker:inactivity_gc");
  assert.equal(connector.grant_generation, 2);
  const recycle = inventory.audit.find((a) => a.action === "recycle");
  assert.ok(recycle);
  assert.equal(recycle.reason, "inactive_30d");
  assert.equal(recycle.name, "Sleepy Client");
  assert.ok(recycle.approved_at_ms);
  assert.ok(recycle.revoked_at_ms > recycle.approved_at_ms);
  assert.ok("last_used_at_ms" in recycle);
});

test("static bearer is operator (can approve); expired static bearer is disabled", async () => {
  const edge = makeEdge();
  await pairDevice(edge);
  const client = await registerClient(edge);
  const { challenge } = await pkce();
  const { requestId, code } = await authorize(edge, client.client_id, challenge);
  const approved = await edge.json("/connectors/approve", { request_id: requestId, code }, operator);
  assert.equal(approved.status, 200);

  const expired = makeEdge({
    config: { staticMcpBearerExpiresAtMs: String(Date.UTC(2025, 0, 1)) },
  });
  const denied = await expired.req("/connectors", { headers: operator });
  assert.equal(denied.status, 401);
  const mcp = await expired.json(
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    operator,
  );
  assert.equal(mcp.status, 401);
  assert.match(mcp.headers.get("www-authenticate"), /resource_metadata=/);
  assert.match(mcp.headers.get("www-authenticate"), /scope="mcp"/);
});

test("mcp tools/list + tools/call through fake link socket; offline error", async () => {
  const links = new MemoryLinkDirectory();
  const edge = makeEdge({ links });
  const { device } = await pairDevice(edge);

  const sent = [];
  let feed;
  const socket = {
    send(data) {
      sent.push(JSON.parse(data));
      const frame = JSON.parse(data);
      if (frame.type === "tool_request") {
        queueMicrotask(() =>
          feed(
            JSON.stringify({
              type: "tool_result",
              protocol_version: 1,
              workstation_id: device.workstation_id,
              request_id: frame.request_id,
              result: { content: [{ type: "text", text: `echo:${frame.args.text}` }] },
            }),
          ),
        );
      }
    },
    close() {},
  };
  feed = links.attach(device.workstation_id, socket);
  feed(
    JSON.stringify({
      type: "hello",
      protocol_version: 1,
      workstation_id: device.workstation_id,
      tools: [{ name: "papilot_echo", description: "echo", inputSchema: { type: "object" } }],
    }),
  );
  assert.equal(sent[0].type, "hello_ack");

  const list = await edge.json("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, operator);
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).result.tools.map((t) => t.name), ["papilot_echo"]);

  const call = await edge.json(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "papilot_echo", arguments: { text: "hi" } },
    },
    operator,
  );
  const callBody = await call.json();
  assert.equal(callBody.result.content[0].text, "echo:hi");
  const request = sent.find((f) => f.type === "tool_request");
  assert.equal(request.tool, "papilot_echo");
  assert.equal(request.connector_id, null); // operator principal

  links.detach(device.workstation_id);
  const offline = await edge.json(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "papilot_echo", arguments: {} },
    },
    { ...operator, "x-papilot-workstation": device.workstation_id },
  );
  const offlineBody = await offline.json();
  assert.equal(offlineBody.result.isError, true);
  assert.deepEqual(offlineBody.result.structuredContent, {
    code: "workstation_offline", delivery_state: "not_delivered", retryable: true,
  });
});

test("mcp tools/call passes through image content and structuredContent unchanged", async () => {
  const links = new MemoryLinkDirectory();
  const edge = makeEdge({ links });
  const { device } = await pairDevice(edge);
  const image = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
  const metadata = { source: "file", file: "figures/plot.png", mimeType: "image/png", width: 4, height: 3 };
  const result = { content: [{ type: "text", text: JSON.stringify(metadata) }, image], structuredContent: metadata, isError: false };
  let feed;
  const socket = {
    send(data) {
      const frame = JSON.parse(data);
      if (frame.type === "tool_request") {
        queueMicrotask(() =>
          feed(
            JSON.stringify({
              type: "tool_result",
              protocol_version: 1,
              workstation_id: device.workstation_id,
              request_id: frame.request_id,
              result,
            }),
          ),
        );
      }
    },
    close() {},
  };
  feed = links.attach(device.workstation_id, socket);
  feed(JSON.stringify({
    type: "hello",
    protocol_version: 1,
    workstation_id: device.workstation_id,
    tools: [{ name: "figure_preview", description: "preview", inputSchema: { type: "object" } }],
  }));
  const call = await edge.json(
    "/mcp",
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "figure_preview", arguments: { projectId: "p1", file: "figures/plot.png" } } },
    operator,
  );
  const body = await call.json();
  assert.deepEqual(body.result, result);
  assert.equal(body.result.content[1].type, "image");
  assert.equal(body.result.content[1].mimeType, "image/png");
  assert.equal(body.result.structuredContent.source, "file");
  links.detach(device.workstation_id);
});

for (const failure of ["timeout", "disconnect", "send error"]) {
  test(`tools/call: ${failure} never authorizes replay after dispatch`, async () => {
    const links = new MemoryLinkDirectory();
    const edge = makeEdge({ links, config: { toolTimeoutMs: 30 } });
    const { device } = await pairDevice(edge);
    const id = device.workstation_id;
    const sent = [];
    const feed = links.attach(id, {
      send(data) {
        sent.push(JSON.parse(data));
        if (failure === "disconnect") links.detach(id);
        if (failure === "send error") throw new Error("socket closed");
      },
    });
    const response = await edge.json("/mcp", {
      jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "unknown_write", arguments: {} },
    }, operator);
    const { result } = await response.json();
    assert.equal(links.links.get(id)?.pending.size ?? 0, 0);
    feed(JSON.stringify({ type: "tool_result", request_id: sent[0].request_id, result: {} }));
    assert.equal(sent.length, 1);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.retryable, false);
    assert.equal(result.structuredContent.delivery_state, "delivery_uncertain");
    assert.match(result.content[0].text, /do not retry/i);
  });
}

test("a stale socket cannot settle or close a replacement request", async () => {
  const stale = { deserializeAttachment: () => ({ workstation_id: "host", hello_done: true }), serializeAttachment() {} };
  const active = {
    ...stale,
    send(data) {
      const { request_id } = JSON.parse(data);
      queueMicrotask(async () => {
        await worker.webSocketMessage(stale, JSON.stringify({ type: "tool_result", request_id, result: "old" }));
        worker.webSocketClose(stale);
        await worker.webSocketMessage(active, JSON.stringify({ type: "tool_result", request_id, result: "current" }));
      });
    },
  };
  const worker = new WorkstationDO({ getWebSockets: () => [active] });
  const response = await worker.fetch(new Request("https://ws.internal/internal/tool-call", {
    method: "POST", body: JSON.stringify({ tool: "mock", args: {}, timeout_ms: 500 }),
  }));
  assert.deepEqual(await response.json(), { ok: true, result: "current" });
});

test("replacing an in-memory link retires the original request and its callback", async () => {
  const links = new MemoryLinkDirectory();
  const retired = links.attach("host", { send() {} });
  const previous = links.callTool("host", "write", {}, null, 500);
  const current = links.attach("host", {
    send(data) {
      const frame = { type: "tool_result", request_id: JSON.parse(data).request_id };
      retired(JSON.stringify({ ...frame, result: "stale" }));
      current(JSON.stringify({ ...frame, result: "current" }));
    },
  });
  assert.equal((await previous).code, "workstation_offline");
  assert.deepEqual(await links.callTool("host", "write", {}, null, 500), { ok: true, result: "current" });
});

test("WorkstationDO distinguishes pre-send offline from lost acknowledgement", async () => {
  const sockets = [];
  const worker = new WorkstationDO({ getWebSockets: () => sockets });
  const call = async (timeout_ms = 500) => (await worker.fetch(new Request("https://ws.internal/internal/tool-call", {
    method: "POST", body: JSON.stringify({ tool: "write", args: {}, timeout_ms }),
  }))).json();
  assert.equal((await call()).delivery_state, "not_delivered");
  const ws = {
    deserializeAttachment: () => ({ workstation_id: "w", hello_done: true }),
    send: () => queueMicrotask(() => worker.webSocketClose(ws)),
  };
  sockets.push(ws);
  const closed = await call();
  assert.equal(closed.code, "workstation_offline");
  assert.equal(closed.delivery_state, "delivery_uncertain");
  ws.send = () => {};
  const timeout = await call(5);
  assert.equal(timeout.code, "tool_timeout");
  assert.equal(timeout.delivery_state, "delivery_uncertain");
});

test("Ed25519 direct-only pairing + challenge fleet-admin; self-claim binds key", async () => {
  const edge = makeEdge();
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  const publicKey = base64urlEncode(rawPub);

  const created = await edge.json("/devices/pairings", { transport_policy: "direct_only" }, operator);
  assert.equal(created.status, 200, await created.clone().text());
  const pairing = await created.json();
  const pop = buildDirectPairPopSigningInput({
    host: "edge.example.test",
    workerContext: "papilot-edge@prod",
    pairingId: pairing.pairing_id,
    publicKeyB64u: publicKey,
  });
  const proof = base64urlEncode(
    new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, pop)),
  );
  const consumed = await edge.json("/devices/pairings/consume", {
    pairing_id: pairing.pairing_id,
    code: pairing.code,
    name: "ed-device",
    public_key: publicKey,
    public_key_proof: proof,
  });
  assert.equal(consumed.status, 200, await consumed.clone().text());
  const device = await consumed.json();
  assert.equal(device.credential_id, null);
  assert.equal(device.device_secret, undefined);
  assert.match(device.public_key_fingerprint, /^[0-9a-f]{64}$/);

  // Challenge -> sign -> fleet-admin GET /devices with the three headers.
  const challengeRes = await edge.json("/auth/challenge", {
    workstation_id: device.workstation_id,
    purpose: "authenticate",
  });
  assert.equal(challengeRes.status, 200);
  const challenge = await challengeRes.json();
  assert.match(challenge.challenge_id, /^chl_[0-9a-f]{32}$/);
  const signingInput = buildDeviceAuthSigningInput({
    purpose: "authenticate",
    host: "edge.example.test",
    method: "GET",
    path: "/devices",
    workstationId: device.workstation_id,
    challengeId: challenge.challenge_id,
    nonce: challenge.nonce,
    bodySha256: EMPTY_BODY_SHA256,
  });
  const signature = base64urlEncode(
    new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, signingInput)),
  );
  const headers = {
    "x-herdr-workstation": device.workstation_id,
    "x-herdr-auth-scheme": "ed25519-v1",
    "x-herdr-auth-challenge": challenge.challenge_id,
    "x-herdr-auth-signature": signature,
  };
  const list = await edge.req("/devices", { headers });
  assert.equal(list.status, 200, await list.clone().text());
  // Challenge is single-use.
  const replay = await edge.req("/devices", { headers });
  assert.equal(replay.status, 401);

  // Self-claim: bearer-paired device binds a key with dual presentation.
  const { device: bearerDevice } = await pairDevice(edge, { name: "claimant" });
  const claimChallenge = await (
    await edge.json("/auth/challenge", {
      workstation_id: bearerDevice.workstation_id,
      purpose: "self_claim",
    })
  ).json();
  const claimBody = JSON.stringify({ public_key: publicKey });
  const bodySha = base64urlEncode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(claimBody))),
  );
  // body_sha256 is hex, recompute properly:
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(claimBody)),
  );
  const bodyShaHex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  void bodySha;
  const claimInput = buildDeviceAuthSigningInput({
    purpose: "self_claim",
    host: "edge.example.test",
    method: "POST",
    path: "/devices/self-claim",
    workstationId: bearerDevice.workstation_id,
    challengeId: claimChallenge.challenge_id,
    nonce: claimChallenge.nonce,
    bodySha256: bodyShaHex,
  });
  const claimSig = base64urlEncode(
    new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, claimInput)),
  );
  const claimed = await edge.fetch(
    new Request(`${ISSUER}/devices/self-claim`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bearerDevice.device_secret}`,
        "x-herdr-workstation": bearerDevice.workstation_id,
        "x-herdr-auth-scheme": "ed25519-v1",
        "x-herdr-auth-challenge": claimChallenge.challenge_id,
        "x-herdr-auth-signature": claimSig,
      },
      body: claimBody,
    }),
  );
  assert.equal(claimed.status, 200, await claimed.clone().text());
  assert.equal((await claimed.json()).public_key_bound, true);
});

test("CIMD client resolves via metadata document; SSRF shapes rejected", async () => {
  const clientId = "https://client.example.com/oauth/metadata.json";
  const edge = makeEdge({
    fetchFn: async (url) => {
      assert.equal(String(url), clientId);
      return new Response(
        JSON.stringify({
          client_id: clientId,
          client_name: "CIMD App",
          redirect_uris: ["https://client.example.com/callback"],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  await pairDevice(edge);
  const { challenge } = await pkce();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "https://client.example.com/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "mcp",
  });
  const res = await edge.req(`/oauth/authorize?${params}`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /papilot connector approve/);

  const ssrf = new URLSearchParams(params);
  ssrf.set("client_id", "https://127.0.0.1/metadata.json");
  const blocked = await edge.req(`/oauth/authorize?${ssrf}`);
  assert.equal(blocked.status, 400);
});

test("metadata documents and scope enforcement", async () => {
  const edge = makeEdge();
  const as = await (await edge.req("/.well-known/oauth-authorization-server")).json();
  assert.equal(as.issuer, ISSUER);
  assert.deepEqual(as.scopes_supported, ["mcp"]);
  assert.equal(as.client_id_metadata_document_supported, true);
  const pr = await (await edge.req("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(pr.resource, `${ISSUER}/mcp`);
  assert.deepEqual(pr.authorization_servers, [ISSUER]);

  const { device } = await pairDevice(edge);
  void device;
  const client = await registerClient(edge);
  const { challenge } = await pkce();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: "https://client.example.test/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "admin",
  });
  const res = await edge.req(`/oauth/authorize?${params}`);
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get("location")).searchParams.get("error"), "invalid_scope");
});

test("managed client CRUD + rotate + client_secret_basic token flow", async () => {
  const edge = makeEdge();
  const { device } = await pairDevice(edge);
  const created = await edge.json(
    "/connectors/clients",
    {
      name: "Managed App",
      redirect_uris: ["https://client.example.test/callback"],
      token_endpoint_auth_method: "client_secret_basic",
    },
    operator,
  );
  assert.equal(created.status, 201, await created.clone().text());
  const managed = await created.json();
  assert.match(managed.client_id, /^ocl_[A-Za-z0-9_-]{22}$/);

  const { verifier, challenge } = await pkce();
  const { requestId, code, resumeToken } = await authorize(edge, managed.client_id, challenge);
  await edge.json("/connectors/approve", { request_id: requestId, code }, deviceHeaders(device));
  const poll = await edge.req(
    `/oauth/authorize/poll?request_id=${requestId}&resume_token=${resumeToken}`,
  );
  const authCode = new URL((await poll.json()).redirect).searchParams.get("code");
  const basic = Buffer.from(
    `${encodeURIComponent(managed.client_id)}:${encodeURIComponent(managed.client_secret)}`,
  ).toString("base64");
  const tokenRes = await edge.fetch(
    new Request(`${ISSUER}/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${basic}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: "https://client.example.test/callback",
        code_verifier: verifier,
      }),
    }),
  );
  assert.equal(tokenRes.status, 200, await tokenRes.clone().text());

  const rotated = await edge.json(
    "/connectors/clients/rotate",
    { client_id: managed.client_id },
    operator,
  );
  assert.equal(rotated.status, 200);
  assert.notEqual((await rotated.json()).client_secret, managed.client_secret);
  const list = await (await edge.req("/connectors/clients", { headers: operator })).json();
  assert.equal(list.clients.length, 1);
  assert.equal(list.clients[0].client_secret_hash, undefined);
});
