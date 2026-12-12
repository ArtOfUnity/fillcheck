import { extractSwap, costSwap, summarize, fillPrice, toCsv, SOL_MINT, tradeTier, STALE_SEC } from './lib/analyze.js';
import { PriceBook } from './lib/prices.js';

const $ = (id) => document.getElementById(id);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const KNOWN = { [SOL_MINT]: 'SOL', EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC', Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT' };

// ---------- network helpers ----------
async function cg(path, query = {}) {
  const qs = new URLSearchParams({ path, ...query });
  const r = await fetch(`/api/cg?${qs}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`CoinGecko ${r.status}: ${j.error || j.status?.error_message || 'request failed'}`);
  return j;
}

async function rpc(method, params) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const r = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, params }) });
    if (r.status === 429 || r.status >= 500) { await sleep(700 * 2 ** attempt); continue; }
    const j = await r.json();
    if (j.error) throw new Error(`Solana RPC: ${j.error.message || JSON.stringify(j.error)}`);
    return j.result;
  }
  throw new Error('Solana RPC is rate-limiting us. Wait a minute and try again.');
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

// ---------- formatting ----------
const usd = (v, d) => {
  const a = Math.abs(v); const digits = d ?? (a >= 1000 ? 0 : a >= 1 ? 2 : 4);
  return `${v < 0 ? '−' : ''}$${a.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};
const bps = (v) => `${v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: Math.abs(v) < 10 ? 1 : 0 })} bps`;
const amt = (v) => v.toLocaleString('en-US', { maximumSignificantDigits: 6 });
const when = (t) => new Date(t * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sign = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');

let info = {};
const sym = (mint) => info[mint]?.symbol || KNOWN[mint] || `${mint.slice(0, 4)}…${mint.slice(-4)}`;
const icon = (mint) => (info[mint]?.image ? `<img src="${esc(info[mint].image)}" alt="" loading="lazy" />` : '');

// ---------- UI state ----------
function status(text, frac) {
  $('status').hidden = false; $('statustext').textContent = text;
  if (frac != null) $('barfill').style.width = `${Math.round(frac * 100)}%`;
}
function fail(msg) { $('error').hidden = false; $('error').textContent = msg; $('status').hidden = true; }

// ---------- pipeline ----------
async function run(wallet, depth) {
  $('error').hidden = true; $('report').hidden = true; $('run').disabled = true;
  try {
    const config = await fetch('/api/config').then((r) => r.json()).catch(() => ({}));
    if (config.hasKey === false) throw new Error('The server has no CoinGecko API key yet (COINGECKO_API_KEY). See README.');
    if (config.mock) { const b = document.createElement('div'); b.className = 'error'; b.textContent = 'Local mock mode: synthetic data for development only, not real trades.'; $('report').prepend(b); }

    status('Reading wallet history from Solana…', 0.02);
    const sigs = [];
    let before;
    while (sigs.length < depth) {
      const page = await rpc('getSignaturesForAddress', [wallet, { limit: Math.min(1000, depth - sigs.length), before }]);
      if (!page.length) break;
      sigs.push(...page); before = page[page.length - 1].signature;
    }
    const ok = sigs.filter((s) => !s.err);
    if (!ok.length) throw new Error('No successful transactions found for this address.');

    let done = 0;
    const swaps = []; const skipped = [];
    await mapLimit(ok, 4, async (s) => {
      const tx = await rpc('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
      const sw = extractSwap(tx, wallet);
      if (!sw.skip) swaps.push(sw);
      else if (sw.skip !== 'not a swap' && sw.skip !== 'failed transaction') skipped.push({ ...sw, signature: s.signature, blockTime: s.blockTime });
      done += 1;
      if (done % 5 === 0 || done === ok.length) status(`Reading transactions ${done}/${ok.length} · ${swaps.length} swaps found`, 0.05 + 0.6 * (done / ok.length));
    });
    if (!swaps.length) throw new Error(`No swaps found in the last ${ok.length} transactions of this wallet. Try scanning more transactions.`);

    status('Fetching CoinGecko onchain prices…', 0.66);
    const book = new PriceBook(cg, config.plan === 'demo' ? 'pool' : 'token');
    const needs = swaps.flatMap((s) => [...s.sold, ...s.bought].map((l) => ({ mint: l.mint, blockTime: s.blockTime })));
    await book.load(needs, (d, n) => status(`Fetching CoinGecko onchain prices · ${d}/${n} tokens`, 0.66 + 0.32 * (d / n)));
    info = book.info;

    const trades = [];
    for (const s of swaps) {
      const c = costSwap(s, (m, t) => book.priceOf(m, t), info[SOL_MINT]?.priceUsd);
      if (c.skip) skipped.push(c); else trades.push(c);
    }
    trades.sort((a, b) => b.blockTime - a.blockTime);
    status(`Done · ${ok.length} transactions, ${book.calls} CoinGecko calls`, 1);
    render(wallet, trades, skipped, ok.length);
    // Snapshot of this run's results (used to replay a real report in demo recordings).
    window.__fillcheck = { wallet, depth, scanned: ok.length, calls: book.calls, at: Date.now(), trades, skipped, info };
    history.replaceState(null, '', `?wallet=${wallet}&depth=${depth}`);
  } catch (e) {
    console.error(e); fail(e.message || String(e));
  } finally { $('run').disabled = false; }
}

// ---------- rendering ----------
function render(wallet, trades, skipped, scanned) {
  $('report').hidden = false;
  if (!trades.length) {
    $('headline').innerHTML = `Found swaps, but none could be priced with CoinGecko data near the trade time. See “Not counted” below.`;
    $('tiles').innerHTML = ''; $('chart').innerHTML = ''; $('bytier').innerHTML = ''; $('byvenue').innerHTML = ''; $('trades').innerHTML = '';
    renderSkipped(skipped); return;
  }
  const sum = summarize(trades, info);
  const t = sum.total;
  const first = Math.min(...trades.map((x) => x.blockTime)); const last = Math.max(...trades.map((x) => x.blockTime));
  const verb = t.shortfallUsd >= 0 ? 'paid' : 'saved';
  $('headline').innerHTML = `Across <b>${t.n} swaps</b> (${usd(t.volumeUsd, 0)} sold, ${when(first)} to ${when(last)}), you ${verb} <b class="${sign(t.shortfallUsd)}">${usd(Math.abs(t.shortfallUsd))}</b> ${t.shortfallUsd >= 0 ? 'more than' : 'versus'} the market price a minute before each trade, plus <b>${usd(t.feeUsd + t.tipUsd)}</b> in network fees and tips.`;

  const deep = sum.byTier.find((g) => g.key.startsWith('Deep'));
  const tail = sum.byTier.find((g) => g.key.startsWith('Long tail'));
  if (deep && tail) $('headline').innerHTML += ` Long-tail tokens cost you <b class="${sign(tail.totalCostBps)}">${bps(tail.totalCostBps)}</b> of value sold, against <b>${bps(deep.totalCostBps)}</b> on deep-liquidity tokens.`;
  const stale = trades.filter((x) => x.stale).length;
  $('tiles').innerHTML = [
    ['Total execution cost', usd(t.totalCostUsd), bps(t.totalCostBps) + ' of value sold'],
    ['Price shortfall', usd(t.shortfallUsd), bps(t.shortfallBps)],
    ['Network + priority fees', usd(t.feeUsd), `${trades.reduce((a, x) => a + x.feeSol, 0).toFixed(5)} SOL`],
    ['Jito tips', usd(t.tipUsd), `${trades.filter((x) => x.tipSol > 0).length} swaps tipped`],
    ['Swaps counted', String(t.n), `${skipped.length} not counted · ${stale} stale ref`],
  ].map(([k, v, s]) => `<div class="tile"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s}</div></div>`).join('');

  renderChart(trades);
  $('bytier').innerHTML = groupTable(sum.byTier, 'Tier');
  $('byvenue').innerHTML = groupTable(sum.byVenue, 'Venue');
  renderTrades(trades);
  renderSkipped(skipped);
  $('csv').onclick = () => {
    const blob = new Blob([toCsv(trades, sym)], { type: 'text/csv' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `fillcheck-${wallet.slice(0, 6)}.csv`; a.click();
  };
}

function groupTable(rows, label) {
  const maxAbs = Math.max(1, ...rows.map((r) => Math.abs(r.totalCostBps)));
  return `<div class="tablewrap"><table><thead><tr><th>${label}</th><th class="n">Swaps</th><th class="n">Sold</th><th class="n">Cost</th><th class="n">bps</th><th></th></tr></thead><tbody>${
    rows.map((r) => {
      const w = (Math.abs(r.totalCostBps) / maxAbs) * 50;
      const bar = r.totalCostBps >= 0
        ? `<span style="left:50%;width:${w}%;background:var(--cost)"></span>`
        : `<span style="right:50%;width:${w}%;background:var(--gain)"></span>`;
      return `<tr><td>${esc(r.key)}</td><td class="n">${r.n}</td><td class="n">${usd(r.volumeUsd, 0)}</td><td class="n ${sign(r.totalCostUsd)}">${usd(r.totalCostUsd)}</td><td class="n">${bps(r.totalCostBps)}</td><td style="width:30%"><div class="inbar">${bar}</div></td></tr>`;
    }).join('')}</tbody></table></div>`;
}

function pairCell(tr) {
  const { sold, bought } = fillPrice(tr);
  const extra = tr.sold.length + tr.bought.length > 2 ? ' <span class="badge">multi-leg</span>' : '';
  return `<div class="pair">${icon(sold.mint)}${amt(sold.amount)} ${esc(sym(sold.mint))} <span class="arrow">→</span> ${icon(bought.mint)}${amt(bought.amount)} ${esc(sym(bought.mint))}${extra}</div>`;
}

const PAGE = 25;
function renderTrades(trades, all = false) {
  const shown = all ? trades : trades.slice(0, PAGE);
  const more = $('more');
  more.hidden = all || trades.length <= PAGE;
  more.textContent = `Show all ${trades.length} swaps`;
  more.onclick = () => renderTrades(trades, true);
  $('trades').innerHTML = `<thead><tr><th>Time</th><th>Swap</th><th>Venue</th><th class="n">Sold (USD)</th><th class="n">Shortfall</th><th class="n">bps</th><th class="n">Fee + tip</th><th>Ref</th><th></th></tr></thead><tbody>${
    shown.map((tr) => `<tr>
      <td class="t">${when(tr.blockTime)}</td>
      <td>${pairCell(tr)}</td>
      <td>${esc(tr.venue || 'Other')}</td>
      <td class="n">${usd(tr.valueInUsd)}</td>
      <td class="n ${sign(tr.shortfallUsd)}">${usd(tr.shortfallUsd)}</td>
      <td class="n ${sign(tr.shortfallBps)}">${bps(tr.shortfallBps)}</td>
      <td class="n">${usd(tr.feeUsd + tr.tipUsd)}</td>
      <td>${tr.stale ? `<span class="badge warn" title="Last CoinGecko candle before this trade was ${Math.round(tr.refAgeSec / 60)} min old">stale ref</span>` : `<span class="badge">${tr.refAgeSec < 60 ? '<1' : Math.round(tr.refAgeSec / 60)} min</span>`}</td>
      <td><a href="https://solscan.io/tx/${esc(tr.signature)}" target="_blank" rel="noopener">tx ↗</a></td>
    </tr>`).join('')}</tbody>`;
}

function renderSkipped(skipped) {
  const el = $('skipped');
  if (!skipped.length) { el.hidden = true; return; }
  el.hidden = false;
  const reasons = {};
  for (const s of skipped) reasons[s.skip] = (reasons[s.skip] || 0) + 1;
  el.innerHTML = `<summary><h2>Not counted (${skipped.length})</h2></summary>
    <p class="sub">${Object.entries(reasons).map(([r, n]) => `${n} × ${esc(r)}`).join(' · ')}. These are left out of every total rather than guessed.</p>
    <div class="tablewrap"><table><thead><tr><th>Time</th><th>Reason</th><th>Tokens</th><th></th></tr></thead><tbody>${
      skipped.slice(0, 200).map((s) => `<tr><td>${s.blockTime ? when(s.blockTime) : ''}</td><td>${esc(s.skip)}</td><td>${(s.missing || []).map((m) => esc(sym(m))).join(', ')}</td><td><a href="https://solscan.io/tx/${esc(s.signature)}" target="_blank" rel="noopener">tx ↗</a></td></tr>`).join('')}</tbody></table></div>`;
}

// Dot plot: x = time, y = shortfall bps. One axis; values beyond the clip are pinned and shown with a caret.
function renderChart(trades) {
  const W = Math.max(320, Math.round($('chart').clientWidth || 1040)); const H = W < 600 ? 220 : 280; const m = { l: 56, r: 16, t: 14, b: 28 };
  const xs = trades.map((t) => t.blockTime);
  let x0 = Math.min(...xs); let x1 = Math.max(...xs); if (x0 === x1) { x0 -= 3600; x1 += 3600; }
  const vals = trades.map((t) => t.shortfallBps).sort((a, b) => a - b);
  const q = (p) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))];
  const hi = Math.max(50, Math.min(q(0.95) * 1.2, vals[vals.length - 1]));
  const lo = Math.min(-25, Math.max(q(0.05) * 1.2, vals[0]));
  const step = niceStep((hi - lo) / 5);
  const y0 = Math.floor(lo / step) * step; const y1 = Math.ceil(hi / step) * step;
  const X = (v) => m.l + ((v - x0) / (x1 - x0)) * (W - m.l - m.r);
  const Y = (v) => m.t + ((y1 - Math.max(y0, Math.min(y1, v))) / (y1 - y0)) * (H - m.t - m.b);
  let grid = '';
  for (let v = y0; v <= y1 + 1e-9; v += step) grid += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${m.l - 8}" y="${Y(v) + 4}" text-anchor="end">${Math.round(v)}</text>`;
  let xt = '';
  const nt = W < 600 ? 2 : 4;
  for (let i = 0; i <= nt; i += 1) { const v = x0 + ((x1 - x0) * i) / nt; xt += `<text x="${X(v)}" y="${H - 8}" text-anchor="${i === 0 ? 'start' : i === nt ? 'end' : 'middle'}">${new Date(v * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</text>`; }
  const dots = trades.map((t, i) => {
    const clipped = t.shortfallBps > y1 || t.shortfallBps < y0;
    const cx = X(t.blockTime); const cy = Y(t.shortfallBps);
    const col = t.shortfallBps >= 0 ? 'var(--cost)' : 'var(--gain)';
    const mark = clipped
      ? `<path class="dot" d="M${cx - 6},${cy + (t.shortfallBps > 0 ? 5 : -5)} L${cx},${cy + (t.shortfallBps > 0 ? -5 : 5)} L${cx + 6},${cy + (t.shortfallBps > 0 ? 5 : -5)} Z" fill="${col}"/>`
      : `<circle class="dot" cx="${cx}" cy="${cy}" r="5" fill="${col}"/>`;
    return `<g data-i="${i}">${mark}<circle class="hit" cx="${cx}" cy="${cy}" r="12"/></g>`;
  }).join('');
  $('chart').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Shortfall in basis points for each swap over time">
    <g class="grid">${grid}</g>${xt}<line class="zero" x1="${m.l}" x2="${W - m.r}" y1="${Y(0)}" y2="${Y(0)}"/>${dots}</svg>`;
  const tip = $('tip');
  $('chart').querySelectorAll('g[data-i]').forEach((g) => {
    const tr = trades[Number(g.dataset.i)];
    g.addEventListener('mousemove', (e) => {
      const { sold, bought } = fillPrice(tr);
      tip.hidden = false;
      tip.innerHTML = `<div>${when(tr.blockTime)} · ${esc(tr.venue || 'Other')}</div>
        <div>${amt(sold.amount)} ${esc(sym(sold.mint))} → ${amt(bought.amount)} ${esc(sym(bought.mint))}</div>
        <div>Sold <b>${usd(tr.valueInUsd)}</b> · got <b>${usd(tr.valueOutUsd)}</b></div>
        <div>Shortfall <b class="${sign(tr.shortfallBps)}">${usd(tr.shortfallUsd)} (${bps(tr.shortfallBps)})</b></div>
        ${tr.stale ? '<div class="badge warn">stale ref</div>' : ''}`;
      const x = Math.min(window.innerWidth - 300, e.clientX + 14);
      tip.style.left = `${x}px`; tip.style.top = `${e.clientY + 14}px`;
    });
    g.addEventListener('mouseleave', () => { tip.hidden = true; });
    g.addEventListener('click', () => window.open(`https://solscan.io/tx/${tr.signature}`, '_blank', 'noopener'));
  });
}
function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw)); const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

// ---------- wallet connect ----------
function provider() {
  const w = window;
  return w.phantom?.solana || w.solflare || w.backpack?.solana || w.solana || null;
}
$('connect').addEventListener('click', async () => {
  const p = provider();
  if (!p) { fail('No Solana wallet extension found. Install Phantom, Solflare or Backpack, or paste an address.'); return; }
  try {
    const r = await p.connect();
    const pk = (r?.publicKey || p.publicKey)?.toString();
    if (pk) { $('wallet').value = pk; $('connect').textContent = `${pk.slice(0, 4)}…${pk.slice(-4)}`; }
  } catch (e) { fail(`Wallet connection cancelled: ${e.message || e}`); }
});

$('form').addEventListener('submit', (e) => {
  e.preventDefault();
  const w = $('wallet').value.trim();
  if (!BASE58.test(w)) { fail('That does not look like a Solana address.'); return; }
  run(w, Number($('depth').value));
});

const params = new URLSearchParams(location.search);
// Demo recordings: replay a saved snapshot of a real run (served only by the local dev server).
async function replay(name) {
  const s = await fetch(`/replay/${encodeURIComponent(name)}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!s) { fail('Replay file not found.'); return; }
  $('wallet').value = s.wallet; $('depth').value = String(s.depth);
  info = s.info;
  status(`Done · ${s.scanned} transactions, ${s.calls} CoinGecko calls`, 1);
  render(s.wallet, s.trades, s.skipped, s.scanned);
}
window.__replay = replay;
if (params.get('replay')) replay(params.get('replay'));
else if (params.get('wallet') && BASE58.test(params.get('wallet'))) {
  $('wallet').value = params.get('wallet');
  if (params.get('depth')) $('depth').value = params.get('depth');
  run(params.get('wallet'), Number($('depth').value));
}

// Exposed for tests and the demo recorder.
export { render, sym };
