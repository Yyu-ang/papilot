import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { renderWingetManifests, stableWindowsInstallers, WINGET_PACKAGE_ID } from '../scripts/prepare-winget.mts';
import {
  createGitHubClient,
  extractWingetPrVersion,
  formatWingetSummary,
  packageManifestPrefix,
  parseWingetPrUrl,
  planWingetSubmission,
  selectSupersededWingetPrs,
  submitWingetPackage,
  type WingetOpenPr,
} from '../scripts/winget-prs.mts';

test('WinGet packaging validates stable Windows installers and renders 1.10.0 manifests', () => {
  const tag = 'v0.14.1';
  const manifest = JSON.stringify({ version: '0.14.1' });
  const x64Digest = 'e'.repeat(64);
  const arm64Digest = 'a'.repeat(64);
  const release = {
    tagName: tag,
    isDraft: false,
    isPrerelease: false,
    publishedAt: '2026-11-23T15:59:04Z',
    assets: [
      {
        name: 'desktop.json',
        state: 'uploaded',
        size: 284,
        digest: 'sha256:' + createHash('sha256').update(manifest).digest('hex'),
      },
      {
        name: 'Papilot-0.14.1-win-x64.exe',
        state: 'uploaded',
        size: 220_346_650,
        digest: 'sha256:' + x64Digest,
      },
    ],
  };

  const x64Only = stableWindowsInstallers(tag, release, manifest);
  assert.deepEqual(x64Only, { version: '0.14.1', installers: [{ arch: 'x64', sha256: x64Digest }] });
  assert.throws(() => stableWindowsInstallers('v0.14.1-dev', release, manifest), /stable release tag/);
  assert.throws(() => stableWindowsInstallers(tag, { ...release, assets: release.assets.slice(0, 1) }, manifest), /win-x64.exe/);

  const x64Files = renderWingetManifests(x64Only.version, x64Only.installers);
  assert.deepEqual(Object.keys(x64Files).sort(), [
    `${WINGET_PACKAGE_ID}.installer.yaml`,
    `${WINGET_PACKAGE_ID}.locale.en-US.yaml`,
    `${WINGET_PACKAGE_ID}.yaml`,
  ]);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.yaml`], /^PackageVersion: 0\.14\.1$/m);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`], /^InstallerType: nullsoft$/m);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`], /^Scope: user$/m);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`], new RegExp(`InstallerSha256: ${'E'.repeat(64)}`));
  assert.match(
    x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`],
    /InstallerUrl: https:\/\/github\.com\/PapilotAI\/papilot\/releases\/download\/v0\.14\.1\/Papilot-0\.14\.1-win-x64\.exe/,
  );
  assert.doesNotMatch(x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`], /Architecture: arm64/);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.locale.en-US.yaml`], /^License: MIT$/m);

  const dualArchRelease = {
    ...release,
    assets: [
      ...release.assets,
      {
        name: 'Papilot-0.14.1-win-arm64.exe',
        state: 'uploaded',
        size: 215_000_000,
        digest: 'sha256:' + arm64Digest,
      },
    ],
  };
  const both = stableWindowsInstallers(tag, dualArchRelease, manifest);
  assert.deepEqual(both, {
    version: '0.14.1',
    installers: [
      { arch: 'x64', sha256: x64Digest },
      { arch: 'arm64', sha256: arm64Digest },
    ],
  });
  const dualFiles = renderWingetManifests(both.version, both.installers);
  assert.match(dualFiles[`${WINGET_PACKAGE_ID}.installer.yaml`], /Architecture: x64[\s\S]*Architecture: arm64/);
  assert.match(
    dualFiles[`${WINGET_PACKAGE_ID}.installer.yaml`],
    /InstallerUrl: https:\/\/github\.com\/PapilotAI\/papilot\/releases\/download\/v0\.14\.1\/Papilot-0\.14\.1-win-arm64\.exe/,
  );
  assert.match(dualFiles[`${WINGET_PACKAGE_ID}.installer.yaml`], new RegExp(`InstallerSha256: ${'A'.repeat(64)}`));

  assert.throws(
    () =>
      stableWindowsInstallers(
        tag,
        {
          ...release,
          assets: [
            ...release.assets,
            { name: 'Papilot-0.14.1-win-arm64.exe', state: 'starter', size: 0, digest: '' },
          ],
        },
        manifest,
      ),
    /win-arm64.exe/,
  );
  assert.throws(() => renderWingetManifests('0.14.1', []), /At least one Windows installer/);
  assert.throws(
    () =>
      renderWingetManifests('0.14.1', [
        { arch: 'x64', sha256: x64Digest },
        { arch: 'x64', sha256: x64Digest },
      ]),
    /Duplicate Windows architecture/,
  );
});

test('WinGet PR helpers extract versions, reject removals/cross-version renames, parse URLs, and plan submissions', () => {
  assert.equal(packageManifestPrefix(), 'manifests/p/PapilotAI/Papilot/');
  assert.throws(() => packageManifestPrefix('InvalidId'), /Invalid WinGet package identifier/);
  assert.throws(() => packageManifestPrefix('PapilotAI."Papilot"'), /Invalid WinGet package identifier/);
  assert.throws(() => packageManifestPrefix('PapilotAI.Papilot extra'), /Invalid WinGet package identifier/);

  assert.equal(
    extractWingetPrVersion([
      { filename: 'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.yaml', status: 'added' },
      { filename: 'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.installer.yaml', status: 'added' },
      { filename: 'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.locale.en-US.yaml', status: 'modified' },
    ]),
    '0.18.0',
  );
  assert.equal(extractWingetPrVersion([]), null);
  assert.equal(
    extractWingetPrVersion([
      { filename: 'manifests/p/PapilotAI/Papilot/0.14.1/PapilotAI.Papilot.yaml', status: 'removed' },
    ]),
    null,
  );
  assert.equal(
    extractWingetPrVersion([
      {
        filename: 'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.yaml',
        status: 'renamed',
        previous_filename: 'manifests/p/PapilotAI/Papilot/0.17.2/PapilotAI.Papilot.yaml',
      },
    ]),
    null,
  );
  assert.equal(
    extractWingetPrVersion([
      {
        filename: 'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.locale.en-US.yaml',
        status: 'renamed',
        previous_filename: 'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.locale.yaml',
      },
    ]),
    '0.18.0',
  );
  assert.equal(
    extractWingetPrVersion([
      'manifests/p/PapilotAI/Papilot/0.17.2/PapilotAI.Papilot.yaml',
      'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.yaml',
    ]),
    null,
  );
  assert.equal(
    extractWingetPrVersion([
      'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.yaml',
      'manifests/o/Other/App/1.0.0/Other.App.yaml',
    ]),
    null,
  );
  assert.equal(
    extractWingetPrVersion(['manifests/p/PapilotAI/Papilot/0.18.0/nested/PapilotAI.Papilot.yaml']),
    null,
  );
  assert.equal(
    extractWingetPrVersion(['manifests/p/PapilotAI/Papilot/0.18.0-beta.1/PapilotAI.Papilot.yaml']),
    null,
  );

  assert.deepEqual(
    parseWingetPrUrl(
      'Previous reference: https://github.com/microsoft/winget-pkgs/pull/491024\n' +
        'Pull request can be found here: https://github.com/microsoft/winget-pkgs/pull/509167\n',
    ),
    { number: 509167, url: 'https://github.com/microsoft/winget-pkgs/pull/509167' },
  );
  assert.equal(parseWingetPrUrl('Manifest validation succeeded: True'), null);

  const openPrs: WingetOpenPr[] = [
    { number: 491608, url: 'https://github.com/microsoft/winget-pkgs/pull/491608', version: '0.15.0' },
    { number: 491024, url: 'https://github.com/microsoft/winget-pkgs/pull/491024', version: '0.14.1' },
    { number: 507117, url: 'https://github.com/microsoft/winget-pkgs/pull/507117', version: '0.17.2' },
    { number: 507120, url: 'https://github.com/microsoft/winget-pkgs/pull/507120', version: '0.17.2' },
  ];

  assert.deepEqual(planWingetSubmission('0.18.0', openPrs), { action: 'submit' });
  assert.deepEqual(planWingetSubmission('0.17.2', openPrs), {
    action: 'skip',
    reason: 'already-open',
    existingPr: openPrs[3],
  });
  assert.deepEqual(planWingetSubmission('0.16.0', openPrs), {
    action: 'skip',
    reason: 'newer-open',
    existingPr: openPrs[3],
  });
  assert.throws(() => planWingetSubmission('0.18.0-rc.1', openPrs), /Invalid version/);
  assert.throws(() => selectSupersededWingetPrs('invalid', 509167, openPrs), /Invalid version/);
  assert.deepEqual(
    selectSupersededWingetPrs('0.18.0', 509167, [
      ...openPrs,
      { number: 509167, url: 'https://github.com/microsoft/winget-pkgs/pull/509167', version: '0.18.0' },
    ]),
    [openPrs[1], openPrs[0], openPrs[2], openPrs[3]],
  );
});

test('submitWingetPackage handles skip/self-heal, fresh submit, already-merged race, and failure paths', async () => {
  const existing: WingetOpenPr[] = [
    { number: 491024, url: 'https://github.com/microsoft/winget-pkgs/pull/491024', version: '0.14.1' },
    { number: 507117, url: 'https://github.com/microsoft/winget-pkgs/pull/507117', version: '0.17.2' },
  ];

  // already-open skips submit but cleans up lingering older superseded PRs
  let ranSubmit = false;
  const selfHealedClosed: Array<[number, number, string]> = [];
  const skippedSame = await submitWingetPackage({
    version: '0.17.2',
    client: {
      listOpenPackagePrs: async () => existing,
      closeSupersededPr: async (prNumber, replacementPrNumber, replacementVersion) => {
        selfHealedClosed.push([prNumber, replacementPrNumber, replacementVersion]);
        return 'closed';
      },
    },
    runSubmit: async () => {
      ranSubmit = true;
      return '';
    },
  });
  assert.equal(ranSubmit, false);
  assert.equal(skippedSame.status, 'skipped');
  assert.deepEqual(selfHealedClosed, [[491024, 507117, '0.17.2']]);
  assert.match(
    formatWingetSummary('0.17.2', skippedSame),
    /open PR already exists.*pull\/507117.*Closed superseded PR\(s\): #491024/,
  );

  // newer-open skips submit and does not close anything
  const skippedNewer = await submitWingetPackage({
    version: '0.16.0',
    client: {
      listOpenPackagePrs: async () => existing,
      closeSupersededPr: async () => {
        throw new Error('should not close when newer PR is open');
      },
    },
    runSubmit: async () => {
      throw new Error('should not submit when newer PR is open');
    },
  });
  assert.equal(skippedNewer.status, 'skipped');
  assert.equal(skippedNewer.reason, 'newer-open');
  assert.match(
    formatWingetSummary('0.16.0', skippedNewer),
    /newer version 0\.17\.2 already has an open PR.*pull\/507117/,
  );

  // clean submit with no open PRs
  const cleanSubmit = await submitWingetPackage({
    version: '0.18.0',
    client: {
      listOpenPackagePrs: async () => [],
      closeSupersededPr: async () => {
        throw new Error('no older PRs to close');
      },
    },
    runSubmit: async () => 'Pull request can be found here: https://github.com/microsoft/winget-pkgs/pull/509167\n',
  });
  assert.equal(cleanSubmit.status, 'submitted');
  assert.equal(
    formatWingetSummary('0.18.0', cleanSubmit),
    'Submitted PapilotAI.Papilot 0.18.0 to microsoft/winget-pkgs (https://github.com/microsoft/winget-pkgs/pull/509167).',
  );

  // submit with one already-merged PR, one closed PR, and one failed close
  const closedCalls: Array<[number, number, string]> = [];
  const warnings: string[] = [];
  const submitted = await submitWingetPackage({
    version: '0.18.0',
    client: {
      listOpenPackagePrs: async () => [
        ...existing,
        { number: 491608, url: 'https://github.com/microsoft/winget-pkgs/pull/491608', version: '0.15.0' },
      ],
      closeSupersededPr: async (prNumber, replacementPrNumber, replacementVersion) => {
        if (prNumber === 491024) {
          throw new Error('GitHub API PATCH failed (500): server error');
        }
        if (prNumber === 491608) {
          return 'already-merged';
        }
        closedCalls.push([prNumber, replacementPrNumber, replacementVersion]);
        return 'closed';
      },
    },
    runSubmit: async () => 'Pull request can be found here: https://github.com/microsoft/winget-pkgs/pull/509167\n',
    warn: (message) => warnings.push(message),
  });
  assert.equal(submitted.status, 'submitted');
  assert.deepEqual(closedCalls, [[507117, 509167, '0.18.0']]);
  assert.equal(submitted.closedPrs.length, 1);
  assert.equal(submitted.failedClosures.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(
    formatWingetSummary('0.18.0', submitted),
    /Submitted PapilotAI\.Papilot 0\.18\.0.*pull\/509167.*Closed superseded PR\(s\): #507117.*Failed to close superseded PR\(s\): #491024/,
  );

  // failed submit closes nothing
  let closedAfterFailure = false;
  await assert.rejects(
    () =>
      submitWingetPackage({
        version: '0.18.0',
        client: {
          listOpenPackagePrs: async () => existing,
          closeSupersededPr: async () => {
            closedAfterFailure = true;
            return 'closed';
          },
        },
        runSubmit: async () => {
          throw new Error('wingetcreate failed');
        },
      }),
    /wingetcreate failed/,
  );
  assert.equal(closedAfterFailure, false);

  // missing PR URL warns and skips closing
  const missingUrlWarnings: string[] = [];
  const missingUrlResult = await submitWingetPackage({
    version: '0.18.0',
    client: {
      listOpenPackagePrs: async () => existing,
      closeSupersededPr: async () => {
        throw new Error('should not close when PR URL is missing');
      },
    },
    runSubmit: async () => 'Submitted successfully without URL',
    warn: (message) => missingUrlWarnings.push(message),
  });
  assert.equal(missingUrlResult.status, 'submitted');
  assert.equal(missingUrlResult.submittedPr, null);
  assert.equal(missingUrlWarnings.length, 1);
  assert.match(formatWingetSummary('0.18.0', missingUrlResult), /PR URL not detected.*skipped superseded PR cleanup/);
});

test('createGitHubClient paginates search, rejects incomplete results, handles 200 merged PRs and comment failures', async () => {
  assert.throws(() => createGitHubClient(''), /WINGET_CREATE_GITHUB_TOKEN is required/);

  const requests: Array<{ method: string; url: string; body?: string; headers?: HeadersInit }> = [];
  const clientWarnings: string[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    requests.push({ method, url, body, headers: init?.headers });

    if (url === 'https://api.github.com/user') {
      return new Response(JSON.stringify({ login: 'Cu1ch3n' }), { status: 200 });
    }
    if (url.startsWith('https://api.github.com/search/issues?')) {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('q'), 'repo:microsoft/winget-pkgs is:pr is:open author:Cu1ch3n "PapilotAI.Papilot"');
      const page = Number(parsed.searchParams.get('page'));
      if (page === 1) {
        const filler = Array.from({ length: 95 }, (_, idx) => ({
          number: 900000 + idx,
          html_url: `https://github.com/microsoft/winget-pkgs/pull/${900000 + idx}`,
          state: 'closed',
          pull_request: {},
          user: { login: 'cu1ch3n' },
        }));
        return new Response(
          JSON.stringify({
            total_count: 101,
            incomplete_results: false,
            items: [
              {
                number: 507117,
                html_url: 'https://github.com/microsoft/winget-pkgs/pull/507117',
                state: 'open',
                pull_request: {},
                user: { login: 'cu1ch3n' },
              },
              {
                number: 507998,
                html_url: 'https://github.com/microsoft/winget-pkgs/issues/507998',
                state: 'open',
                user: { login: 'cu1ch3n' },
              },
              {
                number: 507999,
                html_url: 'https://github.com/microsoft/winget-pkgs/pull/507999',
                state: 'open',
                pull_request: {},
                user: { login: 'someone-else' },
              },
              {
                number: 508000,
                html_url: 'https://github.com/microsoft/winget-pkgs/pull/508000',
                state: 'open',
                pull_request: {},
                user: { login: 'cu1ch3n' },
              },
              {
                number: 508001,
                html_url: 'https://github.com/microsoft/winget-pkgs/pull/508001',
                state: 'open',
                pull_request: {},
                user: { login: 'cu1ch3n' },
              },
              ...filler,
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          total_count: 101,
          incomplete_results: false,
          items: [
            {
              number: 508002,
              html_url: 'https://github.com/microsoft/winget-pkgs/pull/508002',
              state: 'open',
              pull_request: {},
              user: { login: 'cu1ch3n' },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes('/pulls/507117/files')) {
      return new Response(
        JSON.stringify([
          { filename: 'manifests/p/PapilotAI/Papilot/0.17.2/PapilotAI.Papilot.yaml', status: 'added' },
          { filename: 'manifests/p/PapilotAI/Papilot/0.17.2/PapilotAI.Papilot.installer.yaml', status: 'added' },
        ]),
        { status: 200 },
      );
    }
    if (url.includes('/pulls/508000/files')) {
      return new Response(
        JSON.stringify([{ filename: 'manifests/p/PapilotAI/Papilot/0.14.1/PapilotAI.Papilot.yaml', status: 'removed' }]),
        { status: 200 },
      );
    }
    if (url.includes('/pulls/508001/files')) {
      return new Response(
        JSON.stringify(
          Array.from({ length: 100 }, (_, i) => ({
            filename: `manifests/p/PapilotAI/Papilot/0.17.0/file-${i}.yaml`,
            status: 'added',
          })),
        ),
        { status: 200 },
      );
    }
    if (url.includes('/pulls/508002/files')) {
      return new Response(
        JSON.stringify([{ filename: 'manifests/p/PapilotAI/Papilot/0.16.0/PapilotAI.Papilot.yaml', status: 'added' }]),
        { status: 200 },
      );
    }
    if (url.endsWith('/pulls/507117') && method === 'PATCH') {
      return new Response(JSON.stringify({ state: 'closed', merged: false, merged_at: null }), { status: 200 });
    }
    if (url.endsWith('/issues/507117/comments') && method === 'POST') {
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    }
    if (url.endsWith('/pulls/491024') && method === 'PATCH') {
      return new Response(JSON.stringify({ state: 'closed', merged: true, merged_at: '2026-12-17T08:00:00Z' }), {
        status: 200,
      });
    }
    if (url.endsWith('/pulls/508002') && method === 'PATCH') {
      return new Response(JSON.stringify({ state: 'closed', merged: false, merged_at: null }), { status: 200 });
    }
    if (url.endsWith('/issues/508002/comments') && method === 'POST') {
      return new Response('rate limited', { status: 503 });
    }
    return new Response(`unexpected request: ${method} ${url}`, { status: 500 });
  };

  const client = createGitHubClient('test-token', {
    fetchImpl: fakeFetch,
    retryDelayMs: 0,
    warn: (message) => clientWarnings.push(message),
  });
  const openPrs = await client.listOpenPackagePrs();
  assert.deepEqual(openPrs, [
    { number: 507117, url: 'https://github.com/microsoft/winget-pkgs/pull/507117', version: '0.17.2' },
    { number: 508002, url: 'https://github.com/microsoft/winget-pkgs/pull/508002', version: '0.16.0' },
  ]);
  const firstHeaders = new Headers(requests[0].headers);
  assert.equal(firstHeaders.get('Authorization'), 'Bearer test-token');
  assert.equal(firstHeaders.get('X-GitHub-Api-Version'), '2022-11-28');

  // Normal close: PATCH then comment
  assert.equal(await client.closeSupersededPr(507117, 509167, '0.18.0'), 'closed');
  const closeRequests = requests.slice(-2);
  assert.equal(closeRequests[0].method, 'PATCH');
  assert.equal(closeRequests[1].method, 'POST');
  assert.deepEqual(JSON.parse(closeRequests[1].body ?? '{}'), {
    body: 'Superseded by #509167 (0.18.0).',
  });

  // 200 OK already-merged PR: returns already-merged and does NOT post comment
  const beforeMergedCheck = requests.length;
  assert.equal(await client.closeSupersededPr(491024, 509167, '0.18.0'), 'already-merged');
  assert.equal(requests.length, beforeMergedCheck + 1);

  // PATCH succeeds but comment fails: warns and still returns closed
  assert.equal(await client.closeSupersededPr(508002, 509167, '0.18.0'), 'closed');
  assert.equal(clientWarnings.length, 1);
  assert.match(clientWarnings[0], /#508002.*failed to post superseding comment/);

  // incomplete_results retries once then fails closed
  let searchAttempts = 0;
  const incompleteClient = createGitHubClient('test-token', {
    retryDelayMs: 0,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ login: 'cu1ch3n' }), { status: 200 });
      }
      searchAttempts++;
      return new Response(JSON.stringify({ total_count: 1, incomplete_results: true, items: [] }), { status: 200 });
    },
  });
  await assert.rejects(() => incompleteClient.listOpenPackagePrs(), /incomplete results/);
  assert.equal(searchAttempts, 2);
});
