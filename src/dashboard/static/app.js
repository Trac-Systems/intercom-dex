// The dashboard page: polls /api/state, keeps one view per tab and lets each view update itself in place.
import { $, h, api } from './dom.js';

// Inside AgentHub (or any frame) the hub already shows the app icon and name.
try { if (window.top !== window.self) document.documentElement.classList.add('embedded'); } catch { document.documentElement.classList.add('embedded'); }
import { onAction, onConfirm } from './dialogs.js';
import { bannersView } from './delivery.js';
import { tradingView } from './trading.js';
import { walletsView } from './wallets.js';
import { trafficView } from './traffic.js';
import { signerView, venueView } from './roles.js';
import { locks, lendView, optionsView } from './locks.js';

const main = $('#main');
const ROLE_TABS = { trader: ['Trading', tradingView], signer: ['Signer', signerView], service: ['Venue', venueView] };
const LOCK_TABS = [['lend', 'Borrow & Lend'], ['options', 'Options']];
const views = {}, banners = bannersView($('#banners'));
let data = null, tab = null, picked = false;

function tabs() {
  const list = [[data.role, ROLE_TABS[data.role][0]], ...(data.role === 'trader' && locks.available ? LOCK_TABS : []), ...(data.wallets ? [['wallets', 'Wallets']] : []), ['traffic', 'Traffic']];
  const wanted = location.hash.slice(1);
  tab ??= list.some(([id]) => id === wanted) ? wanted : data.role;
  // The locks tabs appear after the first poll; a link straight to one of them still lands there.
  if (!picked && tab !== wanted && list.some(([id]) => id === wanted)) tab = wanted;
  $('#tabs').replaceChildren(...list.map(([id, label]) => h('button', { role: 'tab', type: 'button', 'aria-selected': String(tab === id), onclick: () => {
    tab = id; picked = true; history.replaceState(null, '', id === data.role ? '#' : `#${id}`); tabs(); show();
  } }, label, locks.badge(id))));
  $('#tabs [aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function show() {
  const make = { wallets: walletsView, traffic: trafficView, lend: lendView, options: optionsView }[tab] ?? ROLE_TABS[data.role][1];
  views[tab] ??= make();
  if (main.firstChild !== views[tab].el) main.replaceChildren(views[tab].el);
  main.className = ['trader', 'lend', 'options'].includes(tab) ? 'wide' : '';
  $('#banners').classList.toggle('wide', main.className === 'wide');
  views[tab].update(data);
}

async function poll() {
  try {
    data = await api('/api/state').catch(e => { if (locks.demo) return data ?? locks.demoState(); throw e; });
    $('#stale').hidden = true;
    $('#role').textContent = { trader: 'trader', signer: 'signer', service: 'venue' }[data.role];
    $('#network').textContent = data.network;
    if (!$('#tabs').children.length) tabs();
    show();
    banners.update(data.trader);
    if (data.role === 'trader') locks.poll().then(appeared => { if (appeared) { tabs(); show(); } });
  } catch { $('#stale').hidden = false; }
}
onAction(() => poll());
// Listing a sell offer is when a seller starts to have deliveries to make: ask for notifications then.
onConfirm((action, input) => { if (action === 'offer' && input.side === 'sell') banners.ask(); });

// Dark by default; the toggle switches to light and back.
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  for (const v of Object.values(views)) v.theme?.();
}
applyTheme(localStorage.getItem('theme') === 'light' ? 'light' : 'dark');
$('#theme').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  localStorage.setItem('theme', next); applyTheme(next);
});

poll();
setInterval(poll, 2000);
