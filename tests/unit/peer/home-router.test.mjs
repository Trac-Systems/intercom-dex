import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createConfig as createMsbConfig, ENV as MSB_ENV } from '../../../peer/node_modules/trac-msb/src/config/env.js';
import { swarmOptions } from '../../../peer/node_modules/trac-peer/src/config/config.js';
import { createConfig as createPeerConfig, ENV } from '../../../peer/node_modules/trac-peer/src/config/env.js';
import PeerWallet from '../../../peer/node_modules/trac-wallet/index.js';
import Wallet from '../../../peer/node_modules/trac-peer/src/wallet.js';
import { walletAt } from '../../../peer/runtime/wallet.js';
import { readHomeRouter } from '../../../peer/runtime/network-settings.js';
import { replicateReader } from '../../../peer/runtime/reader-network.js';
import { msbOptions, resetOptions, subnetOptions } from '../../../peer/runtime/swarm-config.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const bootstrap = ['127.0.0.1:12345'];
const config = {
  msbBootstrap: 'aa'.repeat(32), msbChannel: 'msb-test', msbDhtBootstrap: bootstrap,
  storeDirectory: join(tmpdir(), 'dex-test-stores'), subnetChannel: 'dex-test', peerDhtBootstrap: bootstrap,
  trac: { reset: { bootstrap: 'bb'.repeat(32), channel: 'reset-test', dhtBootstrap: bootstrap } },
};
const profile = { maxPeers: 32, maxParallel: 3, randomPunchInterval: Infinity, deferRandomPunch: true };

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dex-home-router-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('default off preserves the bytes of all three pre-existing config option objects', () => {
  const msb = {
    bootstrap: config.msbBootstrap, channel: config.msbChannel, dhtBootstrap: bootstrap,
    storesDirectory: config.storeDirectory, storeName: 'msb', enableInteractiveMode: false,
    enableWallet: true, enableRoleRequester: false, enableValidatorObserver: true, enableTxApplyLogs: false,
  };
  const subnet = {
    storesDirectory: config.storeDirectory, storeName: 'peer', bootstrap: null, channel: config.subnetChannel,
    dhtBootstrap: bootstrap, txContentHash: 'utf8-strict', enableInteractiveMode: false,
    replicate: true, enableUpdater: true, enableBackgroundTasks: true, enableTxlogs: false,
    apiMsgExposed: false, apiTxExposed: false,
  };
  const reset = {
    storesDirectory: config.storeDirectory, storeName: 'reset-reader', bootstrap: config.trac.reset.bootstrap,
    channel: config.trac.reset.channel, dhtBootstrap: bootstrap, txContentHash: 'utf8-strict',
    enableInteractiveMode: false, replicate: true, enableUpdater: true, enableBackgroundTasks: false,
    enableTxlogs: false, apiMsgExposed: false, apiTxExposed: false,
  };
  for (const [options, old] of [[msbOptions, msb], [subnetOptions, subnet], [resetOptions, reset]]) {
    for (const off of [undefined, false]) {
      assert.deepEqual(options(config, off), old);
      assert.deepEqual(Buffer.from(JSON.stringify(options(config, off))), Buffer.from(JSON.stringify(old)));
    }
    assert.deepEqual(options(config, true), { ...old, homeRouter: true });
  }
  assert.equal(msbOptions({ ...config, validatorKey: 'fixture' }).enableValidatorObserver, false);
  const msbConfig = createMsbConfig(MSB_ENV.DEVELOPMENT, msbOptions(config));
  assert.deepEqual([msbConfig.maxPeers, msbConfig.maxParallel, msbConfig.randomPunchInterval, msbConfig.deferRandomPunch],
    [64, 64, undefined, undefined]);
  assert.deepEqual(swarmOptions(createPeerConfig(ENV.DEVELOPMENT, subnetOptions(config))), {});
});

test('enabled profile reaches MSB and the subnet, preserving lower MSB limits', () => {
  const msbProfile = options => Object.fromEntries(Object.keys(profile).map(key => [key, options[key]]));
  const msb = createMsbConfig(MSB_ENV.DEVELOPMENT, msbOptions(config, true));
  assert.deepEqual(msbProfile(msb), profile);
  const lower = createMsbConfig(MSB_ENV.DEVELOPMENT, { ...msbOptions(config, true), maxPeers: 16, maxParallel: 2 });
  assert.deepEqual(msbProfile(lower), { ...profile, maxPeers: 16, maxParallel: 2 });
  const subnet = createPeerConfig(ENV.DEVELOPMENT, subnetOptions(config, true));
  assert.deepEqual(swarmOptions(subnet), profile);
  // Exit after inspecting the real constructors, before the DHT binds or bootstraps.
  execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import Hyperswarm from './peer/node_modules/hyperswarm/index.js';
    import { swarmOptions } from './peer/node_modules/trac-peer/src/config/config.js';
    const swarm = new Hyperswarm({ bootstrap: [], nodes: [], ...swarmOptions({ homeRouter: true }) });
    assert.equal(swarm.maxPeers, 32);
    assert.equal(swarm.maxParallel, 3);
    assert.equal(swarm.dht._randomPunchInterval, Infinity);
    assert.equal(swarm.dht._deferRandomPunch, true);
    process.exit(0);
  `], { cwd: root });
});

test('RESET swarm keeps its firewall and 16-connection limits with either setting', async () => {
  class Swarm extends EventEmitter {
    constructor(options) { super(); this.options = options; }
    join() { return {}; }
    flush() { return Promise.resolve(); }
  }
  const old = { bootstrap, maxPeers: 16, maxClientConnections: 16, firewall: (_key, payload) => payload !== null };
  const bytes = options => Buffer.from(JSON.stringify(options, (_, value) => typeof value === 'function' ? value.toString() : value));
  for (const homeRouter of [undefined, false, true]) {
    const reset = createPeerConfig(ENV.DEVELOPMENT, resetOptions(config, homeRouter));
    const reader = { config: reset };
    await replicateReader(reader, null, { Swarm });
    const options = reader.swarm.options;
    const { firewall, ...limits } = options;
    assert.equal(firewall(null, null), false);
    assert.equal(firewall(null, {}), true);
    if (!homeRouter) assert.deepEqual(bytes(options), bytes(old));
    else assert.deepEqual(limits, { ...profile, bootstrap, maxPeers: 16, maxClientConnections: 16 });
  }
});

test('the CLI reads and writes the same private setting across invocations and config selectors', t => {
  const data = tempDir(t), file = join(data, 'network.json'), configFile = join(data, 'trader.json');
  writeFileSync(configFile, JSON.stringify({ dataDir: data }));
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['bin/dex.mjs', 'home-router', ...args], { cwd: root }));
  const result = homeRouter => ({ homeRouter, appliesAfterRestart: true });
  assert.deepEqual(cli('--data', data), result(false));
  assert.equal(existsSync(file), false);
  writeFileSync(file, '{}');
  assert.deepEqual(cli('--config', configFile), result(false));
  assert.equal(readHomeRouter(data), undefined);
  assert.deepEqual(cli('on', '--config', configFile), result(true));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(cli('--data', data), result(true));
  assert.deepEqual(cli('off', '--data', data), result(false));
  assert.equal(readHomeRouter(data), false);
});

test('MCP reads and writes settings through control and status follows peer restart', async t => {
  const dataDir = tempDir(t), token = 'home-router-fixture-token', tokenFile = join(dataDir, 'control.token');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const start = async () => {
    const fixture = fileURLToPath(new URL('./home-router-control.mjs', import.meta.url));
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', fixture, join(root, 'src/mcp/server.mjs')],
      env: { ...process.env, DEX_CONFIG: '', DEX_CONTROL_URL: 'http://127.0.0.1:12345', DEX_CONTROL_TOKEN_FILE: tokenFile } });
    const client = new Client({ name: 'home-router-test', version: '1.0.0' });
    t.after(() => client.close());
    await client.connect(transport);
    return async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, undefined, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
  };
  const call = await start();
  assert.deepEqual(await call('dex_home_router'), { homeRouter: false, appliesAfterRestart: true });
  assert.deepEqual(await call('dex_status'), { homeRouter: false, homeRouterConfigured: false });
  assert.deepEqual(await call('dex_home_router', { enable: true }), { homeRouter: true, appliesAfterRestart: true });
  assert.deepEqual(await call('dex_status'), { homeRouter: false, homeRouterConfigured: true });
  const afterRestart = await start();
  assert.deepEqual(await afterRestart('dex_status'), { homeRouter: true, homeRouterConfigured: true });
  assert.deepEqual(await afterRestart('dex_home_router', { enable: false }), { homeRouter: false, appliesAfterRestart: true });
  assert.deepEqual(await afterRestart('dex_home_router'), { homeRouter: false, appliesAfterRestart: true });
});

test('new and existing peer identities load through the async wrapper and the original wallet reader', async t => {
  const file = join(tempDir(t), 'keypair.json');
  const msb = createMsbConfig(MSB_ENV.DEVELOPMENT, msbOptions(config));
  const options = { networkPrefix: msb.addressPrefix, derivationPath: msb.derivationPath };
  const first = await walletAt(file, Wallet, options);
  assert.match(first.publicKey, /^[0-9a-f]{64}$/);
  const reopened = await walletAt(file, Wallet, options);
  assert.equal(reopened.publicKey, first.publicKey);
  const legacy = await walletAt(file, PeerWallet, options);
  assert.equal(legacy.publicKey.toString('hex'), first.publicKey);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});
