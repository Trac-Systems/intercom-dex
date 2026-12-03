import test from 'node:test';
import assert from 'node:assert/strict';
import { StakeClient, REDELIVERY_FIRST_MS, REDELIVERY_GIVE_UP_MS } from '../../../src/stake/client.js';

const members = ['a', 'b', 'c', 'd'].map(x => ({ dexKey: x.repeat(64) }));
function client({ failing = new Set() } = {}) {
  const data = new Map(), logs = [], calls = [];
  const store = { get: k => structuredClone(data.get(k)), put: (k, v) => data.set(k, structuredClone(v)) };
  const c = new StakeClient({ store, identity: {}, box: {}, me: {}, registry: () => null, clock: async () => ({ at: 0 }), trac: {}, price: {},
    request: async (to, method, body) => { calls.push([to[0], method]); if (failing.has(to[0])) throw new Error(`${to[0]} offline`); return { ok: true }; },
    log: (...a) => logs.push(a.join(' ')) });
  c.context = () => ({ epoch: { members } });
  return { c, data, logs, calls, failing };
}

test('a commit three members applied is sent again to the member that missed it until it applies it', async () => {
  const { c, data, logs, calls, failing } = client({ failing: new Set(['d']) });
  const t0 = Date.now();
  assert.equal((await c.all('freezeCommit', { certificate: [1] })).length, 3);
  const queued = Object.values(data.get('stake-redelivery'));
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].missing, [members[3].dexKey]);
  calls.length = 0;
  await c.redeliver(t0 + 1000);
  assert.equal(calls.length, 0, 'not before the first wait');
  await c.redeliver(t0 + REDELIVERY_FIRST_MS + 1000);
  assert.deepEqual(calls, [['d', 'freezeCommit']], 'only the member that missed it');
  const after = Object.values(data.get('stake-redelivery'))[0];
  assert.equal(after.tries, 1);
  assert.ok(after.nextAt >= t0 + 3 * REDELIVERY_FIRST_MS, 'waits longer after a failed try');
  failing.delete('d');
  await c.redeliver(after.nextAt);
  assert.deepEqual(data.get('stake-redelivery'), {});
  assert.match(logs.at(-1), /stake commit delivered late freezeCommit/);
});

test('reads and votes are never queued, and a commit no member ever applies is given up after 14 days', async () => {
  const { c, data, logs } = client({ failing: new Set(['d']) });
  await c.all('admissionInventory', { owner: {} });
  await c.all('freezePrepare', { operationId: 'x' });
  assert.equal(data.get('stake-redelivery'), undefined);
  await c.all('collectedCommit', { certificate: [2] });
  const [entry] = Object.values(data.get('stake-redelivery'));
  await c.redeliver(entry.since + REDELIVERY_GIVE_UP_MS + 1);
  assert.deepEqual(data.get('stake-redelivery'), {});
  assert.match(logs.at(-1), /stake commit not delivered collectedCommit dddddddd d offline/);
});

test('without three members a commit still fails as before and queues nothing', async () => {
  const { c, data } = client({ failing: new Set(['c', 'd']) });
  await assert.rejects(c.all('fundedCommit', { certificate: [3] }), /Stake quorum unavailable for fundedCommit/);
  assert.equal(data.get('stake-redelivery'), undefined);
});
