import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Builder } from '../engine/src/core/build.ts';
import { loadProject } from '../engine/src/core/config.ts';
import { Repo } from '../engine/src/core/git.ts';
import { workingTree } from '../src/server/manuscript.ts';

/** A deterministic compiler stand-in that runs on POSIX and Windows: it
 *  records each invocation and writes a PDF whose bytes are the digest of
 *  every source file in the snapshot, marking whether the source is drafted. */
function compilerStub(base: string) {
  const bin = path.join(base, 'bin'), calls = path.join(base, 'calls.log');
  fs.mkdirSync(bin, { recursive: true });
  const body = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const tool = __TOOL__;
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log(tool === 'phitex' ? 'phitex 9.9.9' : tool + ' stub 1.0');
  process.exit(0);
}
if (tool === 'phitex' && args[0] === 'clean') {
  fs.rmSync('build', { recursive: true, force: true });
  process.exit(0);
}
const walk = (dir, rel) => {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'build' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name), name = rel ? rel + '/' + entry.name : entry.name;
    if (entry.isDirectory()) found.push(...walk(full, name));
    else if (entry.isFile()) found.push([name, fs.readFileSync(full)]);
  }
  return found;
};
const files = walk('.', '').sort((a, b) => a[0].localeCompare(b[0]));
const hash = crypto.createHash('sha256');
for (const [name, data] of files) { hash.update(name); hash.update('|'); hash.update(data); hash.update('|'); }
const digest = hash.digest('hex').slice(0, 24);
const main = files.find(([name]) => name === 'main.tex')?.[1]?.toString('utf8') || '';
const draft = main.includes('\\PassOptionsToPackage{draft}{graphicx}');
fs.appendFileSync(${JSON.stringify(calls)}, tool + '|' + (draft ? 'draft' : 'final') + '|' + digest + '\n');
const write = () => {
  fs.mkdirSync('build', { recursive: true });
  fs.writeFileSync('build/main.pdf', '%PDF-1.5\n' + (draft ? 'DRAFT\n' : 'FINAL\n') + digest + '\n');
  fs.writeFileSync('build/main.log', 'compiler log\n');
  if (tool === 'phitex') fs.writeFileSync('build/main.synctex.gz', zlib.gzipSync('SyncTeX Version:1\n'));
};
const delay = Number(process.env.PAPILOT_CACHE_DELAY_MS || 0);
if (delay > 0) setTimeout(() => { write(); process.exit(0); }, delay);
else { write(); process.exit(0); }
`;
  const installTool = (tool: string) => {
    const script = body.replace('__TOOL__', JSON.stringify(tool));
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(bin, `${tool}.js`), script);
      fs.writeFileSync(path.join(bin, `${tool}.cmd`), `@echo off\r\n"${process.execPath}" "%dp0%\\${tool}.js" %*\r\n`);
    } else {
      fs.writeFileSync(path.join(bin, tool), `#!${process.execPath}\n` + script, { mode: 0o755 });
    }
  };
  installTool('latexmk');
  installTool('pdflatex');
  installTool('phitex');
  return {
    calls,
    install() {
      const previousPath = process.env.PATH, previousPathKey = process.env.Path;
      process.env.PATH = bin + path.delimiter + (previousPath ?? '');
      if (process.platform === 'win32' || previousPathKey !== undefined) process.env.Path = process.env.PATH;
      return () => {
        if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
        if (previousPathKey === undefined) delete process.env.Path; else process.env.Path = previousPathKey;
      };
    },
    entries(): { tool: string; quality: 'draft' | 'final'; digest: string }[] {
      if (!fs.existsSync(calls)) return [];
      return fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => {
        const [tool, quality, digest] = line.split('|');
        return { tool, quality: quality as 'draft' | 'final', digest };
      });
    },
  };
}

function fixture(options: { phitex?: boolean } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-build-cache-')), root = path.join(base, 'repo');
  fs.mkdirSync(root);
  const repo = new Repo(root);
  repo.run(['init', '-q']);
  fs.mkdirSync(path.join(root, '.git/papilot'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git/papilot/settings.json'), JSON.stringify({ main: 'paper/main.tex', engine: 'pdflatex' }));
  const paper = path.join(root, 'paper');
  fs.mkdirSync(path.join(paper, 'chapters'), { recursive: true });
  fs.mkdirSync(path.join(paper, 'figures'), { recursive: true });
  fs.writeFileSync(path.join(root, 'notes.txt'), 'Outside the compiled sources.\n');
  fs.writeFileSync(path.join(paper, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\include{chapters/a}\n\\include{chapters/b}\n\\input{body}\n\\bibliography{refs}\n\\includegraphics{figures/plot.png}\n\\end{document}\n');
  fs.writeFileSync(path.join(paper, 'chapters/a.tex'), '\\section{A}\nChapter A first wording.\n');
  fs.writeFileSync(path.join(paper, 'chapters/b.tex'), '\\section{B}\nChapter B wording.\n');
  fs.writeFileSync(path.join(paper, 'body.tex'), 'Body wording.\n');
  fs.writeFileSync(path.join(paper, 'refs.bib'), '@article{one, title={First reference}}\n');
  fs.writeFileSync(path.join(paper, 'figures/plot.png'), Buffer.from('figure-1'));
  const project = () => {
    const loaded = loadProject(root);
    return options.phitex ? { ...loaded, compiler: 'phitex' as const } : loaded;
  };
  return {
    base, root, paper, repo, project,
    builder: () => new Builder(project(), repo),
    close: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

const edit = async (f: ReturnType<typeof fixture>, file: string, content: string) => {
  fs.writeFileSync(path.join(f.root, file), content);
  return workingTree(f.root);
};

test('cold build compiles once and a warm cache hits without invoking the compiler', async () => {
  const f = fixture(), stub = compilerStub(f.base), restore = stub.install();
  try {
    const rev = await workingTree(f.root), builder = f.builder();
    const cold = await builder.build(rev);
    assert.equal(stub.entries().length, 1, 'cold start compiles once');
    const bytes = fs.readFileSync(cold.pdf);
    assert.match(bytes.toString(), /^%PDF-1\.5\nFINAL\n/);

    const warm = await new Builder(f.project(), new Repo(f.root)).build(rev);
    assert.equal(stub.entries().length, 1, 'warm cache reuses the finished build');
    assert.equal(warm.key, cold.key);
    assert.deepEqual(fs.readFileSync(warm.pdf), bytes);
    assert.deepEqual(await builder.cached(rev, ['full'], null), warm, 'cached() reports the hit without compiling');
    assert.equal(stub.entries().length, 1);
  } finally {
    restore();
    f.close();
  }
});

test('a single-section edit invalidates the full build but only schedules the affected chapter', async () => {
  const f = fixture(), stub = compilerStub(f.base), restore = stub.install();
  try {
    const before = await workingTree(f.root), builder = f.builder();
    const first = await builder.build(before);
    assert.equal(stub.entries().length, 1);

    const after = await edit(f, 'paper/chapters/a.tex', '\\section{A}\nChapter A revised wording.\n');
    assert.deepEqual(await builder.planAsync(before, after, ['paper/chapters/a.tex']), ['chapters/a'], 'only the edited section is rebuilt');

    const edited = await builder.build(after);
    assert.equal(stub.entries().length, 2, 'the changed section invalidates the full preview');
    assert.notEqual(edited.key, first.key);
    assert.notEqual(stub.entries()[1].digest, stub.entries()[0].digest);
    assert.ok(fs.existsSync(first.pdf), 'the previous build stays readable');

    const oldAgain = await builder.build(before);
    assert.equal(oldAgain.key, first.key);
    assert.equal(stub.entries().length, 2, 'the unchanged revision still hits its cache');
    const warmEdited = await builder.build(after);
    assert.equal(warmEdited.key, edited.key);
    assert.equal(stub.entries().length, 2, 'the edited revision hits once warmed');

    // A file outside source_dir changes the working-tree snapshot without
    // changing what is compiled: the cached build is still a hit.
    await edit(f, 'notes.txt', 'Changed outside the compiled sources.\n');
    const outside = await workingTree(f.root), hit = await builder.build(outside);
    assert.equal(hit.key, edited.key);
    assert.equal(stub.entries().length, 2, 'an unrelated file does not invalidate the compiled output');
  } finally {
    restore();
    f.close();
  }
});

test('bibliography and image changes invalidate full builds and never hit a stale partial plan', async () => {
  const f = fixture(), stub = compilerStub(f.base), restore = stub.install();
  try {
    const initialRev = await workingTree(f.root);
    const builder = f.builder(), first = await builder.build(initialRev);
    assert.equal(stub.entries().length, 1);

    fs.writeFileSync(path.join(f.paper, 'refs.bib'), '@article{one, title={Revised reference}}\n@book{two, title={Added reference}}\n');
    let rev = await workingTree(f.root);
    assert.deepEqual(await builder.planAsync(initialRev, rev, ['paper/refs.bib']), ['full'], 'a bibliography change rebuilds the whole paper');
    const bib = await builder.build(rev);
    assert.equal(stub.entries().length, 2, 'a bibliography change invalidates the cached PDF');
    assert.notEqual(bib.key, first.key);
    assert.notEqual(stub.entries()[1].digest, stub.entries()[0].digest);

    fs.writeFileSync(path.join(f.paper, 'figures/plot.png'), Buffer.from('figure-2-with-new-bytes'));
    const imageRev = await workingTree(f.root);
    assert.deepEqual(await builder.planAsync(rev, imageRev, ['paper/figures/plot.png']), ['full'], 'an image change rebuilds the whole paper');
    const image = await builder.build(imageRev);
    assert.equal(stub.entries().length, 3, 'an image change invalidates the cached PDF');
    assert.notEqual(image.key, bib.key);
    assert.notEqual(stub.entries()[2].digest, stub.entries()[1].digest);

    // The older revisions remain cached; only changed inputs invalidate.
    assert.equal((await builder.build(rev)).key, bib.key);
    assert.equal(stub.entries().length, 3);
    assert.equal((await builder.build(initialRev)).key, first.key);
    assert.equal(stub.entries().length, 3);
  } finally {
    restore();
    f.close();
  }
});

test('concurrent identical builds share one compilation across builders', async () => {
  const f = fixture(), stub = compilerStub(f.base), restore = stub.install();
  process.env.PAPILOT_CACHE_DELAY_MS = '300';
  try {
    const rev = await workingTree(f.root), project = f.project();
    const builders = [new Builder(project, new Repo(f.root)), new Builder(f.project(), new Repo(f.root))];
    const results = await Promise.all([
      builders[0].build(rev),
      builders[0].build(rev),
      builders[1].build(rev),
      new Builder(f.project(), new Repo(f.root)).build(rev),
    ]);
    assert.equal(stub.entries().length, 1, 'concurrent requests for the same build run the compiler once');
    assert.equal(new Set(results.map(result => result.key)).size, 1);
    for (const result of results) assert.deepEqual(fs.readFileSync(result.pdf), fs.readFileSync(results[0].pdf));
    assert.equal((await builders[0].build(rev)).key, results[0].key);
    assert.equal(stub.entries().length, 1, 'the warmed build stays cached');
  } finally {
    delete process.env.PAPILOT_CACHE_DELAY_MS;
    restore();
    f.close();
  }
});

test('PhiTeX reuse keeps cold/warm/section/bib/image scenarios correct', async () => {
  const f = fixture({ phitex: true }), stub = compilerStub(f.base), restore = stub.install();
  try {
    const builder = f.builder();
    let rev = await workingTree(f.root);
    const cold = await builder.build(rev);
    assert.equal(stub.entries().filter(entry => entry.tool === 'phitex').length, 1, 'cold PhiTeX build runs once');

    const warm = await builder.build(rev);
    assert.equal(warm.key, cold.key);
    assert.equal(stub.entries().filter(entry => entry.tool === 'phitex').length, 1, 'warm PhiTeX cache hits');

    // A new cache key for the same tree reuses the successful working folder.
    const reused = await builder.build(rev, ['full'], null, { pastErrors: true });
    assert.notEqual(reused.key, cold.key);
    assert.equal(stub.entries().filter(entry => entry.tool === 'phitex').length, 1, 'unchanged PhiTeX inputs reuse their successful outputs');
    assert.deepEqual(fs.readFileSync(reused.pdf), fs.readFileSync(cold.pdf));

    rev = await edit(f, 'paper/chapters/a.tex', '\\section{A}\nChapter A revised wording.\n');
    const section = await builder.build(rev);
    assert.equal(stub.entries().filter(entry => entry.tool === 'phitex').length, 2, 'a section edit invalidates PhiTeX reuse');
    assert.notEqual(section.key, cold.key);

    rev = await edit(f, 'paper/refs.bib', '@article{one, title={Revised reference}}\n');
    const bib = await builder.build(rev);
    assert.equal(stub.entries().filter(entry => entry.tool === 'phitex').length, 3, 'a bibliography change invalidates PhiTeX reuse');
    assert.notEqual(bib.key, section.key);

    fs.writeFileSync(path.join(f.paper, 'figures/plot.png'), Buffer.from('figure-2-with-new-bytes'));
    rev = await workingTree(f.root);
    const image = await builder.build(rev);
    assert.equal(stub.entries().filter(entry => entry.tool === 'phitex').length, 4, 'an image change invalidates PhiTeX reuse');
    assert.notEqual(image.key, bib.key);
  } finally {
    restore();
    f.close();
  }
});

test('cached fast previews stay isolated from final builds and do not downgrade final output', async () => {
  const f = fixture(), stub = compilerStub(f.base), restore = stub.install();
  try {
    const builder = f.builder(), rev = await workingTree(f.root);
    const standard = await builder.build(rev);
    assert.equal(standard.mode, undefined);
    const finalBytes = fs.readFileSync(standard.pdf);
    assert.match(finalBytes.toString(), /^%PDF-1\.5\nFINAL\n/);

    const fast = await builder.build(rev, ['full'], null, { mode: 'fast' });
    assert.equal(fast.mode, 'fast');
    assert.notEqual(fast.key, standard.key);
    assert.match(fs.readFileSync(fast.pdf).toString(), /^%PDF-1\.5\nDRAFT\n/);
    const callsAfterFast = stub.entries().length;
    assert.equal((await builder.build(rev, ['full'], null, { mode: 'fast' })).key, fast.key, 'fast preview cache hits');
    assert.equal(stub.entries().length, callsAfterFast);

    let final: Promise<import('../engine/src/types.ts').BuildInfo> | undefined;
    const preview = await builder.build(rev, ['full'], null, {
      mode: 'adaptive',
      afterPreview: (_draft, promise) => { final = promise; },
    });
    assert.equal(preview.mode, 'fast');
    assert.equal(preview.key, fast.key, 'adaptive reuses the cached fast preview');
    const full = await final!;
    assert.equal(full.mode, undefined);
    assert.equal(full.key, standard.key, 'adaptive reuses the cached final build');
    assert.deepEqual(fs.readFileSync(full.pdf), finalBytes, 'the final output is not downgraded by the draft path');
    assert.equal(stub.entries().length, callsAfterFast, 'both adaptive stages hit their isolated caches');
    assert.ok(!fs.readFileSync(path.join(f.paper, 'main.tex'), 'utf8').includes('\\PassOptionsToPackage'), 'draft options never touch the working tree');
  } finally {
    restore();
    f.close();
  }
});

test('compiler choice invalidates the build cache key', async () => {
  const f = fixture(), stub = compilerStub(f.base), restore = stub.install();
  try {
    const rev = await workingTree(f.root), project = f.project();
    const first = await new Builder(project, f.repo).build(rev);
    // Same source tree through another Builder still resolves to the same key.
    const second = await new Builder(f.project(), new Repo(f.root)).build(rev);
    assert.equal(second.key, first.key);
    // Changing the compiler invalidates the key and never reuses the other
    // compiler's cached PDF.
    const phitex = await new Builder({ ...project, compiler: 'phitex' }, f.repo).build(rev);
    assert.notEqual(phitex.key, first.key);
    assert.equal(stub.entries().length, 2);
    assert.equal(stub.entries()[1].tool, 'phitex');
  } finally {
    restore();
    f.close();
  }
});

test('concurrent distinct builds keep both results in the recent cache history', async () => {
  const f = fixture(), stub = compilerStub(f.base), restore = stub.install();
  process.env.PAPILOT_CACHE_DELAY_MS = '300';
  try {
    const first = await workingTree(f.root), builder = f.builder();
    const second = await edit(f, 'paper/chapters/a.tex', '\\section{A}\nConcurrent wording.\n');
    const [a, b] = await Promise.all([builder.build(first), builder.build(second)]);
    assert.equal(stub.entries().length, 2, 'distinct builds both compiled');
    const recent = JSON.parse(fs.readFileSync(path.join(builder.cache, 'recent.json'), 'utf8')) as { key: string }[];
    assert.deepEqual(new Set(recent.map(entry => entry.key)), new Set([a.key, b.key]), 'neither concurrent build lost its recent entry');
  } finally {
    delete process.env.PAPILOT_CACHE_DELAY_MS;
    restore();
    f.close();
  }
});

test('a changed TeX input environment invalidates the cached build', async () => {
  const f = fixture(), stub = compilerStub(f.base), restore = stub.install();
  const previous = process.env.TEXINPUTS, extra = path.join(f.base, 'texinputs');
  fs.mkdirSync(extra);
  delete process.env.TEXINPUTS;
  try {
    const rev = await workingTree(f.root), builder = f.builder();
    const first = await builder.build(rev);
    assert.equal(stub.entries().length, 1);
    process.env.TEXINPUTS = extra + path.delimiter + (previous ?? '');
    const changed = await builder.build(rev);
    assert.notEqual(changed.key, first.key, 'a changed TeX search path has its own cache key');
    assert.equal(stub.entries().length, 2, 'the old environment build is not reused');
    assert.equal((await builder.build(rev)).key, changed.key);
    assert.equal(stub.entries().length, 2);
  } finally {
    if (previous === undefined) delete process.env.TEXINPUTS; else process.env.TEXINPUTS = previous;
    restore();
    f.close();
  }
});
