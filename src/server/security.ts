import type { IncomingHttpHeaders } from 'node:http';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isConnectTunnelRequest(
  headers: IncomingHttpHeaders,
  remoteAddress: string | undefined,
  tunnelHost?: string | null,
): boolean {
  if (!tunnelHost || !LOOPBACK_ADDRESSES.has(remoteAddress || '')) return false;
  const host = (headers.host || '').trim().toLowerCase();
  return Boolean(host) && host === tunnelHost.trim().toLowerCase();
}

export function authorize(
  headers: IncomingHttpHeaders,
  remoteAddress: string | undefined,
  port: number,
  publicOrigin: string,
  owner: string,
  tunnelHost?: string | null,
): string | null {
  if (!LOOPBACK_ADDRESSES.has(remoteAddress || '')) return 'Papilot only accepts local or Tailscale Serve connections.';
  if (isConnectTunnelRequest(headers, remoteAddress, tunnelHost)) {
    const expectedOrigin = `https://${tunnelHost!.trim().toLowerCase()}`;
    if (headers.origin && headers.origin.toLowerCase() !== expectedOrigin) return 'The request origin does not match.';
    return null;
  }
  if (headers['cf-connecting-ip'] || headers['cf-ray']) {
    return 'Use your authorized Papilot Connect session to access Papilot.';
  }
  const local = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  const host = headers.host || '';
  const remoteHost = publicOrigin ? new URL(publicOrigin).host : '';
  if ((headers['x-forwarded-for'] || headers['tailscale-user-login']) && (!owner || headers['tailscale-user-login'] !== owner)) {
    return 'This Tailscale account does not have access.';
  }
  if (local.has(host)) {
    if (headers.origin && ![`http://localhost:${port}`, `http://127.0.0.1:${port}`].includes(headers.origin)) return 'The request origin does not match.';
    return null;
  }
  if (host !== remoteHost || !owner || headers['tailscale-user-login'] !== owner) return 'Use your authorized Tailscale account to access Papilot.';
  if (headers.origin && headers.origin !== publicOrigin) return 'The request origin does not match.';
  return null;
}

// A request from a browser on this computer, not one forwarded by Tailscale Serve or Cloudflare Tunnel.
// Call only after `authorize` accepted the connection. Pass remoteAddress when
// available so a forged Host header alone cannot pass as local.
export function isLocalRequest(headers: IncomingHttpHeaders, port: number, remoteAddress?: string) {
  if (remoteAddress !== undefined && !LOOPBACK_ADDRESSES.has(remoteAddress)) return false;
  return !headers['x-forwarded-for'] && !headers['tailscale-user-login'] && !headers['cf-connecting-ip'] && !headers['cf-ray'] && [`localhost:${port}`, `127.0.0.1:${port}`].includes(headers.host || '');
}
