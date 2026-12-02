import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function fixture(t) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'dex-cli-output-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const configFile = join(dataDir, 'trader.json');
  const tokenFile = join(dataDir, 'token');
  const preload = join(dataDir, 'control.mjs');
  const id = 'test-dex';
  const pid = process.pid;
  const trades = Array.from({ length: 120 }, (_, index) => ({ index, detail: 'x'.repeat(3_000) }));
  writeFileSync(tokenFile, 'test-token', { mode: 0o600 });
  writeFileSync(configFile, JSON.stringify({ role: 'trader', dataDir, control: { port: 12345, tokenFile } }));
  writeFileSync(join(dataDir, 'dex.pid'), JSON.stringify({ id, pid, peerPid: pid, traderPid: pid, phase: 'running' }));
  writeFileSync(preload, `
    const trades = Array.from({ length: 120 }, (_, index) => ({ index, detail: 'x'.repeat(3_000) }));
    globalThis.fetch = async (url, request) => {
      if (request.headers.authorization === 'Bearer test-token') {
        if (url === 'http://127.0.0.1:12345/lifecycle') {
          return Response.json({ id: ${JSON.stringify(id)}, pid: ${pid}, dataDir: ${JSON.stringify(dataDir)}, trades });
        }
        if (url === 'http://127.0.0.1:12345/stake') {
          return Response.json({ error: 'Test failure', trades }, { status: 500 });
        }
      }
      throw new Error('Unexpected control request');
    };
  `);
  const run = (...args) => spawnSync(process.execPath, ['--import', preload, 'bin/dex.mjs', ...args, '--config', configFile],
    { encoding: 'utf8', timeout: 15_000 });
  return { run, trades };
}

test('DEX status writes the entire large JSON document to piped stdout', t => {
  const { run, trades } = fixture(t);
  const result = run('status');
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.ok(Buffer.byteLength(result.stdout) > 300 * 1024);
  const status = JSON.parse(result.stdout);
  assert.equal(status.running, true);
  assert.deepEqual(status.trades, trades);
  assert.equal(result.stdout, JSON.stringify(status, null, 2) + '\n');
});

test('DEX stake errors write the entire large JSON document to piped stderr', t => {
  const { run, trades } = fixture(t);
  const result = run('stake', 'status');
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.ok(Buffer.byteLength(result.stderr) > 300 * 1024);
  assert.equal(result.stderr, JSON.stringify({ error: 'Test failure', trades }, null, 2) + '\n');
});
