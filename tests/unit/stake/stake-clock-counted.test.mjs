import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizedStakeClock, countedStakeClock, CLOCK_COUNT_MS, CLOCK_CONFIRM_MS } from '../../../src/stake/chain.js';

// Readers named by their offset: reader '3' answers base + 3. 'down' fails, 'slow:<ms>' answers base after a delay.
function readers(state) {
  const calls = [];
  const read = async endpoint => {
    calls.push(endpoint);
    if (state.down?.has(endpoint) || endpoint === 'down') throw Error('offline');
    if (endpoint.startsWith('slow:')) await new Promise(r => setTimeout(r, Number(endpoint.slice(5))));
    const data = Buffer.alloc(40); data.writeBigInt64LE(BigInt(state.base + (Number(endpoint) || 0)), 32);
    return { slot: state.base, value: { owner: 'Sysvar1111111111111111111111111111111111111', data } };
  };
  return { read, calls };
}

test('the first two readers answer alone; the others are asked only when one of them fails', async () => {
  const state = { base: 1000 }, { read, calls } = readers(state);
  assert.deepEqual(await finalizedStakeClock({ endpoints: ['0', '1', '2'], read }), { at: 1000, slot: 1000 });
  assert.deepEqual(calls, ['0', '1'], 'paid first readers only');
  calls.length = 0; state.down = new Set(['1']);
  assert.deepEqual(await finalizedStakeClock({ endpoints: ['0', '1', '2'], read }), { at: 1000, slot: 1000 });
  assert.deepEqual(calls, ['0', '1', '2'], 'fallback after a failure');
  calls.length = 0; state.down = new Set(['1', '2']);
  await assert.rejects(finalizedStakeClock({ endpoints: ['0', '1', '2'], read }), e => /disagree/.test(e.message) && e.clocks.length === 1);
});

test('a slow first reader brings in the others after the hedge delay', async () => {
  const state = { base: 1000 }, { read, calls } = readers(state);
  const result = await finalizedStakeClock({ endpoints: ['0', 'slow:200', '2'], read, hedgeMs: 20 });
  assert.deepEqual(result, { at: 1000, slot: 1000 });
  assert.deepEqual(calls, ['0', 'slow:200', '2']);
});

test('counted time reads once, then counts seconds without reading until the count window ends', async () => {
  const state = { base: 5000 }, { read, calls } = readers(state);
  let t = 0; const time = { mono: () => t, wall: () => 1e12 + t };
  const options = { endpoints: ['c0', 'c1'], read };
  assert.deepEqual(await countedStakeClock(options, time), { at: 5000 });
  assert.equal(calls.length, 2);
  t = 7900; state.base = 9999;
  assert.deepEqual(await countedStakeClock(options, time), { at: 5007 }, 'counted, no slot, readers not asked');
  assert.equal(calls.length, 2);
  t = CLOCK_COUNT_MS + 1; state.base = 5031;
  assert.deepEqual(await countedStakeClock(options, time), { at: 5031 });
  assert.equal(calls.length, 4, 'read again after the window');
});

test('when readers fail, one reader near the counted time keeps it, holding it back but never ahead; not past the confirm window', async () => {
  const state = { base: 7000 }, { read } = readers(state);
  let t = 0; const time = { mono: () => t, wall: () => 1e12 + t };
  const options = { endpoints: ['d0', 'd1'], read };
  await countedStakeClock(options, time);
  t = CLOCK_COUNT_MS + 1000; state.base = 7029; state.down = new Set(['d1']);
  assert.deepEqual(await countedStakeClock(options, time), { at: 7029 }, 'one reader 2 s behind the counted 7031 holds it back');
  t += CLOCK_COUNT_MS + 1000; state.base = 7090;
  await assert.rejects(countedStakeClock(options, time), /disagree/, 'a lone reader far from the counted time is refused');
  t = CLOCK_CONFIRM_MS + 10; state.base = 7000 + Math.floor(t / 1000);
  await assert.rejects(countedStakeClock(options, time), /disagree/, 'one reader alone is not enough long after two agreed');
  state.down = new Set();
  assert.equal((await countedStakeClock(options, time)).at, state.base, 'two readers agree again');
});

test('a machine that was paused or had its clock moved reads again instead of counting', async () => {
  const state = { base: 3000 }, { read, calls } = readers(state);
  let t = 0, w = 1e12; const time = { mono: () => t, wall: () => w };
  const options = { endpoints: ['p0', 'p1'], read };
  await countedStakeClock(options, time);
  t = 5000; w += 65000; state.base = 3065;
  assert.deepEqual(await countedStakeClock(options, time), { at: 3065 });
  assert.equal(calls.length, 4);
});
