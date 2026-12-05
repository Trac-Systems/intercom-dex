import test from 'node:test';
import assert from 'node:assert/strict';
import { RewardCheckpoints } from '../../../src/stake/reward-checkpoints.js';
import { PayoutRole } from '../../../src/roles/payout-runtime.js';
import { EventEmitter } from 'node:events';
import { memoryStore, policy as signPolicy, registryPolicy, secrets } from './helpers.mjs';
import { tracAddress, fixture as tradeFixture } from '../core/helpers.mjs';
import { ed25519 } from '@noble/curves/ed25519.js';
import { verifyCertificate, factDigest, signFact } from '../../../src/stake/certificates.js';
import { stakeContext } from '../../../src/stake/price-service.js';
import { inventoryFact, inventoryProofDigest, verifyCheckpointInventory } from '../../../src/stake/reward-inventory.js';
import { RewardLedger, rewardWeights } from '../../../src/stake/rewards.js';
import { auditRewardBlock } from '../../../src/stake/audit.js';
const h = n => n.toString(16).padStart(64, '0');
const venueSecret = new Uint8Array(32).fill(8), payoutSecret = new Uint8Array(32).fill(9);
const key = secret => Buffer.from(ed25519.getPublicKey(secret)).toString('hex');
const certificate = (context, kind, body) => secrets.slice(0, 3).map(secret =>
  signFact({ ...inventoryFact(context, body), kind }, secret));
const inventoryAt = (block, context) => verifyCheckpointInventory(block, context, [], block.headCertificate[0].fact.body).fact;
async function fixture({ payAll = false, inventoryRetry } = {}) {
  const policy = registryPolicy({ networkId: 1, venueKey: key(venueSecret), epochId: h(8) });
  policy.rewardService = { dexKey: key(payoutSecret), tracAddr: tracAddress(h(4)) };
  if (payAll) {
    const settings = policy.economics.active.settings;
    settings.rewards.payoutMinReset = '1';
    policy.economics.active = signPolicy(settings, 100, { networkId: 1, venueKey: policy.venueKey, epochId: policy.epoch.id });
  }
  const registry = { ...tradeFixture().registry, sellerBond: policy }, context = stakeContext(registry), owner = tracAddress(h(3));
  let height = 0, now = 4000, offers = [], awards = [];
  const clock = async () => ({ at: now }), blockClock = { counted: async () => height, hash: async n => h(n + 100) };
  const price = { handle: async () => ({}), import: async () => ({ numerator: '2000000000', denominator: '1' }) };
  const stores = secrets.map(() => memoryStore());
  const piece = (id, address, { absent = [], state = 'free' } = {}) => {
    for (const [i, store] of stores.entries()) if (!absent.includes(i)) {
      const ledger = store.get('stake-ledger-test') ?? { pieces: {} };
      ledger.pieces[h(id)] = { unitId: h(id), generation: 0, state,
        descriptor: { networkId: 1, venueKey: context.venueKey, epochId: context.epoch.id, owner: { tracAddr: address }, principalReset: '25000', purpose: 'seller' } };
      store.put('stake-ledger-test', ledger);
    }
  };
  piece(9, owner);
  const signers = secrets.map((secretKey, i) => new RewardCheckpoints({ store: stores[i], identity: { publicKey: key(secretKey), secretKey },
    registry: () => registry, clock, blockClock, price, offers: () => offers, balances: async () => ({ RESET: '1000000000', TNK: '1000000000', feeTnk: '1' }) }));
  const venueLogs = [];
  const store = memoryStore(), venue = new RewardCheckpoints({ store, identity: { publicKey: context.venueKey, secretKey: venueSecret },
    registry: () => registry, clock, blockClock, price, venue: true, offers: () => offers, inventoryRetry,
    log: (message, detail) => venueLogs.push({ message, ...JSON.parse(detail) }),
    request: (to, method, body) => signers[context.epoch.members.findIndex(m => m.dexKey === to)].handle(method, body, context.venueKey) });
  const observe = () => Promise.all([venue, ...signers].map(s => s.observe()));
  await observe(); height = 1; now += 5; await observe();
  return { registry, context, owner, venue, venueLogs, signers, stores, blockClock, piece, setHeight: async n => { height = n; now += 5; await observe(); },
    setOffers: o => { offers = o; }, setAwards: rows => { awards = rows; }, request: (method, body) => method === 'penaltyAwards' ? { after: body.after, through: awards.length, total: awards.length, awards: awards.slice(body.after) } : venue.handle(method, body, policy.rewardService.dexKey) };
}
test('real checkpoint roles agree on durable inventory and bind all components to one original head', async () => {
  const f = await fixture(), block = await f.request('rewardBlock', { height: 1 });
  const head = verifyCertificate(block.headCertificate, f.context, 'reward-head').body;
  for (const kind of ['book', 'price']) assert.equal(head[kind + 'Digest'], factDigest(verifyCertificate(block[kind + 'Certificate'], f.context, kind)));
  const inventory = inventoryAt(block, f.context);
  assert.equal(head.inventoryDigest, factDigest(inventory));
  assert.equal(inventory.body.accounts[0].pieces[0].principalReset, '25000');
  assert.equal(f.venueLogs.length, 0);
  await f.setHeight(2);
  assert.deepEqual(await f.request('rewardBlock', { height: 1 }), block, 'historical retrieval returns the saved checkpoint');
  await assert.rejects(f.request('rewardBlock', { height: 3 }), /Current counted/);
  f.setOffers([]); await f.setHeight(3); assert.ok(await f.request('rewardBlock', { height: 3 }));
  await assert.rejects(f.venue.handle('rewardBlock', { height: 2 }, h(90)), /Configured/);
});
test('four split ledgers accrue and pay the pieces each held by three members, leaving a two-member piece out', async () => {
  const f = await fixture({ payAll: true }), buyer = tracAddress(h(40)), omitted = tracAddress(h(41));
  const sevenAccounts = Array.from({ length: 7 }, (_, i) => tracAddress(h(50 + i)));
  f.piece(10, f.owner, { absent: [0] });
  f.piece(11, buyer, { absent: [1], state: 'withdrawing' });
  f.piece(12, buyer);
  sevenAccounts.forEach((address, i) => f.piece(20 + i, address, { absent: [3] }));
  f.piece(27, omitted, { absent: [0, 3] });
  const store = memoryStore(); store.put('registry-current', f.registry);
  const sent = [], logs = [], payout = new PayoutRole({ bridge: new EventEmitter(), store, blockClock: f.blockClock, serviceKey: f.context.venueKey,
    identity: { publicKey: key(payoutSecret), secretKey: payoutSecret }, address: f.registry.sellerBond.rewardService.tracAddr, now: () => 5000,
    log: (message, detail) => logs.push({ message, ...JSON.parse(detail) }), adapter: {
      pool: async () => ({ confirmed: true, RESET: '500000000', TNK: '3', feeTnk: '3' }),
      prepare: async p => ({ txHash: p.nonce, bytes: 'prepared', amount: p.amount, to: p.to, nonce: p.nonce, feeTnk: '3' }),
      sendPrepared: async p => sent.push(p), outcome: async p => ({ confirmed: true, txHash: p.txHash, amount: p.amount, to: p.to }),
    } });
  payout.stakeRuntime = { request: (_to, method, body) => f.request(method, body) };
  await payout.tick(); await f.setHeight(2); await payout.tick();
  const archive = await f.request('rewardBlock', { height: 2 }), inventory = inventoryAt(archive, f.context).body;
  assert.deepEqual(inventory.accounts.flatMap(a => a.pieces.map(p => p.unitId)).sort(), [9, 10, 11, 12, 20, 21, 22, 23, 24, 25, 26].map(h));
  for (const [i, member] of f.context.epoch.members.entries()) {
    const { fact } = archive.inventoryProof[0].votes.find(v => v.from === member.dexKey);
    const ids = fact.body.accounts.flatMap(a => a.pieces.map(p => p.unitId)).sort();
    assert.deepEqual(ids, Object.keys(f.stores[i].get('stake-ledger-test').pieces).sort());
    assert.equal(f.stores[i].get(`stake-reward-votes-${f.context.epoch.id}-2`).votes.inventory, undefined);
  }
  const allocations = payout.status().summary.body.allocations;
  assert.equal(allocations.length, 9); assert.ok(allocations.every(a => BigInt(a.amount) > 0n));
  assert.ok(!allocations.some(a => a.address === omitted));
  assert.equal(payout.status().summary.body.weights.find(a => a.address === buyer).eligibleReset, '25000');
  for (let i = 0; i < allocations.length * 2; i++) await payout.tick();
  assert.deepEqual(sent.map(p => ({ address: p.to, amount: p.amount })).sort((a, b) => a.address.localeCompare(b.address)), allocations);
  assert.equal(logs.filter(l => l.message === 'reward payment confirmed').length, 9);
  assert.equal(f.venueLogs.length, 1);
  const checkpoints = logs.filter(l => l.message === 'reward checkpoint recorded');
  assert.equal(checkpoints.length, 1); assert.equal(checkpoints[0].omittedAccounts, 1); assert.equal(checkpoints[0].omittedPieces, 1);
  assert.deepEqual(checkpoints[0].members, f.venueLogs[0].members);
  assert.deepEqual(f.context.epoch.members.map(m => checkpoints[0].members.find(row => row.dexKeyPrefix === m.dexKey.slice(0, 4)).missingPieces), [1, 1, 0, 7]);
});

test('even a signed checkpoint head cannot pay disputed states or use only two original observations', async () => {
  const f = await fixture(), disputed = tracAddress(h(42));
  f.piece(10, disputed, { absent: [2, 3] });
  f.piece(10, disputed, { absent: [0, 1], state: 'withdrawing' });
  await f.setHeight(2);
  const block = await f.request('rewardBlock', { height: 2 }), head = block.headCertificate[0].fact.body;
  const settings = f.registry.sellerBond.economics.active.settings, poolBalance = '500000000';
  const ledger = new RewardLedger({ store: memoryStore(), context: f.context, identity: { secretKey: payoutSecret } });
  const pay = changes => ledger.accrue({ ...block, settings, poolBalance, ...changes });
  const withDisputedPiece = block.inventoryProof[0].votes.find(v => v.from === f.context.epoch.members[0].dexKey).fact.body;
  assert.throws(() => pay({ headCertificate: certificate(f.context, 'reward-head', { ...head, inventoryDigest: factDigest(inventoryFact(f.context, withDisputedPiece)) }) }), /does not bind/);
  const inventoryProof = [{ ...block.inventoryProof[0], votes: block.inventoryProof[0].votes.slice(0, 2) }];
  assert.throws(() => pay({ inventoryProof, headCertificate: certificate(f.context, 'reward-head', { ...head, inventoryProofDigest: inventoryProofDigest(inventoryProof) }) }), /three distinct/);
  assert.throws(() => pay({ inventoryProof: undefined }), /differs/);
  assert.equal(ledger.read().height, null);
  assert.deepEqual(pay({}).body.weights.map(w => w.address), [f.owner]);
});

test('all members agree on the same weights, accrual, and audit as a 0.1.77 archive', async () => {
  const f = await fixture(), block = await f.request('rewardBlock', { height: 1 });
  const settings = f.registry.sellerBond.economics.active.settings, poolBalance = '500000000';
  const { inventoryProof, headCertificate, ...rest } = block;
  const { inventoryProofDigest: _proofDigest, ...legacyHead } = headCertificate[0].fact.body;
  const inventory = f.stores[0].get(`stake-reward-capture-${f.context.epoch.id}-1`).inventory;
  const old = { ...rest, inventoryCertificate: certificate(f.context, 'inventory', inventory), headCertificate: certificate(f.context, 'reward-head', legacyHead) };
  const accrue = facts => new RewardLedger({ store: memoryStore(), context: f.context, identity: { secretKey: payoutSecret } }).accrue({ ...facts, settings, poolBalance });
  const summary = accrue(block);
  assert.deepEqual(summary, accrue(old));
  const status = { settings, poolBalance, unpaidBefore: '0', summary, payoutKey: key(payoutSecret), context: f.context,
    block: { height: block.height, blockHash: block.blockHash, previousHash: block.previousHash, at: block.at } };
  assert.deepEqual(auditRewardBlock({ ...block, ...status }), auditRewardBlock({ ...old, ...status }));
  assert.throws(() => verifyCertificate(block.inventoryCertificate, f.context, 'inventory'), /three distinct/);
});
test('missed heights cannot be reconstructed from current stake inventory', async () => {
  const f = await fixture(); await f.setHeight(3);
  await assert.rejects(f.request('rewardBlock', { height: 3 }), /Contemporaneous/);
  await assert.rejects(f.request('rewardBlock', { height: 2 }), /Current counted/);
});
test('configured payout listener starts with the next block, pauses empty, pays after refill and recovers without duplication', async () => {
  const f = await fixture(), store = memoryStore(); store.put('registry-current', f.registry);
  let pool = '0', sent = 0, final = false, poolReads = 0;
  const adapter = { pool: async () => { poolReads++; return { confirmed: true, RESET: pool, TNK: '3', feeTnk: '3' }; },
    prepare: async p => ({ txHash: h(77), bytes: 'signed', amount: p.amount, to: p.to, nonce: p.nonce, feeTnk: '3' }),
    sendPrepared: async () => { sent++; final = true; }, outcome: async p => ({ confirmed: final, txHash: p.txHash, amount: p.amount, to: p.to }) };
  const bridge = new EventEmitter(); bridge.join = async () => {}; bridge.setRelays = async () => {};
  const make = () => {
    const role = new PayoutRole({ bridge, store, identity: { publicKey: key(payoutSecret), secretKey: payoutSecret }, serviceKey: f.context.venueKey,
      address: f.registry.sellerBond.rewardService.tracAddr, adapter, blockClock: f.blockClock, now: () => 10000 });
    role.stakeRuntime = { request: (_to, method, body) => f.request(method, body) }; return role;
  };
  const role = make(); await role.tick(); assert.equal(role.status().height, null);
  await role.start(); await role.running; role.stop(); assert.equal(bridge.listenerCount('message'), 0);
  await f.setHeight(2); await role.tick(); assert.equal(role.status().poolState, 'empty'); assert.equal(role.status().accounts.length, 0);
  pool = '500000000';
  for (const n of [3, 4, 5]) { await f.setHeight(n); await role.tick(); }
  assert.equal(sent, 1); await make().tick(); assert.equal(sent, 1);
  assert.ok(BigInt(make().store.get(role.service.ledger.name).accounts[f.owner].paidTotal) > 0n);
  assert.equal(role.rewardRead('rewardAudit', { height: 2 }).summary.body.accrued, '0');
  assert.equal(verifyCertificate(role.rewardRead('rewardAudit', { height: 2 }).headCertificate, f.context, 'reward-head').body.height, 2);
  pool = '0'; await role.tick();
  assert.equal(role.status().summary.body.state, 'active', 'the block audit remains immutable');
  assert.equal(role.rewardRead('rewardStatus', { address: f.owner }).rewards.poolBalance, '0');
  assert.equal(role.status().poolState, 'empty', 'live status uses the newest confirmed pool read');
  role.now = () => 10901;
  assert.equal(role.rewardRead('rewardStatus', { address: f.owner }).rewards.poolState, 'unknown');
  assert.equal(role.status().poolBalance, null);
  const readsBeforeReorg = poolReads;
  f.blockClock.hash = async () => h(999);
  await assert.rejects(make().tick(), /chain or epoch/);
  assert.equal(poolReads, readsBeforeReorg, 'a restarted role checks its chain before any payment work');
  await assert.rejects(new PayoutRole({ bridge, store, identity: { publicKey: h(99) }, serviceKey: f.context.venueKey, adapter,
    address: f.registry.sellerBond.rewardService.tracAddr, blockClock: f.blockClock }).tick(), /Signed payout/);
});

test('payout imports certified original-piece awards before sending and never forfeits twice after restart', async () => {
  const f = await fixture(), store = memoryStore(); store.put('registry-current', f.registry);
  const bridge = new EventEmitter(); bridge.join = async () => {}; bridge.setRelays = async () => {};
  let sends = 0;
  const make = () => {
    const role = new PayoutRole({ bridge, store, identity: { publicKey: key(payoutSecret), secretKey: payoutSecret }, serviceKey: f.context.venueKey,
      address: f.registry.sellerBond.rewardService.tracAddr, blockClock: f.blockClock, now: () => 10000,
      adapter: { pool: async () => ({ confirmed: true, RESET: '500000000', TNK: '3', feeTnk: '3' }),
        prepare: async () => { throw Error('Must not prepare forfeited rewards'); }, sendPrepared: async () => { sends++; }, outcome: async () => ({ unknown: true }) } });
    role.stakeRuntime = { request: (_to, method, body) => f.request(method, body) }; return role;
  };
  const role = make(); await role.tick(); await f.setHeight(2); await role.tick();
  const before = role.service.ledger.read().accounts[f.owner].unpaid; assert.ok(BigInt(before) > 0n);
  const cert = (kind, body) => secrets.slice(0, 3).map(secret => signFact({ v: 1, networkId: f.context.networkId, venueKey: f.context.venueKey, epochId: f.context.epoch.id, kind, body }, secret));
  f.setAwards([{ address: f.owner, fundedCertificates: [cert('funded', { unitId: h(9), descriptor: { owner: { tracAddr: f.owner }, purpose: 'seller' } })],
    decisionCertificate: cert('decision', { decisionId: h(80), reservationId: h(81), outcome: 'buyer-no-show', pieces: [{ unitId: h(9), generation: 0 }],
      at: 5000, winnerAddress: tracAddress(h(82)), winnerBoxKey: h(83), evidenceDigest: h(84) }) }]);
  await role.tick(); assert.equal(role.service.ledger.read().accounts[f.owner].unpaid, '0');
  assert.equal(role.service.ledger.read().accounts[f.owner].forfeited, before); assert.equal(sends, 0);
  await make().tick(); assert.equal(role.service.ledger.read().accounts[f.owner].forfeited, before);
  assert.equal(store.get('stake-payout-award-cursor').after, 1);
});

test('live nonempty book checkpoints give covered seller pieces 2x and reject unobserved or enlarged offers', async () => {
  const f = await fixture(), offer = { offerId: h(90), pair: 'RESET/USDC', side: 'sell', baseAmount: '50000', price: '2000', expiresAt: 90000,
    maker: { tracAddr: f.owner, dexKey: h(91) }, registryVersion: 1, software: '0.1.0', peerKey: h(92) };
  f.setOffers([offer]); await f.setHeight(2);
  const block = await f.request('rewardBlock', { height: 2 });
  assert.deepEqual(verifyCertificate(block.bookCertificate, f.context, 'book').body.backing, [{ address: f.owner, unitId: h(9), amount: '25000' }]);
  const weights = rewardWeights({ inventory: inventoryAt(block, f.context).body, book: block.bookCertificate[0].fact.body,
    price: block.priceCertificate[0].fact.body, settings: f.registry.sellerBond.economics.active.settings });
  assert.equal(weights[0].weight, '500000000'); assert.equal(weights[0].activeReset, '25000');
  const { verifyObservedOffers } = await import('../../../src/stake/reward-book.js');
  assert.throws(() => verifyObservedOffers([offer], [], 4000), /independently observed/);
  assert.throws(() => verifyObservedOffers([{ ...offer, baseAmount: '50001' }], [offer], 4000), /independently observed/);
  f.setOffers([offer, { ...offer, offerId: h(93) }]); await f.setHeight(3);
  assert.equal(verifyCertificate((await f.request('rewardBlock', { height: 3 })).bookCertificate, f.context, 'book').body.backing.length, 1, 'one piece cannot back two offers twice');
});

test('three matching checkpoint members finish without waiting for an old or silent fourth member', async () => {
  const f = await fixture();
  const original = f.venue.request;
  f.venue.request = (to, method, body) => to === f.context.epoch.members[3].dexKey ? new Promise(() => {}) : original(to, method, body);
  let timer;
  try {
    const block = await Promise.race([f.request('rewardBlock', { height: 1 }), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Quorum waited for the fourth member')), 1000);
    })]);
    assert.equal(block.headCertificate.length, 3);
    assert.equal(inventoryAt(block, f.context).body.height, 1);
  } finally { clearTimeout(timer); }
});

// Live 12-04 (978676/978677/978680): one member stored its snapshot 2-4 s after the venue asked and refused. The venue
// built the proof from the other three, one of which lacked 36 pieces, so 8 accounts got nothing at those heights.
test('a member asked before its snapshot is asked again while the answers differ, so no piece is left out', async () => {
  const f = await fixture({ inventoryRetry: { delayMs: 20, untilMs: 2000 } }), late = f.context.epoch.members[0].dexKey;
  f.piece(10, tracAddress(h(43)), { absent: [3] });
  await f.setHeight(2);
  const original = f.venue.request;
  let refusals = 2;
  f.venue.request = (to, method, body) => {
    if (to === late && method === 'rewardOriginalInventory' && refusals > 0) { refusals--; return Promise.reject(new Error('Original block inventory unavailable')); }
    return original(to, method, body);
  };
  const block = await f.request('rewardBlock', { height: 2 });
  assert.equal(refusals, 0);
  assert.equal(block.inventoryProof[0].votes.length, 4);
  assert.deepEqual(inventoryAt(block, f.context).body.accounts.flatMap(a => a.pieces.map(p => p.unitId)).sort(), [9, 10].map(h));
  const differences = f.venueLogs.at(-1);
  assert.equal(differences.omittedPieces, 0); assert.equal(differences.omittedAccounts, 0);
});

test('a member that keeps refusing is asked only until the retry window ends, and matching answers never wait for it', async () => {
  const f = await fixture({ inventoryRetry: { delayMs: 20, untilMs: 150 } }), late = f.context.epoch.members[0].dexKey;
  f.piece(10, tracAddress(h(43)), { absent: [3] });
  await f.setHeight(2);
  const original = f.venue.request;
  let asked = 0;
  f.venue.request = (to, method, body) => {
    if (to === late && method === 'rewardOriginalInventory') { asked++; return Promise.reject(new Error('Original block inventory unavailable')); }
    return original(to, method, body);
  };
  const block = await f.request('rewardBlock', { height: 2 });
  assert.ok(asked >= 2 && asked <= 9, `asked ${asked} times`);
  assert.equal(block.inventoryProof[0].votes.length, 3);
  assert.equal(f.venueLogs.at(-1).omittedPieces, 1);

  const g = await fixture({ inventoryRetry: { delayMs: 5000, untilMs: 20000 } }), silent = g.context.epoch.members[3].dexKey;
  const before = g.venue.request;
  g.venue.request = (to, method, body) => to === silent && method === 'rewardOriginalInventory' ? Promise.reject(new Error('not yet')) : before(to, method, body);
  const started = Date.now();
  const matching = await g.request('rewardBlock', { height: 1 });
  assert.ok(Date.now() - started < 2000, 'matching answers waited for the retry');
  assert.equal(matching.inventoryProof[0].votes.length, 3);
});

test('a venue retry uses the same inventory proof after current members saved votes but replies were lost', async () => {
  const f = await fixture(), original = f.venue.request;
  let lost = true, inventoryRequests = 0;
  f.venue.request = async (to, method, body) => {
    if (method === 'rewardOriginalInventory') inventoryRequests++;
    const reply = await original(to, method, body);
    if (lost && method === 'rewardCheckpointVote' && to !== f.context.epoch.members[0].dexKey) throw new Error('Reply lost');
    return reply;
  };
  await assert.rejects(f.request('rewardBlock', { height: 1 }), /Three matching/);
  const pending = f.venue.store.get(`stake-reward-proposal-${f.context.epoch.id}`);
  assert.ok(pending); assert.equal(inventoryRequests, 4);
  lost = false;
  const block = await f.request('rewardBlock', { height: 1 });
  assert.deepEqual(block.inventoryProof, pending.proposal.inventoryProof);
  assert.equal(inventoryRequests, 4);
  assert.equal(f.venue.store.get(`stake-reward-proposal-${f.context.epoch.id}`), null);
});

test('the venue keeps certified heights; the payout gets the newest one after its cursor; stale captures are not certified', async () => {
  const policy = registryPolicy({ networkId: 1, venueKey: key(venueSecret), epochId: h(8) });
  policy.rewardService = { dexKey: key(payoutSecret), tracAddr: tracAddress(h(4)) };
  const registry = { ...tradeFixture().registry, sellerBond: policy }, store = memoryStore(), prefix = `stake-reward-block-${h(8)}-`;
  let now = 5000;
  const venue = new RewardCheckpoints({ store, identity: { publicKey: key(venueSecret), secretKey: venueSecret }, registry: () => registry, venue: true,
    clock: async () => ({ at: now }), blockClock: { counted: async () => 20, hash: async n => h(n + 100) }, request: async () => { throw Error('unexpected'); } });
  store.put(prefix + 10, { height: 10 }); store.put(prefix + 12, { height: 12 });
  const ask = body => venue.handle('rewardBlock', body, key(payoutSecret));
  assert.equal((await ask({ height: 13, after: 9 })).height, 12);
  assert.equal((await ask({ height: 11, after: 9 })).height, 10);
  assert.equal((await ask({ height: 12 })).height, 12, 'an exact height is served as before');
  await assert.rejects(ask({ height: 13, after: 12 }), /counted reward height/);
  store.put(`stake-reward-capture-${h(8)}-20`, { height: 20, at: 4900 }); venue.unsigned = 20;
  assert.equal(await venue.certifyCaptured(), null, 'a capture older than 60 s is not certified');
  assert.equal(venue.unsigned, null);
});
