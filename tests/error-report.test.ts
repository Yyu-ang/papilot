import test from 'node:test';
import assert from 'node:assert/strict';
import { buildErrorReport, formatErrorReport, sanitizeRelativePath } from '../engine/src/core/error-report.ts';
import { TaskCenter } from '../src/server/task-center.ts';

const root = 'C:\\Users\\alice\\paper';

test('comparison ENOENT from an untracked cache source maps to an untracked-source action', () => {
  const error = Object.assign(
    new Error("ENOENT: no such file or directory, open 'C:\\Users\\alice\\paper\\.git\\papilot\\tasks\\abc\\src\\chapters\\intro.tex'"),
    { code: 'ENOENT' },
  );
  const report = buildErrorReport({ operation: 'PDF comparison failed', error, root, step: 'PDF comparison' });
  assert.equal(report.kind, 'untracked_source');
  assert.equal(report.file, 'chapters/intro.tex');
  assert.match(report.message, /\{file\} is not tracked by Git/);
  assert.match(report.next, /Stage and commit/);
  assert.doesNotMatch(report.message, /Users|alice/);
  assert.doesNotMatch(formatErrorReport(report), /Users|alice|\.git[\\/]/);
  assert.match(report.details ?? '', /Code: ENOENT/);
});

test('compile failures show the concrete TeX cause, relative file and sanitized details', () => {
  const raw = [
    'This is pdfTeX, Version 3.141592653',
    'C:\\Users\\alice\\paper\\sections\\methods.tex:12: Undefined control sequence.',
    '! Undefined control sequence.',
    'l.12 \\\\badcommand',
    '           \\\\badcommand',
    'secret token ghp_abcdefghijklmnop1234567890',
  ].join('\n');
  const report = buildErrorReport({
    operation: 'Compilation failed',
    error: new Error(raw),
    root,
    step: 'Compile',
  });
  assert.equal(report.kind, 'compile_failed');
  assert.equal(report.file, 'sections/methods.tex');
  assert.match(report.message, /Undefined control sequence/);
  assert.match(report.next, /Fix the error in \{file\}/);
  assert.doesNotMatch(report.details ?? '', /alice|Users|ghp_|\\badcommand/);
  assert.match(report.details ?? '', /<path>|<redacted>/);
});

test('HTML converter configuration and conversion failures each get a specific cause and next step', () => {
  const missing = buildErrorReport({
    operation: 'HTML conversion failed',
    error: new Error('PAPILOT_LATEXML_OXIDE is set to C:\\Users\\alice\\bin\\latexml, which is not an executable file.'),
    root,
    step: 'HTML conversion',
  });
  assert.equal(missing.kind, 'converter_failed');
  assert.match(missing.message, /not an executable file/);
  assert.match(missing.next, /Settings/);
  assert.doesNotMatch(missing.message, /Users|alice/);

  const failed = buildErrorReport({
    operation: 'HTML conversion failed',
    error: new Error('Converting to HTML failed.\nconverter failed at C:\\Users\\alice\\paper\\main.tex token=ghp_abcdefghijklmnop1234567890'),
    root,
    file: 'main.tex',
    step: 'HTML conversion',
  });
  assert.equal(failed.kind, 'converter_failed');
  assert.match(failed.message, /HTML converter (failed|exited)/);
  assert.match(failed.next, /converter log/);
  assert.doesNotMatch(failed.details ?? '', /Users|alice|ghp_/);
  assert.match(failed.details ?? '', /<path>|<redacted>/);
});

test('permission, locked-file, network and timeout failures keep separate classes', () => {
  const locked = buildErrorReport({
    operation: 'Compilation failed',
    error: Object.assign(new Error('EBUSY: resource busy or locked, open C:\\Users\\alice\\paper\\main.pdf'), { code: 'EBUSY' }),
    root,
  });
  assert.equal(locked.kind, 'permission_denied');
  assert.match(locked.message, /locked or Papilot does not have permission/);
  assert.match(locked.next, /Close the program/);

  const offline = buildErrorReport({
    operation: 'PDF comparison failed',
    error: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4100'), { code: 'ECONNREFUSED' }),
    root,
  });
  assert.equal(offline.kind, 'network');
  assert.match(offline.message, /could not be reached/);
  assert.match(offline.next, /network connection/);

  const slow = buildErrorReport({
    operation: 'PDF comparison failed',
    error: Object.assign(new Error('The build timed out after 120 seconds.'), { code: 'ETIMEDOUT' }),
    root,
  });
  assert.equal(slow.kind, 'timeout');
  assert.match(slow.message, /timed out after 120 seconds/);
  assert.match(slow.next, /Try again/);
});

test('sanitizeRelativePath strips absolute paths, cache copies and parent directories', () => {
  assert.equal(sanitizeRelativePath('C:\\Users\\alice\\paper\\.git\\papilot\\rounds\\1\\src\\main.tex', root), 'main.tex');
  assert.equal(sanitizeRelativePath('/home/alice/paper/sections/../../main.tex', '/home/alice/paper'), 'sections/main.tex');
  assert.equal(sanitizeRelativePath('/home/alice/private/main.tex', root), 'main.tex');
  assert.equal(sanitizeRelativePath(root, root), undefined);
});

test('task center keeps the structured report after failure and redacts its details', () => {
  const center = new TaskCenter({ now: () => 1_000 });
  const task = center.begin({ document: 'C:\\Users\\alice\\paper\\main.tex', type: 'convert', stage: 'converting' });
  const report = buildErrorReport({
    operation: 'HTML conversion failed',
    error: new Error('Converting to HTML failed.\nconverter failed at C:\\Users\\alice\\paper\\main.tex token=ghp_abcdefghijklmnop1234567890'),
    root,
    file: 'main.tex',
    step: 'HTML conversion',
  });
  const failed = center.fail(task.id, report.message, undefined, { paths: [root], report });
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.errorReport?.kind, 'converter_failed');
  assert.equal(failed?.errorReport?.file, 'main.tex');
  assert.match(failed?.error ?? '', /HTML converter/);
  assert.ok(failed?.errorReport?.details);
  assert.match(failed?.errorReport?.details ?? '', /<path>|<redacted>/);
  assert.doesNotMatch(JSON.stringify(failed), /Users|alice|ghp_/);
  const listed = center.list().find(item => item.id === task.id);
  assert.equal(listed?.errorReport?.kind, 'converter_failed');
});
