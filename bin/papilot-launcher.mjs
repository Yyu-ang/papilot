// Launcher entrypoint for starting the Papilot server, doctor, demo, connect, codex, and service.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentPath, findExecutable, spawnSyncCommand, WINDOWS } from './agent-paths.mjs';
import { npmCli } from './npm-cli.mjs';
import { activeInstallation, managedInstall } from './installation.mjs';
import { GROUPED_HELP } from './cli-schema.mjs';

export async function runLauncher(args = process.argv.slice(2)) {
  let pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const packageRoot = fileURLToPath(new URL('..', import.meta.url));
  const installedPackage = () => JSON.parse(readFileSync(path.join(activeInstallation(packageRoot, process.env.PAPILOT_DATA || path.join(os.homedir(), '.papilot')), 'package.json'), 'utf8'));
  const doctor = args[0] === 'doctor';
  // Doctor parses its own options and must never reach the installation/startup path.
  if (doctor && (args.includes('--help') || args.includes('-h'))) return (await import('./doctor.mjs')).doctor(args.slice(1));
  let demo = false, service = '', codexArgs = null, connectArgs = null;
  const serviceActions = ['install', 'stop', 'restart', 'status', 'logs'];
  const readOption = (index, flag) => {
    const raw = args[index];
    if (raw === flag) {
      const next = args[index + 1];
      if (!next || next.startsWith('--') || next === '-h' || next === '-v') return { value: null, nextIndex: index };
      return { value: next, nextIndex: index + 1 };
    }
    return { value: raw.slice(flag.length + 1), nextIndex: index };
  };
  for (let i = 0; !doctor && i < args.length; i++) {
    const arg = args[i];
    if (arg === 'demo') demo = true;
    else if (arg === 'codex') { codexArgs = args.slice(i + 1); break; }
    else if (arg === 'connect') { connectArgs = args.slice(i + 1); break; }
    else if (arg === 'service') {
      const sub = args[++i];
      if (!sub || sub === '--help' || sub === '-h') {
        console.log('Usage: papilot service <install | stop | restart | status | logs> [--port <number>] [--data <folder>]');
        process.exit(0);
      }
      if (!serviceActions.includes(sub)) {
        console.error(`Unknown service command: ${sub}\nUse install, stop, restart, status, or logs.`);
        process.exit(1);
      }
      service = sub;
    }
    else if (arg === '--headless') process.env.PAPILOT_HEADLESS = '1';
    else if (arg === '--label' || arg.startsWith('--label=')) {
      const opt = readOption(i, '--label');
      i = opt.nextIndex;
      const trimmed = (opt.value || '').trim().slice(0, 64);
      if (!trimmed) { console.error('--label needs a non-empty computer name.'); process.exit(1); }
      process.env.PAPILOT_CONNECT_LABEL = trimmed;
    }
    else if (arg === '--port' || arg.startsWith('--port=')) {
      const opt = readOption(i, '--port');
      i = opt.nextIndex;
      const port = Number(opt.value);
      if (!opt.value || !Number.isInteger(port) || port < 1 || port > 65535) { console.error('--port needs a number from 1 to 65535.'); process.exit(1); }
      process.env.PAPILOT_PORT = String(port);
    }
    else if (arg === '--data' || arg.startsWith('--data=')) {
      const opt = readOption(i, '--data');
      i = opt.nextIndex;
      if (!opt.value || !opt.value.trim()) { console.error('--data needs a folder path.'); process.exit(1); }
      process.env.PAPILOT_DATA = path.resolve(opt.value);
    }
    else if (arg === '--version' || arg === '-v') {
      console.log(installedPackage().version);
      process.exit(0);
    } else {
      if (arg !== '--help' && arg !== '-h') console.error(`Unknown argument: ${arg}\n`);
      console.log(GROUPED_HELP);
      process.exit(arg === '--help' || arg === '-h' ? 0 : 1);
    }
  }

  // Papilot needs Node 22.22+. When an older Node runs this command, use a newer
  // one from nvm or PATH, preferring LTS releases, without changing the default.
  const parse = version => {
    const match = String(version || '').match(/(\d+)\.(\d+)\.(\d+)/);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [NaN, NaN, NaN];
  };
  const supported = version => { const [major, minor] = parse(version); return major > 22 || (major === 22 && minor >= 22); };
  if (!supported(process.versions.node)) {
    const versions = path.join(process.env.NVM_DIR || path.join(os.homedir(), '.nvm'), 'versions/node');
    const nodeFiles = dir => WINDOWS ? [path.join(dir, 'node.exe'), path.join(dir, 'node')] : [path.join(dir, 'node')];
    const nvm = existsSync(versions) ? readdirSync(versions).flatMap(v => nodeFiles(path.join(versions, v, 'bin')).map(file => ({ file, version: v }))) : [];
    const others = [...new Set([...(process.env.PATH || '').split(path.delimiter).flatMap(nodeFiles), '/opt/homebrew/bin/node', '/usr/local/bin/node'])]
      .filter(file => existsSync(file)).map(file => ({ file, version: (spawnSync(file, ['--version'], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' }).stdout || '0').trim() }));
    const rank = ({ version }) => { const [major, minor, patch] = parse(version); return (major % 2 === 0 ? 1e9 : 0) + major * 1e6 + minor * 1e3 + patch; };
    const best = list => list.filter(c => existsSync(c.file) && supported(c.version)).sort((a, b) => rank(b) - rank(a))[0];
    const node = best(nvm) || best(others);
    if (!node) {
      if (doctor) return (await import('./doctor.mjs')).doctor(args.slice(1));
      console.error(`Papilot needs Node.js 22.22 or newer; this is ${process.versions.node}. Install it with \`nvm install 22\` or from https://nodejs.org, then run papilot again.`);
      process.exit(1);
    }
    console.error(`Papilot needs Node.js 22.22+; using ${node.version.replace(/^v/, '')} from ${path.dirname(node.file)}.`);
    const child = spawn(node.file, [fileURLToPath(new URL('./papilot.mjs', import.meta.url)), ...args], { stdio: 'inherit', env: { ...process.env, PATH: path.dirname(node.file) + path.delimiter + process.env.PATH } });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
    await new Promise(() => child.on('exit', code => process.exit(code ?? 1)));
  }
  if (doctor) return (await import('./doctor.mjs')).doctor(args.slice(1));

  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...rest) => String(warning).includes('SQLite') ? undefined : emitWarning.call(process, warning, ...rest);
  process.env.PAPILOT_DATA ||= path.join(os.homedir(), '.papilot');
  process.env.PATH = agentPath();
  pkg = installedPackage();

  function findCodex() {
    if (process.env.PAPILOT_CODEX_BIN) return process.env.PAPILOT_CODEX_BIN;
    const tested = pkg.devDependencies['@openai/codex'];
    const minimum = parse(tested);
    const version = file => (spawnSyncCommand(file, ['--version'], { encoding: 'utf8' }).stdout || '').match(/\d+\.\d+\.\d+/)?.[0] || '0.0.0';
    const recent = file => {
      const a = parse(version(file));
      if (a.some(Number.isNaN) || minimum.some(Number.isNaN)) return false;
      return (a[0] - minimum[0] || a[1] - minimum[1] || a[2] - minimum[2]) >= 0;
    };
    const onPath = findExecutable('codex');
    if (onPath && recent(onPath)) return onPath;
    const prefix = path.join(process.env.PAPILOT_DATA, 'agents');
    const localCodex = path.join(prefix, 'node_modules', '.bin', 'codex');
    const installed = findExecutable(localCodex);
    if (installed && recent(installed)) return installed;
    const method = managedInstall();
    if (method) {
      console.warn(`Install a supported Codex separately${method === 'nix' ? ' with Nix' : ''}, or set PAPILOT_CODEX_BIN to an existing installation.`);
      return '';
    }
    console.log(`Installing Codex ${tested} for Papilot (first run only)...`);
    const result = spawnSync(process.execPath, [npmCli(), 'install', '--prefix', prefix, `@openai/codex@${tested}`, '--no-audit', '--no-fund', '--loglevel=error'], { stdio: 'inherit' });
    const downloaded = result.status === 0 && findExecutable(localCodex);
    if (downloaded && recent(downloaded)) return downloaded;
    console.warn('Codex could not be installed, so Codex tasks are unavailable. Install it with npm install -g @openai/codex and run papilot again.');
    return '';
  }
  if (codexArgs) {
    const codex = findCodex();
    process.exit(codex ? spawnSyncCommand(codex, codexArgs, { stdio: 'inherit' }).status ?? 1 : 1);
  }
  const needsCodex = !connectArgs && (!service || service === 'install');
  if (needsCodex) {
    const onPath = process.env.PAPILOT_CODEX_BIN ? null : findExecutable('codex');
    const codex = findCodex();
    if (!process.env.PAPILOT_CODEX_BIN && codex && onPath && codex !== onPath) {
      process.env.PAPILOT_CODEX_BIN = codex;
    }
  }
  const { register } = await import('tsx/esm/api');
  register();
  if (connectArgs) {
    const { runConnectCli } = await import('../src/server/connect/cli.ts');
    return await runConnectCli(connectArgs);
  } else if (service) {
    process.argv.splice(2, Infinity, service);
    await import('../scripts/service.ts');
  } else {
    const tex = !spawnSyncCommand('latexmk', ['-v'], { stdio: 'ignore' }).error;
    if (demo) await import('../scripts/demo.ts');
    try {
      await import('../src/server/main.ts');
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error;
      console.error(`Port ${process.env.PAPILOT_PORT || 7274} is already in use. Is Papilot already running? Start another copy with --port <number>.`);
      process.exit(1);
    }
    if (!tex) console.warn('\nlatexmk was not found, so PDFs cannot be built yet. Install MacTeX or TeX Live (the full distribution), open a new terminal and run papilot again.');
  }
}
