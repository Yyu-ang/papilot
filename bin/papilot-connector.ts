import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { DATA, PORT } from '../src/server/paths.ts';
import { EdgeDeviceClient } from '../src/server/edge-device.ts';
import { StaticMcpBearerStore, staticBearerStatus } from '../src/server/remote-session-store.ts';

// Operator CLI for Edge-based remote MCP, following whshang/herdr-mcp.
// OAuth lives at the Cloudflare Edge; this computer is an enrolled device
// and fleet-admin operator. Approval codes are read interactively (visible
// TTY input, prompt on stderr, or one stdin line) and never from argv.
//
//   connector approve <request-id>          inspect, then enter the 6-digit code
//   connector list [--all] | inspect <id> | cancel <request-id>
//   connector revoke <connector-id> --confirm
//   connector revoke-client <client-id> --confirm
//   worker bootstrap --edge <origin>        first device (temporary operator)
//   worker connect "<pairing-address>"      join an existing fleet
//   worker pair | worker status
//   device list | pair | revoke <device-id> --confirm | revoke-self --confirm
//   static-bearer status | rotate | revoke  the one local static bearer
//
// `npm run mcp` points here too: the old per-paper token CLI is gone, because
// there are no per-paper tokens any more — workspace roots bound every
// session, and outside connectors authorize at the Edge.

const usage = () => {
  console.error([
    'Usage:',
    '  papilot-connector connector approve <request-id>',
    '  papilot-connector connector list [--all] | inspect <id> | cancel <request-id>',
    '  papilot-connector connector revoke <connector-id> --confirm',
    '  papilot-connector connector revoke-client <client-id> --confirm',
    '  papilot-connector worker bootstrap --edge <origin> [--name NAME]',
    '  papilot-connector worker connect "<edge-origin>/pair#<pairing-id>" [--name NAME]',
    '  papilot-connector worker pair [--name NAME] | worker status',
    '  papilot-connector device list | pair | revoke <device-id> --confirm | revoke-self --confirm',
    '  papilot-connector static-bearer status | rotate | revoke',
  ].join('\n'));
  process.exit(2);
};

export function assertNoCodeFlag(args: string[]) {
  if (args.some(arg => arg === '--code' || arg.startsWith('--code='))) {
    throw new Error('The 6-digit code is entered interactively, never as a command-line argument.');
  }
}

export function validateRequestId(value: string | undefined): string {
  if (!value || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('connector approve requires exactly one valid approval request id; the 6-digit code is entered interactively.');
  }
  return value;
}

async function readLine(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await new Promise<string>(resolve => rl.question(prompt, resolve))).trim();
  } finally {
    rl.close();
  }
}

async function readCode(): Promise<string> {
  const code = await readLine('Enter the 6-digit code shown by the connector: ');
  if (!/^\d{6}$/.test(code)) throw new Error('The code is 6 digits.');
  return code;
}

const flag = (args: string[], name: string) => {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : '';
};
const positional = (args: string[]) => args.filter((arg, index) => !arg.startsWith('--') && !(index > 0 && ['--edge', '--pairing-id', '--name'].includes(args[index - 1])));

/**
 * Readiness before approval. herdr-mcp truly checks the local service only
 * on macOS; on Windows (and Linux here) it is a no-op. The Edge check is the
 * inspect call itself.
 */
async function checkLocalServiceReady() {
  if (process.platform !== 'darwin') return;
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/health`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch {
    throw new Error(`Papilot is not reachable on this computer at 127.0.0.1:${PORT}. Start Papilot, then approve.`);
  }
}

function printInspect(payload: Record<string, unknown>) {
  const pick = (...keys: string[]): unknown => {
    const visit = (value: unknown): unknown => {
      if (!value || typeof value !== 'object') return undefined;
      for (const key of keys) {
        const found = (value as Record<string, unknown>)[key];
        if (found !== undefined && found !== null && typeof found !== 'object') return found;
      }
      for (const child of Object.values(value as Record<string, unknown>)) {
        const found = visit(child);
        if (found !== undefined) return found;
      }
      return undefined;
    };
    return visit(payload);
  };
  const rows: [string, unknown][] = [
    ['client', pick('client_name', 'clientName', 'client_id', 'clientId')],
    ['redirect', pick('redirect_uri', 'redirectUri')],
    ['resource', pick('resource')],
    ['scope', pick('scope')],
    ['expires', pick('expires_at_ms', 'expiresAt', 'expires_at')],
    ['request', pick('request_id', 'requestId')],
    ['status', pick('status', 'state')],
  ];
  for (const [label, value] of rows) if (value !== undefined) console.log(`${label}: ${String(value)}`);
  console.log(JSON.stringify(payload, null, 2));
}

const printPairing = (pairing: { pairingAddress: string; code: string; expiresAt: number | null }) => {
  console.log(`Pairing address: ${pairing.pairingAddress}`);
  console.log(`6-digit code (shown once): ${pairing.code}`);
  if (pairing.expiresAt) console.log(`Expires: ${new Date(pairing.expiresAt).toISOString()}`);
  console.log(`On the new computer: npm run worker -- connect "${pairing.pairingAddress}"`);
};

const printIdentity = (identity: { deviceId: string; workstationId: string; edgeOrigin: string; publicKeyBound: boolean }) => {
  console.log(`Enrolled device ${identity.deviceId} (workstation ${identity.workstationId}) at ${identity.edgeOrigin}.`);
  console.log(identity.publicKeyBound
    ? 'Ed25519 public key bound at the Edge (self-claim).'
    : 'Ed25519 key kept locally; the Edge did not bind it (bearer identity only).');
  console.log('Turn on Remote MCP in Papilot Settings (all papers are reachable by default; restrict there if wanted).');
};

async function main(argv: string[]) {
  assertNoCodeFlag(argv);
  const [group, command, ...rest] = argv;
  const client = new EdgeDeviceClient(DATA);

  if (group === 'connector') {
    if (command === 'approve') {
      const args = rest.filter(arg => arg !== '--confirm');
      if (positional(args).length !== 1) throw new Error('connector approve requires exactly one approval request id; the 6-digit code is entered interactively.');
      const requestId = validateRequestId(positional(args)[0]);
      if (!client.identity()) throw new Error('This computer is not enrolled with an Edge yet. Run worker bootstrap or worker connect first.');
      await checkLocalServiceReady();
      printInspect(await client.connectorInspect(requestId));
      const code = await readCode();
      console.log(JSON.stringify(await client.connectorApprove(requestId, code), null, 2));
    } else if (command === 'list') {
      console.log(JSON.stringify(await client.connectorList(), null, 2));
    } else if (command === 'inspect') {
      console.log(JSON.stringify(await client.connectorInspect(validateRequestId(positional(rest)[0])), null, 2));
    } else if (command === 'cancel') {
      console.log(JSON.stringify(await client.connectorCancel(validateRequestId(positional(rest)[0])), null, 2));
    } else if (command === 'revoke' || command === 'revoke-client') {
      const id = positional(rest)[0];
      if (!id || !rest.includes('--confirm')) throw new Error(`connector ${command} <id> requires --confirm.`);
      console.log(JSON.stringify(command === 'revoke' ? await client.connectorRevoke(id) : await client.connectorRevokeClient(id), null, 2));
    } else usage();
    return;
  }

  if (group === 'worker' || group === 'device') {
    if (command === 'bootstrap') {
      const edge = flag(rest, '--edge'), pairingId = flag(rest, '--pairing-id'), name = flag(rest, '--name') || undefined;
      const address = positional(rest)[0];
      if (address) {
        printIdentity(await client.enrollWithPairingAddress(address, await readCode(), name));
      } else if (edge && pairingId) {
        printIdentity(await client.enrollWithPairing(edge, pairingId, await readCode(), name));
      } else if (edge) {
        const operatorSecret = process.env.PAPILOT_EDGE_OPERATOR_SECRET
          || await readLine('Temporary operator secret (STATIC_MCP_BEARER_SECRET set at the Edge, 600 s expiry): ');
        if (!operatorSecret) throw new Error('A temporary operator secret is required for first-device bootstrap.');
        printIdentity(await client.bootstrapFirstDevice(edge, operatorSecret, name));
        console.log('Now delete the temporary operator secret at the Edge (wrangler secret delete STATIC_MCP_BEARER_SECRET); keep LINK_SHARED_SECRET.');
      } else {
        // Deploying the Worker needs the owner's Cloudflare account; the CLI
        // stops before deployment and only prints the steps.
        console.log([
          'First-device bootstrap deploys the Edge Worker to your Cloudflare account, which this CLI cannot do for you.',
          '1. cd edge/cloudflare && npx wrangler login',
          '2. Set secrets: LINK_SHARED_SECRET (keep), and a temporary STATIC_MCP_BEARER_SECRET with a 600 s expiry (operator).',
          '3. npx wrangler deploy',
          '4. npm run worker -- bootstrap --edge https://<your-worker-origin>',
          '   The temporary operator creates a require_empty_fleet pairing and this computer consumes it.',
          '5. Delete the temporary operator secret; keep LINK_SHARED_SECRET.',
        ].join('\n'));
      }
    } else if (command === 'connect') {
      const edge = flag(rest, '--edge'), pairingId = flag(rest, '--pairing-id'), name = flag(rest, '--name') || undefined;
      const address = positional(rest)[0];
      if (address && positional(rest).length === 1) {
        printIdentity(await client.enrollWithPairingAddress(address, await readCode(), name));
      } else if (edge && pairingId) {
        printIdentity(await client.enrollWithPairing(edge, pairingId, await readCode(), name));
      } else {
        throw new Error('worker connect requires exactly one pairing address: worker connect "<edge-origin>/pair#<pairing-id>".');
      }
    } else if (command === 'pair') {
      printPairing(await client.createPairing({ name: flag(rest, '--name') || undefined }));
    } else if (command === 'status') {
      const identity = client.identity();
      console.log(identity
        ? JSON.stringify({ enrolled: true, edgeOrigin: identity.edgeOrigin, deviceId: identity.deviceId, workstationId: identity.workstationId, name: identity.name, publicKeyFingerprint: identity.publicKeyFingerprint, publicKeyBound: identity.publicKeyBound, enrolledAt: identity.enrolledAt }, null, 2)
        : JSON.stringify({ enrolled: false }, null, 2));
    } else if (group === 'device' && command === 'list') {
      console.log(JSON.stringify(await client.deviceList(), null, 2));
    } else if (group === 'device' && command === 'revoke') {
      const id = positional(rest)[0];
      if (!id || !rest.includes('--confirm')) throw new Error('device revoke <device-id> requires --confirm.');
      console.log(JSON.stringify(await client.revokeDevice(id), null, 2));
    } else if (group === 'device' && command === 'revoke-self') {
      if (!rest.includes('--confirm')) throw new Error('device revoke-self requires --confirm.');
      await client.revokeSelf();
      console.log('This device is revoked and its local identity file is deleted.');
    } else usage();
    return;
  }

  if (group === 'static-bearer') {
    const store = new StaticMcpBearerStore(DATA);
    if (command === 'status') console.log(JSON.stringify(staticBearerStatus(store), null, 2));
    else if (command === 'rotate') {
      console.log(store.rotate());
      console.error('Copy this static bearer now. It is shown once, works only from this computer, and expires after 30 days by default (or the expiry set in Settings).');
    } else if (command === 'revoke') console.log(store.revoke() ? 'Static bearer revoked.' : 'No static bearer was configured.');
    else usage();
    return;
  }

  usage();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
