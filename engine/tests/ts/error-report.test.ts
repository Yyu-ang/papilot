import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildErrorReport, formatErrorReport } from '../../src/core/error-report.ts';
import { ErrorReportView } from '../../src/web/ErrorReport.tsx';

describe('ErrorReportView', () => {
  it('renders cause, file, next action and copyable technical details without private paths', () => {
    const report = buildErrorReport({
      operation: 'HTML conversion failed',
      error: new Error('Converting to HTML failed.\nconverter failed at C:\\Users\\alice\\paper\\main.tex token=ghp_abcdefghijklmnop1234567890'),
      root: 'C:\\Users\\alice\\paper',
      file: 'main.tex',
      step: 'HTML conversion',
    });
    const html = renderToStaticMarkup(createElement(ErrorReportView, { report }));
    expect(html).toContain('class="error-report"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('HTML conversion failed');
    expect(html).toContain('main.tex');
    expect(html).toContain('HTML converter');
    expect(html).toContain('Next step');
    expect(html).toContain('Technical details');
    expect(html).toContain('Copy details');
    expect(html).not.toMatch(/Users|alice|ghp_/);
    const text = formatErrorReport(report);
    expect(text).toContain('File: main.tex');
    expect(text).toContain('Step: HTML conversion');
    expect(text).toContain('Next: ');
    expect(text).toMatch(/<path>|<redacted>/);
    expect(text).not.toContain('{file}');
  });
});
