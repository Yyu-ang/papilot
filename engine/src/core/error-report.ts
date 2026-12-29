// Plain-language error reports for the workspace and the review viewer.
// This module is deliberately dependency-free so both the server and the
// browser bundle can use it.

export type ErrorKind =
  | "missing_file"
  | "untracked_source"
  | "compile_failed"
  | "converter_failed"
  | "permission_denied"
  | "network"
  | "timeout"
  | "unknown";

export interface ErrorReport {
  kind: ErrorKind;
  /** The operation that failed, as a short English phrase. */
  operation: string;
  /** The cause in plain language. `{file}` is filled in by the UI. */
  message: string;
  /** A sanitized path relative to the project, when one file is responsible. */
  file?: string;
  /** The stage or step that failed, e.g. "Compile" or "HTML conversion". */
  step?: string;
  /** One concrete next action the author can take. */
  next: string;
  /** Sanitized technical detail for the expandable section. */
  details?: string;
}

export interface ErrorReportInput {
  operation: string;
  error?: unknown;
  message?: string;
  details?: string[] | string;
  next?: string;
  logExcerpt?: string;
  root?: string;
  file?: string;
  step?: string;
}

const MAX_DETAILS = 6000;
const MAX_DETAIL_LINE = 500;
const SOURCE_LINE =
  /^\s*\\(?:documentclass|usepackage|RequirePackage|begin|end|section|subsection|subsubsection|chapter|paragraph|subparagraph|title|author|date|maketitle|label|ref|eqref|pageref|cite|citep|citet|bibliography|bibliographystyle|input|include|includegraphics|item|caption|centering|textbf|textit|emph|texttt|footnote|url|href|newcommand|renewcommand|def|let|if|fi|else|document)\b/;

const FILE_EXT =
  "(?:tex|bib|sty|cls|bst|aux|bbl|typ|md|markdown|pdf|png|jpe?g|svg|eps|epsf|ps|csv|dat|txt)";

function cleanText(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    : "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizedRoot(root?: string): string {
  return root ? cleanText(root).replace(/\\/g, "/").replace(/\/+$/, "") : "";
}

/** Makes a path safe to show: project-relative when possible, never absolute
 *  or a cache path. */
export function sanitizeRelativePath(value: unknown, root?: string): string | undefined {
  let raw = cleanText(value).trim().replace(/^["'`(\[]+|["'`)\]]+$/g, "");
  if (!raw || raw === "<path>") return undefined;
  raw = raw.replace(/^\\\\\?\\/, "").replace(/\\/g, "/");
  if (/^file:\/\//i.test(raw)) {
    try {
      raw = decodeURIComponent(new URL(raw).pathname);
    } catch {
      /* keep the raw value for the fallbacks below */
    }
  }
  const base = normalizedRoot(root);
  const comparable = (text: string) => text.toLowerCase();
  if (base) {
    const rootSlash = base.endsWith("/") ? base : `${base}/`;
    if (comparable(raw) === comparable(base)) return undefined;
    if (comparable(raw).startsWith(comparable(rootSlash))) raw = raw.slice(rootSlash.length);
  }
  // Paths inside Papilot's cache name an internal copy, not the author's file.
  if (/\.git\/papilot\//i.test(raw)) {
    const src = raw.match(/(?:^|\/)src\/(.+)$/i);
    if (src) raw = src[1];
    else {
      const parts = raw.split("/").filter(Boolean);
      raw = parts[parts.length - 1] || "";
    }
  } else if (/\/cache\/builds\/[^/]+\//i.test(raw)) {
    const src = raw.match(/\/cache\/builds\/[^/]+\/(?:.*?\/)?src\/(.+)$/i);
    raw = src ? src[1] : raw.split("/").filter(Boolean).pop() || "";
  }
  // Any remaining absolute path is reduced to its file name; raw local paths
  // must never be used as the primary explanation.
  if (/^[A-Za-z]:\//.test(raw) || raw.startsWith("//") || raw.startsWith("/")) {
    raw = raw.replace(/^\/+/, "").split("/").filter(Boolean).pop() || "";
  }
  raw = raw.replace(/^(?:\.\.?\/)+/, "").replace(/^\/+/, "");
  const parts = raw.split("/").filter((part) => part && part !== "." && part !== "..");
  if (!parts.length) return undefined;
  const result = parts.slice(-6).join("/");
  return result.length > 240 ? result.slice(-240) : result;
}

/** Removes local absolute paths, cache paths, credentials and document body
 *  lines from technical detail. Project-relative paths are preserved. */
export function sanitizeTechnicalDetail(text: string, root?: string): string {
  if (!text) return "";
  let value = cleanText(text).replace(/^\\\\\?\\/gm, "");
  const base = normalizedRoot(root);
  if (base) {
    // Replace the root with a relative base, matching either slash style.
    const basePattern = escapeRegExp(base).replace(/\//g, "[\\\\/]");
    value = value.replace(new RegExp(basePattern + String.raw`[\\/]`, "gi"), "");
    value = value.replace(new RegExp(basePattern + String.raw`(?=$|[\s"'\x60),?\]])`, "gi"), ".");
  }
  // Cache/build paths are internal; keep only a short placeholder.
  value = value.replace(/(?:[A-Za-z]:)?[^\s"'`()<>|,;]*?\.git[\\/]papilot[\\/][^\s"'`()<>|,;]*/gi, "<cache path>");
  value = value.replace(/(?:[A-Za-z]:)?[^\s"'`()<>|]*[\\/]cache[\\/]builds[\\/][^\s"'`()<>|,;]*/gi, "<cache path>");
  value = value.replace(
    /(["'`])([^"'`\n]*?(?:[A-Za-z]:[\\/]|\\\\)[^"'`\n]*?)\1/g,
    "$1<path>$1",
  );
  value = value.replace(/(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?:[^\\/\n"'<>|?*:;,)\]}]+[\\/])*[^\\/\n"'<>|?*:;,\]}\s]+/g, "<path>");
  value = value.replace(/\\\\[^\s"'<>|?*;,)\]}]+/g, "<path>");
  value = value.replace(/(?<!:)\/\/[A-Za-z0-9._-]+\/[^\s"'<>|?*;,)\]}]*/g, "<path>");
  value = value.replace(/(?<![\w:.])\/(?:Users|home|root|tmp|var|private|mnt|Volumes|opt|etc|usr|workspace)\/[^\s"'<>|?*;,)\]}]*/g, "<path>");
  value = value.replace(/(?<![\w])~[\\/][^\s"'<>|?*;,)\]}]*/g, "<path>");
  value = value.replace(/%[A-Za-z_][A-Za-z0-9_]*%[\\/][^\s"'<>|?*;,)\]}]*/g, "<path>");
  // Credentials and tokens.
  value = value.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 <redacted>");
  value = value.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, "<redacted>");
  value = value.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g, "<redacted>");
  value = value.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "<redacted>");
  value = value.replace(/\bxox[abprs]-[A-Za-z0-9-]{8,}\b/gi, "<redacted>");
  value = value.replace(/\bAKIA[0-9A-Z]{16}\b/g, "<redacted>");
  value = value.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "<redacted>");
  value = value.replace(
    /\b(token|api[_-]?key|secret|password|passwd|authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|credentials?)\b(\s*[:=]\s*)(["']?)[^\s"',;]{3,}\3/gi,
    "$1$2$3<redacted>$3",
  );
  // TeX prints the offending source line after l.<line>; keep the line number,
  // not the document text.
  const lines = value.split("\n");
  const out: string[] = [];
  let skipTexContext = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      skipTexContext = false;
      out.push("");
      continue;
    }
    if (/^l\.\d+/.test(trimmed)) {
      out.push(trimmed.replace(/^l\.(\d+).*$/, "l.$1 <source omitted>"));
      skipTexContext = true;
      continue;
    }
    if (skipTexContext && /^\s+\S/.test(rawLine) && !/^\s*(?:!|error|warning|Fatal|Emergency|Run number|Output written|\[)/i.test(rawLine)) {
      skipTexContext = false;
      continue;
    }
    skipTexContext = false;
    if (SOURCE_LINE.test(rawLine)) {
      out.push("<document content omitted>");
      continue;
    }
    out.push(rawLine.length > MAX_DETAIL_LINE ? `${rawLine.slice(0, MAX_DETAIL_LINE)}…` : rawLine);
  }
  return out.join("\n").trim();
}

function extractRawFile(text: string): string | undefined {
  if (!text) return undefined;
  const patterns: RegExp[] = [
    new RegExp(
      String.raw`(?:open|stat|lstat|access|scandir|readdir|rename|unlink|copyfile|readFile|writeFile)\s+['"\`]([^'"\`\n]+)['"\`]`,
      "i",
    ),
    new RegExp(
      String.raw`ENOENT[^'"\`\n]*?['"\`]([^'"\`\n]+)['"\`]`,
      "i",
    ),
    new RegExp(String.raw`\bFile\s+[\x60'"]([^\x60'"]+)[\x60'"][^{\n]{0,40}?(?:not found|missing)`, "i"),
    new RegExp(String.raw`(?:^|[\\/])\.git[\\/]papilot[\\/][^\s'"\`<>|]+?\.` + FILE_EXT, "i"),
    new RegExp(String.raw`(?:^|[\s(])((?:\.{0,2}[\\/])?[^\s:()'"\`<>|]+\.` + FILE_EXT + String.raw`)(?=:\d+|:\s|\)|\s|$|['"\`])`, "im"),
    new RegExp(String.raw`((?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?[^\s'"\`<>|]+?\.` + FILE_EXT + String.raw`)`, "im"),
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function isCacheSourcePath(rawPath: string): boolean {
  return /\.git[\\/]papilot[\\/]/i.test(rawPath) || /[\\/]cache[\\/](?:builds|tasks|rounds)[\\/]/i.test(rawPath);
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.trim() ? code.trim() : undefined;
}

function errorStatus(error: unknown): string | undefined {
  const status = (error as { status?: unknown; statusCode?: unknown } | null)?.status ?? (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && Number.isFinite(status) ? String(status) : undefined;
}

function firstDiagnostic(text: string): string | undefined {
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let match = line.match(/^!\s*(.+)$/);
    if (match) return match[1].replace(/\s*\.$/, "").trim();
    match = line.match(/^(?:Fatal error|Error):\s*(.+)$/i);
    if (match) return match[1].replace(/\s*\.$/, "").trim();
    match = line.match(/^error(?:\[[^\]]+\])?:\s*(.+)$/i);
    if (match) return match[1].replace(/\s*\.$/, "").trim();
    match = line.match(/^(.+?:\d+(?::\d+)?:)\s*(?:error:\s*)?(.+)$/i);
    if (match && /error/i.test(line)) return match[2].replace(/\s*\.$/, "").trim();
    match = line.match(/^(.+?\.(?:tex|typ|md)):(\d+):\s*(.+)$/i);
    if (match) return match[3].replace(/\s*\.$/, "").trim();
  }
  return undefined;
}

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find(Boolean) || "";
}

function shorten(text: string, max = 180): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1).trim()}…` : single;
}

function classify(input: ErrorReportInput, text: string, rawFile: string | undefined, rawMessage: string): ErrorKind {
  const code = errorCode(input.error)?.toUpperCase() || "";
  const lower = text.toLowerCase();
  const operation = input.operation.toLowerCase();
  const converterContext = /convert|html|latexml|pandoc|make4ht|tex4ht|converter/i.test(`${operation}\n${text}`);
  const comparison = /comparison|compare|changes/i.test(operation);

  if (/untracked|not tracked|not (?:yet )?(?:added|committed) to git|not in git|not included in the (?:comparison )?(?:build|snapshot)|outside (?:the )?(?:git|tracked)|ignored by git/i.test(text))
    return "untracked_source";
  if (rawFile && isCacheSourcePath(rawFile) && (comparison || /comparison|build snapshot/i.test(text)))
    return "untracked_source";
  if (converterContext && /converter|latexml|make4ht|tex4ht|pandoc|PAPILOT_LATEXML_OXIDE/i.test(text) && /not found|not installed|not executable|was not found|unavailable|needs the .*converter/i.test(text))
    return "converter_failed";
  if (
    code === "ETIMEDOUT" ||
    code === "ESOCKETTIMEDOUT" ||
    code === "ABORT_ERR" ||
    /timed out|\btimeout\b|deadline exceeded|took too long|(?:status|HTTP)\s*408\b|504\b/i.test(text)
  )
    return "timeout";
  if (
    ["EACCES", "EPERM", "EBUSY", "EROFS"].includes(code) ||
    /EACCES|EPERM|EBUSY|EROFS|permission denied|access(?: is)? denied|operation not permitted|being used by another process|locked by another|file is locked|cannot be opened because it is locked|read-only file system|unauthorized|forbidden|(?:status|HTTP)\s*(?:401|403)\b/i.test(text)
  )
    return "permission_denied";
  if (
    ["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "ECONNABORTED", "ENETUNREACH", "EHOSTUNREACH", "EPIPE"].includes(code) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|EPIPE|socket hang up|fetch failed|failed to fetch|network error|networkerror|connection (?:refused|reset|closed|lost)|could not be reached|cannot reach|unable to reach|unreachable|service unavailable|server restarted|offline|(?:status|HTTP)\s*5\d\d\b|request failed|service failed/i.test(text) ||
    (/remote|mcp|lan|connect|upload|export|network/i.test(operation) && /failed|refused|unreachable|unavailable|restarted|disconnected/i.test(lower))
  )
    return "network";
  if (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    /ENOENT|no such file|does not exist|not found|cannot find|missing file|could not be found|unable to find|was not found/i.test(text)
  )
    return "missing_file";
  if (
    converterContext &&
    /converting to html|html conversion|converter (?:finished|exited|failed|reported)|reported latex errors|ltx_error|incomplete|produced no visible content/i.test(text)
  )
    return "converter_failed";
  if (
    /latex failed to compile|typst failed to compile|could not be compiled|compile failed|compilation failed|failed to compile|undefined control sequence|emergency stop|fatal error|latexmk|pdflatex|xelatex|lualatex|phitex|bibtex|biber|\.tex:\d+|\.typ:\d+/i.test(text) ||
    /^!\s*\S/m.test(text) ||
    /compile|compilation|preview|manuscript/i.test(operation)
  )
    return "compile_failed";
  if (converterContext && /converter|conversion|html/i.test(text)) return "converter_failed";
  return "unknown";
}

function buildDetails(input: ErrorReportInput, rawMessage: string, root?: string): string | undefined {
  const sections: string[] = [];
  const code = errorCode(input.error);
  const status = errorStatus(input.error);
  if (code) sections.push(`Code: ${code}`);
  if (status) sections.push(`Status: ${status}`);
  if (rawMessage) sections.push(`Message:\n${sanitizeTechnicalDetail(rawMessage, root)}`);
  const provided = Array.isArray(input.details) ? input.details.join("\n") : input.details || "";
  if (provided.trim()) sections.push(`Details:\n${sanitizeTechnicalDetail(provided, root)}`);
  const stack = (input.error as { stack?: unknown } | null)?.stack;
  if (typeof stack === "string" && stack.trim()) sections.push(`Stack:\n${sanitizeTechnicalDetail(stack, root)}`);
  if (input.logExcerpt?.trim()) sections.push(`Log excerpt:\n${sanitizeTechnicalDetail(input.logExcerpt, root)}`);
  const combined = sections.filter(Boolean).join("\n\n").trim();
  if (!combined) return undefined;
  if (combined.length <= MAX_DETAILS) return combined;
  // Logs and compiler output put the important lines at the end.
  return `…\n${combined.slice(combined.length - MAX_DETAILS + 2)}`;
}

/** Turns a raw failure into a specific, plain-language report with a next
 *  action and sanitized technical detail. */
export function buildErrorReport(input: ErrorReportInput): ErrorReport {
  const operation = cleanText(input.operation).trim() || "Operation failed";
  const error = input.error;
  const rawMessage = cleanText(
    input.message ?? (error instanceof Error ? error.message : error === undefined || error === null ? "" : String(error)),
  ).trim();
  const detailsText = Array.isArray(input.details) ? input.details.join("\n") : input.details || "";
  const log = cleanText(input.logExcerpt || "").trim();
  const text = [operation, rawMessage, detailsText, log, errorCode(error) || "", errorStatus(error) || ""].filter(Boolean).join("\n");
  const rawFile = extractRawFile(rawMessage) || extractRawFile(detailsText) || extractRawFile(log) || input.file;
  const file = sanitizeRelativePath(rawFile, input.root) || sanitizeRelativePath(input.file, input.root);
  const kind = classify(input, text, rawFile, rawMessage);
  const filter = file?.toLowerCase() || "";
  const comparison = /comparison|compare|changes/i.test(operation);
  const rawFirst = firstLine(rawMessage);
  const genericRaw = /^(?:please )?try again\.?$|^(?:the )?(?:request|operation|task) failed\.?$|^publish again\.?$/i;
  const cause = firstDiagnostic(`${detailsText}\n${rawMessage}\n${log}`);
  const lower = text.toLowerCase();

  let message = "";
  let next = "";
  switch (kind) {
    case "untracked_source":
      message = file
        ? "{file} is not tracked by Git, so the comparison could not include it."
        : "A source file is not tracked by Git, so the comparison could not include it.";
      next = comparison
        ? "Stage and commit the source file, then retry the comparison."
        : "Add the source file to Git (stage and commit it), then try again.";
      break;
    case "missing_file":
      if (/^(?:latexmk|pdflatex|xelatex|lualatex|typst|phitex|bibtex|biber)\b[^\n]*\bnot found\b/i.test(rawMessage.trim())) {
        message = rawFirst;
        next = "Install the missing TeX or compiler tools, then compile again.";
        break;
      }
      message = file ? "The required file {file} could not be found." : "A required file could not be found.";
      if (/\.(?:sty|cls|bst)$/i.test(filter)) next = "Install the missing LaTeX package or add the file to the project, then try again.";
      else if (/\.bib$/i.test(filter)) next = "Add the missing bibliography file to the project, then try again.";
      else if (/html|convert/i.test(operation)) next = "Add the missing file to the project, then convert again.";
      else if (comparison) next = "Add the missing file to the project or commit it, then retry the comparison.";
      else next = "Add the missing file to the project, then try again.";
      break;
    case "compile_failed": {
      const causeText = cause || (!/could not be compiled|failed to compile|latex failed|typst failed/i.test(rawFirst) ? rawFirst : "");
      message = causeText
        ? `The document could not be compiled: ${shorten(causeText)}.`
        : "The document could not be compiled because of an error in the source.";
      next = input.next?.trim() || (file
        ? "Fix the error in {file}, then compile again."
        : "Fix the error shown in the details, then compile again.");
      break;
    }
    case "converter_failed":
      if (/PAPILOT_LATEXML_OXIDE is set|configured .*converter|not an executable/i.test(text)) {
        message = "The configured HTML converter path is not an executable file.";
        next = "Check the HTML converter path in Settings, or unset it to use the bundled converter.";
      } else if (/not found|not installed|was not found|needs the .*converter/i.test(text)) {
        message = "The HTML converter (latexml-oxide) is not installed or could not be found.";
        next = "Install latexml-oxide or set its path in Settings, then try again.";
      } else if (/reported LaTeX errors|LaTeX Error|ltx_ERROR/i.test(text)) {
        message = "The HTML converter could not convert this document because of LaTeX errors.";
        next = "Fix the LaTeX errors shown in the details, then convert again.";
      } else if (/incomplete|missing:|produced no visible content|nothing to read/i.test(text)) {
        const firstSentence = rawMessage.split(/(?<=\.)\s/)[0] || rawMessage;
        message = shorten(firstSentence, 260) || "The HTML conversion did not produce the whole document.";
        next = "Try converting again; if the page is still incomplete, check the details and open the PDF instead.";
      } else if (/without producing HTML/i.test(text)) {
        message = "The HTML converter finished without producing a page.";
        next = "Check the converter log in the details, fix the document or converter setup, then convert again.";
      } else {
        const detail = cause || (!/^converting to html failed\.?$/i.test(rawFirst) ? rawFirst : "");
        message = detail ? `The HTML converter failed: ${shorten(detail)}.` : "The HTML converter exited with an error.";
        next = "Check the converter log in the details, fix the document or converter setup, then convert again.";
      }
      break;
    case "permission_denied":
      if (/unauthorized|forbidden|(?:status|HTTP)\s*(?:401|403)\b/i.test(text)) {
        message = "The service refused the request because access was denied.";
        next = "Check the access token or permissions, then try again.";
      } else {
        message = file
          ? "{file} is locked or Papilot does not have permission to read or write it."
          : "A file is locked or Papilot does not have permission to read or write it.";
        next = "Close the program using the file or fix its permissions, then try again.";
      }
      break;
    case "network": {
      const http = text.match(/\b(?:HTTP|status)\s*([45]\d\d)\b/i)?.[1];
      if (http) {
        message = `The remote service returned an error (HTTP ${http}).`;
        next = "Check the service address and status, then try again.";
      } else {
        message = /upload|export/i.test(operation) ? "The network request failed." : "The remote service could not be reached.";
        next = "Check your network connection and the service address, then try again.";
      }
      break;
    }
    case "timeout": {
      const seconds = rawMessage.match(/(?:after|in)\s+(\d+)\s*(?:s|sec|seconds)\b/i)?.[1];
      message = seconds ? `The operation timed out after ${seconds} seconds.` : "The operation timed out before it finished.";
      next = "Try again. If it keeps timing out, reduce the document size or check the program's time limit.";
      break;
    }
    case "unknown":
    default: {
      const specific = rawFirst && !genericRaw.test(rawFirst) ? shorten(sanitizeTechnicalDetail(rawFirst, input.root), 240) : "";
      message = specific || "The operation failed unexpectedly.";
      next = input.next?.trim() || "Open the technical details below, fix the cause, then try again.";
      break;
    }
  }
  if (kind !== "unknown" && /remote service|could not be reached|HTTP \d\d\d/i.test(message) && input.next?.trim() && kind === "network") {
    // Keep the classification's own actionable next step; server hints are
    // often specific to one surface and are preserved for unknown failures.
  }
  const details = buildDetails(input, rawMessage, input.root);
  const step = cleanText(input.step || "").trim() || undefined;
  return {
    kind,
    operation,
    message,
    ...(file ? { file } : {}),
    ...(step ? { step } : {}),
    next,
    ...(details ? { details } : {}),
  };
}

/** The text copied from the expandable details button. */
export function formatErrorReport(report: ErrorReport): string {
  const file = report.file || "the source file";
  const message = report.message.replace(/\{file\}/g, file);
  const next = report.next.replace(/\{file\}/g, file);
  const lines = [report.operation, message];
  if (report.file) lines.push(`File: ${report.file}`);
  if (report.step) lines.push(`Step: ${report.step}`);
  lines.push(`Next: ${next}`);
  if (report.details) lines.push("", report.details);
  return lines.join("\n");
}
