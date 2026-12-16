#!/usr/bin/env node
// Downloads and SHA-256 verifies every platform archive pinned in
// bin/git-distribution.json so they can be uploaded directly to Papilot's CDN.
//
// Usage:
//   node scripts/sync-git-cdn.mjs [output-dir]
//
// Upload the resulting directory to e.g. https://cdn.papilot.ai/tools/git/<version>/
// and add that base URL to "mirrors" in bin/git-distribution.json.

import fs from 'node:fs';
import path from 'node:path';
import { GIT_DISTRIBUTION, downloadGitArchive } from '../bin/git-assets.mjs';

const outDir = path.resolve(process.argv[2] || path.join('.cache', 'git-cdn', GIT_DISTRIBUTION.version));
fs.mkdirSync(outDir, { recursive: true });

for (const key of Object.keys(GIT_DISTRIBUTION.assets)) {
  const [platform, arch] = key.split('-');
  const asset = GIT_DISTRIBUTION.assets[key];
  const target = path.join(outDir, asset.name);
  process.stdout.write(`Syncing ${key} (${asset.name})... `);
  const { bytes, fromCache } = await downloadGitArchive({
    platform,
    arch,
    cacheDir: outDir,
    urls: [`https://github.com/${GIT_DISTRIBUTION.repository}/releases/download/${GIT_DISTRIBUTION.version}/${asset.name}`],
  });
  if (!fromCache) fs.writeFileSync(target, bytes);
  console.log(`${(bytes.length / 1048576).toFixed(1)} MB (${fromCache ? 'verified cache' : 'downloaded'})`);
}

console.log(`\nAll ${Object.keys(GIT_DISTRIBUTION.assets).length} verified archives are ready in ${outDir}`);
console.log(`Upload them under a base URL (e.g. https://cdn.papilot.ai/tools/git/${GIT_DISTRIBUTION.version}) and add it to "mirrors" in bin/git-distribution.json.`);
