import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProvingKeyPreparation } from '../../../src/proof/preparation.js';
import { PTAU_FILENAME } from '../../../src/proof/files.js';

test('preparation starts once, reports progress, and unblocks proving on success', async () => {
  const download = Promise.withResolvers();
  let builds = 0;
  const prep = createProvingKeyPreparation('/unused.zkey', { log() {}, async build(_, { onProgress }) {
    builds++;
    onProgress(42);
    await download.promise;
  } });
  assert.throws(prep.requireReady, /still being prepared \(0 %\)/);
  const first = prep.start();
  assert.equal(prep.start(), first);
  assert.equal(builds, 1);
  assert.throws(prep.requireReady, /still being prepared \(42 %\)/);
  const proving = prep.wait();
  download.resolve();
  await proving;
  assert.equal(prep.message(), null);
  assert.doesNotThrow(prep.requireReady);
});

test('preparation retries a bounded number of times and reports failure with a retry instruction', async () => {
  const logs = [];
  let builds = 0;
  const prep = createProvingKeyPreparation('/unused.zkey', { log: (...args) => logs.push(args.join(' ')), retryDelays: [0, 0], async build() {
    builds++;
    throw new Error('test download failed');
  } });
  await prep.start();
  assert.equal(builds, 3);
  assert.match(logs.join('\n'), /attempt 3\/3/);
  await assert.rejects(prep.wait(), /restart the DEX to retry/);
});

test('the real setup process preserves a corrupt cached download and refuses to publish a key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dex-proof-preparation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cache = join(dir, PTAU_FILENAME);
  await writeFile(cache, 'corrupt Powers of Tau file');
  const logs = [];
  const prep = createProvingKeyPreparation(join(dir, 'lockkey.zkey'), { log: (...args) => logs.push(args.join(' ')), retryDelays: [] });
  await prep.start();
  await assert.rejects(prep.wait(), /could not be prepared/);
  assert.match(logs.join('\n'), /Proof file hash mismatch/);
  assert.equal(await readFile(cache, 'utf8'), 'corrupt Powers of Tau file');
  assert.deepEqual(await readdir(dir), [PTAU_FILENAME]);
});
