import { DATA } from '../src/server/paths.ts';
import { RemoteSessionStore } from '../src/server/remote-session-store.ts';

// Manages the bearer tokens a cloud MCP client uses against Papilot's /mcp.
//   papilot mcp create --project <id> [--label "ChatGPT"] [--days 90]
//   papilot mcp list [--project <id>]
//   papilot mcp revoke <sessionId>
const usage = () => {
  console.error('Usage: papilot mcp create --project <projectId> [--label text] [--days 90] | list [--project <projectId>] | revoke <sessionId>');
  process.exit(2);
};

const args = process.argv.slice(2);
const command = args[0];
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : '';
};
if (!command || command === '--help' || command === '-h') usage();

const store = new RemoteSessionStore(DATA);
if (command === 'create') {
  const projectId = flag('--project');
  if (!projectId) usage();
  const days = Number(flag('--days') || '90');
  if (!Number.isFinite(days) || days <= 0) usage();
  const { session, token } = store.create({ projectId, label: flag('--label'), ttlMs: Math.round(days * 24 * 60 * 60 * 1000) });
  console.log(JSON.stringify({ ...session, token }, null, 2));
  console.error('Copy this token into your MCP client. It is shown once and stored only as a digest.');
} else if (command === 'list') {
  const project = flag('--project');
  console.log(JSON.stringify(store.list(project || undefined), null, 2));
} else if (command === 'revoke') {
  const id = args[1];
  if (!id || !store.revoke(id)) usage();
  console.log(`Revoked ${id}.`);
} else {
  usage();
}
