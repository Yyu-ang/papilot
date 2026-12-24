import type { Span } from "../types.ts";

// BibTeX entries as they are written, so that a review can show a .bib
// change entry by entry and check it. The reader follows BibTeX: text
// outside entries and @comment are ignored, @string macros resolve, and a
// value is {braced}, "quoted", a number or a macro name, joined with #.

export interface BibSource {
  file: string;
  lines: Span;
}
export type Macros = Map<string, { resolved: string; dependencies: BibSource[] }>;
export interface BibField {
  name: string;
  /** The value as written, without its outer braces or quotes. */
  value: string;
  /** The value with macros expanded and parts joined. */
  resolved: string;
  /** Source lines of @string definitions used here, including nested macros. */
  dependencies?: BibSource[];
}
export interface BibEntry {
  key: string;
  type: string;
  fields: BibField[];
  /** First and last line of the entry, counted from 1. */
  lines: Span;
  /** Why the entry could not be read to its end. */
  error?: string;
}

const MONTHS: Record<string, string> = {
  jan: "January",
  feb: "February",
  mar: "March",
  apr: "April",
  may: "May",
  jun: "June",
  jul: "July",
  aug: "August",
  sep: "September",
  oct: "October",
  nov: "November",
  dec: "December",
};
// Line breaks and indentation inside a value are one space when typeset.
export const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

class Unreadable extends Error {}

export const defaultMacros = (): Macros => new Map(Object.entries(MONTHS).map(([name, resolved]) =>
  [name, { resolved, dependencies: [] }],
));

export function parseBib(text: string, file = "", macros = defaultMacros()): BibEntry[] {
  const lineAt = lines(text),
    entries: BibEntry[] = [];
  let at = 0;
  const space = () => {
    while (at < text.length && /\s/.test(text[at])) at++;
  };
  // From an opening brace to just after its matching close.
  const braced = () => {
    const start = at;
    let depth = 0;
    // BibTeX counts every brace, \{ included.
    for (; at < text.length; at++) {
      if (text[at] === "{") depth++;
      else if (text[at] === "}" && --depth === 0) {
        at++;
        return text.slice(start + 1, at - 1);
      }
    }
    throw new Unreadable("A brace is not closed.");
  };
  const quoted = () => {
    const start = ++at;
    let depth = 0;
    for (; at < text.length; at++) {
      if (text[at] === "{") depth++;
      else if (text[at] === "}") depth--;
      else if (text[at] === '"' && depth === 0) {
        at++;
        return text.slice(start, at - 1);
      }
    }
    throw new Unreadable("A quotation mark is not closed.");
  };
  const name = () => {
    const match = /^[^\s=,{}()"#%]+/.exec(text.slice(at, at + 200));
    if (!match) return "";
    at += match[0].length;
    return match[0];
  };
  const value = (): Omit<BibField, "name"> => {
    const start = at,
      parts: { text: string; resolved: string }[] = [],
      dependencies: BibSource[] = [];
    for (;;) {
      space();
      const c = text[at];
      if (c === "{") {
        const inner = braced();
        parts.push({ text: inner, resolved: inner });
      } else if (c === '"') {
        const inner = quoted();
        parts.push({ text: inner, resolved: inner });
      } else {
        const word = name();
        if (!word) throw new Unreadable("A field has no value.");
        const macro = /^\d+$/.test(word) ? undefined : macros.get(word.toLowerCase());
        if (macro) dependencies.push(...macro.dependencies);
        parts.push({
          text: word,
          resolved: macro?.resolved ?? word,
        });
      }
      space();
      if (text[at] !== "#") break;
      at++;
    }
    return {
      value: collapse(parts.length === 1 ? parts[0].text : text.slice(start, at)),
      resolved: collapse(parts.map((p) => p.resolved).join("")),
      ...(dependencies.length ? { dependencies: uniqueSources(dependencies) } : {}),
    };
  };
  // `name = value` pairs up to the closing delimiter.
  const fields = (close: string) => {
    const result: BibField[] = [];
    for (;;) {
      space();
      if (text[at] === close) {
        at++;
        return result;
      }
      if (text[at] === ",") {
        at++;
        continue;
      }
      const field = name().toLowerCase();
      if (!field) {
        if (at >= text.length) throw new Unreadable("The entry is not closed.");
        throw new Unreadable(`Unexpected “${text[at]}” in the entry.`);
      }
      space();
      if (text[at] !== "=")
        throw new Unreadable(`The field “${field}” has no “=”.`);
      at++;
      result.push({ name: field, ...value() });
      space();
      if (text[at] !== "," && text[at] !== close)
        throw new Unreadable(`A comma is missing after the field “${field}”.`);
    }
  };
  for (;;) {
    const sign = text.indexOf("@", at);
    if (sign < 0) break;
    at = sign + 1;
    space();
    const type = /^[A-Za-z]+/.exec(text.slice(at, at + 40))?.[0].toLowerCase();
    if (!type) continue;
    at += type.length;
    space();
    const open = text[at];
    if (open !== "{" && open !== "(") continue;
    const close = open === "{" ? "}" : ")";
    if (type === "comment" || type === "preamble") {
      try {
        if (open === "{") braced();
        else at = Math.max(text.indexOf(")", at), at) + 1;
      } catch {
        at = text.length;
      }
      continue;
    }
    at++;
    if (type === "string") {
      try {
        for (const field of fields(close)) macros.set(field.name, {
          resolved: field.resolved,
          dependencies: uniqueSources([{ file, lines: [lineAt(sign), lineAt(at - 1)] }, ...(field.dependencies ?? [])]),
        });
      } catch {
        /* A broken macro leaves its uses unresolved. */
      }
      continue;
    }
    space();
    const keyStart = at;
    while (at < text.length && !/[,\s]/.test(text[at]) && text[at] !== close) at++;
    const entry: BibEntry = {
      key: text.slice(keyStart, at),
      type,
      fields: [],
      lines: [lineAt(sign), lineAt(sign)],
    };
    try {
      entry.fields = fields(close);
      entry.lines[1] = lineAt(at - 1);
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      entry.error = error.message;
      // Read on from the next line that starts an entry.
      const next = /\n[ \t]*@/g;
      next.lastIndex = sign + 1;
      const found = next.exec(text);
      at = found ? found.index + 1 : text.length;
      entry.lines[1] = lineAt(Math.max(at - 1, sign));
    }
    entries.push(entry);
  }
  return entries;
}

const unquoteYaml = (raw: string) => {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    let out = "";
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
        out += trimmed[++i];
      } else if (trimmed[i] === '"') {
        return out;
      } else {
        out += trimmed[i];
      }
    }
    return out;
  }
  if (trimmed.startsWith("'")) {
    let out = "";
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "'" && trimmed[i + 1] === "'") {
        out += "'";
        i++;
      } else if (trimmed[i] === "'") {
        return out;
      } else {
        out += trimmed[i];
      }
    }
    return out;
  }
  // Strip trailing inline YAML comment preceded by whitespace.
  return trimmed.replace(/\s+#.*$/, "").trim();
};

const splitYamlList = (inner: string) => {
  const items: string[] = [];
  let start = 0, quote = "", brace = 0, bracket = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (quote === '"' && ch === "\\") { i++; continue; }
      if (quote === "'" && ch === "'" && inner[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "," && brace === 0 && bracket === 0) {
      items.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  items.push(inner.slice(start));
  return items;
};

const parseYamlFlowMap = (raw: string): [string, string][] | null => {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let quote = "", depth = 0, end = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === "\\") { i++; continue; }
      if (quote === "'" && ch === "'" && trimmed[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = i; break; }
  }
  if (end < 0) return null;
  const pairs: [string, string][] = [];
  for (const item of splitYamlList(trimmed.slice(1, end))) {
    const m = /^\s*([A-Za-z0-9_-]+)\s*:\s*([\s\S]*)$/.exec(item);
    if (m) pairs.push([m[1].toLowerCase(), m[2].trim()]);
  }
  return pairs;
};

const stripYamlLineComment = (
  line: string,
  openQuote: "" | '"' | "'" = "",
): { text: string; quote: "" | '"' | "'" } => {
  let quote: "" | '"' | "'" = openQuote;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") { i++; continue; }
      if (quote === "'" && ch === "'" && line[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return { text: line.slice(0, i).trimEnd(), quote: "" };
    }
  }
  return { text: line, quote };
};

const BLOCK_SCALAR = /^([>|])([+-])?\d*(?:\s+#.*)?$/;

interface HayagrivaParsed {
  entry: BibEntry;
  explicitType: boolean;
}

function parseHayagrivaDetailed(text: string): HayagrivaParsed[] {
  const entries: HayagrivaParsed[] = [];
  const rawLines = (text.startsWith("\uFEFF") ? text.slice(1) : text).split(/\r?\n/);
  interface Draft {
    key: string;
    type: string;
    explicitType: boolean;
    start: number;
    end: number;
    fields: Map<string, string>;
    authors: string[];
    parentType: string;
    parentTitle: string;
  }
  let current: Draft | null = null;
  let section = "";
  let sectionIndent = -1;
  let pendingAuthor: { name?: string; given?: string } | null = null;

  const flushAuthor = () => {
    if (!current || !pendingAuthor) return;
    const full = pendingAuthor.given
      ? `${pendingAuthor.given} ${pendingAuthor.name ?? ""}`.trim()
      : (pendingAuthor.name ?? "").trim();
    if (full) current.authors.push(full);
    pendingAuthor = null;
  };
  const applyFlowAuthor = (draft: Draft, raw: string) => {
    const map = parseYamlFlowMap(raw);
    if (map) {
      const m = new Map(map.map(([k, v]) => [k, unquoteYaml(v)]));
      const full = m.get("given-name")
        ? `${m.get("given-name")} ${m.get("name") ?? ""}`.trim()
        : (m.get("name") ?? "").trim();
      if (full) draft.authors.push(full);
      return;
    }
    const clean = unquoteYaml(raw);
    if (clean) draft.authors.push(clean);
  };
  const applyTopField = (draft: Draft, k: string, val: string) => {
    const flow = parseYamlFlowMap(val);
    if (flow) {
      const m = new Map(flow);
      if (k === "serial-number") {
        const doi = m.get("doi") ? unquoteYaml(m.get("doi")!) : "";
        const arxiv = m.get("arxiv") ? unquoteYaml(m.get("arxiv")!) : "";
        const isbn = m.get("isbn") ? unquoteYaml(m.get("isbn")!) : "";
        const issn = m.get("issn") ? unquoteYaml(m.get("issn")!) : "";
        if (doi) draft.fields.set("doi", doi);
        if (arxiv) { draft.fields.set("eprint", arxiv); draft.fields.set("archiveprefix", "arXiv"); }
        if (isbn) draft.fields.set("isbn", isbn);
        if (issn) draft.fields.set("issn", issn);
      } else if (k === "parent") {
        if (m.get("type") && !draft.parentType) draft.parentType = unquoteYaml(m.get("type")!);
        if (m.get("title") && !draft.parentTitle) draft.parentTitle = unquoteYaml(m.get("title")!);
      } else if (k === "title" || k === "url") {
        const v = m.get("value") ? unquoteYaml(m.get("value")!) : "";
        if (v) draft.fields.set(k, v);
      } else if (k === "author") {
        applyFlowAuthor(draft, val);
      }
      return;
    }
    if (k === "type") {
      draft.type = unquoteYaml(val).toLowerCase() || "misc";
      draft.explicitType = true;
    } else if (k === "author") {
      if (val.startsWith("[") && val.endsWith("]")) {
        for (const item of splitYamlList(val.slice(1, -1))) applyFlowAuthor(draft, item);
      } else {
        applyFlowAuthor(draft, val);
      }
    } else if (k === "parent" && val.startsWith("[") && val.endsWith("]")) {
      for (const item of splitYamlList(val.slice(1, -1))) {
        const pm = parseYamlFlowMap(item);
        if (!pm) continue;
        const m = new Map(pm);
        if (m.get("type") && !draft.parentType) draft.parentType = unquoteYaml(m.get("type")!);
        if (m.get("title") && !draft.parentTitle) draft.parentTitle = unquoteYaml(m.get("title")!);
      }
    } else if (k === "arxiv") {
      const v = unquoteYaml(val);
      if (v) {
        draft.fields.set("eprint", v);
        draft.fields.set("archiveprefix", "arXiv");
      }
    } else {
      const mapped = k === "issue" ? "number" : k === "page-range" ? "pages" : k;
      const v = unquoteYaml(val);
      if (v) draft.fields.set(mapped, v);
    }
  };
  const readBlockScalar = (startIndex: number, baseIndent: number, style: string) => {
    const collected: string[] = [];
    let j = startIndex + 1;
    let contentIndent = -1;
    while (j < rawLines.length) {
      const next = rawLines[j];
      const nextTrim = next.trim();
      if (!nextTrim) {
        collected.push("");
        j++;
        continue;
      }
      const ind = next.length - next.trimStart().length;
      if (ind <= baseIndent) break;
      if (contentIndent < 0) contentIndent = ind;
      collected.push(next.slice(Math.min(contentIndent, ind)));
      j++;
    }
    while (collected.length && collected.at(-1) === "") collected.pop();
    const lastContent = j - 1;
    const textValue =
      style === ">"
        ? collected
            .reduce<string[]>((acc, line) => {
              if (!line) acc.push("\n");
              else if (!acc.length || acc.at(-1) === "\n") acc.push(line.trim());
              else acc[acc.length - 1] += " " + line.trim();
              return acc;
            }, [])
            .join("")
            .trim()
        : collected.join("\n").trim();
    return { value: textValue, lastIndex: lastContent };
  };
  const flush = () => {
    if (!current) return;
    flushAuthor();
    if (current.authors.length && !current.fields.has("author"))
      current.fields.set("author", current.authors.join(" and "));
    if (current.parentTitle && !current.fields.has("journal") && !current.fields.has("booktitle")) {
      const venue = /proceedings|book|anthology|collection/i.test(current.parentType)
        ? "booktitle"
        : "journal";
      current.fields.set(venue, current.parentTitle);
    }
    const date = current.fields.get("date");
    if (date && !current.fields.has("year")) {
      const year = /\b(\d{4})\b/.exec(date)?.[1];
      if (year) current.fields.set("year", year);
    }
    const fields: BibField[] = [...current.fields].map(([name, value]) => ({
      name,
      value,
      resolved: value,
    }));
    entries.push({
      entry: {
        key: current.key,
        type: current.type,
        fields,
        lines: [current.start, current.end],
      },
      explicitType: current.explicitType,
    });
    current = null;
    section = "";
    sectionIndent = -1;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const raw = rawLines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") continue;
    const indent = raw.length - raw.trimStart().length;

    if (indent === 0) {
      // Allow block entries (`smith:2020:`) and single- or multi-line flow-mapping entries (`k: {type: book, # comment\n title: Study}`).
      const flowStart = /^("[^"]+"|'[^']+'|[^#\s][^#]*?):\s*(\{[\s\S]*)$/.exec(trimmed);
      if (flowStart) {
        flush();
        let { text: combined, quote: openQuote } = stripYamlLineComment(flowStart[2]);
        let endIdx = i;
        let flow = parseYamlFlowMap(combined);
        while (!flow && endIdx + 1 < rawLines.length) {
          endIdx++;
          const stripped = stripYamlLineComment(rawLines[endIdx], openQuote);
          openQuote = stripped.quote;
          const nextClean = stripped.text.trim();
          if (nextClean) combined += " " + nextClean;
          flow = parseYamlFlowMap(combined);
        }
        if (flow) {
          current = {
            key: unquoteYaml(flowStart[1]),
            type: "misc",
            explicitType: false,
            start: lineNo,
            end: endIdx + 1,
            fields: new Map(),
            authors: [],
            parentType: "",
            parentTitle: "",
          };
          for (const [fk, fv] of flow) applyTopField(current, fk, fv);
          flush();
          i = endIdx;
        }
        continue;
      }
      const head = /^("[^"]+"|'[^']+'|[^#\s][^#]*?):\s*(?:#.*)?$/.exec(trimmed);
      if (head) {
        flush();
        current = {
          key: unquoteYaml(head[1]),
          type: "misc",
          explicitType: false,
          start: lineNo,
          end: lineNo,
          fields: new Map(),
          authors: [],
          parentType: "",
          parentTitle: "",
        };
      }
      continue;
    }
    if (!current) continue;
    current.end = lineNo;

    if (section && indent <= sectionIndent && !trimmed.startsWith("-")) {
      flushAuthor();
      section = "";
      sectionIndent = -1;
    }

    // List item under a section (e.g. `author:\n  - Smith, Alice` or `parent:\n  - type: proceedings`).
    if (trimmed.startsWith("- ") || trimmed === "-") {
      const item = trimmed.slice(1).trim();
      if (section === "author") {
        flushAuthor();
        if (item.startsWith("{")) {
          applyFlowAuthor(current, item);
        } else {
          const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(item);
          if (kv) {
            pendingAuthor = {};
            const k = kv[1].toLowerCase(), v = unquoteYaml(kv[2]);
            if (k === "name") pendingAuthor.name = v;
            else if (k === "given-name") pendingAuthor.given = v;
          } else if (item) {
            current.authors.push(unquoteYaml(item));
          }
        }
      } else if (section === "parent") {
        if (item.startsWith("{")) {
          applyTopField(current, "parent", item);
        } else {
          const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(item);
          if (kv) {
            const k = kv[1].toLowerCase(), v = unquoteYaml(kv[2]);
            if (k === "type" && v && !current.parentType) current.parentType = v;
            else if (k === "title" && v && !current.parentTitle) current.parentTitle = v;
          }
        }
      }
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const k = kv[1].toLowerCase(), val = kv[2].trim();
    const blockMatch = BLOCK_SCALAR.exec(val);

    if (section) {
      let resolvedVal = val;
      if (blockMatch) {
        const block = readBlockScalar(i, indent, blockMatch[1]);
        resolvedVal = block.value;
        i = block.lastIndex;
        current.end = i + 1;
      }
      if (section === "author") {
        const v = blockMatch ? resolvedVal : unquoteYaml(resolvedVal);
        pendingAuthor ??= {};
        if (k === "name") pendingAuthor.name = v;
        else if (k === "given-name") pendingAuthor.given = v;
      } else if (section === "serial-number") {
        const v = blockMatch ? resolvedVal : unquoteYaml(resolvedVal);
        if (k === "doi" && v) current.fields.set("doi", v);
        else if (k === "arxiv" && v) {
          current.fields.set("eprint", v);
          current.fields.set("archiveprefix", "arXiv");
        } else if ((k === "isbn" || k === "issn") && v) current.fields.set(k, v);
      } else if (section === "parent") {
        const v = blockMatch ? resolvedVal : unquoteYaml(resolvedVal);
        if (k === "type" && v && !current.parentType) current.parentType = v;
        else if (k === "title" && v && !current.parentTitle) current.parentTitle = v;
      } else if ((section === "title" || section === "url") && k === "value") {
        const v = blockMatch ? resolvedVal : unquoteYaml(resolvedVal);
        if (v) current.fields.set(section, v);
      }
      // Never let nested subkeys (such as `url.date` or `organization.type`) overwrite top-level fields.
      continue;
    }

    if (blockMatch) {
      const block = readBlockScalar(i, indent, blockMatch[1]);
      i = block.lastIndex;
      current.end = i + 1;
      if (block.value) {
        const mapped = k === "issue" ? "number" : k === "page-range" ? "pages" : k;
        if (k === "type") {
          current.type = block.value.toLowerCase() || "misc";
          current.explicitType = true;
        } else if (k === "author") current.authors.push(block.value);
        else current.fields.set(mapped, block.value);
      }
      continue;
    }

    if (!val || val.startsWith("#")) {
      section = k;
      sectionIndent = indent;
      continue;
    }
    let { text: resolvedTopVal, quote: openQuote } = stripYamlLineComment(val);
    if (resolvedTopVal.startsWith("{") && !parseYamlFlowMap(resolvedTopVal)) {
      let endIdx = i;
      while (endIdx + 1 < rawLines.length && !parseYamlFlowMap(resolvedTopVal)) {
        endIdx++;
        const stripped = stripYamlLineComment(rawLines[endIdx], openQuote);
        openQuote = stripped.quote;
        const nextClean = stripped.text.trim();
        if (nextClean) resolvedTopVal += " " + nextClean;
      }
      if (parseYamlFlowMap(resolvedTopVal)) {
        i = endIdx;
        current.end = endIdx + 1;
      }
    }
    applyTopField(current, k, resolvedTopVal);
  }
  flush();
  return entries;
}

/** Parses Typst's Hayagriva YAML bibliography format (`.yml` / `.yaml`) into BibEntry records. */
export function parseHayagriva(text: string): BibEntry[] {
  return parseHayagrivaDetailed(text).map((item) => item.entry);
}

const HAYAGRIVA_TYPES = new Set([
  "article", "book", "chapter", "proceedings", "thesis", "report", "web", "misc",
  "anthology", "periodical", "conference", "reference", "anthos", "manuscript",
  "patent", "post", "entry", "case", "legislation", "repository", "artwork",
  "video", "audio", "exhibition", "newspaper", "scene", "blog", "thread", "original",
]);
const HAYAGRIVA_BIB_FIELDS = new Set(["author", "doi", "eprint", "isbn", "issn", "journal", "booktitle"]);
/** Whether a `.yml`/`.yaml` file's text looks like a Hayagriva bibliography (not generic YAML config like `site.yml`). */
export function isHayagrivaText(text: string): boolean {
  return parseHayagrivaDetailed(text).some(
    ({ entry, explicitType }) =>
      (explicitType && HAYAGRIVA_TYPES.has(entry.type)) ||
      entry.fields.some((f) => HAYAGRIVA_BIB_FIELDS.has(f.name)),
  );
}

const isYamlBib = (file: string) => /\.ya?ml$/i.test(file);
export function parseBibliography(text: string, file = "", macros?: Macros): BibEntry[] {
  return isYamlBib(file) ? parseHayagriva(text) : parseBib(text, file, macros);
}

// Line ranges [start, end) of each entry, counted from 0, for grouping a
// .bib diff's hunks by entry.
export const uniqueSources = (sources: BibSource[]): BibSource[] =>
  [...new Map(sources.map((source) => [JSON.stringify([source.file, source.lines]), source])).values()];
export const entrySources = (entry: BibEntry, file: string) =>
  uniqueSources([{ file, lines: entry.lines }, ...entry.fields.flatMap((f) => f.dependencies ?? [])]);
export function entrySpans(text: string, file = "") {
  return parseBibliography(text, file).flatMap((e) => entrySources(e, "").map(({ lines: span }) => ({
    key: e.key,
    span: [span[0] - 1, span[1]] as Span,
  })));
}

// The line of each offset, counted from 1.
export function lines(text: string) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return (offset: number) => {
    let low = 0,
      high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}
