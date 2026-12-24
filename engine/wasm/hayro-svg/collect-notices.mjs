import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const crateDir = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(crateDir, "../../src/render/hayro-svg-notices.json");

const meta = JSON.parse(
  execFileSync(
    "cargo",
    [
      "metadata",
      "--format-version",
      "1",
      "--filter-platform",
      "wasm32-unknown-unknown",
      "--manifest-path",
      path.join(crateDir, "Cargo.toml"),
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  ),
);

const pkgs = new Map(meta.packages.map((p) => [p.id, p]));
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
const root = meta.resolve.root;

const visited = new Set();
function walk(id) {
  if (visited.has(id)) return;
  const pkg = pkgs.get(id);
  if (!pkg) return;
  // Skip compile-time proc-macro crates; only runtime crates are linked into the WASM binary.
  if (id !== root && pkg.targets.some((t) => t.kind.includes("proc-macro"))) return;
  visited.add(id);
  for (const dep of nodes.get(id)?.deps || []) {
    if (dep.dep_kinds.some((k) => k.kind === null)) walk(dep.pkg);
  }
}
walk(root);

function scanNotices(dir, prefix = "") {
  const result = [];
  for (const entry of fs
    .readdirSync(path.join(dir, prefix), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (["target", "tests", "benches", "examples"].includes(entry.name)) continue;
      result.push(...scanNotices(dir, rel));
    } else if (
      entry.isFile() &&
      /^(licen[cs]e|copying|notice|copyright)([._-]|$)/i.test(entry.name)
    ) {
      result.push({
        name: rel,
        text: fs.readFileSync(path.join(dir, ...rel.split("/")), "utf8").trim(),
      });
    }
  }
  return result;
}

const entries = [...visited]
  .filter((id) => id !== root)
  .map((id) => pkgs.get(id))
  .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
  .map((pkg) => {
    const dir = path.dirname(pkg.manifest_path);
    const notices = scanNotices(dir);
    if (!notices.length) {
      const authors = (pkg.authors || []).join(", ");
      notices.push({
        name: "Cargo.toml",
        text: `${pkg.name} ${pkg.version}\nLicense: ${pkg.license || ""}${authors ? `\nAuthors: ${authors}` : ""}`,
      });
    }
    const url =
      (pkg.repository && /^https?:\/\//.test(pkg.repository) ? pkg.repository : "") ||
      `https://crates.io/crates/${pkg.name}/${pkg.version}`;
    return {
      name: pkg.name,
      version: pkg.version,
      license: pkg.license || "",
      url,
      notices,
    };
  });

const wasmPath = path.resolve(crateDir, "../../src/render/hayro-svg.wasm");

function decodeHtml(text) {
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function collectRustStdNotices() {
  if (!fs.existsSync(wasmPath)) return [];
  const wasmText = fs.readFileSync(wasmPath).toString("latin1");
  const depIds = [
    ...new Set(
      [...wasmText.matchAll(/\/rust\/deps\/([a-zA-Z0-9_-]+)-(\d+\.\d+\.\d+[^/]*)\//g)].map(
        (m) => `${m[1]}-${m[2]}`,
      ),
    ),
  ].sort();
  const sysroot = execFileSync("rustc", ["--print", "sysroot"], { encoding: "utf8" }).trim();
  const rustVersion =
    execFileSync("rustc", ["--version"], { encoding: "utf8" })
      .trim()
      .match(/^rustc\s+(\S+)/)?.[1] || "";
  const docDir = path.join(sysroot, "share", "doc", "rust");
  const extra = [];

  if (/\/rustc\/[^/]+\/library\//.test(wasmText)) {
    const mit = path.join(docDir, "licenses", "MIT.txt");
    const apache = path.join(docDir, "licenses", "Apache-2.0.txt");
    const notices = [];
    if (fs.existsSync(mit))
      notices.push({ name: "LICENSE-MIT", text: fs.readFileSync(mit, "utf8").trim() });
    if (fs.existsSync(apache))
      notices.push({ name: "LICENSE-APACHE", text: fs.readFileSync(apache, "utf8").trim() });
    extra.push({
      name: "rust-std",
      version: rustVersion,
      license: "MIT OR Apache-2.0",
      url: "https://www.rust-lang.org/",
      notices,
    });
  }

  const htmlPath = path.join(docDir, "COPYRIGHT-library.html");
  if (depIds.length && fs.existsSync(htmlPath)) {
    const html = fs.readFileSync(htmlPath, "utf8");
    const sections = html.split(/<h3>📦\s*/);
    for (const id of depIds) {
      const match = sections.find((s) => s.startsWith(`${id}</h3>`));
      if (!match) throw new Error(`Missing Rust stdlib notice for ${id} in ${htmlPath}`);
      const m = id.match(/^(.+)-(\d+\.\d+\.\d+.*)$/);
      if (!m) continue;
      const [, name, version] = m;
      const url = match.match(/<p><b>URL:<\/b>\s*<a href="([^"]+)"/)?.[1] || `https://crates.io/crates/${name}/${version}`;
      const license = decodeHtml(match.match(/<p><b>License:<\/b>\s*([^<]+)/)?.[1]?.trim() || "");
      const notices = [...match.matchAll(/<details>\s*<summary><code>([^<]+)<\/code><\/summary>\s*<pre>([\s\S]*?)<\/pre>\s*<\/details>/g)].map(
        ([, noticeName, noticeText]) => ({
          name: decodeHtml(noticeName.trim()),
          text: decodeHtml(noticeText).trim(),
        }),
      );
      extra.push({ name, version, license, url, notices });
    }
  }
  return extra;
}

const allEntries = [...entries, ...collectRustStdNotices()].sort(
  (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
);

fs.writeFileSync(outPath, JSON.stringify(allEntries, null, 2) + "\n");
console.log(`Wrote ${allEntries.length} runtime WASM notices to ${path.relative(process.cwd(), outPath)}`);
