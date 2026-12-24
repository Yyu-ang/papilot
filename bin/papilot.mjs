#!/usr/bin/env node
// Fast-path dispatcher for the `papilot` command.
// Branches external-agent paper commands directly into the pure-Node client BEFORE
// package lookup, Node version probing, findCodex(), tsx registration, or setting
// default PAPILOT_DATA (which would mask Desktop userData discovery).
import { CLIENT_NOUNS, GROUPED_HELP, LAUNCHER_COMMANDS } from './cli-schema.mjs';

const args = process.argv.slice(2);
const CLIENT_LEADING_BOOL_FLAGS = new Set(['--pretty', '--json']);
const LAUNCHER_BOOL_FLAGS = new Set(['--headless']);

function classifyArgs(argv) {
  let sawLauncherOnlyFlag = false;
  let sawClientOnlyFlag = false;
  let sawHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--version' || token === '-v') return { target: 'launcher' };
    if (token === '--help' || token === '-h') {
      sawHelp = true;
      continue;
    }
    if (LAUNCHER_BOOL_FLAGS.has(token)) {
      sawLauncherOnlyFlag = true;
      continue;
    }
    if (CLIENT_LEADING_BOOL_FLAGS.has(token)) {
      sawClientOnlyFlag = true;
      continue;
    }
    const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (flagName === '--port' || flagName === '--label') {
      sawLauncherOnlyFlag = true;
      if (!token.includes('=')) i++;
      continue;
    }
    if (flagName === '--instance' || flagName === '--paper' || flagName === '--doc' || flagName === '--input') {
      sawClientOnlyFlag = true;
      if (!token.includes('=')) i++;
      continue;
    }
    if (flagName === '--data') {
      if (!token.includes('=')) {
        const next = argv[i + 1];
        if (!next || next.startsWith('-')) return { target: 'launcher' };
        i++;
      }
      continue;
    }
    if (token.startsWith('-')) {
      return { target: sawLauncherOnlyFlag ? 'launcher' : 'client' };
    }
    if (token === 'help') return { target: 'help' };
    // First positional token decides launcher vs client vs unknown command.
    if (LAUNCHER_COMMANDS.has(token)) return { target: 'launcher' };
    if (CLIENT_NOUNS.has(token)) return { target: 'client' };
    // Unknown command: NEVER fall through to server startup or findCodex().
    return { target: 'client' };
  }

  if (sawHelp && !sawClientOnlyFlag && !sawLauncherOnlyFlag) return { target: 'help' };
  if (sawClientOnlyFlag && !sawLauncherOnlyFlag) return { target: 'client' };
  return { target: 'launcher' };
}

const route = classifyArgs(args);
if (route.target === 'help') {
  process.stdout.write(GROUPED_HELP + '\n');
} else if (route.target === 'client') {
  const { runClient } = await import('./papilot-client.mjs');
  const code = await runClient(args);
  if (typeof code === 'number') process.exitCode = code;
} else {
  const { runLauncher } = await import('./papilot-launcher.mjs');
  const code = await runLauncher(args);
  if (typeof code === 'number') process.exitCode = code;
}
