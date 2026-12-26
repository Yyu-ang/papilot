// Privacy helpers for scripts/check-e2e-tracing.mjs.
//
// The tracer writes a public baseline JSON. Child-process arguments and error
// messages can carry bearer tokens, passwords, private URLs, UNC paths and
// absolute developer paths, so only an explicit allow-list of non-sensitive
// flag names and redacted text are allowed into a span.

// Flag names that are safe to keep as categorical metadata. Values are never
// recorded: "-outdir=C:\Users\alice\build" becomes "-outdir".
export const SAFE_SPAWN_FLAG_NAMES = Object.freeze(new Set([
  // Node / runtime
  "--import", "--version", "--help", "-v", "-h", "-e",
  // latexmk and TeX engines
  "-outdir", "-jobname", "-synctex", "-interaction", "-halt-on-error",
  "-file-line-error", "-pdf", "-pdfdvi", "-pdfps", "-xelatex", "-lualatex",
  "-pdflatex", "-latex", "-bibtex", "-bibtex-cond", "-quiet", "-silent",
  "-norc", "-g", "-f", "-r", "-shell-escape", "-no-shell-escape",
  // git and small helper processes
  "-C", "--no-pager", "--batch", "--stdin", "-z", "--git-dir", "--work-tree",
  "--porcelain", "--no-optional-locks", "-c",
]));

const MAX_FLAGS = 8;

/** Executable basename only; never a directory or a full command line. */
export function safeExecutableName(command) {
  const raw = command == null ? "" : String(command).trim();
  const base = raw.split(/[\\/]/).filter(Boolean).pop() ?? "";
  const cleaned = safeText(base).replace(/[^A-Za-z0-9._+-]/g, "_").slice(0, 64);
  return cleaned || "<command>";
}

/** Record only allow-listed flag names (never values) for spawn spans. */
export function safeSpawnFlags(commandArgs) {
  if (!Array.isArray(commandArgs)) return [];
  const flags = [];
  for (const raw of commandArgs) {
    if (typeof raw !== "string" || !raw.startsWith("-")) continue;
    const name = raw.split(/[=\s]/, 1)[0];
    if (!SAFE_SPAWN_FLAG_NAMES.has(name) || flags.includes(name)) continue;
    flags.push(name);
    if (flags.length >= MAX_FLAGS) break;
  }
  return flags;
}

/** Categorical metadata for a child-process span. */
export function spawnSpanMetadata(command, commandArgs) {
  return {
    name: `spawn:${safeExecutableName(command)}`,
    attrs: { flags: safeSpawnFlags(commandArgs) },
  };
}

const SENSITIVE_VALUE = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;]+`;
const CLI_SECRET_FLAG = new RegExp(
  String.raw`(--?(?:token|access-token|refresh-token|auth-token|password|passwd|pwd|secret|api-key|apikey|key|authorization|bearer|client-secret))(?:\s+|=)(?:${SENSITIVE_VALUE})`,
  "gi",
);
const KEY_VALUE_SECRET = new RegExp(
  String.raw`\b(token|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|apikey|authorization|credential|credentials|private[_-]?key|session[_-]?id|cookie|set-cookie)\b(\s*[:=]\s*)(?:${SENSITIVE_VALUE})`,
  "gi",
);

/**
 * Remove secrets, private URLs and filesystem paths from any text that may be
 * written to the baseline. Redaction is intentionally lossy: privacy wins over
 * preserving error detail.
 */
export function safeText(value, maxLength = 240) {
  let text = value == null ? "" : String(value);

  // Authorization headers and common token formats.
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>");
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic <redacted>");
  text = text.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g, "<redacted>");
  text = text.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "<redacted>");
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "<redacted>");
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, "<redacted>");

  // Secret flag values and key=value assignments.
  text = text.replace(CLI_SECRET_FLAG, "$1=<redacted>");
  text = text.replace(KEY_VALUE_SECRET, "$1$2<redacted>");

  // URLs (including credentials, query strings and private hosts).
  text = text.replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>]+/g, "<url>");

  // UNC paths, including Windows extended paths, and protocol-relative paths.
  text = text.replace(/(?:\\\\|\/\/)[^\r\n'"]*/g, "<path>");

  // Windows drive paths (with either slash direction and optional spaces).
  text = text.replace(/[A-Za-z]:[\\/][^\r\n'"]*/g, "<path>");

  // Unix home and system paths, plus "~/" paths.
  text = text.replace(
    /(^|[\s'"(=,:;])(?:~\/|\/(?:Users|home|root|tmp|var|private|etc|opt|mnt|srv|usr|Volumes|proc|dev|run)\/)[^\s'"]*/g,
    "$1<path>",
  );

  return text.slice(0, maxLength);
}

const TRACE_REASONS = new Set([
  "round-unchanged", "build-cache", "result-cache", "build-miss", "build-miss (with seed/base)",
  "web-build-missing", "pdf-assets-missing", "remote-mcp-unavailable",
]);

/** Defense-in-depth: sanitize every string before serializing the trace. */
export function sanitizeTraceForOutput(value, key = "") {
  if (typeof value === "string") {
    if (key === "error") return value === "tool-error" ? value : "operation-failed";
    if (key === "reason") return TRACE_REASONS.has(value) ? value : "operation-failed";
    return safeText(value, 2000);
  }
  if (Array.isArray(value)) return value.map(item => sanitizeTraceForOutput(item, key));
  if (value && typeof value === "object") {
    const out = {};
    for (const [name, item] of Object.entries(value)) {
      out[name] = sanitizeTraceForOutput(item, name);
    }
    return out;
  }
  return value;
}

const SENSITIVE_PATTERNS = [
  { label: "cookie", pattern: /\b(?:set-)?cookie\s*[:=]/i },
  { label: "private-ip", pattern: /\b(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b/ },
  { label: "windows-path", pattern: /[A-Za-z]:[\\/]/ },
  { label: "unc-path", pattern: /\\\\[^\\\s]/ },
  { label: "unix-home-path", pattern: /(?:^|[\s'"(=,:;])(?:~\/|\/(?:data|Users|home|root|tmp|var|private|etc|opt|mnt|srv|usr|Volumes)\/)/ },
  { label: "url", pattern: /[A-Za-z][A-Za-z0-9+.-]*:\/\// },
  { label: "bearer-token", pattern: /\bBearer\s+(?!<redacted>)/i },
  { label: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/ },
  { label: "openai-key", pattern: /\bsk-[A-Za-z0-9_-]{12,}\b/ },
  { label: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { label: "aws-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "secret-assignment", pattern: /\b(?:token|password|passwd|secret|api[_-]?key|authorization)\b\s*[:=]\s*(?!<redacted>)\S/i },
  { label: "secret-flag", pattern: /--?(?:token|password|passwd|secret|api-key|authorization)(?:=|\s+)(?!<redacted>)\S/i },
];

/** Recursively scan a trace object/JSON string for likely private data. */
export function findSensitiveTraceData(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const findings = [];
  for (const { label, pattern } of SENSITIVE_PATTERNS) {
    if (pattern.test(text)) findings.push(label);
  }
  return findings;
}
