// Pure-Node external-agent CLI client. Zero third-party imports so startup stays fast.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  CLI_EXIT,
  CLI_PROTOCOL_VERSION,
  CLI_RPC_PATH,
  candidateDataDirs,
  readCliDescriptor,
  signCliRequest,
  verifyCliResponse,
} from './cli-protocol.mjs';
import {
  CLIENT_COMMANDS,
  CLIENT_NOUNS,
  GROUPED_HELP,
  SKILL_MD,
  commandsForNoun,
  findCommandSpec,
} from './cli-schema.mjs';

const GLOBAL_VALUE_FLAGS = new Set(['--data', '--instance', '--paper', '--doc', '--input']);
const GLOBAL_BOOL_FLAGS = new Set(['--pretty', '--json']);

function camelCase(flagName) {
  return flagName.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

export function suggestCommand(token, candidates) {
  let best = null;
  let bestDist = Infinity;
  for (const item of candidates) {
    const dist = editDistance(token.toLowerCase(), item.toLowerCase());
    if (dist < bestDist && dist <= Math.max(2, Math.floor(item.length / 2))) {
      bestDist = dist;
      best = item;
    }
  }
  return best;
}

function formatJson(obj, pretty) {
  return JSON.stringify(obj, null, pretty ? 2 : 0) + '\n';
}

function emitOk(data, pretty, io) {
  io.stdout(formatJson({ ok: true, data }, pretty));
  return CLI_EXIT.OK;
}

function emitError(error, pretty, io) {
  const exitCode = typeof error.exitCode === 'number' ? error.exitCode : CLI_EXIT.RUNTIME;
  const payload = {
    code: error.code || 'RUNTIME_ERROR',
    message: error.message || 'Command failed.',
    ...(error.hint ? { hint: error.hint } : {}),
    retryable: Boolean(error.retryable),
    ...(error.nextArgs ? { nextArgs: error.nextArgs } : {}),
    ...(error.details ? { details: error.details } : {}),
  };
  io.stdout(formatJson({ ok: false, error: payload }, pretty));
  io.stderr(`papilot: [${payload.code}] ${payload.message}${payload.hint ? ` (${payload.hint})` : ''}\n`);
  return exitCode;
}

function parseInputJson(raw, io) {
  let text;
  if (raw === '-') {
    text = io.readStdin();
  } else if (raw.startsWith('@')) {
    const filePath = raw.slice(1);
    if (!filePath) throw { code: 'INVALID_ARGS', message: '--input @FILE requires a file path.', exitCode: CLI_EXIT.USAGE };
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      throw { code: 'INVALID_ARGS', message: `Could not read input file ${filePath}: ${err instanceof Error ? err.message : String(err)}`, exitCode: CLI_EXIT.USAGE };
    }
  } else {
    text = raw;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw { code: 'INVALID_ARGS', message: '--input must be valid JSON.', exitCode: CLI_EXIT.USAGE };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw { code: 'INVALID_ARGS', message: '--input JSON must be an object.', exitCode: CLI_EXIT.USAGE };
  }
  return parsed;
}

function parseEvidenceEntry(raw) {
  const idx = raw.indexOf(':');
  if (idx <= 0 || idx === raw.length - 1) {
    throw { code: 'INVALID_ARGS', message: `Invalid --evidence "${raw}". Expected start:end line anchors (e.g. p2.l10:p2.l14).`, exitCode: CLI_EXIT.USAGE };
  }
  return { start: raw.slice(0, idx), end: raw.slice(idx + 1) };
}

function renderNounHelp(noun) {
  const cmds = commandsForNoun(noun);
  const lines = [`Usage: papilot ${noun} <command> [options]`, '', 'Commands:'];
  for (const cmd of cmds) {
    const name = cmd.verb ? `${cmd.noun} ${cmd.verb}` : cmd.noun;
    lines.push(`  ${name.padEnd(24)} ${cmd.summary}`);
  }
  lines.push('', `Run \`papilot schema ${noun} [command]\` for exact JSON schemas.`);
  return lines.join('\n') + '\n';
}

function renderCommandHelp(cmd) {
  const pos = (cmd.positional || []).map(p => `<${p}>`).join(' ');
  const name = cmd.verb ? `${cmd.noun} ${cmd.verb}` : cmd.noun;
  const lines = [`Usage: papilot ${name}${pos ? ' ' + pos : ''} [options]`, '', cmd.summary];
  const flagNames = Object.keys(cmd.flags || {});
  if (flagNames.length) {
    lines.push('', 'Options:');
    for (const flag of flagNames) {
      const spec = cmd.flags[flag];
      const label = spec.type === 'boolean' ? `--${flag}` : `--${flag} <${spec.type}>`;
      lines.push(`  ${label.padEnd(28)} ${spec.description}`);
    }
  }
  lines.push('', 'Global options:', '  --data <folder>              Target Papilot data directory', '  --instance <id>              Target running instance ID', '  --paper <id|path>            Target registered paper', '  --doc <relpath>              Target root document', '  --input <-|@file|json>       Pass arguments as JSON', '  --pretty                     Pretty-print JSON output');
  return lines.join('\n') + '\n';
}

/**
 * Sends a single HMAC-authenticated loopback RPC request and verifies the
 * server's HMAC-signed response before returning it.
 */
export function sendSignedRpc(descriptor, payload, timeoutMs = 15_000) {
  const bodyBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const authHeaders = signCliRequest({
    secret: descriptor.secret,
    instanceId: descriptor.instanceId,
    method: 'POST',
    rpcPath: CLI_RPC_PATH,
    bodyBytes,
  });
  const requestNonce = authHeaders['x-papilot-cli-nonce'];

  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: descriptor.port,
      path: CLI_RPC_PATH,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        Host: `127.0.0.1:${descriptor.port}`,
        'Content-Type': 'application/json',
        'Content-Length': String(bodyBytes.length),
        ...authHeaders,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const resBytes = Buffer.concat(chunks);
        const statusCode = res.statusCode || 0;
        const verified = verifyCliResponse({
          secret: descriptor.secret,
          instanceId: descriptor.instanceId,
          statusCode,
          headers: res.headers,
          bodyBytes: resBytes,
          requestNonce,
        });
        if (!verified.ok) {
          reject({ code: 'AUTH_FAILED', message: `Untrusted response from 127.0.0.1:${descriptor.port}: ${verified.error}`, retryable: false, exitCode: CLI_EXIT.UNREACHABLE });
          return;
        }
        try {
          resolve({ statusCode, body: JSON.parse(resBytes.toString('utf8')) });
        } catch {
          reject({ code: 'RUNTIME_ERROR', message: 'Server returned invalid JSON.', retryable: false, exitCode: CLI_EXIT.RUNTIME });
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('CLI RPC request timed out.'));
    });
    req.on('error', err => {
      reject({ code: 'SERVER_NOT_RUNNING', message: err instanceof Error ? err.message : String(err), retryable: false, exitCode: CLI_EXIT.UNREACHABLE });
    });
    req.end(bodyBytes);
  });
}

async function probeDir(dataDir) {
  const read = readCliDescriptor(dataDir);
  if (!read.ok) return { alive: false, dataDir: path.resolve(dataDir), reason: read.reason, error: read.error };
  try {
    const { body } = await sendSignedRpc(read.descriptor, { method: 'ping', params: {}, context: {} }, 2500);
    if (!body?.ok || body?.data?.instanceId !== read.descriptor.instanceId || body?.data?.protocolVersion !== CLI_PROTOCOL_VERSION) {
      return { alive: false, dataDir: read.dataDir, reason: 'auth_mismatch' };
    }
    return { alive: true, dataDir: read.dataDir, descriptor: read.descriptor };
  } catch (err) {
    return { alive: false, dataDir: read.dataDir, reason: 'unreachable', error: err?.message };
  }
}

function startHint(platform = process.platform) {
  if (platform === 'darwin') return 'Start Papilot Desktop (`open -a Papilot`) or run `papilot --headless` / `papilot service install`.';
  if (platform === 'win32') return 'Start the Papilot desktop app or run `papilot --headless`.';
  return 'Start Papilot Desktop or run `papilot --headless` / `papilot service install`.';
}

async function discoverInstances({ dataDir, instanceId, env, platform }) {
  const explicitData = dataDir || env.PAPILOT_DATA || '';
  if (explicitData) {
    const resolved = path.resolve(explicitData);
    const probe = await probeDir(resolved);
    if (!probe.alive) {
      throw {
        code: 'SERVER_NOT_RUNNING',
        message: `No running Papilot server found in ${resolved}.`,
        hint: startHint(platform),
        retryable: false,
        details: { searchedDirs: [resolved], reason: probe.reason },
        exitCode: CLI_EXIT.UNREACHABLE,
      };
    }
    if (instanceId && probe.descriptor.instanceId !== instanceId) {
      throw {
        code: 'SERVER_NOT_RUNNING',
        message: `The Papilot instance in ${resolved} has instanceId "${probe.descriptor.instanceId}", which does not match --instance "${instanceId}".`,
        hint: 'Check running instances with `papilot status --all` or omit --instance.',
        retryable: false,
        details: { searchedDirs: [resolved], actualInstanceId: probe.descriptor.instanceId },
        exitCode: CLI_EXIT.UNREACHABLE,
      };
    }
    return { live: [probe], searchedDirs: [resolved] };
  }

  const dirs = candidateDataDirs(env, platform);
  const probes = await Promise.all(dirs.map(probeDir));
  const live = probes.filter(item => item.alive);

  if (instanceId) {
    const match = live.find(item => item.descriptor.instanceId === instanceId);
    if (!match) {
      throw {
        code: 'SERVER_NOT_RUNNING',
        message: `No live Papilot server found with instanceId "${instanceId}".`,
        hint: 'Run `papilot status --all` to list live instances.',
        retryable: false,
        details: {
          searchedDirs: dirs,
          candidates: live.map(item => ({
            instanceId: item.descriptor.instanceId,
            runtimeKind: item.descriptor.runtimeKind,
            dataDir: item.dataDir,
            pid: item.descriptor.pid,
          })),
        },
        exitCode: CLI_EXIT.UNREACHABLE,
      };
    }
    return { live: [match], searchedDirs: dirs };
  }

  if (!live.length) {
    throw {
      code: 'SERVER_NOT_RUNNING',
      message: 'No running Papilot server was found on this machine.',
      hint: startHint(platform),
      retryable: false,
      details: { searchedDirs: dirs },
      exitCode: CLI_EXIT.UNREACHABLE,
    };
  }
  return { live, searchedDirs: dirs };
}

async function selectInstance(live, { cmd, context }) {
  if (live.length === 1) return live[0];
  const candidates = live.map(item => ({
    instanceId: item.descriptor.instanceId,
    runtimeKind: item.descriptor.runtimeKind,
    dataDir: item.dataDir,
    pid: item.descriptor.pid,
  }));

  // For paper-scoped commands (and single-target status), try to disambiguate
  // strictly when EVERY live instance answered cleanly and exactly ONE owns the paper.
  if (cmd.paperScoped || cmd.method === 'status') {
    const probes = await Promise.all(live.map(async item => {
      try {
        const { body } = await sendSignedRpc(item.descriptor, { method: 'status', params: {}, context }, 3000);
        if (!body?.ok) return { indeterminate: true, matched: false, item };
        return { indeterminate: false, matched: Boolean(body.data?.paper), item };
      } catch {
        return { indeterminate: true, matched: false, item };
      }
    }));
    const indeterminate = probes.some(p => p.indeterminate);
    const matched = probes.filter(p => p.matched).map(p => p.item);
    if (!indeterminate && matched.length === 1) return matched[0];
  }

  throw {
    code: 'AMBIGUOUS_SERVER',
    message: `Multiple Papilot servers are running (${live.length}); refusing to guess which one to use.`,
    hint: 'Pass --instance <id> or --data <folder> (or run `papilot status --all` to inspect instances).',
    retryable: false,
    details: { candidates },
    exitCode: CLI_EXIT.UNREACHABLE,
  };
}

export async function runClient(argv, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const cwd = options.cwd || process.cwd();
  const io = {
    stdout: options.stdout || (text => process.stdout.write(text)),
    stderr: options.stderr || (text => process.stderr.write(text)),
    readStdin: options.readStdin || (() => fs.readFileSync(0, 'utf8')),
  };

  // First pass: extract global flags and locate noun/verb while preserving remaining tokens.
  const globals = { data: null, instance: null, paper: null, doc: null, input: null, pretty: false, json: false };
  const rest = [];
  let helpRequested = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      helpRequested = true;
      continue;
    }
    if (GLOBAL_BOOL_FLAGS.has(token)) {
      if (token === '--pretty') globals.pretty = true;
      if (token === '--json') globals.json = true;
      continue;
    }
    let matchedGlobal = false;
    for (const flag of GLOBAL_VALUE_FLAGS) {
      if (token === flag || token.startsWith(flag + '=')) {
        const value = token === flag ? argv[++i] : token.slice(flag.length + 1);
        if (value === undefined || value === '') {
          return emitError({ code: 'INVALID_ARGS', message: `${flag} requires a value.`, exitCode: CLI_EXIT.USAGE }, globals.pretty, io);
        }
        globals[flag.slice(2)] = value;
        matchedGlobal = true;
        break;
      }
    }
    if (!matchedGlobal) rest.push(token);
  }

  const noun = rest[0];
  if (!noun) {
    io.stdout(GROUPED_HELP + '\n');
    return CLI_EXIT.OK;
  }

  // Offline commands: skill & schema
  if (noun === 'skill') {
    if (helpRequested) {
      io.stdout('Usage: papilot skill [--json] [--pretty]\n\nPrint the external-agent SKILL.md workflow guide (offline).\n');
      return CLI_EXIT.OK;
    }
    if (globals.json || globals.pretty) return emitOk({ markdown: SKILL_MD }, globals.pretty, io);
    io.stdout(SKILL_MD);
    return CLI_EXIT.OK;
  }

  if (noun === 'schema') {
    if (helpRequested) {
      io.stdout('Usage: papilot schema [noun] [verb] [--pretty]\n\nPrint machine-readable JSON schemas for Papilot CLI commands (offline).\n');
      return CLI_EXIT.OK;
    }
    const filterNoun = rest[1];
    const filterVerb = rest[2];
    if (!filterNoun) {
      return emitOk({
        protocolVersion: CLI_PROTOCOL_VERSION,
        commands: CLIENT_COMMANDS.map(({ noun: n, verb: v, method, summary, readOnly, paperScoped, positional, flags, inputSchema }) => ({
          command: v ? `${n} ${v}` : n, method, summary, readOnly, paperScoped, ...(positional ? { positional } : {}), flags, inputSchema,
        })),
      }, globals.pretty, io);
    }
    if (filterVerb) {
      const cmd = findCommandSpec(filterNoun, filterVerb);
      if (!cmd) {
        return emitError({ code: 'UNKNOWN_COMMAND', message: `Unknown command: ${filterNoun} ${filterVerb}.`, hint: 'Run `papilot schema` to list all commands.', exitCode: CLI_EXIT.USAGE }, globals.pretty, io);
      }
      return emitOk({ command: `${cmd.noun} ${cmd.verb}`, ...cmd }, globals.pretty, io);
    }
    const matches = commandsForNoun(filterNoun);
    if (!matches.length) {
      const suggestion = suggestCommand(filterNoun, [...CLIENT_NOUNS]);
      return emitError({
        code: 'UNKNOWN_COMMAND',
        message: `Unknown command group: ${filterNoun}.`,
        hint: suggestion ? `Did you mean "${suggestion}"?` : 'Run `papilot schema` to list all commands.',
        exitCode: CLI_EXIT.USAGE,
      }, globals.pretty, io);
    }
    return emitOk({
      noun: filterNoun,
      commands: matches.map(cmd => ({ command: cmd.verb ? `${cmd.noun} ${cmd.verb}` : cmd.noun, ...cmd })),
    }, globals.pretty, io);
  }

  if (!CLIENT_NOUNS.has(noun)) {
    const suggestion = suggestCommand(noun, [...CLIENT_NOUNS, 'doctor', 'demo', 'connect', 'codex', 'service']);
    return emitError({
      code: 'UNKNOWN_COMMAND',
      message: `Unknown command: ${noun}.`,
      hint: suggestion ? `Did you mean "${suggestion}"? Run \`papilot --help\` to list commands.` : 'Run `papilot --help` to list commands.',
      exitCode: CLI_EXIT.USAGE,
    }, globals.pretty, io);
  }

  // Resolve noun + optional verb
  let cmd = findCommandSpec(noun, null);
  let argStart = 1;
  if (!cmd) {
    const verb = rest[1];
    if (!verb || verb.startsWith('-')) {
      if (helpRequested) {
        io.stdout(renderNounHelp(noun));
        return CLI_EXIT.OK;
      }
      const available = commandsForNoun(noun).map(c => c.verb).join(', ');
      return emitError({
        code: 'INVALID_ARGS',
        message: `Missing subcommand for "${noun}".`,
        hint: `Available subcommands: ${available}. Run \`papilot ${noun} --help\` for details.`,
        exitCode: CLI_EXIT.USAGE,
      }, globals.pretty, io);
    }
    cmd = findCommandSpec(noun, verb);
    if (!cmd) {
      const available = commandsForNoun(noun).map(c => c.verb);
      const suggestion = suggestCommand(verb, available);
      return emitError({
        code: 'UNKNOWN_COMMAND',
        message: `Unknown subcommand: ${noun} ${verb}.`,
        hint: suggestion ? `Did you mean "${noun} ${suggestion}"?` : `Available subcommands: ${available.join(', ')}.`,
        exitCode: CLI_EXIT.USAGE,
      }, globals.pretty, io);
    }
    argStart = 2;
  }

  if (helpRequested) {
    io.stdout(renderCommandHelp(cmd));
    return CLI_EXIT.OK;
  }

  // Parse command-specific flags and positionals
  const flagParams = {};
  const positionals = [];
  const cmdFlags = cmd.flags || {};
  const cmdTokens = rest.slice(argStart);

  try {
    for (let i = 0; i < cmdTokens.length; i++) {
      const token = cmdTokens[i];
      if (token === '--') {
        positionals.push(...cmdTokens.slice(i + 1));
        break;
      }
      if (token.startsWith('--')) {
        const eq = token.indexOf('=');
        const flagName = eq > 0 ? token.slice(2, eq) : token.slice(2);
        const spec = cmdFlags[flagName];
        if (!spec) {
          throw { code: 'INVALID_ARGS', message: `Unknown option: --${flagName}.`, hint: `Run \`papilot schema ${cmd.noun}${cmd.verb ? ' ' + cmd.verb : ''}\` to inspect valid options.`, exitCode: CLI_EXIT.USAGE };
        }
        const key = camelCase(flagName);
        if (spec.type === 'boolean') {
          const val = eq > 0 ? token.slice(eq + 1) : 'true';
          if (val !== 'true' && val !== 'false') {
            throw { code: 'INVALID_ARGS', message: `--${flagName} expects true or false.`, exitCode: CLI_EXIT.USAGE };
          }
          flagParams[key] = val === 'true';
        } else {
          const rawVal = eq > 0 ? token.slice(eq + 1) : cmdTokens[++i];
          if (rawVal === undefined) {
            throw { code: 'INVALID_ARGS', message: `--${flagName} requires a value.`, exitCode: CLI_EXIT.USAGE };
          }
          if (spec.type === 'integer') {
            const num = Number(rawVal);
            if (!Number.isInteger(num)) throw { code: 'INVALID_ARGS', message: `--${flagName} must be an integer.`, exitCode: CLI_EXIT.USAGE };
            flagParams[key] = num;
          } else if (spec.type === 'number') {
            const num = Number(rawVal);
            if (!Number.isFinite(num)) throw { code: 'INVALID_ARGS', message: `--${flagName} must be a number.`, exitCode: CLI_EXIT.USAGE };
            flagParams[key] = num;
          } else if (spec.type === 'string[]') {
            if (!Array.isArray(flagParams[key])) flagParams[key] = [];
            flagParams[key].push(flagName === 'evidence' ? parseEvidenceEntry(rawVal) : rawVal);
          } else {
            flagParams[key] = rawVal;
          }
        }
      } else {
        positionals.push(token);
      }
    }

    const posNames = cmd.positional || [];
    if (positionals.length > posNames.length) {
      throw { code: 'INVALID_ARGS', message: `Unexpected extra argument: ${positionals[posNames.length]}.`, exitCode: CLI_EXIT.USAGE };
    }
    for (let i = 0; i < positionals.length; i++) {
      const key = posNames[i];
      if (key in flagParams) {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" was provided both positionally and as a flag.`, exitCode: CLI_EXIT.USAGE };
      }
      flagParams[key] = positionals[i];
    }

    // Merge --input JSON (conflict if same key supplied via both --input and flags)
    const params = {};
    if (globals.input !== null) {
      const inputObj = parseInputJson(globals.input, io);
      for (const [k, v] of Object.entries(inputObj)) {
        if (k in flagParams) {
          throw { code: 'INVALID_ARGS', message: `Argument "${k}" was specified in both --input and CLI flags.`, exitCode: CLI_EXIT.USAGE };
        }
        params[k] = v;
      }
    }
    Object.assign(params, flagParams);

    // Validate against command inputSchema (unknown keys, types, enums, & required fields) BEFORE server discovery
    const schemaProps = cmd.inputSchema?.properties || {};
    for (const [key, value] of Object.entries(params)) {
      if (!(key in schemaProps)) {
        throw { code: 'INVALID_ARGS', message: `Unknown argument: ${key}.`, hint: `Run \`papilot schema ${cmd.noun}${cmd.verb ? ' ' + cmd.verb : ''}\`.`, exitCode: CLI_EXIT.USAGE };
      }
      const prop = schemaProps[key];
      if (prop.type === 'string' && typeof value !== 'string') {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" must be a string.`, exitCode: CLI_EXIT.USAGE };
      }
      if (prop.type === 'boolean' && typeof value !== 'boolean') {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" must be a boolean.`, exitCode: CLI_EXIT.USAGE };
      }
      if (prop.type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" must be an integer.`, exitCode: CLI_EXIT.USAGE };
      }
      if (prop.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" must be a number.`, exitCode: CLI_EXIT.USAGE };
      }
      if (prop.type === 'array' && !Array.isArray(value)) {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" must be an array.`, exitCode: CLI_EXIT.USAGE };
      }
      if (typeof prop.minimum === 'number' && typeof value === 'number' && value < prop.minimum) {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" must be >= ${prop.minimum}.`, exitCode: CLI_EXIT.USAGE };
      }
      if (typeof prop.maximum === 'number' && typeof value === 'number' && value > prop.maximum) {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" must be <= ${prop.maximum}.`, exitCode: CLI_EXIT.USAGE };
      }
      if (typeof prop.maxLength === 'number' && typeof value === 'string' && value.length > prop.maxLength) {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" exceeds maximum length of ${prop.maxLength}.`, exitCode: CLI_EXIT.USAGE };
      }
      if (Array.isArray(prop.enum) && !prop.enum.includes(value)) {
        throw { code: 'INVALID_ARGS', message: `Argument "${key}" must be one of: ${prop.enum.join(', ')}.`, exitCode: CLI_EXIT.USAGE };
      }
    }
    for (const reqKey of cmd.inputSchema?.required || []) {
      if (params[reqKey] === undefined || params[reqKey] === '') {
        throw { code: 'INVALID_ARGS', message: `Missing required argument: ${reqKey}.`, hint: `Run \`papilot ${cmd.noun}${cmd.verb ? ' ' + cmd.verb : ''} --help\`.`, exitCode: CLI_EXIT.USAGE };
      }
    }

    const context = {
      cwd: path.resolve(cwd),
      ...(globals.paper ? { paper: globals.paper } : {}),
      ...(globals.doc ? { doc: globals.doc } : {}),
    };

    const { live } = await discoverInstances({
      dataDir: globals.data,
      instanceId: globals.instance,
      env,
      platform,
    });

    // `status --all` aggregates every live local instance without ambiguity error.
    if (cmd.method === 'status' && params.all === true) {
      const results = await Promise.all(live.map(async item => {
        try {
          const { body } = await sendSignedRpc(item.descriptor, { method: 'status', params: {}, context }, 5000);
          return body?.ok ? body.data : { instance: { instanceId: item.descriptor.instanceId, runtimeKind: item.descriptor.runtimeKind, dataDir: item.dataDir, pid: item.descriptor.pid }, error: body?.error };
        } catch (err) {
          return { instance: { instanceId: item.descriptor.instanceId, runtimeKind: item.descriptor.runtimeKind, dataDir: item.dataDir, pid: item.descriptor.pid }, error: err };
        }
      }));
      return emitOk({ instances: results }, globals.pretty, io);
    }

    const chosen = await selectInstance(live, { cmd, context });
    const timeoutMs = cmd.method === 'build.run' || cmd.method === 'diff.build' ? 180_000 : 30_000;
    const { body } = await sendSignedRpc(chosen.descriptor, { method: cmd.method, params, context }, timeoutMs);
    if (body?.ok) {
      return emitOk(body.data, globals.pretty, io);
    }
    return emitError(body?.error || { code: 'RUNTIME_ERROR', message: 'Server returned an error.' }, globals.pretty, io);
  } catch (err) {
    return emitError(err && typeof err === 'object' ? err : { code: 'RUNTIME_ERROR', message: String(err) }, globals.pretty, io);
  }
}
