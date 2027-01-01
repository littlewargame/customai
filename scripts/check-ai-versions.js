#!/usr/bin/env node
// Fails when an AI in manifest.json has no integer version, or when its file
// changed since the base branch without its version going up.
// Usage: node scripts/check-ai-versions.js [base]   (base defaults to origin/main)
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const base = process.argv[2] || 'origin/main';
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const mergeBase = git('merge-base', base, 'HEAD').trim();
const baseManifest = JSON.parse(git('show', mergeBase + ':manifest.json'));
// A missing version counts as 1.
const baseVersions = new Map(baseManifest.map(ai => [ai.name, ai.version ?? 1]));

const fileChanged = src => {
  try {
    git('diff', '--quiet', mergeBase, '--', src);
    return false;
  } catch (e) {
    if (e.status === 1) return true;
    throw e;
  }
};

const problems = [];
for (const ai of manifest) {
  if (!Number.isInteger(ai.version) || ai.version < 1) {
    problems.push(`${ai.name}: "version" must be a whole number of 1 or more`);
    continue;
  }
  const baseVersion = baseVersions.get(ai.name);
  if (baseVersion === undefined || !fileChanged(ai.src)) continue;
  if (ai.version <= baseVersion) {
    problems.push(`${ai.name}: ${ai.src} changed but "version" is still ${ai.version}. ` +
      'Raise it, unless the change leaves how the AI plays the same.');
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`AI versions OK against ${base}`);
