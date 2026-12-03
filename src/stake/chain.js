import { SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { readAccount } from '../solana/rpc.js';

// Finalized chain time, using the lower agreeing observation. Missing readers
// or a disagreement never advance custody or proof deadlines.
// Readers within this many seconds of each other agree. Two members reading the clock moments apart can also be this far
// apart, so a member checking another member's reading allows the same window before calling it from the future.
export const CLOCK_SKEW_SEC = 5;

// One reading serves every caller in this process for two seconds, and callers that ask while a read is out share it.
// Each stake role asked several times a second; on the free public readers (since 11-18) several roles behind one
// address were throttled and up to 88 checks a day failed with "unavailable or disagree". A reused reading is older,
// so it can only delay a deadline, and stays well inside CLOCK_SKEW_SEC of a fresh one.
export const CLOCK_REUSE_MS = 2000;
// Each reader gets this long. 3 s was too short on a busy machine: its replies waited behind other work and every
// stake check failed although the readers were fine. A late answer only delays a deadline.
export const CLOCK_TIMEOUT_MS = 6000;
// The first `need` readers are asked first (list your own paid readers first); the others only when one of those
// fails, disagrees or has not answered after this long.
export const CLOCK_HEDGE_MS = 1500;
const readings = new Map();

export async function finalizedStakeClock({ endpoints, need = 2, timeoutMs = CLOCK_TIMEOUT_MS, hedgeMs = CLOCK_HEDGE_MS, read = readAccount, reuseMs = read === readAccount ? CLOCK_REUSE_MS : 0 }) {
  if (!Array.isArray(endpoints) || !Number.isSafeInteger(need) || need < 2 || endpoints.length < need || new Set(endpoints).size !== endpoints.length) throw new Error('Two distinct finalized readers required');
  if (!(reuseMs > 0)) return readClock({ endpoints, need, timeoutMs, hedgeMs, read });
  const key = JSON.stringify([need, timeoutMs, endpoints]), known = readings.get(key);
  if (known?.value && performance.now() - known.at < reuseMs) return { ...known.value };
  if (known?.pending) return { ...await known.pending };
  const pending = readClock({ endpoints, need, timeoutMs, hedgeMs, read });
  if (readings.size >= 32) readings.clear();
  readings.set(key, { pending });
  try {
    const value = await pending;
    readings.set(key, { value, at: performance.now() });
    return { ...value };
  } catch (error) {
    if (readings.get(key)?.pending === pending) readings.delete(key);
    throw error;
  }
}

async function readClock({ endpoints, need, timeoutMs, hedgeMs, read }) {
  // A malformed answer counts like a missing one.
  const readOne = endpoint => Promise.resolve().then(() => read(endpoint, SYSVAR_CLOCK_PUBKEY, { timeoutMs, commitment: 'finalized' })).then(c => {
    if (!c?.value || c.value.owner !== 'Sysvar1111111111111111111111111111111111111' || c.value.data?.length !== 40 ||
        !Number.isSafeInteger(c.slot) || c.slot < 0) return null;
    const at = Number(c.value.data.readBigInt64LE(32));
    return Number.isSafeInteger(at) && at >= 0 ? { at, slot: c.slot } : null;
  }, () => null);
  let rest = null;
  const others = () => rest ??= endpoints.slice(need).map(readOne);
  const timer = endpoints.length > need && hedgeMs >= 0 ? setTimeout(others, hedgeMs) : null;
  timer?.unref?.();
  let clocks = (await Promise.all(endpoints.slice(0, need).map(readOne))).filter(Boolean);
  clearTimeout(timer);
  let found = agreeing(clocks, need);
  if (!found && endpoints.length > need) {
    clocks = clocks.concat((await Promise.all(others())).filter(Boolean));
    found = agreeing(clocks, need);
  }
  if (found) return found;
  throw Object.assign(new Error('Finalized clocks unavailable or disagree'), { clocks });
}

// The oldest group of readers within five seconds of each other wins, so time never runs ahead of the agreeing
// readers; one lone reader that lags or runs ahead is left out instead of blocking all others.
function agreeing(clocks, need) {
  const sorted = [...clocks].sort((a, b) => a.at - b.at);
  for (const low of sorted) {
    const group = sorted.filter(c => c.at >= low.at && c.at - low.at <= CLOCK_SKEW_SEC);
    if (group.length >= need) return { at: low.at, slot: Math.min(...group.map(c => c.slot)) };
  }
  return null;
}

// Counted stake time for checks that need only the time (admission, prices, rewards, custody deadlines), never a slot.
// After readers agree, this process counts the seconds itself for up to CLOCK_COUNT_MS before reading again, so a
// role reads the clock about twice a minute instead of every two seconds (each read goes to every first reader; paid
// readers bill each one). When readers fail at that point, one reader within CLOCK_SKEW_SEC of the counted time keeps
// it going, for at most CLOCK_CONFIRM_MS after the last time two agreed: a single reader can only hold the time back
// (the lower value wins), never move it more than CLOCK_SKEW_SEC. A paused or suspended machine (its wall clock and
// its own timer differ by more than two seconds) reads again. Penalty and delivery evidence keep finalizedStakeClock:
// their slot must belong to a real reading.
export const CLOCK_COUNT_MS = 30_000;
export const CLOCK_CONFIRM_MS = 300_000;
const counted = new Map();

export async function countedStakeClock(options = {}, { mono = () => performance.now(), wall = () => Date.now(),
  countMs = CLOCK_COUNT_MS, confirmMs = CLOCK_CONFIRM_MS } = {}) {
  const key = JSON.stringify([options.need ?? 2, options.endpoints]);
  const sinceAnchor = anchor => {
    const t = mono(), elapsed = t - anchor.mono;
    return elapsed >= 0 && Math.abs((wall() - anchor.wall) - elapsed) <= 2000 ? { t, elapsed } : null;
  };
  const known = counted.get(key), since = known && sinceAnchor(known);
  if (since && since.elapsed < countMs) return { at: known.at + Math.floor(since.elapsed / 1000) };
  try {
    const { at } = await finalizedStakeClock(options);
    if (counted.size >= 32) counted.clear();
    counted.set(key, { at, mono: mono(), wall: wall(), agreed: mono() });
    return { at };
  } catch (error) {
    const prior = counted.get(key), now = prior && sinceAnchor(prior);
    if (now && now.t - prior.agreed < confirmMs && Array.isArray(error?.clocks)) {
      const expected = prior.at + Math.floor(now.elapsed / 1000);
      const near = error.clocks.filter(c => Math.abs(c.at - expected) <= CLOCK_SKEW_SEC).map(c => c.at);
      if (near.length) {
        const at = Math.min(expected, ...near);
        counted.set(key, { at, mono: mono(), wall: wall(), agreed: prior.agreed });
        return { at };
      }
    }
    throw error;
  }
}
