import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PTAU_FILENAME } from './files.js';

async function buildProvingKey(path, { signal, onProgress }) {
  const suffix = `.${randomUUID()}.tmp`;
  // snarkjs starts its own worker threads. Run its normal entry point in a separate process with no wallet passwords.
  const script = fileURLToPath(new URL('../../bin/proof-setup.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, '--out', path], {
    env: { DEX_PROOF_SETUP_SUFFIX: suffix }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
  });
  const terminate = () => { child.kill(); };
  signal.addEventListener('abort', terminate, { once: true });
  try {
    await new Promise((resolve, reject) => {
      let failure;
      child.on('message', ({ error, percent }) => {
        if (error) failure = new Error(error);
        else onProgress(percent);
      });
      child.once('error', error => { failure = error; });
      child.once('close', (code, signal) => {
        if (failure || code !== 0) reject(failure ?? new Error(`Proof setup process exited (${signal ?? code})`));
        else resolve();
      });
    });
  } finally {
    signal.removeEventListener('abort', terminate);
    await Promise.all([path, join(dirname(path), PTAU_FILENAME)].map(file => rm(file + suffix, { force: true })));
  }
}

export function createProvingKeyPreparation(path, { log, build = buildProvingKey, retryDelays = [5000, 10000] }) {
  const abort = new AbortController();
  const finished = Promise.withResolvers();
  let task, ready = false, failed = false, percent = 0;
  const message = () => {
    if (ready) return null;
    if (failed) return 'The proving key could not be prepared. See the trader log and restart the DEX to retry.';
    return `The proving key is still being prepared (${percent} %).`;
  };
  const requireReady = () => { const reason = message(); if (reason) throw new Error(reason); };

  async function prepare() {
    const attempts = retryDelays.length + 1;
    for (let attempt = 0; attempt < attempts && !abort.signal.aborted; attempt++) {
      let logged = 0;
      percent = 0;
      log(`Preparing the proving key (attempt ${attempt + 1}/${attempts})`);
      try {
        await build(path, { signal: abort.signal, onProgress: value => {
          percent = value;
          if (percent >= logged + 10 || percent >= 92) { log(message()); logged = percent; }
        } });
        if (!abort.signal.aborted) { ready = true; log('Proving key verified and ready'); }
        return;
      } catch (error) {
        if (abort.signal.aborted) return;
        log('Proving key preparation failed:', error.message);
        if (attempt + 1 === attempts) { failed = true; log(message()); }
        else await delay(retryDelays[attempt], null, { signal: abort.signal }).catch(() => {});
      }
    }
  }

  return {
    message, requireReady,
    async wait() { await finished.promise; requireReady(); },
    start() { return task ??= prepare().finally(finished.resolve); },
    async stop() { abort.abort(); finished.resolve(); await task; },
  };
}
