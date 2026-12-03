import test from 'node:test';
import assert from 'node:assert/strict';
import { StakeAdmission } from '../../../src/stake/admission-runtime.js';

const me = { dexKey: 'd'.repeat(64), tracAddr: 'trac1me' };
const withCheck = (admission, at) => admission.cache.set(me.dexKey, { inventoryCertificate: [{ fact: { body: { at } } }] });

test('a sale renews an old stake check once, shared by concurrent callers and at most every 5 s', async () => {
  const admission = new StakeAdmission({ role: { me }, trader: true });
  let refreshes = 0, release;
  admission.refresh = () => { refreshes++; return new Promise(r => { release = r; }); };
  withCheck(admission, 1000);
  await admission.ensure(30, 1020);
  assert.equal(refreshes, 0, 'a 20 s old check is used as it is');
  const a = admission.ensure(30, 1045), b = admission.ensure(30, 1045);
  assert.equal(refreshes, 1, 'one renewal for both callers');
  release(); await Promise.all([a, b]);
  await admission.ensure(30, 1046);
  assert.equal(refreshes, 1, 'no second renewal within 5 s');
  admission.ensuredAt = Date.now() - 6000;
  const c = admission.ensure(30, 1050); release(); await c;
  assert.equal(refreshes, 2);
  assert.equal(admission.checkAge(me.dexKey, 1050), 50);
  assert.equal(admission.checkAge('x', 1050), Infinity);
});

test('a failed renewal is reported and never thrown at the sale', async () => {
  const admission = new StakeAdmission({ role: { me }, trader: true }), reported = [];
  admission.onFailure = reason => reported.push(reason);
  admission.refresh = async () => { throw new Error('priceSnapshot timed out'); };
  await admission.ensure(30, 2000);
  assert.deepEqual(reported, ['priceSnapshot timed out']);
  const service = new StakeAdmission({ role: { me }, trader: false });
  service.refresh = () => assert.fail('only traders renew on demand');
  await service.ensure(30, 2000);
});

test('a check without three matching signer answers names each signer that refused', async () => {
  const members = ['a', 'b', 'c', 'e'].map(x => ({ dexKey: x.repeat(64) }));
  const context = { networkId: 'n', venueKey: 'v'.repeat(64), epoch: { id: 'ep', members } };
  const admission = new StakeAdmission({ role: { me }, trader: true, store: {}, identity: {},
    registry: () => ({ sellerBond: { networkId: 'n', venueKey: context.venueKey, epoch: context.epoch } }),
    price: { import: async () => {} }, clock: async () => ({ at: 3000 }),
    request: async (to, method) => {
      if (method === 'priceSnapshot') return { checkpoint: {}, reference: {} };
      if (to.startsWith('a')) throw new Error('Fresh original signer inventory required');
      if (to.startsWith('b')) throw new Error('Stake response timed out');
      return { fact: {}, sig: 'x', from: to };
    } });
  admission.context = () => context;
  const reported = []; admission.onFailure = r => reported.push(r);
  await admission.refresh();
  assert.equal(reported.length, 1);
  assert.match(reported[0], /2 of 4 signers answered/);
  assert.match(reported[0], /aaaaaaaa: Fresh original signer inventory required/);
  assert.match(reported[0], /bbbbbbbb: Stake response timed out/);
  assert.equal(admission.lastFailure, reported[0]);
});
