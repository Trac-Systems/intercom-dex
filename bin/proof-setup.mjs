#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { plonk, zKey } from 'snarkjs';
import { stableJSON } from '../src/core/canonical.js';
import { exitAfterOutput } from '../src/lifecycle/stdio.js';
import { checkProofFiles } from '../src/proof/lockproof.js';
import { PROOF_FILES, ZKEY_SHA256, PTAU_BLAKE2B, PTAU_URL, PTAU_FILENAME, checkFileHash } from '../src/proof/files.js';

const exists = async path => { try { await access(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
const managed = process.connected && /^\.[\da-f-]{36}\.tmp$/.test(process.env.DEX_PROOF_SETUP_SUFFIX ?? '');
const suffix = managed ? process.env.DEX_PROOF_SETUP_SUFFIX : `.${randomUUID()}.tmp`;
const progress = percent => { if (managed && process.connected) process.send({ percent }); };
const parentGone = () => { void exitAfterOutput(1); };
if (managed) process.once('disconnect', parentGone);
let temporary, wroteTemporary = false;
async function setup() {
  const { values } = parseArgs({ options: { out: { type: 'string' }, ptau: { type: 'string' } } });
  if (!values.out || !isAbsolute(values.out) || (values.ptau !== undefined && !isAbsolute(values.ptau))) {
    throw new Error('Usage: node bin/proof-setup.mjs --out <absolute zkey path> [--ptau <absolute path>]');
  }
  if (await exists(values.out)) {
    if (!managed) throw new Error('Output already exists; choose a new path');
    await checkProofFiles({ zkeyPath: values.out });
    return;
  }
  await checkProofFiles();
  await mkdir(dirname(values.out), { recursive: true, mode: 0o700 });
  const ptau = values.ptau ?? join(dirname(values.out), PTAU_FILENAME);
  if (!values.ptau && !await exists(ptau)) {
    temporary = ptau + suffix;
    const response = await fetch(PTAU_URL, { signal: AbortSignal.timeout(15 * 60 * 1000) });
    if (!response.ok || !response.body) throw new Error(`Powers of Tau download failed (${response.status})`);
    const length = Number(response.headers.get('content-length')) || 300 * 1024 ** 2;
    let bytes = 0, last = 0;
    const meter = new Transform({ transform(chunk, _, callback) {
      bytes += chunk.length;
      const percent = Math.min(90, Math.floor(90 * bytes / length));
      if (percent > last) { last = percent; progress(percent); }
      callback(null, chunk);
    } });
    const file = createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true });
    file.once('open', () => { wroteTemporary = true; });
    await pipeline(Readable.fromWeb(response.body), meter, file);
    await checkFileHash(temporary, PTAU_BLAKE2B, 'blake2b512');
    // Publish atomically without overwriting a file another invocation created.
    try { await link(temporary, ptau); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    await unlink(temporary);
    temporary = undefined;
    wroteTemporary = false;
  }
  progress(92);
  await checkFileHash(ptau, PTAU_BLAKE2B, 'blake2b512');
  progress(95);
  temporary = values.out + suffix;
  const output = await open(temporary, 'wx', 0o600);
  wroteTemporary = true;
  await output.close();
  await plonk.setup(PROOF_FILES.r1cs.path, ptau, temporary);
  progress(98);
  await checkFileHash(temporary, ZKEY_SHA256);
  const exported = await zKey.exportVerificationKey(temporary);
  if (stableJSON(exported) !== stableJSON(JSON.parse(await readFile(PROOF_FILES.vkey.path, 'utf8')))) {
    throw new Error('Exported verification key mismatch');
  }
  const verified = await open(temporary, 'r+');
  try { await verified.sync(); } finally { await verified.close(); }
  try { await link(temporary, values.out); }
  catch (error) {
    if (!managed || error.code !== 'EEXIST') throw error;
    await checkFileHash(values.out, ZKEY_SHA256);
  }
  await unlink(temporary);
  temporary = undefined;
  wroteTemporary = false;
  if (!managed) console.log(`Verified proving key: ${values.out}\nThe Powers of Tau file may now be deleted: ${ptau}`);
}
try {
  await setup();
} catch (error) {
  if (managed && process.connected) process.send({ error: error.message });
  else console.error(error.message);
  process.exitCode = 1;
} finally {
  try {
    if (wroteTemporary) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await globalThis.curve_bn128?.terminate();
  } finally {
    process.off('disconnect', parentGone);
    if (managed && process.connected) process.disconnect();
  }
}
