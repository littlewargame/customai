#!/usr/bin/env node
// Fails when an AI in manifest.json has no integer version, when its version
// went down since the base branch, or when its file's contents changed since
// the base branch without its version going up.
// Exits 1 for a version problem, 2 when it can't compare against the base.
// Usage: node scripts/check-ai-versions.js [base]   (base defaults to origin/main)
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const base = process.argv[2] || 'origin/main';

class CantCompare extends Error {}

const git = (args, encoding = 'utf8') => {
  try {
    return execFileSync('git', args, {
      cwd: root, encoding, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
    });
  } catch (e) {
    if (e.code === 'ENOENT') throw new CantCompare('git is not installed or not on PATH');
    throw e;
  }
};
const gitSucceeds = args => {
  try {
    git(args);
    return true;
  } catch (e) {
    if (e instanceof CantCompare) throw e;
    return false;
  }
};

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

const problems = [];
const versioned = [];
for (const ai of manifest) {
  if (Number.isInteger(ai.version) && ai.version >= 1) versioned.push(ai);
  else problems.push(`${ai.name}: "version" must be a whole number of 1 or more`);
}

const findMergeBase = () => {
  if (!gitSucceeds(['rev-parse', '--verify', '--quiet', base + '^{commit}'])) {
    throw new CantCompare(`${base} is not a known commit (fetch it first, e.g. git fetch origin main)`);
  }
  try {
    return git(['merge-base', base, 'HEAD']).trim();
  } catch (e) {
    if (e instanceof CantCompare) throw e;
    throw new CantCompare(git(['rev-parse', '--is-shallow-repository']).trim() === 'true'
      ? 'this clone is shallow, so there is no common ancestor (run git fetch --unshallow)'
      : `${base} and HEAD have no common ancestor`);
  }
};

const readBaseManifest = mergeBase => {
  let text;
  try {
    text = git(['show', mergeBase + ':manifest.json']);
  } catch (e) {
    if (e instanceof CantCompare) throw e;
    throw new CantCompare(`manifest.json is missing at ${mergeBase.slice(0, 12)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new CantCompare(`manifest.json at ${mergeBase.slice(0, 12)} is not valid JSON (${e.message})`);
  }
  if (!Array.isArray(parsed)) {
    throw new CantCompare(`manifest.json at ${mergeBase.slice(0, 12)} is not a list of AIs`);
  }
  return parsed;
};

// The base file's contents, or null if the base has no such file.
const baseContents = (mergeBase, src) => {
  if (!gitSucceeds(['cat-file', '-e', `${mergeBase}:${src}`])) return null;
  return git(['show', `${mergeBase}:${src}`], 'buffer');
};

const compareWithBase = () => {
  const mergeBase = findMergeBase();
  const baseByName = new Map(readBaseManifest(mergeBase).map(ai => [ai.name, ai]));
  for (const ai of versioned) {
    const baseAi = baseByName.get(ai.name);
    if (baseAi === undefined) continue;
    // A missing version counts as 1.
    const baseVersion = baseAi.version ?? 1;
    if (ai.version < baseVersion) {
      problems.push(`${ai.name}: "version" went down from ${baseVersion} to ${ai.version}.`);
      continue;
    }
    if (ai.version > baseVersion) continue;
    let current;
    try {
      current = fs.readFileSync(path.join(root, ai.src));
    } catch (e) {
      problems.push(`${ai.name}: can't read ${ai.src} (${e.code || e.message})`);
      continue;
    }
    const before = typeof baseAi.src === 'string' ? baseContents(mergeBase, baseAi.src) : null;
    if (before === null || !before.equals(current)) {
      problems.push(`${ai.name}: ${ai.src} changed since ${base} but "version" is still ${ai.version}. Raise it.`);
    }
  }
};

let cantCompare = null;
try {
  compareWithBase();
} catch (e) {
  if (!(e instanceof CantCompare)) throw e;
  cantCompare = e.message;
}

if (problems.length) console.error(problems.join('\n'));
if (cantCompare) console.error(`Can't compare against ${base}: ${cantCompare}`);
if (problems.length) process.exit(1);
if (cantCompare) process.exit(2);
console.log(`AI versions OK against ${base}`);
