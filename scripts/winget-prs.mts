import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { WINGET_PACKAGE_ID } from './prepare-winget.mts';
import { compareSemver } from './stable-release.mts';

export const WINGET_PKGS_REPO = 'microsoft/winget-pkgs';
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const MAX_SEARCH_PAGES = 10;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;

export interface WingetPullRequestFile {
  filename: string;
  status?: string;
  previous_filename?: string;
}

export interface WingetOpenPr {
  number: number;
  url: string;
  version: string;
}

export type WingetSubmissionPlan =
  | { action: 'skip'; reason: 'already-open' | 'newer-open'; existingPr: WingetOpenPr }
  | { action: 'submit' };

export type WingetCloseOutcome = 'closed' | 'already-merged';

export interface WingetFailedClosure {
  pr: WingetOpenPr;
  error: string;
}

export type WingetSubmissionResult =
  | {
      status: 'skipped';
      reason: 'already-open' | 'newer-open';
      existingPr: WingetOpenPr;
      closedPrs: WingetOpenPr[];
      failedClosures: WingetFailedClosure[];
    }
  | {
      status: 'submitted';
      submittedPr: { number: number; url: string } | null;
      closedPrs: WingetOpenPr[];
      failedClosures: WingetFailedClosure[];
    };

export interface WingetGitHubClient {
  listOpenPackagePrs(packageId?: string): Promise<WingetOpenPr[]>;
  closeSupersededPr(
    prNumber: number,
    replacementPrNumber: number,
    replacementVersion: string,
  ): Promise<WingetCloseOutcome>;
}

export interface WingetGitHubClientOptions {
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  retryDelayMs?: number;
  warn?: (message: string) => void;
}

export function packageManifestPrefix(packageId = WINGET_PACKAGE_ID) {
  const segments = packageId.split('.');
  if (segments.length < 2 || segments.some((segment) => !segment || /[\\/\s"']/.test(segment))) {
    throw new Error(`Invalid WinGet package identifier: ${packageId}`);
  }
  return `manifests/${segments[0][0].toLowerCase()}/${segments.join('/')}/`;
}

export function extractWingetPrVersion(
  files: readonly (string | WingetPullRequestFile)[],
  packageId = WINGET_PACKAGE_ID,
): string | null {
  if (!files.length) return null;
  const prefix = packageManifestPrefix(packageId);
  const versionFromPath = (filePath: string) => {
    if (!filePath.startsWith(prefix)) return null;
    const remainder = filePath.slice(prefix.length);
    const parts = remainder.split('/');
    if (parts.length !== 2 || !parts[1] || !SEMVER_RE.test(parts[0])) return null;
    return parts[0];
  };

  let version: string | null = null;
  for (const entry of files) {
    const filePath = typeof entry === 'string' ? entry : entry.filename;
    if (typeof entry !== 'string' && entry.status === 'removed') return null;
    const current = versionFromPath(filePath);
    if (!current) return null;
    if (typeof entry !== 'string' && entry.previous_filename) {
      if (versionFromPath(entry.previous_filename) !== current) return null;
    }
    if (version === null) {
      version = current;
    } else if (version !== current) {
      return null;
    }
  }
  return version;
}

export function parseWingetPrUrl(output: string): { number: number; url: string } | null {
  const matches = [...output.matchAll(/https:\/\/github\.com\/microsoft\/winget-pkgs\/pull\/(\d+)/gi)];
  const last = matches.at(-1);
  if (!last) return null;
  const number = Number(last[1]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { number, url: `https://github.com/${WINGET_PKGS_REPO}/pull/${number}` };
}

export function planWingetSubmission(targetVersion: string, openPrs: readonly WingetOpenPr[]): WingetSubmissionPlan {
  if (!SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid version: ${targetVersion}`);
  }
  const byHighestVersion = [...openPrs].sort(
    (a, b) => compareSemver(b.version, a.version) || b.number - a.number,
  );
  const sameVersion = byHighestVersion.find((pr) => compareSemver(pr.version, targetVersion) === 0);
  if (sameVersion) {
    return { action: 'skip', reason: 'already-open', existingPr: sameVersion };
  }
  const newerVersion = byHighestVersion.find((pr) => compareSemver(pr.version, targetVersion) > 0);
  if (newerVersion) {
    return { action: 'skip', reason: 'newer-open', existingPr: newerVersion };
  }
  return { action: 'submit' };
}

export function selectSupersededWingetPrs(
  targetVersion: string,
  currentPrNumber: number,
  openPrs: readonly WingetOpenPr[],
): WingetOpenPr[] {
  if (!SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid version: ${targetVersion}`);
  }
  return openPrs
    .filter((pr) => pr.number !== currentPrNumber && compareSemver(pr.version, targetVersion) < 0)
    .sort((a, b) => a.number - b.number);
}

export function createGitHubClient(
  token: string,
  options: WingetGitHubClientOptions = {},
): WingetGitHubClient {
  if (!token) {
    throw new Error('WINGET_CREATE_GITHUB_TOKEN is required.');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const warn = options.warn ?? ((message: string) => console.warn(`::warning::${message}`));

  async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const response = await fetchImpl(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(requestTimeoutMs),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'papilot-winget-release',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim().slice(0, 300);
      throw new Error(`GitHub API ${init.method ?? 'GET'} ${url} failed (${response.status}): ${detail}`);
    }
    return (await response.json()) as T;
  }

  return {
    async listOpenPackagePrs(packageId = WINGET_PACKAGE_ID) {
      packageManifestPrefix(packageId);
      const viewer = await requestJson<{ login: string }>('https://api.github.com/user');
      if (!viewer.login) {
        throw new Error('Could not resolve GitHub login for WinGet token.');
      }

      type SearchItem = {
        number: number;
        html_url: string;
        state: string;
        pull_request?: unknown;
        user?: { login?: string };
      };
      type SearchResponse = {
        total_count?: number;
        incomplete_results?: boolean;
        items?: SearchItem[];
      };

      const query = `repo:${WINGET_PKGS_REPO} is:pr is:open author:${viewer.login} "${packageId}"`;
      const allItems: SearchItem[] = [];
      for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
        const searchUrl = `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=100&page=${page}`;
        let search = await requestJson<SearchResponse>(searchUrl);
        if (search.incomplete_results) {
          if (retryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          }
          search = await requestJson<SearchResponse>(searchUrl);
          if (search.incomplete_results) {
            throw new Error('GitHub search returned incomplete results for open WinGet PRs.');
          }
        }
        const pageItems = search.items ?? [];
        allItems.push(...pageItems);
        const totalCount = search.total_count ?? allItems.length;
        if (pageItems.length < 100 || allItems.length >= totalCount) {
          break;
        }
        if (page === MAX_SEARCH_PAGES) {
          throw new Error(`GitHub search results for open WinGet PRs exceeded ${MAX_SEARCH_PAGES * 100} items.`);
        }
      }

      const openPrs: WingetOpenPr[] = [];
      const seenPrNumbers = new Set<number>();
      for (const item of allItems) {
        if (
          seenPrNumbers.has(item.number) ||
          item.state !== 'open' ||
          !item.pull_request ||
          item.user?.login?.toLowerCase() !== viewer.login.toLowerCase()
        ) {
          continue;
        }
        seenPrNumbers.add(item.number);
        const files = await requestJson<WingetPullRequestFile[]>(
          `https://api.github.com/repos/${WINGET_PKGS_REPO}/pulls/${item.number}/files?per_page=100`,
        );
        if (files.length >= 100) continue;
        const version = extractWingetPrVersion(files, packageId);
        if (!version) continue;
        openPrs.push({ number: item.number, url: item.html_url, version });
      }
      return openPrs;
    },

    async closeSupersededPr(prNumber: number, replacementPrNumber: number, replacementVersion: string) {
      const patched = await requestJson<{ merged?: boolean; merged_at?: string | null }>(
        `https://api.github.com/repos/${WINGET_PKGS_REPO}/pulls/${prNumber}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ state: 'closed' }),
        },
      );
      if (patched.merged === true || Boolean(patched.merged_at)) {
        return 'already-merged';
      }
      try {
        await requestJson(`https://api.github.com/repos/${WINGET_PKGS_REPO}/issues/${prNumber}/comments`, {
          method: 'POST',
          body: JSON.stringify({ body: `Superseded by #${replacementPrNumber} (${replacementVersion}).` }),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warn(`Closed superseded WinGet PR #${prNumber}, but failed to post superseding comment: ${message}`);
      }
      return 'closed';
    },
  };
}

export async function submitWingetPackage(options: {
  version: string;
  client: WingetGitHubClient;
  runSubmit: () => Promise<string>;
  packageId?: string;
  warn?: (message: string) => void;
}): Promise<WingetSubmissionResult> {
  const packageId = options.packageId ?? WINGET_PACKAGE_ID;
  const warn = options.warn ?? ((message: string) => console.warn(`::warning::${message}`));
  const openPrs = await options.client.listOpenPackagePrs(packageId);
  const plan = planWingetSubmission(options.version, openPrs);

  const closeOlderPrs = async (replacementPrNumber: number) => {
    const superseded = selectSupersededWingetPrs(options.version, replacementPrNumber, openPrs);
    const closedPrs: WingetOpenPr[] = [];
    const failedClosures: WingetFailedClosure[] = [];
    for (const pr of superseded) {
      try {
        const outcome = await options.client.closeSupersededPr(pr.number, replacementPrNumber, options.version);
        if (outcome === 'closed') {
          closedPrs.push(pr);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warn(`Failed to close superseded WinGet PR #${pr.number}: ${message}`);
        failedClosures.push({ pr, error: message });
      }
    }
    return { closedPrs, failedClosures };
  };

  if (plan.action === 'skip') {
    const { closedPrs, failedClosures } =
      plan.reason === 'already-open'
        ? await closeOlderPrs(plan.existingPr.number)
        : { closedPrs: [], failedClosures: [] };
    return {
      status: 'skipped',
      reason: plan.reason,
      existingPr: plan.existingPr,
      closedPrs,
      failedClosures,
    };
  }

  const submitOutput = await options.runSubmit();
  const submittedPr = parseWingetPrUrl(submitOutput);
  if (!submittedPr) {
    warn(`Submitted ${packageId} ${options.version}, but could not detect the PR URL; skipped closing superseded PRs.`);
    return { status: 'submitted', submittedPr: null, closedPrs: [], failedClosures: [] };
  }

  const { closedPrs, failedClosures } = await closeOlderPrs(submittedPr.number);
  return { status: 'submitted', submittedPr, closedPrs, failedClosures };
}

export function formatWingetSummary(
  version: string,
  result: WingetSubmissionResult,
  packageId = WINGET_PACKAGE_ID,
) {
  const parts: string[] = [];
  if (result.status === 'skipped') {
    if (result.reason === 'already-open') {
      parts.push(`Skipped WinGet submission for ${packageId} ${version}: open PR already exists (${result.existingPr.url}).`);
    } else {
      parts.push(
        `Skipped WinGet submission for ${packageId} ${version}: newer version ${result.existingPr.version} already has an open PR (${result.existingPr.url}).`,
      );
    }
  } else if (!result.submittedPr) {
    return `Submitted ${packageId} ${version} to ${WINGET_PKGS_REPO} (PR URL not detected in wingetcreate output; skipped superseded PR cleanup).`;
  } else {
    parts.push(`Submitted ${packageId} ${version} to ${WINGET_PKGS_REPO} (${result.submittedPr.url}).`);
  }
  if (result.closedPrs.length) {
    const numbers = result.closedPrs.map((pr) => `#${pr.number}`).join(', ');
    parts.push(`Closed superseded PR(s): ${numbers}.`);
  }
  if (result.failedClosures.length) {
    const numbers = result.failedClosures.map(({ pr }) => `#${pr.number}`).join(', ');
    parts.push(`Failed to close superseded PR(s): ${numbers}.`);
  }
  return parts.join(' ');
}

function runWingetCreate(exePath: string, manifestsDir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(exePath, ['submit', '--no-open', manifestsDir], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let output = '';
    child.stdout.on('data', (text: string) => {
      output += text;
      process.stdout.write(text);
    });
    child.stderr.on('data', (text: string) => {
      output += text;
      process.stderr.write(text);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve(output);
      } else {
        reject(new Error(`wingetcreate submit exited with ${code !== null ? `code ${code}` : `signal ${signal ?? 'null'}`}`));
      }
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, version, exePath, manifestsDir] = process.argv.slice(2);
  if (command !== 'submit' || !version || !exePath || !manifestsDir) {
    throw new Error('Usage: node scripts/winget-prs.mts submit <version> <wingetcreate-path> <manifests-dir>');
  }
  const token = process.env.WINGET_CREATE_GITHUB_TOKEN ?? '';
  const client = createGitHubClient(token);
  const result = await submitWingetPackage({
    version,
    client,
    runSubmit: () => runWingetCreate(exePath, manifestsDir),
  });
  const summary = formatWingetSummary(version, result);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
}
