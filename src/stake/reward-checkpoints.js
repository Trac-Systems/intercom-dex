import { liveRewardBook, verifyObservedOffers } from './reward-book.js';
import { registryPair } from '../market/assets.js';
import { signFact, verifyFact, verifyCertificate, factDigest, matchingCertificate } from './certificates.js';
import { stakeContext } from './price-service.js';
import { stableJSON } from '../core/canonical.js';
import { rewardWeights } from './rewards.js';
import { inventoryFact, inventoryProofDigest, verifyInventoryObservation, verifyInventoryProof } from './reward-inventory.js';
import { effectiveSettings } from './settings.js';
import { CompletionLog } from './price.js';

// A slow or old fourth member must not consume the proposal's freshness window
// after three matching original members have answered. All outstanding promises
// retain rejection handlers; their transport deadlines still bound their lifetime.
function firstQuorum(requests, select) {
  return new Promise((resolve, reject) => {
    const values = []; let remaining = requests.length, finished = false, error = new Error('Three matching stake votes are required');
    const settle = (value, fulfilled) => {
      if (finished) return;
      if (fulfilled) values.push(value);
      if (values.length >= 3) {
        try { const result = select(values); values.length = 0; finished = true; resolve(result); return; }
        catch (e) { error = e; }
      }
      if (--remaining === 0) { values.length = 0; finished = true; reject(error); }
    };
    for (const request of requests) Promise.resolve(request).then(value => settle(value, true), () => settle(null, false));
  });
}

// Members store their own snapshot a few seconds after the block, at slightly different moments. A member asked
// too early refuses. While the answers so far differ, a refusing member is asked again (bounded by retry.untilMs),
// because a proof built from three differing answers leaves every piece without three matches unpaid.
function collectInventoryVotes(context, head, request, retry = { delayMs: 2000, untilMs: 20000 }) {
  return new Promise((resolve, reject) => {
    const votes = [], deadline = Date.now() + retry.untilMs;
    let remaining = context.epoch.members.length, settled = false, grace;
    const finish = () => {
      settled = true; clearTimeout(grace);
      if (votes.length < 3) reject(new Error('Three original reward inventory observations are required'));
      else resolve(votes.sort((a, b) => a.from.localeCompare(b.from)));
    };
    const ask = dexKey => Promise.resolve().then(() => request(dexKey, 'rewardOriginalInventory', { ...head, epochId: context.epoch.id, pieceQuorum: true }))
      .then(vote => { verifyInventoryObservation(vote, context, head, dexKey); return vote; })
      .catch(async error => {
        if (settled || Date.now() + retry.delayMs > deadline) throw error;
        await new Promise(r => setTimeout(r, retry.delayMs));
        if (settled) throw error;
        return ask(dexKey);
      });
    for (const { dexKey } of context.epoch.members) {
      ask(dexKey).then(vote => {
        if (settled) return;
        votes.push(vote);
        // A fourth vote can change the paid set only if the first three differ. Give it a short window
        // to report a difference when the paid set is already known, without waiting for a silent member.
        if (votes.length === 3) {
          const digest = factDigest(votes[0].fact);
          if (votes.slice(1).every(v => factDigest(v.fact) === digest)) grace = setTimeout(finish, 250);
        }
      }).catch(() => { /* An unavailable or invalid response has no vote. */ }).finally(() => {
        if (--remaining === 0 && !settled) finish();
      });
    }
  });
}

// Checkpoints are taken only at the current signed RESET height. An unavailable
// historical checkpoint is never reconstructed from today's inventory or book.
export class RewardCheckpoints {
  constructor({ store, identity, registry, price, clock, blockClock, request, offers = () => [], balances, venue = false, log = () => {}, inventoryRetry }) {
    Object.assign(this, { store, identity, registry, price, clock, blockClock, request, offers, balances, venue, log, inventoryRetry }); this.queue = Promise.resolve();
  }
  handle(method, input, from) {
    if (method === 'rewardOriginalInventory') return this.apply(method, input, from);
    const run = this.queue.then(() => this.apply(method, input, from)); this.queue = run.catch(() => {}); return run;
  }
  observe() {
    const run = this.queue.then(async () => {
      const context = stakeContext(this.registry()), height = await this.blockClock.counted(), { at } = await this.clock();
      const name = `stake-reward-observer-${context.epoch.id}`, before = this.store.get(name);
      if (before && height < before.height) throw new Error('Reward observer height regressed');
      if (before && height === before.height + 1 && at >= before.at && at - before.at <= 15) {
        const head = await this.block(height);
        const capture = { ...head, at, offers: this.offers(), ...(!this.venue ? { inventory: this.inventory(head) } : {}) };
        this.store.put(`stake-reward-capture-${context.epoch.id}-${height}`, capture);
        if (this.venue) this.unsigned = height;
        if (!this.venue) {
          const policies = [this.registry().sellerBond, ...this.store.list('stake-retained-epoch-').map(name => this.store.get(name))];
          for (const policy of policies.filter(p => p?.epoch.members.some(m => m.dexKey === this.identity.publicKey)))
            this.store.put(`stake-reward-original-${policy.epoch.id}-${height}`, this.inventory(head, policy.epoch.id));
        }
      }
      // Startup, missed heights and long read outages establish a new baseline,
      // never a historical inventory reconstructed after the fact.
      this.store.put(name, { height, at });
    }); this.queue = run.catch(() => {}); return run;
  }
  // Venue: certify a captured height at once. Signers sign only within 60 s of the capture, and the payout may count
  // the height later than that; the certified checkpoint is kept for it. A height not certified in time is skipped.
  async certifyCaptured() {
    if (!this.venue || !this.unsigned) return null;
    const height = this.unsigned, context = stakeContext(this.registry());
    const capture = this.store.get(`stake-reward-capture-${context.epoch.id}-${height}`);
    if (!capture || (await this.clock()).at - capture.at > 60) { this.unsigned = null; return null; }
    const archive = await this.handle('rewardBlock', { height }, this.registry().sellerBond.rewardService.dexKey);
    this.unsigned = null; return archive;
  }
  async block(height) {
    if (!Number.isSafeInteger(height) || height < 1 || await this.blockClock.counted() !== height) throw new Error('Current counted reward height required');
    return { height, blockHash: await this.blockClock.hash(height), previousHash: await this.blockClock.hash(height - 1) };
  }
  inventory(head, epochId = stakeContext(this.registry()).epoch.id) {
    const context = stakeContext(this.registry()), accounts = new Map();
    for (const name of this.store.list('stake-ledger-')) {
      for (const p of Object.values(this.store.get(name)?.pieces ?? {})) {
        const d = p.descriptor;
        if (d.networkId !== context.networkId || d.venueKey !== context.venueKey || p.state === 'retired' || p.refundCertificate || d.epochId !== epochId) continue;
        const list = accounts.get(d.owner.tracAddr) ?? [];
        list.push({ unitId: p.unitId, generation: p.generation, principalReset: d.principalReset, purpose: d.purpose, state: p.state });
        accounts.set(d.owner.tracAddr, list);
      }
    }
    return { height: head.height, blockHash: head.blockHash, accounts: [...accounts].sort(([a], [b]) => a.localeCompare(b))
      .map(([address, pieces]) => ({ address, pieces: pieces.sort((a, b) => a.unitId.localeCompare(b.unitId)) })) };
  }
  retainedContexts(context) {
    return new CompletionLog({ store: this.store, context }).history().map(origin => origin.context);
  }
  async completeInventory(head, context, retained) {
    const proof = [];
    for (const original of [context, ...retained]) {
      const votes = await collectInventoryVotes(original, head, this.request, this.inventoryRetry);
      proof.push({ epochId: original.epoch.id, votes });
    }
    return { proof, ...verifyInventoryProof(proof, context, retained, head) };
  }
  // Keep the 0.1.77 member replies available while the venue is still on that release.
  async legacyInventory(head, capture) {
    const context = stakeContext(this.registry()), history = new CompletionLog({ store: this.store, context }).history();
    if (!history.length) return capture.inventory;
    const name = `stake-reward-merged-${context.epoch.id}-${head.height}`, prior = this.store.get(name);
    if (prior) { if (prior.blockHash !== head.blockHash) throw new Error('Inherited reward block differs'); return prior.inventory; }
    const accounts = new Map(capture.inventory.accounts.map(a => [a.address, [...a.pieces]])), certificates = [];
    for (const origin of history) {
      const old = origin.context;
      const certificate = await firstQuorum(old.epoch.members.map(m => this.request(m.dexKey, 'rewardOriginalInventory', { ...head, epochId: old.epoch.id })),
        values => matchingCertificate(values, old, 'inventory'));
      const inventory = verifyCertificate(certificate, old, 'inventory').body;
      if (inventory.height !== head.height || inventory.blockHash !== head.blockHash) throw new Error('Original reward inventory differs');
      certificates.push(certificate);
      for (const account of inventory.accounts) accounts.set(account.address, [...(accounts.get(account.address) ?? []), ...account.pieces]);
    }
    const inventory = { height: head.height, blockHash: head.blockHash, accounts: [...accounts].sort(([a], [b]) => a.localeCompare(b))
      .map(([address, pieces]) => ({ address, pieces: pieces.sort((a, b) => a.unitId.localeCompare(b.unitId)) })) };
    this.store.put(name, { blockHash: head.blockHash, inventory, certificates }); return inventory;
  }
  async apply(method, input, from) {
    const policy = this.registry()?.sellerBond, context = stakeContext(this.registry());
    if (!policy.rewardService) throw new Error('Reward service is not configured');
    const fact = (kind, body) => ({ v: 1, networkId: context.networkId, venueKey: context.venueKey, epochId: context.epoch.id, kind, body });
    if (method === 'rewardOriginalInventory' && !this.venue) {
      const policy = this.store.get(`stake-retained-epoch-${input.epochId}`) ?? this.registry().sellerBond;
      if (policy.epoch.id !== input.epochId || policy.networkId !== context.networkId || policy.venueKey !== context.venueKey ||
          !policy.epoch.members.some(m => m.dexKey === this.identity.publicKey) ||
          from !== context.venueKey && !context.epoch.members.some(m => m.dexKey === from)) throw new Error('Original reward inventory authorization required');
      const head = await this.block(input.height), inventory = this.store.get(`stake-reward-original-${input.epochId}-${input.height}`);
      if (!inventory || inventory.blockHash !== head.blockHash || input.blockHash !== head.blockHash) throw new Error('Original block inventory unavailable');
      const kind = input.pieceQuorum === true ? 'reward-inventory' : 'inventory';
      return signFact({ ...fact(kind, inventory), epochId: input.epochId }, this.identity.secretKey);
    }
    if (method === 'rewardBlock' && this.venue) {
      if (from !== policy.rewardService.dexKey) throw new Error('Configured payout service required');
      const prefix = `stake-reward-block-${context.epoch.id}-`, name = prefix + input.height, saved = this.store.get(name);
      if (saved) return saved;
      // The payout asks for the newest certified height after its cursor and at most its own counted height.
      if (Number.isSafeInteger(input.after)) {
        const heights = this.store.list(prefix).map(n => Number(n.slice(prefix.length))).filter(h => h > input.after && h <= input.height);
        if (heights.length) return this.store.get(prefix + Math.max(...heights));
      }
      const head = await this.block(input.height), capture = this.store.get(`stake-reward-capture-${context.epoch.id}-${input.height}`);
      if (!capture || capture.blockHash !== head.blockHash || capture.previousHash !== head.previousHash)
        throw new Error('Contemporaneous reward checkpoint is unavailable');
      const { at } = capture;
      const proposalName = `stake-reward-proposal-${context.epoch.id}`;
      let prepared = this.store.get(proposalName);
      if (prepared?.expected.height !== head.height) {
        const { proof: inventoryProof, inventory, omissions } = await this.completeInventory(head, context, this.retainedContexts(context));
        const price = await this.price.handle('priceSnapshot', {}, from), q = await this.price.import(price);
        const offers = capture.offers.filter(o => o.side === 'sell');
        const { settings, policyId } = effectiveSettings(policy, at);
        const book = signFact(fact('book', liveRewardBook({ inventory, offers, registry: this.registry(), settings, price: q, at })), this.identity.secretKey);
        const expected = { ...head, at, policyId, inventoryProofDigest: inventoryProofDigest(inventoryProof),
          inventoryDigest: factDigest(inventoryFact(context, inventory)), bookDigest: factDigest(book.fact),
          priceDigest: factDigest(fact('price', { height: head.height, blockHash: head.blockHash, price: q })) };
        prepared = { proposal: { ...head, at, book, price, offers, inventoryProof }, expected, omissions };
        // A retry must ask for the same proof once any member may have saved its vote.
        this.store.put(proposalName, prepared);
      }
      const { proposal, expected, omissions } = prepared;
      if (expected.blockHash !== head.blockHash || expected.previousHash !== head.previousHash || expected.at !== at)
        throw new Error('Conflicting reward checkpoint');
      const { certificates, headCertificate } = await firstQuorum(context.epoch.members.map(m => this.request(m.dexKey, 'rewardCheckpointVote', proposal)), values => ({
        certificates: Object.fromEntries(['book', 'price'].map(kind =>
          [kind + 'Certificate', matchingCertificate(values.map(v => v?.[kind]), context, kind)])),
        headCertificate: matchingCertificate(values.map(v => v?.head), context, 'reward-head'),
      }));
      const certified = verifyCertificate(headCertificate, context, 'reward-head').body;
      if (stableJSON(certified) !== stableJSON(expected) || ['book', 'price'].some(kind =>
        certified[kind + 'Digest'] !== factDigest(verifyCertificate(certificates[kind + 'Certificate'], context, kind))))
        throw new Error('Reward checkpoint components differ');
      const archive = { ...head, at, headCertificate, inventoryProof: proposal.inventoryProof, ...certificates };
      this.store.put(name, archive);
      this.store.put(proposalName, null);
      if (omissions.members.length) this.log('reward inventory differences', JSON.stringify({ height: head.height, ...omissions }));
      return archive;
    }
    if (method === 'rewardInventory' && !this.venue) {
      if (from !== context.venueKey) throw new Error('Only venue checkpoints are accepted');
      const head = await this.block(input.height), capture = this.store.get(`stake-reward-capture-${context.epoch.id}-${input.height}`);
      if (!capture || capture.blockHash !== head.blockHash || input.blockHash !== head.blockHash) throw new Error('Contemporaneous reward inventory is unavailable');
      return signFact(fact('inventory', await this.legacyInventory(head, capture)), this.identity.secretKey);
    }
    if (['rewardVote', 'rewardCheckpointVote'].includes(method) && !this.venue) {
      if (from !== context.venueKey) throw new Error('Only venue checkpoints are accepted');
      const pieceQuorum = method === 'rewardCheckpointVote';
      if (pieceQuorum && !context.epoch.members.some(member => member.dexKey === this.identity.publicKey))
        throw new Error('Current reward member required');
      if (pieceQuorum && !Array.isArray(input.inventoryProof)) throw new Error('Reward inventory proof is required');
      const proofDigest = pieceQuorum ? inventoryProofDigest(input.inventoryProof) : undefined;
      const name = `stake-reward-votes-${context.epoch.id}-${input.height}`, saved = this.store.get(name);
      if (saved) {
        if (saved.blockHash !== input.blockHash || saved.votes.head.fact.body.inventoryProofDigest !== proofDigest)
          throw new Error('Conflicting reward checkpoint');
        return saved.votes;
      }
      const head = await this.block(input.height), now = (await this.clock()).at;
      const capture = this.store.get(`stake-reward-capture-${context.epoch.id}-${input.height}`);
      if (!capture || capture.blockHash !== head.blockHash || Math.abs(capture.at - input.at) > 15) throw new Error('Contemporaneous reward inventory is unavailable');
      if (stableJSON(head) !== stableJSON({ height: input.height, blockHash: input.blockHash, previousHash: input.previousHash }) ||
          !Number.isSafeInteger(input.at) || input.at > now || now - input.at > 60) throw new Error('Stale reward checkpoint');
      const book = verifyFact(input.book, context, 'book', context.venueKey).body;
      const q = await this.price.import(input.price), price = { height: head.height, blockHash: head.blockHash, price: q };
      const inventory = pieceQuorum ? verifyInventoryProof(input.inventoryProof, context, this.retainedContexts(context), head).inventory :
        await this.legacyInventory(head, capture);
      verifyObservedOffers(input.offers, capture.offers, input.at);
      const expected = liveRewardBook({ inventory, offers: input.offers, registry: this.registry(), settings: effectiveSettings(policy, input.at).settings, price: q, at: input.at });
      if (stableJSON(book) !== stableJSON(expected)) throw new Error('Live reward backing differs');
      const required = new Map();
      for (const o of input.offers) {
        const asset = registryPair(this.registry(), o.pair).base.id, key = o.maker.tracAddr;
        const own = required.get(key) ?? { TNK: 0n, RESET: 0n, fees: 0n };
        own[asset] += BigInt(o.baseAmount); own.fees++; required.set(key, own);
      }
      for (const [address, needed] of required) {
        const funds = await this.balances(address);
        if (!funds || !/^[0-9]+$/.test(funds.feeTnk ?? '') || BigInt(funds.TNK) < needed.TNK + needed.fees * BigInt(funds.feeTnk) || BigInt(funds.RESET) < needed.RESET) throw new Error('Live reward offer funding unavailable');
      }
      rewardWeights({ inventory, book, price, settings: effectiveSettings(policy, input.at).settings });
      if (await this.blockClock.counted() !== head.height) throw new Error('Reward height advanced during verification');
      const votes = { book: signFact(fact('book', book), this.identity.secretKey), price: signFact(fact('price', price), this.identity.secretKey) };
      if (!pieceQuorum) votes.inventory = signFact(inventoryFact(context, inventory), this.identity.secretKey);
      // The head attests the checked proof and book, while the piece attestations are the original observations.
      votes.head = signFact(fact('reward-head', { ...head, at: input.at, policyId: effectiveSettings(policy, input.at).policyId,
        inventoryDigest: factDigest(inventoryFact(context, inventory)), bookDigest: factDigest(votes.book.fact), priceDigest: factDigest(votes.price.fact),
        ...(pieceQuorum ? { inventoryProofDigest: proofDigest } : {}) }), this.identity.secretKey);
      this.store.put(name, { blockHash: head.blockHash, votes }); return votes;
    }
    throw new Error('Unsupported reward checkpoint request');
  }
}
