import { piExecutable, PI_MIN_VERSION, supportedPi } from './pi-cli.mjs';
import { ZCODE_MIN_VERSION, zcodeLaunch, zcodeVersion } from './zcode-cli.mjs';
import { agentPath, findExecutable, killTree, spawnCommand, WINDOWS } from './agent-paths.mjs';
import { codexInstallations } from './codex-lookup.mjs';
import { agyEnvironment, isAgyCatalogTimeout, listAgyModels } from './agy-cli.mjs';
import { agentSdkFolder, managedInstall } from './installation.mjs';
// Deliberately uses only Node built-ins: diagnostics must work before npm setup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// spawnCommand runs .cmd shims through a shell on Windows.
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const help = `Usage: papilot doctor [--repo <folder>] [--json] [--data <folder>] [--port <number>]

  --repo <folder>  Also check a LaTeX Git repository and its root document
  --json           Print one JSON report, suitable for scripts
  --data <folder>  Check this data folder (default: PAPILOT_DATA or ~/.papilot)
  --port <number>  Check this local server port (default: PAPILOT_PORT or 7274)
  --help           Show this help

Checks the current environment and, on macOS/Linux, installed service tool paths.
Does not install software, start Papilot, compile papers or send model prompts.
Exit codes: 0 = no blocking errors (warnings may remain), 1 = blocking errors,
2 = invalid command-line options. Agent configuration is not a live API test.`;

const expand = (value, base = process.cwd()) => {
  if (value.startsWith('~/')) return path.resolve(path.join(os.homedir(), value.slice(2)));
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(base, value);
};
const supportedNode = version => { const [major, minor] = version.split('.').map(Number); return major > 22 || (major === 22 && minor >= 22); };
const parseSemver = value => {
  const match = String(value || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};
const atLeast = (version, minimum) => {
  const a = parseSemver(version), b = parseSemver(minimum);
  if (!a || !b) return false;
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) >= 0;
};
function executable(command, env = process.env) {
  return findExecutable(command, env);
}
const agentExecutable = findExecutable;

function command(file, args, options = {}) {
  const { timeout = 5000, killSignal = 'SIGKILL', ...spawnOptions } = options;
  return new Promise(resolve => {
    // Never return raw stderr: login commands can print credentials or account data.
    const child = spawnCommand(file, args, { cwd: os.homedir(), detached: !WINDOWS, ...spawnOptions });
    let stdout = '', stderr = '', settled = false, timedOut = false;
    const finish = (ok, reason) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ ok, stdout, stderr, reason }); };
    // Own the deadline and termination together. Windows taskkill can report a
    // plain exit code before a second timer has marked the probe as timed out.
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) killTree(child.pid, killSignal); }
      catch { try { child.kill(killSignal); } catch { /* Already stopped. */ } }
      finally { finish(false, 'timed out'); }
    }, timeout);
    child.stdout?.on('data', (data) => { stdout += data; });
    child.stderr?.on('data', (data) => { stderr += data; });
    child.on('error', (error) => finish(false, timedOut ? 'timed out' : error.code || 'unknown error'));
    child.on('close', (code, signal) => finish(!timedOut && !signal && code === 0, timedOut || signal ? 'timed out' : code === 0 ? '' : `failed (${code})`));
    child.stdin?.end();
  });
}
function writableDirectory(target) {
  let existing = target;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  try {
    if (!fs.statSync(existing).isDirectory()) return false;
    fs.accessSync(existing, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch { return false; }
}
function installedModule(name, directory = root) {
  const require = createRequire(path.join(directory, 'package.json'));
  try { return require.resolve(name); } catch {}
  // An import-only package (no "require" export) is installed when its folder is on the lookup path.
  for (const folder of require.resolve.paths(name) || []) if (fs.existsSync(path.join(folder, name, 'package.json'))) return path.join(folder, name);
  return null;
}

export async function doctor(args) {
  if (args.includes('--help') || args.includes('-h')) { console.log(help); return 0; }
  const json = args.includes('--json');
  let data = expand(process.env.PAPILOT_DATA || path.join(os.homedir(), '.papilot'));
  let port = Number(process.env.PAPILOT_PORT || 7274), repo = null;
  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--json') continue;
      if (!['--data', '--port', '--repo'].includes(arg)) throw new Error(`Unknown option: ${arg}`);
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value.`);
      if (arg === '--data') data = expand(value);
      if (arg === '--repo') repo = expand(value);
      if (arg === '--port') port = Number(value);
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port or PAPILOT_PORT must be an integer from 1 to 65535.');
  } catch (error) {
    if (json) console.log(JSON.stringify({ name: 'Papilot', version: pkg.version, ok: false, checks: [], error: error.message }));
    else console.error(`${error.message}\n\n${help}`);
    return 2;
  }
  const checks = [];
  // Redact known secret values even when they appear in a path or configuration error.
  const secrets = Object.entries(process.env).filter(([key, value]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key) && value?.length >= 4).map(([, value]) => value);
  const clean = value => secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), String(value))
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const check = (id, ok, severity, detail, fix = null) => checks.push({ id, ok: Boolean(ok), severity, detail: clean(detail), fix: ok || !fix ? null : clean(fix) });
  const engine = expand(process.env.PAPILOT_REVIEW_ENGINE || path.join(root, 'engine'));
  const sourceCheckout = fs.existsSync(path.join(root, '.git'));
  const repair = sourceCheckout ? 'Run npm ci in the Papilot checkout.' : 'Reinstall Papilot with npm install -g papilot.';
  // Agent SDKs are looked for where Papilot loads them. Managed installations
  // never install Codex or an SDK themselves.
  const method = managedInstall(), sdkFolder = agentSdkFolder(root, data);
  const separateCodex = `Install a supported Codex separately${method === 'nix' ? ' with Nix' : ''} or set PAPILOT_CODEX_BIN to an existing installation.`;
  const agentSdk = name => installedModule(name) || (sdkFolder && installedModule(name, sdkFolder));
  const sdkFix = (name, fix) => method === 'nix' ? 'Reinstall the Papilot Nix package; it includes the agent SDKs.'
    : method ? `Install ${name} into Papilot's node_modules, then restart Papilot.` : fix;

  check('node', supportedNode(process.versions.node), 'error', `Node.js ${process.versions.node} (${process.execPath})`, 'Install Node.js 22.22 or newer, then run papilot doctor again.');
  const missing = Object.keys(pkg.dependencies).filter(name => !installedModule(name));
  check('dependencies', !missing.length, 'error', missing.length ? `Missing packages: ${missing.join(', ')}.` : 'Runtime packages are installed.', repair);
  const frontend = fs.existsSync(path.join(root, 'dist/index.html'));
  check('frontend', frontend, 'error', frontend ? 'Papilot frontend build is present.' : 'Papilot frontend build is missing: dist/index.html.', sourceCheckout ? 'Run npm run build.' : repair);
  const missingEngine = ['src/client.ts', 'src/core/config.ts', 'dist/web/index.html'].filter(file => !fs.existsSync(path.join(engine, file)));
  check('review-engine', !missingEngine.length, 'error', `Review engine: ${engine}${missingEngine.length ? `; missing ${missingEngine.join(', ')}` : ''}`, process.env.PAPILOT_REVIEW_ENGINE ? 'Check PAPILOT_REVIEW_ENGINE and build that review engine.' : sourceCheckout ? 'Run npm run setup:review.' : repair);
  check('data', writableDirectory(data), 'error', `Data folder: ${data}${fs.existsSync(data) ? '' : ' (will be created on startup)'}`, 'Choose a writable directory with --data <folder>.');

  async function tool(name, args, fix, id = name, env = process.env, severity = 'error') {
    const file = executable(name, env);
    if (!file) { check(id, false, severity, `${name} was not found on PATH.`, fix); return null; }
    const result = await command(file, args, { env });
    check(id, result.ok, severity, `${file}${result.ok ? '' : `: ${result.reason}`}`, fix);
    return result.ok ? file : null;
  }
  const antigravity = agyCheck();
  const [git] = await Promise.all([
    tool('git', ['--version'], 'Install Git and open a new terminal.'),
    tool('latexmk', ['-v'], 'Install a full TeX distribution (MacTeX or TeX Live), and add its binaries to PATH.'),
    tool('synctex', ['--version'], 'Install SyncTeX from your TeX distribution and add its binaries to PATH.'),
  ]);
  const texEngines = await Promise.all(['pdflatex', 'xelatex', 'lualatex'].map(async name => {
    const file = executable(name);
    return file && (await command(file, ['--version'])).ok ? name : null;
  }));
  const availableEngines = texEngines.filter(Boolean);
  check('tex-engines', availableEngines.length > 0, 'error', availableEngines.length ? `TeX engines: ${availableEngines.join(', ')}.` : 'No working pdflatex, xelatex or lualatex was found.', 'Install a full TeX distribution and add its binaries to PATH.');

  // HTML reading converter, resolved like the server: PAPILOT_LATEXML_OXIDE,
  // then the Papilot Desktop bundle, then PATH. Optional (PDF reading works
  // without it), so it only ever warns.
  const configuredConverter = process.env.PAPILOT_LATEXML_OXIDE?.trim();
  const bundledConverter = process.env.PAPILOT_BUNDLED_LATEXML_OXIDE_PATH?.trim();
  const converterFix = 'Papilot Desktop bundles latexml-oxide on supported platforms; otherwise install latexml-oxide so latexml_oxide is on PATH, or set PAPILOT_LATEXML_OXIDE to its full path.';
  if (configuredConverter && !executable(configuredConverter)) {
    check('latexml-oxide', false, 'warn', `PAPILOT_LATEXML_OXIDE is set to "${configuredConverter}", which is not an executable file.`,
      'Point PAPILOT_LATEXML_OXIDE at the latexml-oxide binary, or unset it to use the bundled converter or search PATH.');
  } else {
    const fromConfigured = configuredConverter ? executable(configuredConverter) : null;
    const fromBundled = !fromConfigured && bundledConverter ? executable(bundledConverter) : null;
    const fromPath = !fromConfigured && !fromBundled
      ? ['latexml_oxide', 'latexml-oxide', 'latexml_oxide.exe', 'latexml-oxide.exe'].map(name => executable(name)).find(Boolean)
      : null;
    const converter = fromConfigured || fromBundled || fromPath;
    const source = fromConfigured ? 'PAPILOT_LATEXML_OXIDE' : fromBundled ? 'bundled with Papilot Desktop' : 'PATH';
    check('latexml-oxide', Boolean(converter), 'warn',
      converter ? `HTML reading converter: ${converter} (${source}).` : 'HTML reading converter latexml-oxide was not found; HTML reading is unavailable, PDF reading is unaffected.',
      converterFix);
  }

  async function desktopCodexCheck() {
    const configured = process.env.PAPILOT_CODEX_BIN;
    const candidates = [];
    for await (const file of codexInstallations(process.env, data, root)) candidates.push(file);
    const env = { ...process.env, PATH: agentPath(process.env) };
    // Probes and login share a budget within the diagnostics deadline.
    const deadline = Date.now() + 20000;
    const tried = [];
    for (const file of candidates) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      tried.push(file);
      const result = await command(file, ['--version'], { timeout: Math.min(10000, remaining), env });
      if (!result.ok) continue;
      const version = result.stdout.match(/\d+\.\d+\.\d+/)?.[0];
      const login = await command(file, ['login', 'status'], { timeout: Math.max(3000, Math.min(10000, deadline - Date.now())), env });
      const ready = login.ok && /^\s*logged in\b/im.test(login.stdout + '\n' + login.stderr);
      check('agent.codex', ready, 'warn', `${version ? `Codex ${version}` : 'Codex'} (${file}): ${ready ? 'signed in' : login.reason || 'login could not be confirmed'}.`, 'Run codex login, then select Reconnect.');
      return ready;
    }
    const untried = candidates.slice(tried.length);
    const failure = [tried.length ? `Codex could not be run (${tried.join(', ')}).` : '', untried.length ? `Codex candidates not checked in time (${untried.join(', ')}).` : ''].filter(Boolean).join(' ');
    check('agent.codex', false, 'warn', configured ? 'PAPILOT_CODEX_BIN does not point to an executable.' : !candidates.length ? 'Codex is not installed.' : failure,
      method ? separateCodex
        : configured ? 'Correct PAPILOT_CODEX_BIN.'
        : `${candidates.length ? 'Reinstall' : 'Install'} Codex (npm install -g @openai/codex), then select Reconnect.`);
    return false;
  }
  async function codexCheck() {
    if (process.env.PAPILOT_DESKTOP === '1') return desktopCodexCheck();
    // The npm command installs the tested version when the installed one is older.
    const minimum = pkg.devDependencies['@openai/codex']?.match(/\d+\.\d+\.\d+/)?.[0] || '';
    const configured = process.env.PAPILOT_CODEX_BIN;
    const managed = path.join(data, 'agents/node_modules/.bin');
    const candidates = configured ? [configured] : ['codex', path.join(managed, 'codex')];
    const found = [];
    for (const candidate of candidates) {
      const file = agentExecutable(candidate);
      if (!file) continue;
      const result = await command(file, ['--version']);
      const version = result.stdout.match(/\d+\.\d+\.\d+/)?.[0];
      found.push(file);
      if (!result.ok || (minimum && (!version || !atLeast(version, minimum)))) {
        if (!configured) continue;
        check('agent.codex', false, 'warn', `Configured Codex ${result.ok ? 'is older than the supported version or its version is unknown' : result.reason}.`, minimum ? `Set PAPILOT_CODEX_BIN to Codex ${minimum} or newer.` : 'Correct PAPILOT_CODEX_BIN.');
        return false;
      }
      const login = await command(file, ['login', 'status']);
      const ready = login.ok && /^\s*logged in\b/im.test(login.stdout + '\n' + login.stderr);
      check('agent.codex', ready, 'warn', `${version ? `Codex ${version}` : 'Codex'} (${file}): ${ready ? 'signed in' : login.reason || 'login could not be confirmed'}.`, 'Run papilot codex login, then rerun doctor.');
      return ready;
    }
    check('agent.codex', false, 'warn', configured ? 'PAPILOT_CODEX_BIN does not point to an executable.' : !found.length ? 'Codex is not installed.' : `No installed Codex meets version ${minimum}.`,
      method ? separateCodex
        : configured ? 'Correct PAPILOT_CODEX_BIN or unset it to use automatic installation.'
        : 'Run papilot codex login; it installs the supported Codex when needed.');
    return false;
  }
  async function claudeCheck() {
    // With Claude Code installed, Claude runs claude -p on its own login; only the login state is read.
    const cli = agentExecutable(process.env.PAPILOT_CLAUDE_BIN || 'claude');
    if (cli) {
      const result = await command(cli, ['auth', 'status', '--json']);
      let login = null;
      try { login = JSON.parse(result.stdout); } catch { /* Reported below. */ }
      const ready = Boolean(login?.loggedIn);
      check('agent.claude', ready, 'warn', `${cli}: ${ready ? `Claude Code signed in${login.subscriptionType ? ` (${login.subscriptionType} plan)` : ''}; generation was not tested` : login ? 'Claude Code is not signed in' : result.reason || 'login status unavailable'}.`, 'Run claude auth login, then select Reconnect in Papilot. Set PAPILOT_CLAUDE_BIN if needed.');
      return ready;
    }
    const sdk = agentSdk('@anthropic-ai/claude-agent-sdk');
    const configured = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some(key => Boolean(process.env[key]));
    check('agent.claude', Boolean(sdk && configured), configured ? 'warn' : 'info', !configured ? 'Claude Code is not installed and no Claude API key is configured, so Papilot does not offer Claude.' : sdk ? 'Claude SDK installed; API credentials configured (not validated).' : `Claude API credentials configured; the Agent SDK is not installed${method ? '' : ' yet'}.`, !configured ? 'Install Claude Code and sign in with claude auth login to use your Claude plan, or start Papilot with ANTHROPIC_API_KEY or a supported cloud provider configured.' : sdkFix('@anthropic-ai/claude-agent-sdk', 'Start papilot once to install the Claude Agent SDK.'));
    return Boolean(sdk && configured);
  }
  async function agyCheck() {
    const file = agentExecutable(process.env.PAPILOT_AGY_BIN || 'agy');
    if (!file) { check('agent.antigravity', false, 'info', missingAgent('agy', 'PAPILOT_AGY_BIN'), 'Install the standalone Antigravity CLI and sign in on this host. If already installed, correct PAPILOT_AGY_BIN or the server PATH, then restart Papilot.'); return false; }
    const env = agyEnvironment();
    const deadline = performance.now() + 25_000;
    let detail = 'model listing succeeded (no generation tested)';
    let ready = false;
    try {
      await listAgyModels(async args => {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw Object.assign(new Error('timed out'), { timedOut: true });
        const result = await command(file, args, { env, timeout: Math.min(20_000, remaining) });
        const timedOut = result.reason === 'timed out';
        if (!result.ok) throw Object.assign(new Error(result.reason), { stderr: timedOut ? '' : result.stderr, timedOut });
        return result.stdout;
      });
      ready = true;
    } catch (error) {
      detail = isAgyCatalogTimeout(error) ? 'model catalog lookup timed out after retry' : error.message;
    }
    check('agent.antigravity', ready, 'warn', `${file}: ${detail}`, 'Sign in to agy and try agy models. If your region requires a proxy, set PAPILOT_AGY_PROXY.');
    return ready;
  }
  // ACP agents: the CLI must offer its ACP mode. Login is not checked, so no credential is read.
  function missingAgent(command, variable) {
    return process.env[variable] ? `${variable} does not resolve to a runnable executable in Papilot's environment.`
      : `${command} was not found on the PATH or in the standard agent folders available to Papilot. It may be installed for a different user or shell.`;
  }
  async function zcodeCheck() {
    const cli = zcodeLaunch();
    const fix = `Install ZCode CLI ${ZCODE_MIN_VERSION} or newer and run zcode login or configure a provider. Set PAPILOT_ZCODE_BIN if needed.`;
    if (!cli) { check('agent.zcode', false, 'info', missingAgent('zcode', 'PAPILOT_ZCODE_BIN'), fix); return false; }
    const result = await command(cli.command, [...cli.args, 'doctor', '--json'], { env: cli.env });
    const version = result.ok ? zcodeVersion(result.stdout) : null;
    check('agent.zcode', Boolean(version), 'warn', version ? `ZCode CLI ${version} (${cli.file}): login and generation were not tested.` : `${cli.file}: ${result.reason || 'unsupported ZCode CLI version'}.`, fix);
    return Boolean(version);
  }
  async function acpCheck(id, name, bin, help, install, update, supported = /\bACP\b|Agent Client Protocol/i) {
    const file = agentExecutable(process.env[bin.env] || bin.name);
    if (!file) { check(`agent.${id}`, false, 'info', missingAgent(bin.name, bin.env), `${install}. If already installed, correct ${bin.env} or the server PATH, then restart Papilot.`); return false; }
    const result = await command(file, help);
    const ready = result.ok && supported.test(result.stdout + '\n' + result.stderr);
    check(`agent.${id}`, ready, 'warn', `${file}: ${ready ? 'ACP command available; login and generation were not tested' : result.reason || 'ACP command unavailable'}.`, `${update} Set ${bin.env} if needed.`);
    return ready;
  }
  const kimiCheck = () => acpCheck('kimi', 'Kimi CLI', { env: 'PAPILOT_KIMI_BIN', name: 'kimi' }, ['acp', '--help'], 'Install Kimi Code CLI and run kimi login', 'Update Kimi Code CLI and run kimi login.');
  const copilotCheck = () => acpCheck('copilot', 'GitHub Copilot CLI', { env: 'PAPILOT_COPILOT_BIN', name: 'copilot' }, ['--help'], 'Install GitHub Copilot CLI with npm install -g @github/copilot and run copilot login', 'Update GitHub Copilot CLI and run copilot login.');
  const grokCheck = () => acpCheck('grok', 'Grok Build CLI', { env: 'PAPILOT_GROK_BIN', name: 'grok' }, ['--no-auto-update', 'agent', '--no-leader', 'stdio', '--help'], 'Install Grok Build CLI from https://x.ai/cli and run grok login or configure XAI_API_KEY', 'Update Grok Build CLI and run grok login or configure XAI_API_KEY.', /Usage:\s+grok agent stdio\b/i);
  const qwenCheck = () => acpCheck('qwen', 'Qwen Code', { env: 'PAPILOT_QWEN_BIN', name: 'qwen' }, ['--help'], 'Install Qwen Code and sign in by running qwen once', 'Update Qwen Code and sign in by running qwen once.');
  const deepseekCheck = () => acpCheck('deepseek', 'DeepSeek Harness (dsh)', { env: 'PAPILOT_DSH_BIN', name: 'dsh' }, ['acp', '--help'], 'Install DeepSeek Harness with npm install -g @deepseek-ai/dsh and set up a model in dsh', 'Update DeepSeek Harness and set up a model in dsh.');
  const opencodeCheck = () => acpCheck('opencode', 'OpenCode', { env: 'PAPILOT_OPENCODE_BIN', name: 'opencode' }, ['acp', '--help'], 'Install OpenCode and connect a provider with opencode auth login', 'Update OpenCode and connect a provider with opencode auth login.');
  const qoderCheck = () => acpCheck('qoder', 'Qoder CLI', { env: 'PAPILOT_QODER_BIN', name: 'qoder' }, ['--help'], 'Install Qoder CLI and run qoder login', 'Update Qoder CLI and run qoder login.');
  const codebuddyCheck = () => acpCheck('codebuddy', 'CodeBuddy CLI', { env: 'PAPILOT_CODEBUDDY_BIN', name: 'codebuddy' }, ['--help'], 'Install CodeBuddy CLI and sign in by running codebuddy', 'Update CodeBuddy CLI and sign in by running codebuddy.');
  const hermesCheck = () => acpCheck('hermes', 'Hermes Agent', { env: 'PAPILOT_HERMES_BIN', name: 'hermes' }, ['acp', '--help'], 'Install Hermes Agent from https://github.com/NousResearch/hermes-agent and configure its provider with hermes setup', 'Update Hermes Agent and configure its provider with hermes setup.', /usage:\s+hermes\s+acp\b/i);
  const workbuddyCheck = () => {
    if (!process.env.PAPILOT_WORKBUDDY_BIN) {
      check('agent.workbuddy', false, 'info', 'No WorkBuddy ACP launcher is configured.', 'Set PAPILOT_WORKBUDDY_BIN to a WorkBuddy ACP launcher with its own login, then restart Papilot. The desktop application alone is not an ACP launcher.');
      return false;
    }
    return acpCheck('workbuddy', 'WorkBuddy', { env: 'PAPILOT_WORKBUDDY_BIN', name: 'workbuddy' }, ['--help'], 'Configure a WorkBuddy ACP launcher with its own login', 'Check the WorkBuddy ACP launcher and its login.');
  };
  // SDK agents: a key in the environment (or the SDK's own login) selects them; keys are not validated.
  async function cursorCheck() {
    const configured = Boolean(process.env.CURSOR_API_KEY) || fs.existsSync(path.join(os.homedir(), '.cursor/sdk/auth.json'));
    const sdk = agentSdk('@cursor/sdk');
    check('agent.cursor', Boolean(configured && sdk), configured ? 'warn' : 'info', !configured ? 'Neither CURSOR_API_KEY nor a saved Cursor SDK login was found for the user running Papilot.' : sdk ? 'Cursor SDK installed; SDK credentials detected (not validated).' : `Cursor SDK credentials detected; the SDK is ${method ? 'not installed' : 'installed on first use'}.`, !configured ? 'Start Papilot with CURSOR_API_KEY set to a key from the Cursor dashboard, or configure the Cursor SDK login. The Cursor app and CLI login are not used. Restart Papilot after changing its environment.' : sdkFix('@cursor/sdk', 'Start papilot and choose Cursor once to install the SDK.'));
    return configured;
  }
  async function glmCheck() {
    const configured = Boolean(process.env.ZHIPU_API_KEY || process.env.ZAI_API_KEY);
    const sdk = agentSdk('@anthropic-ai/claude-agent-sdk');
    check('agent.glm', Boolean(configured && sdk), configured ? 'warn' : 'info', !configured ? 'ZHIPU_API_KEY or ZAI_API_KEY is not set, so Papilot does not offer GLM.' : sdk ? `GLM key configured for ${process.env.ZHIPU_API_KEY ? 'open.bigmodel.cn' : 'api.z.ai'} (not validated).` : `GLM key configured; the Claude Agent SDK that runs GLM is ${method ? 'not installed' : 'installed on first use'}.`, !configured ? 'Start Papilot with ZHIPU_API_KEY (open.bigmodel.cn) or ZAI_API_KEY (api.z.ai) set to your GLM Coding Plan or API key.' : sdkFix('@anthropic-ai/claude-agent-sdk', 'Start papilot and choose GLM once to install the Claude Agent SDK.'));
    return configured;
  }
  async function piCheck() {
    const file = piExecutable(process.env);
    if (!file) { check('agent.pi', false, 'info', missingAgent('pi', 'PAPILOT_PI_BIN'), 'Install Pi from https://pi.dev and configure a provider in pi. Set PAPILOT_PI_BIN if needed.'); return false; }
    const result = await command(file, ['--version']);
    const ready = result.ok && supportedPi(result.stdout);
    check('agent.pi', ready, 'warn', `${file}: ${ready ? 'Pi CLI available; login and generation were not tested' : result.reason || `Pi ${PI_MIN_VERSION} or newer is required`}.`, 'Update Pi, run pi and use /login or configure a provider, then reconnect.');
    return ready;
  }
  const agents = await Promise.all([piCheck(), codexCheck(), claudeCheck(), cursorCheck(), copilotCheck(), grokCheck(), antigravity, kimiCheck(), glmCheck(), zcodeCheck(), deepseekCheck(), qwenCheck(), opencodeCheck(), qoderCheck(), codebuddyCheck(), hermesCheck(), workbuddyCheck()]);
  check('agents', agents.some(Boolean), 'warn', agents.some(Boolean) ? 'At least one agent passed its configuration check; live editing was not tested.' : 'No agent passed its configuration check. PDF reading can still be used with a working TeX installation.', 'Configure one agent before starting editing tasks.');

  if (repo) {
    if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) check('project', false, 'error', `Paper folder does not exist: ${repo}`, 'Pass the Git repository root with --repo <folder>.');
    else if (git) {
      const top = await command(git, ['-C', repo, 'rev-parse', '--show-toplevel']);
      let atRoot = false;
      try { atRoot = top.ok && fs.realpathSync(top.stdout.trim()) === fs.realpathSync(repo); } catch { /* Missing repository. */ }
      check('project.git', atRoot, 'error', atRoot ? `Git repository: ${repo}` : 'The paper folder is not a Git repository root.', 'Pass the repository root; initialize Git first if the paper is not yet versioned.');
      if (atRoot) {
        const head = await command(git, ['-C', repo, 'rev-parse', '--verify', 'HEAD']);
        check('project.head', head.ok, 'error', head.ok ? 'The repository has an initial commit.' : 'The repository has no initial commit.', 'Create the first Git commit before adding this paper to Papilot.');
        // A filter=lfs rule may live in any folder's .gitattributes, not
        // only the root one, and may cover figures not added yet; rules in
        // .git/info/attributes or a global attributes file leave no file
        // to read, so also ask Git which filter each file gets.
        const listed = await command(git, ['-C', repo, 'ls-files', '-z', '--cached', '--others', '--exclude-standard']);
        const files = listed.ok ? listed.stdout.split('\0').filter(Boolean) : [];
        const attributes = files.filter(file => path.posix.basename(file) === '.gitattributes');
        if (!listed.ok) attributes.push('.gitattributes');
        let usesLfs = attributes.some(file => {
          try {
            return fs.readFileSync(path.join(repo, file), 'utf8').split('\n')
              .some(line => !line.trimStart().startsWith('#') && /(?:^|\s)filter=lfs(?:\s|$)/.test(line));
          } catch { return false; }
        });
        for (let start = 0; !usesLfs && start < files.length; start += 200) {
          const attrs = await command(git, ['-C', repo, 'check-attr', '-z', 'filter', '--', ...files.slice(start, start + 200)]);
          if (!attrs.ok) break;
          const fields = attrs.stdout.split('\0');
          for (let field = 2; field < fields.length; field += 3)
            if (fields[field] === 'lfs') { usesLfs = true; break; }
        }
        if (usesLfs) {
          const lfs = await tool('git-lfs', ['version'], 'Install Git LFS from https://git-lfs.com, run "git lfs install" in the paper folder, then rerun doctor.', 'project.lfs');
          if (lfs) {
            const filter = await command(git, ['-C', repo, 'config', '--get', 'filter.lfs.clean']);
            check('project.lfs-filters', filter.ok, 'error', filter.ok ? 'Git LFS filters are configured for this paper.' : 'This paper stores files with Git LFS, but its filters are not configured.', 'Run "git lfs install" in the paper folder, then rerun doctor.');
          }
        }
        let settings = 'the settings.json in the papilot folder of its Git directory';
        try {
          const { register } = await import('tsx/esm/api');
          const unregister = register();
          let project, config;
          try { config = await import(pathToFileURL(path.join(engine, 'src/core/config.ts')).href); settings = config.settingsFile(repo); project = config.loadProject(repo); }
          finally { unregister(); }
          check('project.main', true, 'error', `${project.main} (${project.engine}); configuration loaded without compiling.`);
          await tool(project.engine, ['--version'], `Install ${project.engine} through your TeX distribution.`, 'project.engine');
          check('project.worktrees', writableDirectory(project.worktrees), 'error', `Task worktrees: ${project.worktrees}`, `Choose a writable worktrees directory outside the repository in ${settings}.`);
        } catch (error) {
          check('project.main', false, 'error', `Could not load the paper configuration: ${error.message}`, `Check ${settings}, its main/source_dir settings, and the review-engine/dependencies checks above.`);
        }
      }
    }
  } else check('project', true, 'info', 'No paper selected. Use --repo <folder> to check its Git history, main document and TeX engine.');

  const origin = process.env.PAPILOT_PUBLIC_ORIGIN || '', owner = process.env.PAPILOT_TAILSCALE_LOGIN || '';
  let remoteValid = !origin && !owner;
  if (origin && owner) {
    try { const url = new URL(origin); remoteValid = ['http:', 'https:'].includes(url.protocol) && url.origin === origin && !url.username && !url.password; } catch { /* Invalid origin. */ }
  }
  check('remote', remoteValid, 'error', origin || owner ? 'Tailscale origin and owner configuration.' : 'Local access only; remote access is optional.', 'Set both PAPILOT_PUBLIC_ORIGIN (scheme and host, optional port, no path) and PAPILOT_TAILSCALE_LOGIN, or unset both for local access.');

  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    const health = await response.json();
    const ok = response.ok && health?.ok === true && health?.name === 'Papilot';
    check('server', ok, 'warn', ok ? `Papilot is responding on port ${port}.` : `Port ${port} is not serving a healthy Papilot instance.`, 'Check the running service or choose another --port.');
  } catch (error) {
    const offline = error.cause?.code === 'ECONNREFUSED';
    check('server', offline, offline ? 'info' : 'warn', offline ? `Papilot is not running on port ${port}; this is fine before startup.` : `Could not verify Papilot on port ${port}.`, 'Check the running service or choose another --port.');
  }

  if (process.platform === 'darwin') {
    const plist = path.join(os.homedir(), 'Library/LaunchAgents/local.papilot.plist');
    if (!fs.existsSync(plist)) check('service', true, 'info', 'macOS background service is not installed (optional).');
    else {
      const result = await command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]);
      try {
        if (!result.ok) throw new Error('Unreadable service configuration.');
        const settings = JSON.parse(result.stdout), env = settings.EnvironmentVariables || {};
        const tools = ['git', 'latexmk', 'synctex', ...availableEngines];
        const missing = tools.filter(name => !executable(name, env));
        const different = tools.filter(name => executable(name, env) !== executable(name));
        const node = settings.ProgramArguments?.[2];
        const validNode = typeof node === 'string' && executable(node, env);
        check('service.tools', !missing.length && !different.length && validNode, 'warn', !validNode ? 'The service Node executable is missing.' : missing.length ? `The saved service PATH is missing: ${missing.join(', ')}.` : different.length ? `Service and terminal resolve different tools: ${different.join(', ')}.` : 'The saved service paths match the terminal tools.', 'Reinstall with papilot service install from the intended environment; use PAPILOT_SERVICE_PATH for your TeX/Python directory.');
        const serviceData = expand(env.PAPILOT_DATA || path.join(settings.WorkingDirectory || root, '.papilot'), settings.WorkingDirectory || root);
        check('service.data', serviceData === data, 'warn', serviceData === data ? 'The service data folder matches this diagnostic target.' : `The service uses a different data folder: ${serviceData}`, 'Run doctor with the service data folder (--data), or reinstall the service with the intended PAPILOT_DATA.');
      } catch { check('service', false, 'warn', 'The installed service configuration could not be read.', 'Run papilot service install to recreate the service configuration.'); }
    }
  } else if (process.platform === 'linux') {
    const xdg = (process.env.XDG_CONFIG_HOME || '').trim();
    const unitFile = path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.config'), 'systemd', 'user', 'papilot.service');
    if (!fs.existsSync(unitFile)) check('service', true, 'info', 'Linux systemd user service is not installed (optional).');
    else {
      try {
        const unitText = fs.readFileSync(unitFile, 'utf8');
        let workingDirectory = '';
        let envFile = '';
        let envFileOptional = false;
        let node = '';
        const unescapeExec = s => s.replace(/%%/g, '%').replace(/\$\$/g, '$');
        for (const rawLine of unitText.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (line.startsWith('WorkingDirectory=')) workingDirectory = line.slice('WorkingDirectory='.length).trim().replace(/%%/g, '%');
          else if (line.startsWith('EnvironmentFile=')) {
            let raw = line.slice('EnvironmentFile='.length).trim();
            if (raw.startsWith('-')) { envFileOptional = true; raw = raw.slice(1); }
            envFile = raw.replace(/%%/g, '%');
          } else if (line.startsWith('ExecStart=')) {
            const cmd = line.slice('ExecStart='.length).trim();
            if (cmd.startsWith('"')) {
              let token = '';
              for (let i = 1; i < cmd.length; i++) {
                if (cmd[i] === '\\' && i + 1 < cmd.length) token += cmd[++i];
                else if (cmd[i] === '"') break;
                else token += cmd[i];
              }
              node = unescapeExec(token);
            } else node = unescapeExec(cmd.split(/\s+/)[0] || '');
          }
        }
        if (envFile && !envFileOptional && !fs.existsSync(envFile)) {
          check('service', false, 'warn', `The systemd service environment file is missing: ${envFile}`, 'Run papilot service install to recreate the service configuration.');
        } else {
          const env = {};
          if (envFile && fs.existsSync(envFile)) {
            for (const rawLine of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
              const line = rawLine.trim();
              if (!line || line.startsWith('#') || line.startsWith(';')) continue;
              const eq = line.indexOf('=');
              if (eq <= 0) continue;
              const key = line.slice(0, eq).trim();
              let value = line.slice(eq + 1).trim();
              if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
              else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) value = value.slice(1, -1);
              env[key] = value;
            }
          }
          const tools = ['git', 'latexmk', 'synctex', ...availableEngines];
          const missing = tools.filter(name => !executable(name, env));
          const different = tools.filter(name => executable(name, env) !== executable(name));
          const validNode = Boolean(node) && executable(node, env);
          check('service.tools', !missing.length && !different.length && validNode, 'warn', !validNode ? 'The service Node executable is missing.' : missing.length ? `The saved service PATH is missing: ${missing.join(', ')}.` : different.length ? `Service and terminal resolve different tools: ${different.join(', ')}.` : 'The saved service paths match the terminal tools.', 'Reinstall with papilot service install from the intended environment; use PAPILOT_SERVICE_PATH for your TeX/Python directory.');
          const serviceData = expand(env.PAPILOT_DATA || path.join(workingDirectory || root, '.papilot'), workingDirectory || root);
          check('service.data', serviceData === data, 'warn', serviceData === data ? 'The service data folder matches this diagnostic target.' : `The service uses a different data folder: ${serviceData}`, 'Run doctor with the service data folder (--data), or reinstall the service with the intended PAPILOT_DATA.');
        }
      } catch { check('service', false, 'warn', 'The installed systemd service configuration could not be read.', 'Run papilot service install to recreate the service configuration.'); }
    }
  }
  // Keep reports stable even though independent probes finish in any order.
  const order = ['node', 'dependencies', 'frontend', 'review-engine', 'data', 'git', 'latexmk', 'synctex', 'tex-engines', 'latexml-oxide', 'agent.pi', 'agent.codex', 'agent.claude', 'agent.cursor', 'agent.copilot', 'agent.grok', 'agent.antigravity', 'agent.kimi', 'agent.glm', 'agent.zcode', 'agent.deepseek', 'agent.qwen', 'agent.opencode', 'agent.qoder', 'agent.codebuddy', 'agent.hermes', 'agent.workbuddy', 'agents', 'project', 'project.git', 'project.head', 'project.main', 'project.engine', 'project.worktrees', 'remote', 'server', 'service', 'service.tools', 'service.data'];
  checks.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const report = { name: 'Papilot', version: pkg.version, ok: !checks.some(item => !item.ok && item.severity === 'error'), checks };
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Papilot ${pkg.version} doctor\n`);
    for (const item of checks) {
      console.log(`${item.ok ? '✓' : item.severity === 'error' ? '✗' : item.severity === 'info' ? '-' : '!'} ${item.id}: ${item.detail}`);
      if (item.fix) console.log(`  Fix: ${item.fix}`);
    }
    const errors = checks.filter(item => !item.ok && item.severity === 'error').length;
    const warnings = checks.filter(item => !item.ok && item.severity === 'warn').length;
    console.log(`\n${errors} blocking error(s), ${warnings} warning(s).${report.ok ? ' Environment checks passed.' : ' Fix blocking errors and run doctor again.'}`);
  }
  return report.ok ? 0 : 1;
}
