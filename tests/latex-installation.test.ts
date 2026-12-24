import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectLatex, detectPhitex, detectTypst } from '../src/server/latex-installation.ts';

test('LaTeX detection identifies the active distribution and associates macOS receipts with its binary', { skip: process.platform === 'win32' && 'file links need Windows Developer Mode' }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-tex-'));
  try {
    const binary = path.join(directory, 'pdftex'), executable = path.join(directory, 'pdflatex');
    fs.writeFileSync(binary, '', { mode: 0o755 });
    fs.symlinkSync(binary, executable);
    let banner = 'pdfTeX 3.141592653-2.6-1.40.27 (TeX Live 2025)', receipt = '';
    let root = path.join(directory, 'texlive');
    const env = { PATH: directory };
    const probe = async (file: string, args: string[]) => {
      if (file === executable) { assert.deepEqual(args, ['--version']); return banner; }
      if (file === path.join(directory, 'kpsewhich')) return args[0] === '-var-value=TEXMFROOT' ? root : null;
      assert.equal(file, '/usr/sbin/pkgutil');
      assert.deepEqual(args, ['--file-info', fs.realpathSync(binary)]);
      return receipt;
    };
    assert.deepEqual(await detectLatex(env, 'darwin', probe), { distribution: 'TeX Live', version: '2025', path: root });
    receipt = 'pkgid: org.tug.mactex.gui2025';
    assert.equal((await detectLatex(env, 'darwin', probe))?.distribution, 'TeX Live', 'GUI apps alone are not evidence of this engine’s distribution');
    receipt = 'pkgid: org.tug.mactex.texlive2025';
    assert.equal((await detectLatex(env, 'darwin', probe))?.distribution, 'MacTeX');
    receipt = 'pkgid: org.tug.mactex.basictex2025';
    assert.equal((await detectLatex(env, 'darwin', probe))?.distribution, 'BasicTeX');
    assert.equal((await detectLatex(env, 'linux', probe))?.distribution, 'TeX Live');
    banner = 'MiKTeX-pdfTeX 4.22 (MiKTeX 24.1)';
    assert.deepEqual(await detectLatex(env, 'linux', probe), { distribution: 'MiKTeX', version: '24.1', path: root });
    banner = 'Custom TeX build'; root = '';
    assert.deepEqual(await detectLatex(env, 'linux', probe), { distribution: null, version: null, path: path.dirname(fs.realpathSync(binary)) });
    await assert.rejects(detectLatex(env, 'linux', async () => null), /Could not read/);
    fs.unlinkSync(executable);
    assert.equal(await detectLatex(env, 'linux', async () => { throw new Error('No commands should run when LaTeX is absent'); }), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('LaTeX detection follows PATH order and can fall back to a working XeLaTeX', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-tex-path-'));
  try {
    const first = path.join(directory, 'first'), second = path.join(directory, 'second');
    for (const folder of [first, second]) {
      fs.mkdirSync(folder);
      for (const name of ['pdflatex', 'xelatex']) fs.writeFileSync(path.join(folder, name), '', { mode: 0o755 });
    }
    const visited: string[] = [];
    const result = await detectLatex({ PATH: [first, second].join(path.delimiter) }, 'linux', async file => {
      visited.push(file);
      return file === path.join(first, 'xelatex') ? 'XeTeX 3.141592653-2.6-0.999997 (TeX Live 2026)' : null;
    });
    assert.deepEqual(result, { distribution: 'TeX Live', version: '2026', path: fs.realpathSync(first) });
    assert.ok(visited.every(file => file.startsWith(first)), 'Do not query another installation’s kpsewhich or fall through PATH');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('PhiTeX detection reads the version of the phitex on PATH, and runs nothing without one', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-phitex-'));
  try {
    const env = { PATH: directory, PATHEXT: '.EXE' }, executable = path.join(directory, process.platform === 'win32' ? 'phitex.EXE' : 'phitex');
    assert.equal(await detectPhitex(env, process.platform, async () => { throw new Error('No commands should run when PhiTeX is absent'); }), null);
    fs.writeFileSync(executable, '', { mode: 0o755 });
    const probe = async (file: string, args: string[]) => { assert.equal(file, executable); assert.deepEqual(args, ['--version']); return 'phitex 1.0.4\nCopyright 2026'; };
    assert.equal(await detectPhitex(env, process.platform, probe), '1.0.4');
    assert.equal(await detectPhitex(env, process.platform, async () => null), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('Typst detection reads version and resolved path when typst is on PATH, and runs nothing without one', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-'));
  try {
    const env = { PATH: directory }, executable = path.join(directory, process.platform === 'win32' ? 'typst.exe' : 'typst');
    assert.equal(await detectTypst(env, process.platform, async () => { throw new Error('No commands should run when Typst is absent'); }), null);
    fs.writeFileSync(executable, '', { mode: 0o755 });
    const probe = async (file: string, args: string[]) => { assert.equal(file, executable); assert.deepEqual(args, ['--version']); return 'typst 0.13.1 (8ace67d9)'; };
    assert.deepEqual(await detectTypst(env, process.platform, probe), { version: '0.13.1', path: fs.realpathSync(executable) });
    assert.equal(await detectTypst(env, process.platform, async () => null), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('Typst detection honors quoted Windows Path entries and matches direct libuv .com/.exe lookup', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-win-'));
  try {
    // Extensionless files and .cmd/.bat shims cannot be spawned directly by Typst preview.
    fs.writeFileSync(path.join(directory, 'typst'), 'non-runnable', { mode: 0o755 });
    fs.writeFileSync(path.join(directory, 'typst.cmd'), '@echo typst 0.14.0', { mode: 0o755 });
    fs.writeFileSync(path.join(directory, 'typst.bat'), '@echo typst 0.14.0', { mode: 0o755 });
    assert.equal(
      await detectTypst({ Path: `"${directory}"`, PATHEXT: '.CMD;.BAT;.EXE' }, 'win32', async () => {
        throw new Error('Shims must not be probed for direct Typst execution');
      }),
      null,
    );

    // Direct Windows spawn ignores PATHEXT (even if .EXE is omitted) and finds typst.exe.
    const exe = path.join(directory, 'typst.exe');
    fs.writeFileSync(exe, '', { mode: 0o755 });
    const probedExe: string[] = [];
    const exeResult = await detectTypst({ Path: `"${directory}"`, PATHEXT: '.CMD;.BAT' }, 'win32', async (file, args) => {
      probedExe.push(file);
      assert.deepEqual(args, ['--version']);
      return 'typst 0.14.0 (abcdef)';
    });
    assert.deepEqual(probedExe, [exe]);
    assert.deepEqual(exeResult, { version: '0.14.0', path: fs.realpathSync(exe) });

    // libuv checks .com before .exe regardless of PATHEXT order.
    const com = path.join(directory, 'typst.com');
    fs.writeFileSync(com, '', { mode: 0o755 });
    const probedCom: string[] = [];
    const comResult = await detectTypst({ Path: `"${directory}"`, PATHEXT: '.EXE;.COM' }, 'win32', async (file, args) => {
      probedCom.push(file);
      assert.deepEqual(args, ['--version']);
      return 'typst 0.14.1 (fedcba)';
    });
    assert.deepEqual(probedCom, [com]);
    assert.deepEqual(comResult, { version: '0.14.1', path: fs.realpathSync(com) });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('Typst detection resolves POSIX symlinks to their real executable path', { skip: process.platform === 'win32' }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-link-'));
  try {
    const target = path.join(directory, 'typst-real');
    const link = path.join(directory, 'typst');
    fs.writeFileSync(target, '', { mode: 0o755 });
    fs.symlinkSync(target, link);
    const result = await detectTypst({ PATH: directory }, 'darwin', async () => 'typst 0.15.1 (123456)');
    assert.deepEqual(result, { version: '0.15.1', path: fs.realpathSync(target) });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
