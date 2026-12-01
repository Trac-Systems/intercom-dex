import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

export const HUB_PASSWORD_REQUIRED = 'Set DEX_KEY_PASSWORD with agent-hub secret set intercom-dex DEX_KEY_PASSWORD, then start the DEX again.';
export const defaultProvingKey = configFile => join(dirname(configFile), 'lockkey.zkey');

function present(file) {
  try { lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function publish(file, contents) {
  if (present(file)) return false;
  const tmp = join(dirname(file), `.dex-setup-${randomUUID()}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, contents); fsyncSync(fd); }
    finally { closeSync(fd); }
    // Publish the completed inode atomically, even if another starter created the target first.
    try { linkSync(tmp, file); }
    catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  } finally { unlinkSync(tmp); }
  if (process.platform !== 'win32') {
    const dir = openSync(dirname(file), 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
  }
  return true;
}

export function ensureFirstStartConfig(configFile) {
  if (!isAbsolute(configFile ?? '')) throw new Error('--config must be an absolute path');
  if (present(configFile)) return false;
  const dir = dirname(configFile);
  if (['peer.json', 'bridge.token', 'control.token', 'peer', 'trader', 'lockkey.zkey', 'powersOfTau28_hez_final_18.ptau'].includes(basename(configFile))) {
    throw new Error('Trader config path conflicts with a default setup file or directory');
  }
  const { traderDefaults: { serviceKey, servicePeerKey } } = JSON.parse(readFileSync(new URL('../../networks/mainnet.json', import.meta.url), 'utf8'));
  const tokenFile = join(dir, 'bridge.token'), controlToken = join(dir, 'control.token');
  const common = { network: 'mainnet', role: 'trader' };
  const peer = { ...common, servicePeerKey, storeDirectory: join(dir, 'peer'), bridge: { port: 47200, tokenFile } };
  const trader = {
    ...common, dataDir: join(dir, 'trader'), serviceKey, servicePeerKey,
    bridge: { url: 'ws://127.0.0.1:47200', tokenFile },
    control: { port: 47201, tokenFile: controlToken }, dashboard: { port: 47202 },
    proof: { zkey: defaultProvingKey(configFile) }, trac: { resetGatewayUrl: 'https://reset.openmayhem.ai' },
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const json = config => JSON.stringify(config, null, 2) + '\n';
  publish(tokenFile, randomBytes(32).toString('hex') + '\n');
  publish(controlToken, randomBytes(32).toString('hex') + '\n');
  publish(join(dir, 'peer.json'), json(peer));
  // The config is the completion marker. Partial setups can be retried without replacing any file.
  return publish(configFile, json(trader));
}
