import assert from 'node:assert/strict';
import test from 'node:test';
import { statusTrades, STATUS_FINISHED_TRADES } from '../../../src/lifecycle/control.js';

const trade = (key, phase, now) => ({ key, role: 'buyer', state: { phase, now } });

test('status lists every open trade and only the newest finished ones, in their original order', () => {
  // Stored order is not time order: finished trades get shuffled times.
  const finished = Array.from({ length: 300 }, (_, i) => trade('f' + i, 'complete', (i * 7919) % 300));
  const open = Array.from({ length: 5 }, (_, i) => trade('o' + i, 'locked', i));
  const all = [...finished.slice(0, 150), ...open, ...finished.slice(150)];
  const shown = statusTrades(all);
  assert.equal(shown.length, STATUS_FINISHED_TRADES + open.length);
  for (const t of open) assert.ok(shown.includes(t));
  const times = shown.filter(t => t.state.phase === 'complete').map(t => t.state.now).sort((a, b) => a - b);
  assert.deepEqual(times, Array.from({ length: STATUS_FINISHED_TRADES }, (_, i) => 300 - STATUS_FINISHED_TRADES + i));
  assert.deepEqual(shown, all.filter(t => shown.includes(t)));
});

test('status keeps everything while the history is short', () => {
  const all = [trade('a', 'complete', 1), trade('b', 'locked', 2), trade('c', 'refunded', 3)];
  assert.deepEqual(statusTrades(all), all);
});
