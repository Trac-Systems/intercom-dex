#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';

const [version, ...extra] = process.argv.slice(2);
const number = '(?:0|[1-9][0-9]*)';
const prerelease = '(?:' + number + '|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const build = '[0-9A-Za-z-]+';
const semver = new RegExp('^' + number + '(?:\\.' + number + '){2}' +
  '(?:-' + prerelease + '(?:\\.' + prerelease + ')*)?' +
  '(?:\\+' + build + '(?:\\.' + build + ')*)?(?![\\s\\S])');
if (!version || extra.length || !semver.test(version)) {
  console.error('Usage: node scripts/agenthub-release-assets.mjs <version>');
  process.exit(2);
}

const path = new URL('../agenthub.json', import.meta.url);
const manifest = JSON.parse(readFileSync(path, 'utf8'));
manifest.version = version;
manifest.source.tag = 'v' + version;
manifest.source.sha256 = 'TO_BE_FILLED_BY_REGISTRY_BUILD';
writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');

console.log('From the repository root, after creating the tagged release, run:');
console.log(`gh release upload ${manifest.source.tag} agenthub.json --repo ${manifest.source.repo}`);
