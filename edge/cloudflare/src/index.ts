/**
 * Papilot Cloudflare Edge Worker entry.
 *
 * Durable Objects:
 *  - OAuthStoreDO    (singleton "oauth-v1")   — OAuth/connector state
 *  - DeviceRegistryDO(singleton "devices-v1") — device/pairing/challenge state
 *  - WorkstationDO   (one per workstation_id) — hibernating link WebSocket,
 *                                               tools catalog, pending calls
 * All authorization rules live in core.ts; this file is only wiring.
 */
import {
  DeviceService,
  OAuthService,
  createEdgeHandler,
  randomHex,
  type DeviceServiceLike,
  type EdgeConfig,
  type KvStore,
  type LinkDirectory,
  type LinkStatus,
  type OAuthServiceLike,
  type ToolCallResult,
  type ToolInfo,
} from "./core.js";

export interface Env {
  WORKSTATION_DO: DurableObjectNamespace;
  OAUTH_STORE_DO: DurableObjectNamespace;
  DEVICE_REGISTRY_DO: DurableObjectNamespace;
  LINK_SHARED_SECRET?: string;
  STATIC_MCP_BEARER_SECRET?: string;
  DEV_MCP_BEARER_SECRET?: string;
  STATIC_MCP_BEARER_EXPIRES_AT_MS?: string;
  OAUTH_ISSUER?: string;
  DEFAULT_WORKSTATION_ID?: string;
  DEVICE_AUTH_MODE?: string;
  EDGE_ENV?: string;
  EDGE_PROJECT?: string;
  EDGE_VERSION?: string;
  LINK_UPSTREAM_ORIGIN?: string;
}

function configOf(env: Env): EdgeConfig {
  return {
    oauthIssuer: env.OAUTH_ISSUER,
    linkSharedSecret: env.LINK_SHARED_SECRET,
    staticMcpBearerSecret: env.STATIC_MCP_BEARER_SECRET,
    devMcpBearerSecret: env.DEV_MCP_BEARER_SECRET,
    staticMcpBearerExpiresAtMs: env.STATIC_MCP_BEARER_EXPIRES_AT_MS,
    defaultWorkstationId: env.DEFAULT_WORKSTATION_ID,
    deviceAuthMode: env.DEVICE_AUTH_MODE,
    edgeEnv: env.EDGE_ENV,
    edgeProject: env.EDGE_PROJECT,
    edgeVersion: env.EDGE_VERSION,
    linkUpstreamOrigin: env.LINK_UPSTREAM_ORIGIN,
  };
}

function storageKv(storage: DurableObjectStorage): KvStore {
  return {
    get: (key) => storage.get(key),
    put: (key, value) => storage.put(key, value),
    delete: async (key) => {
      await storage.delete(key);
    },
    list: (prefix) => storage.list({ prefix }),
  };
}

/** Internal RPC dispatch: POST /internal/rpc {method, args} -> {result}.
 *  Only reachable through a DO stub from this Worker, never publicly. */
async function rpcDispatch(
  service: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "POST" || url.pathname !== "/internal/rpc") {
    return new Response(JSON.stringify({ ok: false, code: "not_found" }), { status: 404 });
  }
  let body: { method?: unknown; args?: unknown };
  try {
    body = (await request.json()) as { method?: unknown; args?: unknown };
  } catch {
    return new Response(JSON.stringify({ ok: false, code: "bad_request" }), { status: 400 });
  }
  const method = typeof body.method === "string" ? body.method : "";
  if (!allowed.has(method) || typeof service[method] !== "function") {
    return new Response(JSON.stringify({ ok: false, code: "method_not_allowed" }), { status: 400 });
  }
  const args = Array.isArray(body.args) ? body.args : [];
  const result = await (service[method] as (...a: unknown[]) => Promise<unknown>)(...args);
  return new Response(JSON.stringify({ result: result ?? null }), {
    headers: { "content-type": "application/json" },
  });
}

function rpcClient<T>(stub: DurableObjectStub, methods: readonly string[]): T {
  const client: Record<string, unknown> = {};
  for (const method of methods) {
    client[method] = async (...args: unknown[]) => {
      const response = await stub.fetch(
        new Request("https://do.internal/internal/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method, args }),
        }),
      );
      if (!response.ok) throw new Error(`DO rpc ${method} failed: ${response.status}`);
      const payload = (await response.json()) as { result: unknown };
      return payload.result;
    };
  }
  return client as T;
}

const OAUTH_METHODS = [
  "getClient", "getGrant", "registerClient", "managedCreate", "managedList",
  "managedInspect", "managedRotate", "managedRevoke", "putApproval",
  "approveApproval", "pollApproval", "cancelApproval", "getConnector",
  "inspect", "inventory", "revokeConnector", "revokeClient", "sweepInactive",
  "putCode", "consumeCode", "issueTokens", "exchangeRefresh", "revokeToken",
  "verifyAccess",
] as const;

const DEVICE_METHODS = [
  "listDevices", "getByWorkstation", "getDevice", "createPairing", "consumePairing",
  "issueChallenge", "authenticate", "selfClaim", "revokeDevice", "rename", "ensureLegacy",
] as const;

export class OAuthStoreDO {
  private readonly service: OAuthService;
  constructor(state: DurableObjectState, env: Env) {
    this.service = new OAuthService(storageKv(state.storage), configOf(env));
  }
  fetch(request: Request): Promise<Response> {
    return rpcDispatch(
      this.service as unknown as Record<string, unknown>,
      new Set(OAUTH_METHODS),
      request,
    );
  }
}

export class DeviceRegistryDO {
  private readonly service: DeviceService;
  constructor(state: DurableObjectState, env: Env) {
    this.service = new DeviceService(storageKv(state.storage), configOf(env));
  }
  fetch(request: Request): Promise<Response> {
    // setAuthorization (suspend/resume) is deliberately not exposed here;
    // there is no public suspend route.
    return rpcDispatch(
      this.service as unknown as Record<string, unknown>,
      new Set(DEVICE_METHODS),
      request,
    );
  }
}

// ---------------------------------------------------------------------------
// Workstation link DO
// ---------------------------------------------------------------------------

interface LinkAttachment {
  workstation_id: string;
  hello_done: boolean;
  tools: ToolInfo[];
  last_seen_at_ms: number;
}

export class WorkstationDO {
  private readonly pending = new Map<
    string,
    { ws: WebSocket; resolve: (r: ToolCallResult) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(private readonly state: DurableObjectState) {}

  private attachment(ws: WebSocket): LinkAttachment | null {
    try {
      const value = ws.deserializeAttachment() as LinkAttachment | null;
      return value && typeof value.workstation_id === "string" ? value : null;
    } catch {
      return null;
    }
  }

  private activeSocket(): { ws: WebSocket; attachment: LinkAttachment } | null {
    for (const ws of this.state.getWebSockets("link")) {
      const attachment = this.attachment(ws);
      if (attachment?.hello_done) return { ws, attachment };
    }
    return null;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/internal/status") {
      const active = this.activeSocket();
      const stored = await this.state.storage.get<LinkAttachment>("link:state");
      const workstationId =
        active?.attachment.workstation_id ?? stored?.workstation_id ?? url.searchParams.get("ws") ?? "";
      const status: LinkStatus = {
        workstation_id: workstationId,
        online: Boolean(active),
        tools: active?.attachment.tools ?? stored?.tools ?? [],
        last_seen_at_ms: active?.attachment.last_seen_at_ms ?? stored?.last_seen_at_ms ?? null,
      };
      return new Response(JSON.stringify(status), {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/internal/tool-call" && request.method === "POST") {
      const body = (await request.json()) as {
        tool: string;
        args: Record<string, unknown>;
        connector_id: string | null;
        timeout_ms: number;
      };
      const active = this.activeSocket();
      if (!active) {
        const result: ToolCallResult = {
          ok: false,
          code: "workstation_offline",
          message: "workstation is offline",
          delivery_state: "not_delivered",
        };
        return new Response(JSON.stringify(result), {
          headers: { "content-type": "application/json" },
        });
      }
      const requestId = randomHex(16);
      const result = await new Promise<ToolCallResult>((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          resolve({ ok: false, code: "tool_timeout", message: "tool call timed out", delivery_state: "delivery_uncertain" });
        }, body.timeout_ms);
        this.pending.set(requestId, { ws: active.ws, resolve, timer });
        try {
          active.ws.send(
            JSON.stringify({
              type: "tool_request",
              protocol_version: 1,
              workstation_id: active.attachment.workstation_id,
              request_id: requestId,
              tool: body.tool,
              args: body.args,
              connector_id: body.connector_id,
            }),
          );
        } catch (error) {
          clearTimeout(timer);
          this.pending.delete(requestId);
          throw error;
        }
      });
      return new Response(JSON.stringify(result), {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/internal/connector-revoked" && request.method === "POST") {
      const body = (await request.json()) as { connector_id?: unknown };
      const connectorId = typeof body.connector_id === "string" ? body.connector_id : null;
      const active = this.activeSocket();
      if (active) {
        active.ws.send(
          JSON.stringify({
            type: "connector_revoked",
            kind: "connector_revoked",
            protocol_version: 1,
            workstation_id: active.attachment.workstation_id,
            connector_id: connectorId,
          }),
        );
      }
      return new Response(JSON.stringify({ ok: true, delivered: Boolean(active) }), {
        headers: { "content-type": "application/json" },
      });
    }
    // WebSocket upgrade forwarded by the Worker after authentication.
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const workstationId = request.headers.get("x-papilot-workstation-id") ?? "";
      if (!workstationId) return new Response("missing workstation", { status: 400 });
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      // Retire older sockets: exactly one active link per workstation.
      for (const ws of this.state.getWebSockets("link")) {
        try {
          ws.close(1012, "replaced by newer link");
        } catch {
          // already gone
        }
      }
      this.state.acceptWebSocket(server, ["link"]);
      server.serializeAttachment({
        workstation_id: workstationId,
        hello_done: false,
        tools: [],
        last_seen_at_ms: Date.now(),
      } satisfies LinkAttachment);
      return new Response(null, {
        status: 101,
        webSocket: client,
        headers: { "sec-websocket-protocol": "herdr-link.v1" },
      });
    }
    return new Response(JSON.stringify({ ok: false, code: "not_found" }), { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = this.attachment(ws);
    if (!attachment) {
      ws.close(1008, "unknown link");
      return;
    }
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(
        typeof message === "string" ? message : new TextDecoder().decode(message),
      ) as Record<string, unknown>;
    } catch {
      ws.close(1008, "invalid frame");
      return;
    }
    attachment.last_seen_at_ms = Date.now();
    if (!attachment.hello_done) {
      // First frame must be hello with protocol_version 1 bound to this route.
      if (
        frame.type !== "hello" ||
        frame.protocol_version !== 1 ||
        frame.workstation_id !== attachment.workstation_id
      ) {
        ws.close(1008, "hello mismatch");
        return;
      }
      attachment.hello_done = true;
      attachment.tools = Array.isArray(frame.tools) ? (frame.tools as ToolInfo[]) : [];
      ws.serializeAttachment(attachment);
      await this.state.storage.put("link:state", attachment);
      ws.send(
        JSON.stringify({
          type: "hello_ack",
          protocol_version: 1,
          workstation_id: attachment.workstation_id,
        }),
      );
      return;
    }
    ws.serializeAttachment(attachment);
    if (frame.type === "hello") {
      attachment.tools = Array.isArray(frame.tools) ? (frame.tools as ToolInfo[]) : attachment.tools;
      ws.serializeAttachment(attachment);
      await this.state.storage.put("link:state", attachment);
      return;
    }
    if (frame.type === "tool_result" || frame.type === "tool_error") {
      const requestId = typeof frame.request_id === "string" ? frame.request_id : "";
      const pending = this.pending.get(requestId);
      if (!pending || pending.ws !== ws) return;
      this.pending.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve(
        frame.type === "tool_result"
          ? { ok: true, result: frame.result ?? null }
          : {
              ok: false,
              code: "tool_error",
              message: typeof frame.message === "string" ? frame.message : "tool error",
            },
      );
    }
  }

  webSocketClose(ws: WebSocket): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.ws !== ws) continue;
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, code: "workstation_offline", message: "link closed", delivery_state: "delivery_uncertain" });
      this.pending.delete(requestId);
    }
  }

  webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws);
  }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

function linkDirectory(env: Env, devices: DeviceServiceLike): LinkDirectory {
  const stubFor = (workstationId: string): DurableObjectStub =>
    env.WORKSTATION_DO.get(env.WORKSTATION_DO.idFromName(workstationId));
  return {
    async status(workstationId: string): Promise<LinkStatus> {
      const response = await stubFor(workstationId).fetch(
        new Request(`https://ws.internal/internal/status?ws=${encodeURIComponent(workstationId)}`),
      );
      const status = (await response.json()) as LinkStatus;
      return { ...status, workstation_id: workstationId };
    },
    async listOnline(): Promise<LinkStatus[]> {
      const all = await devices.listDevices();
      const statuses = await Promise.all(
        all.slice(0, 64).map((d) => this.status(d.workstation_id)),
      );
      return statuses.filter((s) => s.online);
    },
    async callTool(workstationId, tool, args, connectorId, timeoutMs): Promise<ToolCallResult> {
      const response = await stubFor(workstationId).fetch(
        new Request("https://ws.internal/internal/tool-call", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            tool,
            args,
            connector_id: connectorId,
            timeout_ms: timeoutMs,
          }),
        }),
      );
      return (await response.json()) as ToolCallResult;
    },
    async notifyConnectorRevoked(connectorId: string | null): Promise<void> {
      const all = await devices.listDevices();
      await Promise.all(
        all.slice(0, 64).map(async (device) => {
          try {
            await stubFor(device.workstation_id).fetch(
              new Request("https://ws.internal/internal/connector-revoked", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ connector_id: connectorId }),
              }),
            );
          } catch {
            /* An offline workstation has no running command to stop. */
          }
        }),
      );
    },
  };
}

function handlerFor(env: Env): ReturnType<typeof createEdgeHandler> {
  const oauth = rpcClient<OAuthServiceLike>(
    env.OAUTH_STORE_DO.get(env.OAUTH_STORE_DO.idFromName("oauth-v1")),
    OAUTH_METHODS,
  );
  const devices = rpcClient<DeviceServiceLike>(
    env.DEVICE_REGISTRY_DO.get(env.DEVICE_REGISTRY_DO.idFromName("devices-v1")),
    DEVICE_METHODS,
  );
  return createEdgeHandler({
    config: configOf(env),
    oauth,
    devices,
    links: linkDirectory(env, devices),
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const wsMatch = /^\/ws\/([^/]+)$/.exec(url.pathname);
    if (wsMatch && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      // Run the core handler first for authentication (it answers 426 once
      // auth passes); only then forward the upgrade to the workstation DO.
      const verdict = await handlerFor(env).fetch(request.clone());
      if (verdict.status !== 426) return verdict;
      const workstationId = decodeURIComponent(wsMatch[1] as string);
      const forwarded = new Request(request.url, request);
      forwarded.headers.set("x-papilot-workstation-id", workstationId);
      return env.WORKSTATION_DO.get(env.WORKSTATION_DO.idFromName(workstationId)).fetch(forwarded);
    }
    return handlerFor(env).fetch(request);
  },

  async scheduled(event: ScheduledEvent, env: Env): Promise<void> {
    const nowMs = Number.isFinite(event.scheduledTime) ? event.scheduledTime : Date.now();
    await handlerFor(env).scheduled(nowMs);
  },
};
