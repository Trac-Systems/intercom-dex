import { effectiveSettings } from '../stake/settings.js';
import { stakeAdmissionRequired, buyerCapabilityReason } from '../stake/prevention.js';
import { stakeError } from '../stake/errors.js';
import { stakeStatus, rewardsStatus, stakeRequestSchema, retryDeliverySchema, deliveryStatus, deliveryWarnings, withdrawalStatus, STAKE_SHOWN_SEC } from '../stake/status.js';
import { StakeLedger } from '../stake/ledger.js';
import { tradeBondStatus } from '../stake/trade-status.js';
import { previewBond } from '../stake/bond-preview.js';
import { createBuyer } from '../core/trade-buyer.js';
import { isAbsolute } from 'node:path';
import { createSeller } from '../core/trade-seller.js';
import { tradeId as termsTradeId } from '../core/terms.js';
import { TradeHost, tradeChannel, isFinished } from './host.js';
import { RegistryView, buildDraft, publicReceiver, nowSec, random32, offerIdOf, validOffer } from './common.js';
import { quoteAmount, priceUnits, registryPair, pairStatus } from '../market/assets.js';
import { BookView } from '../market/book-feed.js';
import { freshOffer, availableOffer, STALE_OFFER_MESSAGE } from '../market/book.js';
import { RegistryRelays } from '../net/relays.js';
import { CertificatePool } from './certificate-pool.js';
import { SOFTWARE, meetsVersion } from '../core/software.js';
import { checkProfileTerms } from '../net/profile.js';
import { chatInputSchema, parseBody } from '../core/schemas.js';
import { seal } from '../core/envelope.js';
import { sha256Hex } from '../core/canonical.js';
import { CHAT_CHANNEL, MarketChat } from '../market/chat.js';
import { createLocksClient } from '../locks/client.js';
import { takerFunded } from './taker-funds.js';
import { requireSellerClaimFunds } from './seller-claim-funds.js';
import { claimWarning } from '../core/claim-warning.js';
import { addressProofRequired, validAddressProof } from '../core/address-proof.js';
import { releasesOfferAmount } from '../core/offer-inventory.js';
import { gatewayAvailability, requireResetGateway } from '../market/gateway-status.js';
import { NetworkWatchdog, MARKET_CHANNELS } from '../net/network-watchdog.js';

const OFFERS = 'intercom-dex:offers', MAIN = 'intercom-dex', SIGNERS = 'intercom-dex:signers';
export const SIGNER_ONLINE_SEC = 90;
// An own offer missing from a venue book heard this long after announcing it is reported as not listed.
export const LISTED_AFTER_SEC = 10;
// Signers send a heartbeat every 30 s: until this long after start, a missing heartbeat says nothing, so running trades
// do not abort for signers this app has not heard from yet.
export const SIGNER_WARMUP_MS = 35_000;
// Own open offers are announced again this often; takers on 0.1.14+ count a maker silent for 70 s as probably offline.
export const REANNOUNCE_MS = 45_000;
// While the dashboard shows a market, the makers of its best offer on each side (on 0.1.14+, heard within 70 s) are kept
// connected, at most four in all, so a take there starts talking at once. Older makers are left alone: before 0.1.8
// their peers stop at 64 connections.
export const WARM_MS = 15_000, WARM_VIEW_SEC = 60, WARM_MAX = 4, WARM_SOFTWARE = '0.1.14', WARM_LIVE_SEC = 70;
const WARM_RETRY_SEC = 180;
// A cancel whose announce failed is announced again every 10 s, up to six times.
export const CANCEL_RETRY_MS = 10_000, CANCEL_RETRIES = 6;
// Reports share one send slot every 20 s, including failed sends and restarts. Polling more often keeps the first
// retry near 55 s without sending a burst when several trades complete together.
export const REPORT_POLL_MS = 5000, REPORT_SPACING_SEC = 20, REPORT_MAX_AGE_SEC = 7 * 86400;
const reportRetrySec = attempts => attempts <= 1 ? 55 : Math.min(120 * 2 ** Math.min(attempts - 2, 4), 1800);
export const MAX_TRADES_PER_OFFER = 3;
export const MAX_NEGOTIATIONS_PER_TAKER = 3;
// Declines answer strangers, so they are bounded: one per sender per minute, DECLINES_PER_MINUTE in total. A decline
// marker outlives the take's envelope window (120 s either side of its timestamp) and is then pruned.
export const DECLINES_PER_MINUTE = 30;
export const DECLINES_PER_TAKER = 6;
const DECLINE_RETRIES = 3;
const DECLINE_RETRY_MS = 2000;
const DECLINE_MARKER_SEC = 300;
const beforeLock = t => !isFinished(t) && !t.state.lockAttempted && !t.state.locked && !t.state.escrowOk &&
  !['transferring', 'awaitShares', 'claiming'].includes(t.state.phase);

// A trader: posts and takes offers, then runs the buyer or seller side of each trade.
// `me` = {dexKey, tracAddr, solAddr}; `solana`/`trac` are the chain adapters for this trader's own keys.
export class Trader {
  constructor({ bridge, identity, store, solana, trac, me, serviceKey, mint, platformCollector, profile = null, proof, log = console.log, locks = null, validateBridge }) {
    if (typeof proof?.zkey !== 'string' || !isAbsolute(proof.zkey)) throw new Error('Traders require proof.zkey as an absolute path');
    Object.assign(this, { bridge, identity, store, me, serviceKey, mint: profile?.mint ?? mint, platformCollector: profile?.platformCollector ?? platformCollector, profile, log });
    this.proofPreparation = proof.preparation;
    this.certificates = new CertificatePool({ store, proof, log });
    this.heartbeats = new Map(); this.startedAt = performance.now();
    this.takeQueue = Promise.resolve();
    this.declined = new Map();   // sender -> time of its last decline, for the last minute
    this.host = new TradeHost({ bridge, identity, store, solana, trac, proof, profile, log, certificatePool: this.certificates,
      addressProofRequired: () => !this.registry.usable || addressProofRequired(this.registry.usable),
      onlineSigners: registry => this.#warming() ? null : this.onlineSigners(registry),
      eligibleOnline: (amount, pair, registry) => this.#warming() ? null : this.eligibleOnline(amount, pair, registry),
      // An own open offer's channel stays joined after a trade on it ended: the next taker comes through it.
      keepChannel: ch => this.mine?.has(ch.slice(tradeChannel('').length)) ?? false });
    this.registry = new RegistryView(serviceKey, store, log, profile);
    this.relays = new RegistryRelays(bridge);
    this.network = new NetworkWatchdog({ bridge, log, validate: validateBridge,
      hasSigners: () => this.registry.usable?.signers.some(s => s.status === 'active' && !this.registry.usable.removed.some(r => r.dexKey === s.dexKey)) ?? false,
      restore: current => this.#restoreNetwork(current) });
    this.receive = publicReceiver();
    this.offers = new Map();     // offerId -> {offer, from, firstSeen, lastSeen}
    this.mine = new Map();       // own active offers: offerId -> offer (sizes come from the trades, see #inventory)
    this.bookView = new BookView();
    this.book = this.bookView.books;       // pair -> latest service book
    this.tickers = new Map();
    this.chat = new MarketChat({ chatRelays: profile?.chatRelays ?? [] });
    if (locks?.venueKey) this.locks = createLocksClient({ ...locks,
      adapters: { ...locks.adapters, lastPrice: locks.adapters?.lastPrice ?? ((asset = 'RESET') => this.tickers.get(`${asset}/USDC`)?.last ?? null) } });
  }

  async start() {
    const refreshGateway = () => this.host.trac?.gatewayHealth?.({ fresh: true }).catch(e => this.log('gateway health', e.message));
    refreshGateway();
    this.gatewayTimer = setInterval(refreshGateway, 10000);
    this.gatewayTimer.unref?.();
    await this.relays.update(this.registry.usable);
    for (const ch of MARKET_CHANNELS) await this.bridge.join(ch);
    this.host.hooks.unrouted.push((ch, m) => this.#public(ch, m));
    this.host.hooks.afterStep.push((trade, before) => this.#afterStep(trade, before));
    await this.host.start();
    for (const t of this.host.trades.values()) if (t.role === 'seller' && t.state.phase === 'complete') this.#recordReport(t);
    await this.#sendReports().catch(e => this.log('settlement report', e.message));
    this.reports = setInterval(() => this.#sendReports().catch(e => this.log('settlement report', e.message)), REPORT_POLL_MS);
    await this.#restoreOffers();
    this.#pruneDeclines();
    this.reannounce = setInterval(() => {
      try { this.#pruneDeclines(); this.pruneOffers(); } catch (e) { this.log('prune', e.message); }
      this.#reannounce().catch(e => this.log('offer announce', e.message));
    }, REANNOUNCE_MS);
    this.certificates.start();
    this.viewing = new Map();
    this.warmTimer = setInterval(() => this.#warm().catch(() => {}), WARM_MS);
    this.warmTimer.unref?.();
    // Locks never keep spot trading from starting.
    if (this.locks) await this.locks.start().catch(e => this.log('locks start', e.message));
    this.network.start();
  }

  stop() { this.network.stop(); this.host.stop(); this.certificates.stop(); clearInterval(this.reannounce); clearInterval(this.reports); clearInterval(this.warmTimer); clearInterval(this.gatewayTimer);
    this.locks?.stop().catch(e => this.log('locks stop', e.message)); }

  async #restoreNetwork(current) {
    this.relays.applied = null;
    await this.relays.update(this.registry.usable);
    if (!current()) return;
    await Promise.all([
      this.host.restoreTransport(current),
      this.stakeRuntime?.restore(),
      ...[...this.mine.values()].filter(offer => offer.expiresAt > nowSec()).map(offer => this.bridge.join(tradeChannel(offer.offerId))),
      this.locks?.restoreTransport(current),
    ]);
    this.warmSig = null; this.warmRetryAt = 0;
  }

  addressProofPolicy() {
    return { networkId: this.profile?.peer?.msbNetworkId, now: nowSec(), required: addressProofRequired(this.registry.usable) };
  }

  async #participant(expiresAt) {
    const me = this.registry.usable?.sellerBond && this.stakeRuntime ? { ...this.me, boxKey: this.stakeRuntime.boxKey, stakeVersion: 1 } : this.me;
    if (!this.addressProofPolicy().required) return me;
    const tracProof = await this.host.trac.proveAddress({ dexKey: this.me.dexKey, expiresAt });
    const party = { ...me, tracProof };
    if (!validAddressProof(party, this.addressProofPolicy())) throw new Error('Invalid Trac address proof');
    return party;
  }

  // The dashboard reports the offers a click on its best ask and bid would take.
  noteViewing(pair, offerIds) { this.viewing?.set(pair, { at: nowSec(), offerIds: offerIds.filter(Boolean) }); }

  async warmNow() { this.warmSig = null; await this.#warm(true); return this.warmKept ?? []; }

  async #warm(explain = false) {
    const now = nowSec(), keys = [], skipped = new Set();
    if (now < (this.warmRetryAt ?? 0)) {
      if (explain) this.log('warm makers: no peer keys', `retry in ${this.warmRetryAt - now}s after a failed request`);
      return;
    }
    for (const [pair, v] of this.viewing) {
      if (now - v.at > WARM_VIEW_SEC) { this.viewing.delete(pair); skipped.add('view expired'); continue; }
      for (const id of v.offerIds) {
        const seen = this.offers.get(id), o = seen?.offer;
        let reason;
        if (!o) reason = 'offer not found';
        else if (!o.peerKey) reason = 'missing peerKey';
        else if (o.maker.dexKey === this.identity.publicKey) reason = 'own offer';
        else if (now - (seen.lastSeen ?? 0) > WARM_LIVE_SEC) reason =
          `maker not heard within 70s (${pair}, viewed offer ${id.slice(0, 12)}, last heard ${seen.lastSeen == null ? 'never' : `${now - seen.lastSeen}s ago`})`;
        else try { if (!meetsVersion(o.software, WARM_SOFTWARE)) reason = 'maker software too old'; }
        catch { reason = 'invalid maker software'; }
        if (reason) { skipped.add(reason); continue; }
        if (!keys.includes(o.peerKey)) keys.push(o.peerKey);
      }
    }
    const list = keys.slice(0, WARM_MAX), sig = list.join(',');
    if (!list.length && (explain || this.warmSig)) this.log('warm makers: no peer keys', [...skipped].join(', ') || 'no viewed offers');
    if (sig === this.warmSig) return;
    try {
      this.warmKept = (await this.bridge.request({ type: 'dex_warm', peerKeys: list })).peerKeys ?? list;
      // A full peer or a peer still starting may keep fewer keys; retry that selection on the next interval.
      this.warmSig = this.warmKept.join(',');
      // Logged when it starts, not on every interval while it lasts.
      const none = list.length > 0 && !this.warmKept.length;
      if (none && !this.warmNone) this.log('warm makers: no peer keys', 'peer kept none; connection not ready or maker peer limit reached (see peer log)');
      this.warmNone = none;
    } catch (e) {
      this.warmRetryAt = now + WARM_RETRY_SEC; this.warmSig = null; this.warmKept = [];
      this.log('warm makers unavailable', e.message, `retry in ${WARM_RETRY_SEC}s`);
    }
  }

  #warming() { return performance.now() - this.startedAt < SIGNER_WARMUP_MS; }

  onlineSigners(registry = this.registry.usable) {
    const reg = this.registry.usable, now = performance.now(), minimum = registry?.minSoftware;
    return (reg?.signers ?? []).filter(s => s.status === 'active' && !reg.removed.some(r => r.dexKey === s.dexKey) &&
      this.heartbeats.has(s.dexKey) && now - this.heartbeats.get(s.dexKey).at <= SIGNER_ONLINE_SEC * 1000 &&
      meetsVersion(s.software, minimum) && meetsVersion(this.heartbeats.get(s.dexKey).software, minimum)).map(s => s.dexKey);
  }

  eligibleOnline(amount, pair, registry = this.registry.usable) {
    const online = new Set(this.onlineSigners(registry));
    return this.#eligible(amount, pair, registry).filter(s => online.has(s.dexKey));
  }

  #eligible(amount, pair, registry = this.registry.usable, exclude = []) {
    if (!registry || !pair) return [];
    let entry;
    try { entry = registryPair(registry, pair); } catch { return []; }
    return registry.signers.filter(s => s.status === 'active' && s.assets.includes(entry.base.id) &&
      meetsVersion(s.software, registry.minSoftware) && BigInt(s.limitUsdc) >= BigInt(amount) && !exclude.includes(s.dexKey));
  }

  #newPair(pair, version, software = SOFTWARE) {
    const current = this.registry.usable, snapshot = this.registry.snapshot(version);
    if (!current || !snapshot) throw new Error('No usable registry');
    if (stakeAdmissionRequired(current, nowSec()) && (!current.sellerBond.acceptNew || !this.stakeRuntime?.admission)) throw stakeError('bond_setup_unavailable', { retrySec: 60 });
    if (!meetsVersion(SOFTWARE, current.minSoftware) || !meetsVersion(software, current.minSoftware) ||
        !meetsVersion(SOFTWARE, snapshot.minSoftware) || !meetsVersion(software, snapshot.minSoftware)) throw new Error('update required');
    registryPair(current, pair);
    return registryPair(snapshot, pair);
  }

  // Every authenticated take a maker refuses gets a decline with its reason, so the taker never waits for a timeout.
  // Only takes that fail authentication get no answer. Declines are limited per taker and in total; one that the
  // transport refuses while its stamp queue is busy is sent again a little later.
  #decline(channel, m, reason) {
    const now = nowSec(), name = `decline-${sha256Hex(m.from + m.nonce)}`;
    let total = 0;
    for (const [key, times] of this.declined) {
      const recent = times.filter(at => at > now - 60);
      if (recent.length) { this.declined.set(key, recent); total += recent.length; } else this.declined.delete(key);
    }
    const mine = this.declined.get(m.from) ?? [];
    if (mine.length >= DECLINES_PER_TAKER || total >= DECLINES_PER_MINUTE || this.store.get(name)) return;
    this.declined.set(m.from, [...mine, now]);
    this.store.put(name, { at: now, reason });
    // Released buyers do not recognize new decline enum values. Their existing
    // pre-terms abort binds the maker, offer channel and buyer commitment, and
    // displays this plain reason without entering any money-moving phase.
    const kind = reason === 'update the app' ? 'abort' : 'decline';
    const body = kind === 'abort' ? { tradeId: m.body.offerId, commitment: m.body.commitment, reason }
      : { offerId: m.body.offerId, takeNonce: m.nonce, reason };
    const send = left => this.host.sendPublic(channel, kind, body)
      .catch(e => {
        if (left > 0 && /Stamp queue busy/.test(e.message)) setTimeout(() => send(left - 1), DECLINE_RETRY_MS).unref?.();
        else this.log('decline failed', e.message);
      });
    send(DECLINE_RETRIES);
  }

  #pruneDeclines(now = nowSec()) {
    for (const name of this.store.list('decline-')) if (!(this.store.get(name)?.at > now - DECLINE_MARKER_SEC)) this.store.delete(name);
  }

  async #public(channel, raw) {
    if (channel === CHAT_CHANNEL) { this.chat.receive(raw); return; }
    const m = this.receive(raw);
    if (!m || m.ch !== channel) return;
    if (channel === MAIN && m.from === this.serviceKey) {
      this.network.heard('market');
      if (m.kind === 'registry') {
        if (this.registry.offer(m)) this.log('registry', this.registry.current.version);
        await this.relays.update(this.registry.usable);
      }
      if (m.kind === 'book' && this.#marketMessage(m.body)) this.bookView.full(m.body, nowSec());
      if (m.kind === 'bookDelta') this.bookView.delta(m.body, m.ts, nowSec());
      if (m.kind === 'ticker' && this.#marketMessage(m.body)) this.tickers.set(m.body.pair, m.body);
      if (m.kind === 'status') this.serviceStatus = m.body;
      if (m.kind === 'tradeLog' && this.#marketMessage(m.body, false)) {
        const name = `report-${m.body.tradeId}`, report = this.store.get(name);
        if (report && !report.delivered) this.store.put(name, { ...report, delivered: true });
      }
    } else if (channel === SIGNERS && m.kind === 'heartbeat') {
      const reg = this.registry.usable;
      if (reg?.signers.some(s => s.dexKey === m.from && s.status === 'active') && !reg.removed.some(s => s.dexKey === m.from)) {
        this.network.heard('heartbeat');
        if (m.body.status === 'online') this.heartbeats.set(m.from, { at: performance.now(), software: m.body.software, registryVersion: m.body.registryVersion });
        else this.heartbeats.delete(m.from);
      }
    } else if (channel === OFFERS && m.kind === 'offer' && validOffer(m.body, m.from, this.addressProofPolicy())) {
      try { this.#newPair(m.body.pair, m.body.registryVersion, m.body.software); } catch { return; }
      if (m.from !== this.identity.publicKey) this.network.heard('market');
      const now = nowSec();
      this.pruneOffers(now);
      if (m.body.expiresAt > now) this.offers.set(m.body.offerId, {
        offer: m.body, from: m.from, firstSeen: this.offers.get(m.body.offerId)?.firstSeen ?? now, lastSeen: now,
      });
    } else if (channel === OFFERS && m.kind === 'cancel') {
      if (this.offers.get(m.body.offerId)?.from === m.from) this.offers.delete(m.body.offerId);
    } else if (channel.startsWith('intercom-dex:t:') && m.kind === 'take') {
      this.takeQueue = this.takeQueue.then(() => this.wallets ? this.wallets.exclusive(() => this.#onTake(channel, m)) : this.#onTake(channel, m))
        .catch(e => this.log('take refused', e.message));
      await this.takeQueue;
    }
  }

  // Maker admission is serialized: capacity is reserved before the next take is considered.
  async #onTake(channel, m) {
    const offer = this.mine.get(m.body.offerId), known = offer ?? this.store.get(`offer-${m.body.offerId}`)?.offer;
    const now = nowSec(), reg = this.registry.snapshot(m.body.registryVersion);
    if (channel !== tradeChannel(m.body.offerId) || !known) return;
    const decline = reason => this.#decline(channel, m, reason);
    if (m.from !== m.body.taker.dexKey || m.from === this.me.dexKey) return;
    if (!offer || offer.expiresAt <= now) return decline('expired');
    if (!this.registry.usable) return decline('busy');
    if (!reg || m.body.pair !== offer.pair || m.body.registryVersion !== offer.registryVersion) return decline('invalid');
    const buyerReason = buyerCapabilityReason(this.registry.usable, offer.side === 'sell' ? m.body.taker : offer.maker, now);
    if (buyerReason) return decline(buyerReason);
    let pair;
    try { pair = this.#newPair(offer.pair, offer.registryVersion, m.body.software); }
    catch (e) { return decline(e.message === 'update required' ? 'version' : 'invalid'); }
    const policy = { ...this.addressProofPolicy(), validUntil: m.body.sendBy };
    if (offer.maker.tracAddr !== this.me.tracAddr || offer.maker.solAddr !== this.me.solAddr ||
        !validAddressProof(offer.maker, policy) || !validAddressProof(m.body.taker, policy)) return decline('invalid');
    const trades = [...this.host.trades.values()];
    const duplicate = trades.find(t => t.state.mode === 'maker' && t.state.offerId === offer.offerId && t.state.peer === m.from &&
      t.raw.some(x => x.kind === 'take' && x.body.commitment === m.body.commitment));
    if (duplicate) {
      if (isFinished(duplicate)) return decline('expired');
      for (const envelope of duplicate.outbox[channel] ?? []) this.host.sendEnvelope(duplicate, channel, envelope).catch(e => this.log('send failed', envelope.kind, e.message));
      return;
    }
    if (offer.side === 'buy' && this.proofPreparation?.message()) return decline('busy');
    if (trades.filter(t => t.state.mode === 'maker' && t.state.offerId === offer.offerId && beforeLock(t)).length >= MAX_TRADES_PER_OFFER) return decline('busy');
    if (trades.filter(t => t.state.mode === 'maker' && t.state.peer === m.from && beforeLock(t)).length >= MAX_NEGOTIATIONS_PER_TAKER) return decline('busy');
    const amount = BigInt(m.body.baseAmount);
    const p = reg.params;
    // A take below the pair's smallest trade gets a clear answer instead of silence.
    if (amount < BigInt(pair.minBaseAmount)) return decline('invalid');
    if (m.body.sendBy <= now || Math.abs(m.body.sendBy - (m.ts + p.sendWindowSec)) > 120 ||
        m.body.refundAfter - m.body.sendBy !== p.refundSec - p.sendWindowSec) return decline('invalid');
    if (amount > this.#inventory(offer).available) return decline('insufficient');
    if (this.wallets) {
      // A maker whose clock is off starts no trade; the taker may try again later.
      try { await this.wallets.checkClock(); } catch (e) { this.log('take refused', e.message); return decline('busy'); }
    }
    const quote = quoteAmount(pair, m.body.baseAmount, offer.price), exclude = [this.me.dexKey, m.from];
    if (this.#eligible(quote, offer.pair, reg, exclude).length < p.n ||
        this.eligibleOnline(quote, offer.pair).filter(s => !exclude.includes(s.dexKey)).length < p.k + 1) return decline('signers');
    let draft;
    try {
      draft = buildDraft({ offer, baseAmount: m.body.baseAmount, maker: offer.maker, taker: m.body.taker, registry: reg,
        sendBy: m.body.sendBy, refundAfter: m.body.refundAfter, mint: this.mint, platformCollector: this.platformCollector });
      if (stakeAdmissionRequired(this.registry.usable, now)) {
        draft.bond = offer.side === 'sell' ? this.stakeRuntime.admission.propose(draft, now) : m.body.bond;
        this.stakeRuntime.admission.validate(draft, now);
      }
      if (this.profile) checkProfileTerms(draft, this.profile);
    } catch (e) { this.log('take refused', e.message); return decline('invalid'); }
    const role = offer.side === 'sell' ? 'seller' : 'buyer';
    if (await takerFunded({ terms: draft, role: role === 'seller' ? 'buyer' : 'seller',
      trac: this.host.trac, solana: this.host.solana }) === false) return decline('insufficient');
    if (role === 'seller') {
      const name = `offer-${offer.offerId}`, record = this.store.get(name);
      try { await this.#requireClaimFunds(draft.mint, draft.fees.collector); }
      catch (error) {
        this.store.put(name, { ...record, claimFundingWarning: error.message });
        if (record.claimFundingWarning !== error.message) this.log('take refused', error.message);
        return decline('insufficient');
      }
      if (record.claimFundingWarning) this.store.put(name, { ...record, claimFundingWarning: null });
    }
    try { await requireResetGateway(draft.base, this.host.trac); }
    catch (error) { this.log('take refused', error.message); return decline('reset-gateway'); }
    const create = role === 'seller' ? createSeller : createBuyer;
    const state = create({ mode: 'maker', offerId: offer.offerId, terms: draft, registry: reg, nonce: random32(), entropy: random32(), now,
      networkId: policy.networkId, requireAddressProof: policy.required });
    const key = `${offer.offerId}-${sha256Hex(m.from + m.body.commitment)}`;
    await this.host.addTrade({ key, role, state, lifetimeSec: p.refundSec + 3600 });
    // The durable reservation is installed. Network sends run on this trade's queue, outside admission and the wallet lock.
    this.host.deliver(key, { type: 'tick' });
    this.host.inject(key, m);
  }

  // Whether the venue's last full book lists this own offer: false when a book heard LISTED_AFTER_SEC after the offer
  // was announced leaves it out (the venue does that while the wallet cannot fund the smallest trade), null when
  // that is not known yet, the list is cut at 200 offers, or trades in progress hold part of the offer.
  #listed(o, inv) {
    const at = this.bookView.listedAt.get(o.pair), ids = this.bookView.listed.get(o.pair), posted = this.offers.get(o.offerId)?.firstSeen;
    if (at == null || posted == null || at < posted + LISTED_AFTER_SEC || ids.size >= 200 || inv.reserved > 0n || inv.available <= 0n) return null;
    return ids.has(o.offerId);
  }

  makeOffer(input) {
    return this.wallets ? this.wallets.exclusive(() => this.#makeOffer(input)) : this.#makeOffer(input);
  }

  #requireClaimFunds(mint, collector) {
    return requireSellerClaimFunds({ solana: this.host.solana, address: this.me.solAddr, mint, collector });
  }

  async #makeOffer({ pair, side, baseAmount, price, ttlSec = 3600 }) {
    if (!Number.isSafeInteger(ttlSec) || ttlSec < 60 || ttlSec > 30 * 86400) throw new Error('ttlSec must be 60 s to 30 days');
    if (side === 'buy') this.proofPreparation?.requireReady();
    const reg = this.registry.usable;
    const entry = this.#newPair(pair, reg?.version);
    if (BigInt(baseAmount) < BigInt(entry.minBaseAmount)) throw new Error('Amount below pair minimum');
    const { info } = await this.bridge.info();
    const offer = { registryVersion: reg.version, software: SOFTWARE, pair, side, baseAmount: String(baseAmount), price: String(price), maker: this.me,
      peerKey: info.swarmPublicKey, expiresAt: nowSec() + ttlSec };
    for (;;) {
      offer.maker = await this.#participant(offer.expiresAt + reg.params.sendWindowSec + 120);
      offer.offerId = offerIdOf(offer);
      if (!this.mine.has(offer.offerId) && !this.store.get(`offer-${offer.offerId}`)) break;
      offer.expiresAt++;
    }
    parseBody('offer', offer);
    if (side === 'sell' && stakeAdmissionRequired(reg, nowSec()) && !this.stakeRuntime?.admission.covered(offer, nowSec())) throw stakeError('bond_not_reserved', {});
    if (this.wallets) await this.wallets.requireFunds({ role: side === 'sell' ? 'seller' : 'buyer', base: entry.base,
      baseAmount, quoteAmount: quoteAmount(entry, baseAmount, price), fees: { platformFeeBps: reg.fee.platformFeeBps, tradeFeeBps: reg.fee.tradeFeeBps } });
    if (side === 'sell') await this.#requireClaimFunds(this.mint, reg.fee.collector);
    await requireResetGateway(entry.base, this.host.trac);
    this.store.put(`offer-${offer.offerId}`, { offer, cancelled: false });
    this.mine.set(offer.offerId, offer);
    await this.bridge.join(tradeChannel(offer.offerId));
    await this.host.sendPublic(OFFERS, 'offer', offer);
    this.offers.set(offer.offerId, { offer, from: this.identity.publicKey, firstSeen: nowSec(), lastSeen: nowSec() });
    return offer;
  }

  async cancelOffer(offerId) {
    const offer = this.mine.get(offerId);
    if (!offer) throw new Error('Not my offer');
    this.store.put(`offer-${offerId}`, { offer, cancelled: true });
    this.mine.delete(offerId); this.offers.delete(offerId);
    // The cancel stands once stored. A failed announce is repeated in the background (until then peers keep the offer
    // up to 300 s and their takes of it are declined as expired), so the caller is never told it failed.
    try { await this.host.sendPublic(OFFERS, 'cancel', { offerId }); }
    catch { this.#announceCancel(offerId, CANCEL_RETRIES); }
    return { offerId, cancelled: true };
  }

  #announceCancel(offerId, left) {
    const timer = setTimeout(() => this.host.sendPublic(OFFERS, 'cancel', { offerId })
      .catch(() => { if (left > 1) this.#announceCancel(offerId, left - 1); }), CANCEL_RETRY_MS);
    timer.unref?.();
  }

  // Own offers that are not cancelled, expired or filled come back after a restart.
  async #restoreOffers() {
    const now = nowSec();
    for (const name of this.store.list('offer-')) {
      const rec = this.store.get(name);
      if (!rec?.offer || rec.cancelled || rec.offer.expiresAt <= now || rec.offer.maker.dexKey !== this.identity.publicKey) continue;
      if (rec.offer.offerId !== offerIdOf(rec.offer) || this.#inventory(rec.offer).filled >= BigInt(rec.offer.baseAmount)) continue;
      if (!validAddressProof(rec.offer.maker, this.addressProofPolicy())) {
        this.store.put(name, { ...rec, cancelled: true });
        this.log('offer ended: Trac address proof required; post a new offer', rec.offer.offerId.slice(0, 12));
        continue;
      }
      this.mine.set(rec.offer.offerId, rec.offer);
      this.offers.set(rec.offer.offerId, { offer: rec.offer, from: this.identity.publicKey, firstSeen: now, lastSeen: now });
      await this.bridge.join(tradeChannel(rec.offer.offerId));
      this.log('offer restored', rec.offer.offerId.slice(0, 12));
    }
  }

  // Sizes of an own offer, derived from this maker's trades on it (trades are persisted, so this survives restarts):
  // a trade holds its amount while it runs, keeps it once it completed (or the seller's tokens may have left), and
  // gives it back when aborted, when our buyer was refunded, or when our seller never sent before a refund.
  #inventory(offer) {
    let reserved = 0n, filled = 0n;
    for (const t of this.host.trades.values()) {
      const s = t.state;
      if (s.offerId !== offer.offerId || s.mode !== 'maker' || releasesOfferAmount(t)) continue;
      const amount = BigInt(s.terms?.baseAmount ?? s.draft.baseAmount);
      if (isFinished(t)) filled += amount; else reserved += amount;
    }
    return { reserved, filled, available: BigInt(offer.baseAmount) - reserved - filled };
  }

  async #reannounce(offerId = null) {
    const now = nowSec();
    for (const [id, offer] of this.mine) {
      if (offerId !== null && id !== offerId) continue;
      const inv = this.#inventory(offer);
      if (offer.expiresAt <= now || inv.filled >= BigInt(offer.baseAmount)) { this.mine.delete(id); continue; }
      if (!validAddressProof(offer.maker, this.addressProofPolicy())) {
        this.log('offer ended: Trac address proof required; post a new offer', id.slice(0, 12));
        await this.cancelOffer(id);
        continue;
      }
      let entry;
      try { entry = this.#newPair(offer.pair, offer.registryVersion, offer.software); } catch { continue; }
      // A rest below the pair's smallest trade can never be taken: the offer ends instead of being announced as dust.
      if (inv.reserved === 0n && inv.available < BigInt(entry.minBaseAmount)) {
        this.log('offer ends, its rest is below the smallest trade', id.slice(0, 12), inv.available.toString());
        await this.cancelOffer(id).catch(e => this.log('offer end', e.message));
        continue;
      }
      if (offer.side === 'sell' && stakeAdmissionRequired(this.registry.usable, now) && !this.stakeRuntime?.admission.covered(offer, now)) continue;
      if (inv.available > 0n) {
        await this.host.sendPublic(OFFERS, 'offer', offer);
        this.offers.set(id, { offer, from: this.identity.publicKey, firstSeen: this.offers.get(id)?.firstSeen ?? now, lastSeen: nowSec() });
      }
    }
  }

  pruneOffers(now = nowSec()) {
    for (const [id, seen] of this.offers) if (!freshOffer(seen, now)) this.offers.delete(id);
  }

  availableOffer(offerId, now = nowSec()) {
    const seen = this.offers.get(offerId);
    if (!freshOffer(seen, now)) { this.offers.delete(offerId); return null; }
    if (!validAddressProof(seen.offer.maker, this.addressProofPolicy())) return null;
    if (stakeAdmissionRequired(this.registry.usable, now) && !this.stakeRuntime?.admission) return null;
    if (seen.offer.maker.dexKey === this.me.dexKey) return null;
    const pair = seen.offer.pair;
    return availableOffer(seen, this.book.get(pair), this.bookView.inventory.get(pair) ?? this.book.get(pair), now, this.bookView.heard.get(pair));
  }

  // Taker side. `price` is the price the caller saw; the take only starts when the offer has exactly that price.
  takeOffer(offerId, baseAmount, price) {
    return this.wallets ? this.wallets.exclusive(() => this.#takeOffer(offerId, baseAmount, price)) : this.#takeOffer(offerId, baseAmount, price);
  }

  async #takeOffer(offerId, baseAmount, price) {
    // A sale into a bid needs a recent signed stake check; renew it first when it is old (shared, bounded).
    if (this.offers.get(offerId)?.offer.side === 'buy' && stakeAdmissionRequired(this.registry.usable, nowSec()))
      await this.stakeRuntime?.admission?.ensure?.(30);
    const seen = this.offers.get(offerId), reg = seen && this.registry.snapshot(seen.offer.registryVersion), now = nowSec();
    if (!seen) throw new Error(STALE_OFFER_MESSAGE);
    if (seen.offer.maker.dexKey === this.identity.publicKey) throw new Error('Own offer');
    this.#newPair(seen.offer.pair, seen.offer.registryVersion, seen.offer.software);
    const offer = this.availableOffer(offerId, now);
    if (!offer) throw new Error(STALE_OFFER_MESSAGE);
    if (offer.side === 'sell') this.proofPreparation?.requireReady();
    if (!reg) throw new Error(this.registry.conflict ? 'The venue published two different registries; trading is paused' : 'No registry yet');
    const amount = String(baseAmount ?? offer.baseAmount);
    const pair = this.#newPair(offer.pair, offer.registryVersion, offer.software);
    if (price === undefined || String(price) !== offer.price) throw new Error(`Offer price is ${offer.price}, not ${price}`);
    if (offer.expiresAt <= now + 60) throw new Error('Offer expires too soon');
    if (!/^[1-9][0-9]*$/.test(amount) || BigInt(amount) > BigInt(offer.baseAmount)) throw new Error('Amount must be 1 to the offer size in base units');
    const quote = quoteAmount(pair, amount, offer.price), exclude = [this.me.dexKey, offer.maker.dexKey];
    if (this.#eligible(quote, offer.pair, reg, exclude).length < reg.params.n ||
        this.eligibleOnline(quote, offer.pair).filter(s => !exclude.includes(s.dexKey)).length < reg.params.k + 1) throw new Error('Not enough signers online');
    const taker = await this.#participant(now + reg.params.sendWindowSec);
    const buyerReason = buyerCapabilityReason(this.registry.usable, offer.side === 'sell' ? taker : offer.maker, now);
    if (buyerReason && offer.side === 'buy') throw stakeError('bond_buyer_outdated', {});
    if (buyerReason) throw new Error(buyerReason);
    const draft = buildDraft({ offer, baseAmount: amount, maker: offer.maker, taker, registry: reg,
      sendBy: now + reg.params.sendWindowSec, refundAfter: now + reg.params.refundSec, mint: this.mint, platformCollector: this.platformCollector });
    if (stakeAdmissionRequired(this.registry.usable, now) && offer.side === 'buy') draft.bond = this.stakeRuntime.admission.propose(draft, now);
    if (this.profile) checkProfileTerms(draft, this.profile);
    const role = offer.side === 'sell' ? 'buyer' : 'seller';
    if (this.wallets) await this.wallets.requireFunds({ role, ...draft });
    if (role === 'seller') await this.#requireClaimFunds(draft.mint, draft.fees.collector);
    await requireResetGateway(draft.base, this.host.trac);
    const current = this.availableOffer(offerId);
    if (!current) throw new Error(STALE_OFFER_MESSAGE);
    if (BigInt(amount) > BigInt(current.baseAmount)) throw new Error('Amount must be 1 to the offer size in base units');
    const create = role === 'seller' ? createSeller : createBuyer;
    const policy = this.addressProofPolicy();
    const state = create({ mode: 'taker', offerId, terms: draft, registry: reg, nonce: random32(), entropy: random32(), now,
      networkId: policy.networkId, requireAddressProof: policy.required });
    const key = `${offerId}-${random32()}`;
    await this.host.addTrade({ key, role, state, makerPeer: offer.peerKey, lifetimeSec: reg.params.refundSec + 3600 });
    await this.host.deliver(key, { type: 'tick' });
    return { key, role, offerId, baseAmount: amount, quoteAmount: draft.quoteAmount };
  }

  async #afterStep(trade, before) {
    const s = trade.state;
    // The buyer summons the committee after both signatures, repeating until enough acks arrive.
    if (trade.role === 'buyer' && s.tradeId && s.terms && !['aborted', 'complete', 'refunded'].includes(s.phase)) {
      const sigs = this.#termsSigs(trade);
      const waiting = ['awaitCertificate', 'preparingDeal', 'proving', 'awaitAcks', 'locking'].includes(s.phase);
      if (sigs && waiting && (!trade.summonedAt || nowSec() - trade.summonedAt >= 20) && (s.acks?.length ?? 0) < s.terms.k) {
        trade.summonedAt = nowSec();
        await this.host.sendPublic(SIGNERS, 'summon', { tradeId: s.tradeId, terms: s.terms, sigs });
      }
    }
    // Maker bookkeeping and the settlement report for the service.
    if (s.mode === 'maker' && s.phase === 'lost' && before.phase !== 'lost' && releasesOfferAmount(trade)) {
      await this.#reannounce(s.offerId).catch(e => this.log('offer announce', e.message));
    }
    if (s.phase === 'complete' && trade.role === 'seller') this.#recordReport(trade);
  }

  // Completed sales wait for the venue's tradeLog. Retries back off to half an hour and end after seven days;
  // delivered and abandoned records stay in the journal so restarting cannot recreate the backlog. The venue
  // takes its proof from the chains; the claim signature is only included when this harness saw it.
  #recordReport(trade) {
    const s = trade.state, now = nowSec();
    if (this.store.get(`report-${s.tradeId}`)) return false;
    const claimSignature = this.#claimSignature(trade);
    this.store.put(`report-${s.tradeId}`, { firstAt: Math.min(s.now ?? now, now), lastSentAt: 0, attempts: 0, body: { offerId: s.offerId, tradeId: s.tradeId, terms: s.terms,
      hashHex: s.H, txHash: s.txHash, ...(claimSignature ? { claimSignature } : {}) } });
    return true;
  }

  async #sendReports() {
    if (this.reportSending) return;
    this.reportSending = true;
    try {
      const now = nowSec();
      for (const t of this.host.trades.values()) {
        if (t.role === 'seller' && t.state.phase === 'complete') try { this.#recordReport(t); } catch (e) { this.log('settlement report', e.message); }
      }
      let due;
      for (const name of this.store.list('report-')) {
        const r = this.store.get(name);
        if (!r || r.delivered || r.abandoned) continue;
        if (now - r.firstAt >= REPORT_MAX_AGE_SEC) {
          this.store.put(name, { ...r, abandoned: true });
          continue;
        }
        // Journals from older apps have only firstAt/lastSentAt/body.
        const attempts = r.attempts ?? (r.lastSentAt ? 1 : 0);
        const nextAt = r.nextAt ?? (r.lastSentAt ? r.lastSentAt + reportRetrySec(attempts) : r.firstAt);
        if (nextAt <= now && (!due || nextAt < due.nextAt)) due = { name, r, attempts, nextAt };
      }
      if (!due || now - (this.store.get('settlement-report-schedule')?.lastAttemptAt ?? -Infinity) < REPORT_SPACING_SEC) return;
      const { name, r, attempts } = due;
      // Count attempts before awaiting the bridge, even on timeout. Never overwrite a tradeLog received mid-send.
      this.store.put('settlement-report-schedule', { lastAttemptAt: now });
      this.store.put(name, { ...r, attempts: attempts + 1, lastSentAt: now, nextAt: now + reportRetrySec(attempts + 1) });
      try {
        if (this.profile) checkProfileTerms(r.body.terms, this.profile);
        await this.host.sendPublic(OFFERS, 'settled', r.body);
      } catch (e) { this.log('settlement report', name.slice(7, 19), e.message); }
    } finally { this.reportSending = false; }
  }

  #termsSigs(trade) {
    const s = trade.state;
    const own = (trade.outbox[tradeChannel(s.tradeId)] ?? []).find(e => e.kind === 'termsSig');
    const peer = trade.raw.find(m => m.kind === 'termsSig' && m.from === s.peer && m.body.tradeId === s.tradeId);
    return own && peer && termsTradeId(s.terms) === s.tradeId ? [own, peer] : null;
  }

  #claimSignature(trade) {
    const sent = (trade.outbox[tradeChannel(trade.state.tradeId)] ?? []).find(e => e.kind === 'claimed');
    return sent?.body.claimSignature;
  }

  #marketMessage(body, current = true) {
    try {
      registryPair(this.registry.snapshot(body.registryVersion), body.pair);
      if (current) registryPair(this.registry.usable, body.pair);
      if (body.offers?.some(o => o.pair !== body.pair || o.registryVersion !== body.registryVersion)) return false;
      return true;
    } catch { return false; }
  }

  readChat(since) { return this.chat.read(since); }

  async sayChat(input) {
    const body = { ...chatInputSchema.parse(input), ts: nowSec() };
    const envelope = seal({ kind: 'chat', ch: CHAT_CHANNEL, body }, this.identity.secretKey, { ts: body.ts, nonce: random32() });
    // Reserve before awaiting transport: concurrent sends and our network echo share the same limits.
    const record = this.chat.receive(envelope);
    if (!record) throw new Error('Wait a few seconds before the next message');
    await this.bridge.send(CHAT_CHANNEL, envelope);
    return record;
  }

  stakeView() {
    const r = this.registry.usable, policy = r?.sellerBond && effectiveSettings(r.sellerBond, nowSec());
    const pieces = r?.sellerBond ? Object.values(new StakeLedger({ store: this.store, address: this.me.tracAddr,
      context: { networkId: r.sellerBond.networkId, venueKey: r.sellerBond.venueKey, epoch: r.sellerBond.epoch } }).read().pieces) : [];
    let openOffersUsd = 0n;
    for (const offer of this.mine.values()) {
      if (offer.side !== 'sell') continue;
      const pair = r?.pairs.find(p => p.pair === offer.pair), remaining = this.#inventory(offer).available;
      if (pair && remaining > 0n && offer.expiresAt > nowSec()) {
        const quote = remaining * priceUnits(offer.price) * 1000000n / 10n ** BigInt(pair.base.decimals + 12);
        openOffersUsd += quote + quote * BigInt(r.fee.platformFeeBps) / 10000n + quote * BigInt(r.fee.tradeFeeBps) / 10000n;
      }
    }
    const reference = this.store.get('stake-price-reference'), now = nowSec();
    const price = reference && reference.epochId === r?.sellerBond?.epoch.id && reference.cutoffAt <= now && now - reference.cutoffAt <= STAKE_SHOWN_SEC ? reference.q : null;
    const operation = this.store.get('stake-client-operation');
    const pending = operation?.kind === 'deposit' && !operation.done ? operation.pieces.filter(p => !p.abandoning && !p.abandoned && !pieces.some(x => x.unitId === p.funded?.[0]?.fact.body.unitId))
      .reduce((sum, p) => sum + BigInt(p.descriptor.principalReset), 0n).toString() : '0';
    const requested = operation?.kind === 'withdraw' && !operation.done ? new Set(operation.pieces.map(p => p.unitId)) : new Set();
    const projectedPieces = pieces.map(p => requested.has(p.unitId) && p.state === 'free' ? { ...p, state: 'withdrawing' } : p);
    const rewardRecord = this.store.get('stake-reward-status');
    const reward = rewardRecord?.source === r?.sellerBond?.rewardService?.dexKey && rewardRecord?.address === this.me.tracAddr ? rewardRecord.rewards : null;
    const rewardFresh = rewardRecord?.at <= now && now - rewardRecord.at <= STAKE_SHOWN_SEC;
    return { stake: { ...stakeStatus({ pieces: projectedPieces, pending, price, openOffersUsd: openOffersUsd.toString(), settings: policy?.settings ?? null }),
      ...(operation ? { operationId: operation.operationId, operationPending: !operation.done } : {}),
      ...(withdrawalStatus(operation, pieces) ? { withdrawal: withdrawalStatus(operation, pieces) } : {}) }, rewards: rewardsStatus({
        ...(reward ?? {}), ...(!rewardFresh ? { poolState: 'unknown', poolBalance: null, ratePerDay: '0' } : {}),
        dailyBudget: policy?.settings.rewards.dailyReset ?? null, activeWeightBps: policy?.settings.rewards.activeWeightBps ?? null }) };
  }

  stakeAction(input) {
    const args = stakeRequestSchema.parse(input);
    if (args.action === 'status') return { ok: true, ...this.stakeView() };
    const units = amount => { const [whole, fraction = ''] = amount.split('.'); return (BigInt(whole) * 100000000n + BigInt(fraction.padEnd(8, '0'))).toString(); };
    return args.action === 'deposit' ? this.stakeDeposit(units(args.amount)) : this.stakeWithdraw(!args.amount || args.amount === 'all' ? 'all' : units(args.amount));
  }

  stakePreview(units) {
    if (!this.stakeRuntime?.client) throw stakeError('bond_setup_unavailable', { retrySec: 60 });
    return this.stakeRuntime.client.preview(units);
  }
  bondPreview(input) { return previewBond(this, input, nowSec()); }
  stakeDeposit(units) {
    if (!this.stakeRuntime?.client) throw stakeError('bond_setup_unavailable', { retrySec: 60 });
    return this.stakeRuntime.client.deposit(units);
  }
  stakeWithdraw(units = 'all') {
    if (!this.stakeRuntime?.client) throw stakeError('bond_setup_unavailable', { retrySec: 60 });
    return this.stakeRuntime.client.withdraw(units);
  }

  async retryDelivery(input) {
    if (typeof input === 'string') {
      const own = this.host.trades.get(input);
      if (!own || own.role !== 'seller') throw new Error('No active seller delivery for this trade');
      input = { tradeId: own.state.tradeId };
    }
    const { tradeId } = retryDeliverySchema.parse(input), now = nowSec();
    const trade = [...this.host.trades.values()].find(t => t.state.tradeId === tradeId && t.role === 'seller');
    if (!trade || !['transferring', 'awaitShares'].includes(trade.state.phase)) throw new Error('No active seller delivery for this trade');
    if (trade.state.transferFinal === true) return { ok: true, tradeId, delivery: deliveryStatus(trade, now) };
    const name = `delivery-retry-${tradeId}`, prior = this.store.get(name);
    if (prior && now < prior.at + 10) return { ok: true, tradeId, throttled: true, retryAfterSec: prior.at + 10 - now, delivery: deliveryStatus(trade, now) };
    this.store.put(name, { at: now });
    // The reducer and adapter retain deadline/intent authority. A click cannot choose new bytes or an amount.
    await this.host.deliver(trade.key, { type: 'resume' });
    return { ok: true, tradeId, delivery: deliveryStatus(trade, nowSec()) };
  }

  deliveryProjection(trade) {
    const bond = this.bondProjection(trade);
    return bond ? { ...trade, state: { ...trade.state, penaltyPaid: bond.state === 'paid' } } : trade;
  }

  bondProjection(trade) {
    if (!trade.state.terms?.bond) return null;
    const policy = trade.state.registry?.sellerBond ?? this.registry.snapshot(trade.state.terms?.registryVersion)?.sellerBond;
    return tradeBondStatus(trade, this.store.get(`stake-trade-penalty-${trade.state.tradeId}`), policy);
  }

  status() {
    this.pruneOffers();
    const health = this.host.trac?.gatewayHealthStatus?.() ?? { ok: false };
    const availability = pair => gatewayAvailability(pair, health);
    const open = new Set((this.registry.usable?.pairs ?? []).filter(p => p.status === 'open').map(p => p.pair));
    return {
      ...this.stakeView(), warnings: deliveryWarnings([...this.host.trades.values()].map(t => this.deliveryProjection(t)), nowSec()),
      software: SOFTWARE, updateRequired: !!this.registry.usable && !meetsVersion(SOFTWARE, this.registry.usable.minSoftware),
      message: this.registry.usable && !meetsVersion(SOFTWARE, this.registry.usable.minSoftware) ? 'update required' : '',
      pairs: pairStatus(this.registry.usable, health), serviceStatus: this.serviceStatus ?? null,
      me: this.me, registryVersion: this.registry.current?.version ?? null, registryConflict: this.registry.conflict,
      signersOnline: this.onlineSigners(), network: this.network.status(), certificatesReady: this.certificates.available().length,
      // lastSeen: when this program last heard the maker announce the offer (Unix seconds); makers announce every 45 s.
      offers: [...this.offers.keys()].map(id => { const o = this.availableOffer(id); return o && open.has(o.pair) && { ...o, ...availability(o.pair), lastSeen: this.offers.get(id).lastSeen }; }).filter(Boolean),
      mine: [...this.mine.values()].map(o => { const inv = this.#inventory(o);
        const pause = o.side === 'sell' && stakeAdmissionRequired(this.registry.usable, nowSec())
          ? this.stakeRuntime?.admission.coverage(o, nowSec()) ?? (!this.stakeRuntime ? { code: 'stake_short', message: 'Stake coverage is unavailable; this offer is paused.' } : null) : null;
        return { ...o, ...availability(o.pair), available: inv.available.toString(), reserved: inv.reserved.toString(), filled: inv.filled.toString(), listed: this.#listed(o, inv),
          ...(pause ? { listed: false, pause } : {}),
          warning: this.store.get(`offer-${o.offerId}`)?.claimFundingWarning ?? null }; }),
      trades: [...this.host.trades.values()].map(t => ({ key: t.key, role: t.role, phase: t.state.phase, reason: t.state.reason ?? null,
        ...(this.bondProjection(t) ? { bond: this.bondProjection(t) } : {}),
        ...(deliveryStatus(this.deliveryProjection(t), nowSec()) ? { delivery: deliveryStatus(this.deliveryProjection(t), nowSec()) } : {}),
        claimFailure: t.state.claimFailure ?? null, warning: claimWarning(t.state),
        tradeId: t.state.tradeId, H: t.state.H ?? null, committee: t.state.terms?.committee.map(c => c.dexKey) ?? [],
        pair: t.state.draft?.pair, baseAmount: t.state.draft?.baseAmount, quoteAmount: t.state.draft?.quoteAmount })),
      book: Object.fromEntries([...this.book].filter(([pair]) => open.has(pair))),
      tickers: Object.fromEntries([...this.tickers].filter(([pair]) => open.has(pair))), chat: this.readChat(),
    };
  }
}
