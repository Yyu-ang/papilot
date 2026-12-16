export const LOG_WRAP = 79;
const utf8Length = (lead: number) => lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
function concat(parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });

export interface LogLineMatch {
  matched: number;
  unresolved: number;
}

export interface UnwrapLogOptions {
  encoding?: () => string;
  /** Evaluates how well a decoded line's file references match existing files,
   *  used to disambiguate Windows ANSI bytes that are also valid UTF-8. */
  match?: (line: string) => boolean | LogLineMatch;
}

function utf8CharLen(buf: Uint8Array, at: number) {
  const b0 = buf[at];
  if (b0 < 0x80) return 1;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    if (at + 1 < buf.length && (buf[at + 1] & 0xc0) === 0x80) return 2;
    return 0;
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if (at + 2 >= buf.length || (buf[at + 1] & 0xc0) !== 0x80 || (buf[at + 2] & 0xc0) !== 0x80) return 0;
    if (b0 === 0xe0 && buf[at + 1] < 0xa0) return 0;
    if (b0 === 0xed && buf[at + 1] >= 0xa0) return 0;
    return 3;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (at + 3 >= buf.length || (buf[at + 1] & 0xc0) !== 0x80 || (buf[at + 2] & 0xc0) !== 0x80 || (buf[at + 3] & 0xc0) !== 0x80) return 0;
    if (b0 === 0xf0 && buf[at + 1] < 0x90) return 0;
    if (b0 === 0xf4 && buf[at + 1] >= 0x90) return 0;
    return 4;
  }
  return 0;
}

// TeX breaks every log line at 79 columns, even inside file names. pdfTeX
// counts bytes and may cut a character in two, LuaTeX breaks early rather than
// cut one, and XeTeX counts characters. Rejoin the pieces on the raw bytes,
// before decoding splits a character for good.
export function unwrapLog(input: string | Uint8Array, options?: (() => string) | UnwrapLogOptions) {
  const encoding = typeof options === 'function' ? options : options?.encoding;
  const match = typeof options === 'function' ? undefined : options?.match;
  const fromString = typeof input === 'string';
  const bytes = fromString ? new TextEncoder().encode(input) : input, raw: Uint8Array[] = [];
  for (let start = 0, i = 0; i <= bytes.length; i++) {
    if (i < bytes.length && bytes[i] !== 0x0a) continue;
    raw.push(bytes.subarray(start, i > start && bytes[i - 1] === 0x0d ? i - 1 : i)); start = i + 1;
  }
  let legacyDecoders: { loose: TextDecoder; fatal: TextDecoder } | null | undefined;
  const getLegacy = () => {
    if (legacyDecoders !== undefined) return legacyDecoders;
    if (!encoding) return (legacyDecoders = null);
    try {
      const codec = encoding();
      if (/^utf-?8$/i.test(codec)) return (legacyDecoders = null);
      return (legacyDecoders = {
        loose: new TextDecoder(codec, { fatal: false }),
        fatal: new TextDecoder(codec, { fatal: true }),
      });
    } catch { return (legacyDecoders = null); }
  };
  const evaluateMatch = (line: string): LogLineMatch => {
    const result = match!(line);
    return typeof result === 'boolean' ? { matched: result ? 1 : 0, unresolved: result ? 0 : 1 } : result;
  };
  // Tokenize a raw line into ASCII, valid UTF-8, and legacy ANSI segments so a
  // Windows ANSI file path (including DBCS trail bytes < 0x80 such as GBK 81 40
  // or Shift-JIS 83 5C) and UTF-8 text on the same line each decode cleanly.
  const decode = (buf: Uint8Array, checkMatch: boolean) => {
    if (fromString) return utf8.decode(buf);
    let hasNonAscii = false;
    for (let i = 0; i < buf.length; i++) if (buf[i] >= 0x80) { hasNonAscii = true; break; }
    if (!hasNonAscii) return utf8.decode(buf);
    const runs: { kind: 'ascii' | 'utf8' | 'legacy'; bytes: Uint8Array }[] = [];
    for (let i = 0; i < buf.length;) {
      if (buf[i] < 0x80) {
        let end = i + 1;
        while (end < buf.length && buf[end] < 0x80) end++;
        runs.push({ kind: 'ascii', bytes: buf.subarray(i, end) });
        i = end;
        continue;
      }
      // Scan contiguous non-ASCII bytes: if every byte forms valid UTF-8 up to
      // the next ASCII byte, keep as a UTF-8 candidate; otherwise consume as a
      // legacy ANSI run (including DBCS 2-byte pairs with trail bytes < 0x80).
      let j = i, validUtf8 = true, hasWideUtf8 = false;
      while (j < buf.length && buf[j] >= 0x80) {
        const len = utf8CharLen(buf, j);
        if (!len) { validUtf8 = false; break; }
        if (len >= 3) hasWideUtf8 = true;
        j += len;
      }
      if (validUtf8 || (j > i && hasWideUtf8)) {
        runs.push({ kind: 'utf8', bytes: buf.subarray(i, j) });
        i = j;
        continue;
      }
      const legacy = getLegacy();
      let end = i;
      while (end < buf.length && buf[end] >= 0x80) {
        if (end > i && utf8CharLen(buf, end) >= 3) break;
        if (legacy && end + 2 <= buf.length) {
          try {
            if (legacy.fatal.decode(buf.subarray(end, end + 2)).length === 1) {
              end += 2;
              continue;
            }
          } catch { /* Single-byte legacy character or trailing byte. */ }
        }
        end++;
      }
      runs.push({ kind: 'legacy', bytes: buf.subarray(i, end) });
      i = end;
    }
    const decoded: string[] = [];
    const ambiguous: number[] = [];
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i];
      if (run.kind === 'ascii') decoded.push(utf8.decode(run.bytes));
      else if (run.kind === 'utf8') {
        decoded.push(utf8Fatal.decode(run.bytes));
        ambiguous.push(i);
      } else {
        const legacy = getLegacy();
        decoded.push(legacy ? legacy.loose.decode(run.bytes) : utf8.decode(run.bytes));
      }
    }
    let best = decoded.join('');
    if (!checkMatch || !match || !ambiguous.length) return best;
    let bestScore = evaluateMatch(best);
    if (bestScore.unresolved === 0) return best;
    const legacy = getLegacy();
    if (!legacy) return best;
    // Greedily decode each ambiguous run as Windows ANSI when it resolves more
    // files on the line, keeping UTF-8 filenames and text on the same line intact.
    const current = decoded.slice();
    const consider = (candidate: string, commit?: () => void) => {
      if (candidate === best) return false;
      const score = evaluateMatch(candidate);
      if (score.matched > bestScore.matched || (score.matched === bestScore.matched && score.unresolved < bestScore.unresolved)) {
        best = candidate;
        bestScore = score;
        commit?.();
        return true;
      }
      return false;
    };
    for (const idx of ambiguous) {
      const legacyRun = legacy.loose.decode(runs[idx].bytes);
      const alt = current.slice();
      alt[idx] = legacyRun;
      if (consider(alt.join(''), () => { current[idx] = legacyRun; }) && bestScore.unresolved === 0) return best;
      // A DBCS character such as GBK E4 B8 AD 40 (涓瑻) can look like 3-byte
      // UTF-8 followed by an ASCII trail byte (0x40..0x7E); try merging the
      // ambiguous run with its immediately following ASCII run.
      const next = runs[idx + 1];
      if (next && next.kind === 'ascii' && next.bytes[0] >= 0x40 && next.bytes[0] <= 0x7e) {
        const merged = legacy.loose.decode(concat([runs[idx].bytes, next.bytes]));
        const altMerged = current.slice();
        altMerged[idx] = merged;
        altMerged[idx + 1] = '';
        if (consider(altMerged.join(''), () => { current[idx] = merged; current[idx + 1] = ''; }) && bestScore.unresolved === 0) return best;
      }
    }
    if (ambiguous.length > 1) {
      const alt = decoded.slice();
      for (const idx of ambiguous) alt[idx] = legacy.loose.decode(runs[idx].bytes);
      consider(alt.join(''));
    }
    if (bestScore.unresolved > 0) consider(legacy.loose.decode(buf));
    return best;
  };
  const out: string[] = [];
  let parts: Uint8Array[] = [];
  for (let k = 0; k < raw.length; k++) {
    const line = raw[k], next = raw[k + 1], text = decode(line, false);
    parts.push(line);
    const wrapped = next !== undefined && (line.length === LOG_WRAP || [...text].length === LOG_WRAP
      || (line.length < LOG_WRAP && next.length > 0 && next[0] >= 0xc0 && line.length + utf8Length(next[0]) > LOG_WRAP)
      // Text decoded earlier keeps each half of a cut character as U+FFFD.
      || (text.endsWith('\uFFFD') && utf8.decode(next).startsWith('\uFFFD')));
    if (!wrapped) { out.push(parts.length === 1 ? decode(line, true) : decode(concat(parts), true)); parts = []; }
  }
  if (parts.length) out.push(decode(concat(parts), true));
  return out;
}
