import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureFirstStartConfig } from '../../../src/lifecycle/first-start.js';
import { dexLogs, statusDex, stopDex } from '../../../src/lifecycle/manager.js';

const profile = JSON.parse(readFileSync(new URL('../../../networks/mainnet.json', import.meta.url)));
const instruction = 'Set DEX_KEY_PASSWORD with agent-hub secret set intercom-dex DEX_KEY_PASSWORD, then start the DEX again.';

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'dex-first-start-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, 'dex-data');
  return { temp, dir, file: join(dir, 'trader.json') };
}

test('default trader setup uses the mainnet profile and only creates private, complete files once', t => {
  const { dir, file } = fixture(t);
  assert.equal(ensureFirstStartConfig(file), true);
  const { serviceKey, servicePeerKey } = profile.traderDefaults;
  assert.match(serviceKey, /^[0-9a-f]{64}$/);
  assert.match(servicePeerKey, /^[0-9a-f]{64}$/);
  const bridge = join(dir, 'bridge.token'), control = join(dir, 'control.token');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    network: 'mainnet', role: 'trader', dataDir: join(dir, 'trader'), serviceKey, servicePeerKey,
    bridge: { url: 'ws://127.0.0.1:47200', tokenFile: bridge }, control: { port: 47201, tokenFile: control },
    dashboard: { port: 47202 }, proof: { zkey: join(dir, 'lockkey.zkey') }, trac: { resetGatewayUrl: 'https://reset.openmayhem.ai' },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'peer.json'), 'utf8')), {
    network: 'mainnet', role: 'trader', servicePeerKey, storeDirectory: join(dir, 'peer'), bridge: { port: 47200, tokenFile: bridge },
  });
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const files = readdirSync(dir);
  assert.deepEqual(files, ['bridge.token', 'control.token', 'peer.json', 'trader.json']);
  const snapshot = () => files.map(name => {
    const path = join(dir, name), stat = statSync(path);
    assert.equal(stat.mode & 0o777, 0o600);
    return { contents: readFileSync(path, 'utf8'), ino: stat.ino, mtime: stat.mtimeMs };
  });
  const before = snapshot();
  for (const token of before.slice(0, 2)) assert.match(token.contents.trim(), /^[0-9a-f]{64}$/);
  assert.notEqual(before[0].contents, before[1].contents);
  assert.equal(ensureFirstStartConfig(file), false);
  assert.deepEqual(snapshot(), before);
});

test('existing configs, tokens and peers survive setup and completion of an interrupted setup', t => {
  const { temp } = fixture(t), file = join(temp, 'custom.json');
  const peers = ['peer.json', 'bridge.token', 'control.token'];
  for (const name of peers) writeFileSync(join(temp, name), name, { mode: 0o600 });
  writeFileSync(file, '{"role":"signer"}');
  assert.equal(ensureFirstStartConfig(file), false);
  assert.equal(readFileSync(file, 'utf8'), '{"role":"signer"}');
  const recovery = join(temp, 'trader.json');
  assert.equal(ensureFirstStartConfig(recovery), true);
  for (const name of peers) assert.equal(readFileSync(join(temp, name), 'utf8'), name);
});

test('concurrent starters publish one coherent set of defaults', async t => {
  const { dir, file } = fixture(t);
  const url = new URL('../../../src/lifecycle/first-start.js', import.meta.url);
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e',
      `import { ensureFirstStartConfig } from ${JSON.stringify(url.href)}; console.log(ensureFirstStartConfig(${JSON.stringify(file)}));`]);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(`Setup exited ${code}`)));
  });
  assert.deepEqual((await Promise.all([run(), run(), run()])).sort(), ['false', 'false', 'true']);
  assert.deepEqual(readdirSync(dir), ['bridge.token', 'control.token', 'peer.json', 'trader.json']);
});

test('status, stop and logs leave an absent config and directory untouched', async t => {
  const { dir, file } = fixture(t);
  const status = await statusDex(file);
  assert.equal(status.running, false);
  assert.equal(status.phase, 'stopped');
  assert.deepEqual(await stopDex(file), { stopped: true });
  assert.equal(dexLogs(file), 'DEX has no logs yet.');
  assert.equal(existsSync(dir), false);
});

for (const command of ['start', 'run', 'MCP']) {
  test(`${command} with no TTY and no wallet password gives the AgentHub instruction`, t => {
    const { file } = fixture(t);
    const env = { ...process.env, DEX_CONFIG: file };
    delete env.DEX_KEY_PASSWORD;
    delete env.DEX_PEER_CONFIG;
    const args = command === 'MCP' ? ['src/mcp/server.mjs'] : ['bin/dex.mjs', command, '--config', file];
    const result = spawnSync(process.execPath, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
    assert.equal(result.status, 1, result.error?.message ?? result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, instruction + '\n');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).role, 'trader');
  });
}

test('a configured default key with the wrong hash fails before a trader starts', t => {
  const { dir, file } = fixture(t);
  ensureFirstStartConfig(file);
  const key = join(dir, 'lockkey.zkey');
  writeFileSync(key, 'invalid proving key', { mode: 0o600 });
  const result = spawnSync(process.execPath, ['bin/dex.mjs', 'run', '--config', file], {
    env: { ...process.env, DEX_KEY_PASSWORD: 'synthetic-first-start-password' }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Proof file hash mismatch: .*lockkey\.zkey/);
  assert.equal(readFileSync(key, 'utf8'), 'invalid proving key');
  assert.equal(existsSync(join(dir, 'trader')), false);
});
