import { randomUUID } from 'node:crypto';
import type { EdgeDeviceIdentity } from './edge-device.ts';
import { REMOTE_MCP_TOOLS, toolFailureMessage, type RemoteMcpService } from './remote-mcp.ts';
import type { RemoteSession } from './remote-session-store.ts';

// The outbound link to the Cloudflare Edge, following whshang/herdr-mcp: this
// computer dials wss://<edge>/ws/<workstationId> and the Edge forwards
// approved connectors' tool calls down it. Browsers/Node cannot set an
// Authorization header on a WebSocket, so the device secret rides the
// Sec-WebSocket-Protocol list as herdr-auth.<secret UTF-8 hex> next to the
// mandatory herdr-link.v1 marker. Frames are JSON with protocol_version 1:
// hello/hello_ack, heartbeat, tool_request -> tool_result/tool_error.
// Frames carry both `kind` (herdr-mcp) and `type` (the Papilot Edge).

export interface EdgeLinkSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: never) => void): void;
}

export type EdgeLinkSocketFactory = (url: string, protocols: string[]) => EdgeLinkSocket;

export interface EdgeLinkDeps {
  identity: () => EdgeDeviceIdentity | null;
  workspaceRootIds: () => string[];
  service: Pick<RemoteMcpService, 'call'> & Partial<Pick<RemoteMcpService, 'tools' | 'dropSession' | 'dropAll' | 'recordFailure'>>;
  version: string;
  socketFactory?: EdgeLinkSocketFactory;
  heartbeatMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

export interface EdgeLinkStatus {
  connected: boolean;
  lastError: string | null;
  connectedAt: number | null;
  attempts: number;
}

const defaultFactory: EdgeLinkSocketFactory = (url, protocols) =>
  new WebSocket(url, protocols) as unknown as EdgeLinkSocket;

export class EdgeLink {
  private socket: EdgeLinkSocket | null = null;
  private running = false;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private activeRequests = 0;
  private state: EdgeLinkStatus = { connected: false, lastError: null, connectedAt: null, attempts: 0 };
  private bootId = randomUUID();

  constructor(private deps: EdgeLinkDeps) {}

  status(): EdgeLinkStatus {
    return { ...this.state };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  stop() {
    this.running = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopHeartbeat();
    const socket = this.socket;
    this.socket = null;
    this.state = { ...this.state, connected: false, connectedAt: null };
    try { socket?.close(1000, 'link stopped'); } catch { /* already closed */ }
  }

  /** Reconnects with current identity/configuration (switch or origin changed). */
  restart() {
    this.stop();
    this.state.attempts = 0;
    this.start();
  }

  private connect() {
    if (!this.running) return;
    const identity = this.deps.identity();
    if (!identity) {
      this.state = { ...this.state, connected: false, lastError: 'This computer is not enrolled with an Edge yet.' };
      return;
    }
    const url = `${identity.edgeOrigin.replace(/^http/, 'ws')}/ws/${encodeURIComponent(identity.workstationId)}`;
    const protocols = ['herdr-link.v1', `herdr-auth.${Buffer.from(identity.deviceSecret, 'utf8').toString('hex')}`];
    let socket: EdgeLinkSocket;
    try {
      socket = (this.deps.socketFactory ?? defaultFactory)(url, protocols);
    } catch (error) {
      this.state.lastError = error instanceof Error ? error.message : String(error);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      this.state = { connected: true, lastError: null, connectedAt: Date.now(), attempts: 0 };
      this.send(socket, {
        protocol_version: 1,
        kind: 'hello', type: 'hello',
        workstation_id: identity.workstationId,
        device_id: identity.deviceId,
        version: this.deps.version,
        link_version: this.deps.version,
        boot_id: this.bootId,
        connected_at_ms: Date.now(),
        tools: this.deps.service.tools ? this.deps.service.tools() : REMOTE_MCP_TOOLS,
      });
      this.stopHeartbeat();
      this.heartbeat = setInterval(() => {
        this.send(socket, {
          protocol_version: 1,
          kind: 'heartbeat', type: 'heartbeat',
          workstation_id: identity.workstationId,
          active_requests: this.activeRequests,
          sent_at_ms: Date.now(),
        });
      }, this.deps.heartbeatMs ?? 20_000);
      this.heartbeat.unref?.();
    });
    socket.addEventListener('message', (event: { data: unknown }) => {
      if (this.socket !== socket) return;
      void this.onMessage(socket, identity, event.data);
    });
    socket.addEventListener('error', () => {
      if (this.socket !== socket) return;
      this.state.lastError = 'The Edge link connection failed.';
    });
    socket.addEventListener('close', (event: { code?: number; reason?: string }) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopHeartbeat();
      this.state = {
        ...this.state,
        connected: false,
        connectedAt: null,
        lastError: event.reason || (event.code && event.code !== 1000 ? `Edge link closed (${event.code}).` : this.state.lastError),
      };
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect() {
    if (!this.running || this.reconnectTimer) return;
    this.state.attempts += 1;
    const base = this.deps.reconnectBaseMs ?? 1_000;
    const cap = this.deps.reconnectMaxMs ?? 30_000;
    const delay = Math.min(cap, base * 2 ** Math.min(this.state.attempts - 1, 10));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private stopHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private send(socket: EdgeLinkSocket, frame: Record<string, unknown>) {
    try { socket.send(JSON.stringify(frame)); } catch { /* close handler reconnects */ }
  }

  private async onMessage(socket: EdgeLinkSocket, identity: EdgeDeviceIdentity, data: unknown) {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(typeof data === 'string' ? data : String(data)) as Record<string, unknown>;
    } catch { return; }
    const frameKind = typeof frame.kind === 'string' ? frame.kind : frame.type;
    if (frameKind === 'hello_ack') {
      if (frame.ok === false) {
        this.state.lastError = typeof frame.message === 'string' ? frame.message : 'The Edge refused this device link.';
        try { socket.close(1008, 'hello refused'); } catch { /* already closed */ }
      }
      return;
    }
    if (frameKind === 'status' && frame.query === true) {
      this.send(socket, {
        protocol_version: 1, kind: 'status', type: 'status', workstation_id: identity.workstationId,
        query: false, sent_at_ms: Date.now(), active_requests: this.activeRequests,
      });
      return;
    }
    if (frameKind === 'connector_revoked' || frameKind === 'session_revoked') {
      const revokedId = typeof frame.connector_id === 'string' ? frame.connector_id : '';
      if (revokedId) this.deps.service.dropSession?.(revokedId);
      else this.deps.service.dropAll?.();
      return;
    }
    if (frameKind !== 'tool_request') return;
    const requestId = typeof frame.request_id === 'string' ? frame.request_id : '';
    const tool = typeof frame.operation === 'string' ? frame.operation
      : typeof frame.tool === 'string' ? frame.tool
      : typeof frame.name === 'string' ? frame.name : '';
    const args = frame.arguments ?? frame.args ?? {};
    const trace = (frame.trace && typeof frame.trace === 'object' ? frame.trace : {}) as Record<string, unknown>;
    const connectorId = typeof frame.connector_id === 'string' ? frame.connector_id
      : typeof trace.connector_id === 'string' ? trace.connector_id : 'edge-connector';
    const label = typeof frame.connector_label === 'string' ? frame.connector_label
      : typeof trace.connector_label === 'string' ? trace.connector_label : 'Edge connector';
    // The session is bounded by the configured workspace roots at call time,
    // so unchecking a paper in Settings takes effect on the next call.
    this.activeRequests += 1;
    let session: RemoteSession | undefined;
    try {
      session = {
        id: connectorId,
        label,
        projectIds: this.deps.workspaceRootIds(),
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        lastUsedAt: Date.now(),
      };
      const result = await this.deps.service.call(session, tool, args);
      this.send(socket, {
        protocol_version: 1, kind: 'tool_result', type: 'tool_result',
        workstation_id: identity.workstationId, request_id: requestId, result,
      });
    } catch (error) {
      // A failed workspace-root lookup happens before service.call records health.
      if (!session) this.deps.service.recordFailure?.(tool, error);
      const message = toolFailureMessage(tool, error);
      this.send(socket, {
        protocol_version: 1, kind: 'tool_error', type: 'tool_error',
        workstation_id: identity.workstationId, request_id: requestId,
        error: { code: 'tool_failed', message }, message,
      });
    } finally {
      this.activeRequests -= 1;
    }
  }
}
