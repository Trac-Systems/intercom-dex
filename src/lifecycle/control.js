import { deliveryStatus, deliveryWarnings } from '../stake/status.js';
import { realpathSync } from 'node:fs';
import { SOFTWARE } from '../core/software.js';
import { isFinished } from '../roles/host.js';
import { claimWarning } from '../core/claim-warning.js';

// Status output stays bounded (AgentHub reads at most 4 MB of it): every unfinished trade plus the newest finished ones,
// in their original order. The full history stays in the trader and its dashboard.
export const STATUS_FINISHED_TRADES = 50;
export function statusTrades(trades, keepFinished = STATUS_FINISHED_TRADES) {
  const all = [...trades];
  const recent = new Set(all.filter(isFinished).sort((a, b) => (b.state.now ?? 0) - (a.state.now ?? 0)).slice(0, keepFinished));
  return all.filter(t => !isFinished(t) || recent.has(t));
}
export function stopBlockers(role, wallets) {
  const blockers = [...(role.host?.trades.values() ?? [])].filter(t => !isFinished(t)).map(t => ({
    kind: 'trade', id: t.state.tradeId ?? t.key, step: t.state.phase,
  }));
  for (const w of wallets?.pending() ?? []) blockers.push({ kind: 'withdrawal', id: w.id, step: w.status });
  for (const p of role.locks?.positions.values() ?? []) {
    // Same rule as the locks client's active positions: a position that ended unfunded without a lock holds nothing.
    if (p.state === 'released' || (p.state === 'ended:unfunded' && !p.lock)) continue;
    blockers.push({ kind: 'position', id: p.positionId, step: p.state });
  }
  return blockers;
}

export function lifecycleHandler({ id, config, role, wallets, dashboard, stop, fallback, activeHomeRouter }) {
  let stopping = false;
  return (req, res) => {
    if (!['/lifecycle', '/lifecycle/stop'].includes(req.url)) return fallback(req, res);
    // The enclosing control handler authenticates this route before dispatch.
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      const reply = (code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      try {
        if (req.method === 'GET' && req.url === '/lifecycle') return reply(200, {
          id, dataDir: realpathSync(config.dataDir), pid: process.pid, software: SOFTWARE, node: process.version,
          homeRouter: activeHomeRouter?.() ?? false,
          ...(role.stakeView?.() ?? {}), warnings: deliveryWarnings([...(role.host?.trades.values() ?? [])], Math.floor(Date.now() / 1000)),
          signers: role.onlineSigners(), dashboard: dashboard(), blockers: stopBlockers(role, wallets), stopping,
          openTrades: [...(role.host?.trades.values() ?? [])].filter(t => !isFinished(t)).length,
          tradesTotal: role.host?.trades.size ?? 0,
          trades: statusTrades(role.host?.trades.values() ?? []).map(t => ({ key: t.key, tradeId: t.state.tradeId ?? null,
            ...(deliveryStatus(t, Math.floor(Date.now() / 1000)) ? { delivery: deliveryStatus(t, Math.floor(Date.now() / 1000)) } : {}),
            role: t.role, phase: t.state.phase, reason: t.state.reason ?? null,
            claimFailure: t.state.claimFailure ?? null, warning: claimWarning(t.state) })),
        });
        if (req.method !== 'POST' || req.url !== '/lifecycle/stop') return reply(404, { error: 'not found' });
        const input = JSON.parse(body || '{}');
        if (input.id !== id) return reply(409, { error: 'DEX instance changed; retry status' });
        if (input.force !== undefined && typeof input.force !== 'boolean') return reply(400, { error: 'force must be boolean' });
        const blockers = stopBlockers(role, wallets);
        if (blockers.length && !input.force) return reply(409, { error: 'Stop refused: ' + blockers.map(b => `${b.kind} ${b.id} (${b.step})`).join(', ') + '; use --force to interrupt', blockers });
        if (!stopping) {
          // stop() quiesces the role synchronously before any other request or trade event can run.
          stop();
          stopping = true;
        }
        reply(200, { stopping: true, forced: input.force === true, blockers });
      } catch (error) { reply(400, { error: error.message }); }
    });
  };
}
