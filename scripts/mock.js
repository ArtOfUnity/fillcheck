// Offline mock of the Solana RPC and CoinGecko endpoints, for local development without keys.
// Everything here is SYNTHETIC. The UI shows a "mock data" banner when this is in use.
import * as F from '../test/fixtures/build.js';

const NOW = Math.floor(Date.UTC(2026, 11, 10, 12, 0, 0) / 1000);
const PRICE = {
  [F.SOL]: (t) => 140 + 12 * Math.sin(t / 50000) + 2 * Math.sin(t / 900),
  [F.USDC]: () => 1,
  [F.BONK]: (t) => 0.000021 * (1 + 0.15 * Math.sin(t / 70000) + 0.02 * Math.sin(t / 700)),
  [F.MEME]: (t) => 0.004 * (1 + 0.6 * Math.sin(t / 30000) + 0.1 * Math.sin(t / 400)),
};
const INFO = {
  [F.SOL]: ['Wrapped SOL', 'SOL', 4.2e8], [F.USDC]: ['USD Coin', 'USDC', 3.1e8],
  [F.BONK]: ['Bonk', 'Bonk', 1.6e7], [F.MEME]: ['Test Meme', 'TMEME', 61000],
};
const pre = (mint, t) => PRICE[mint](Math.floor(t / 60) * 60 - 1);
let rnd = 7; const r = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647);

const txs = new Map(); const sigs = [];
for (let i = 0; i < 48; i += 1) {
  const blockTime = NOW - Math.floor(i * 17000 + r() * 9000);
  const kind = i % 6; const sig = `MockSig${String(i).padStart(3, '0')}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 88);
  let t;
  if (kind === 0 || kind === 3) {
    const solIn = Math.round((0.2 + r() * 2) * 1e9); const slip = 0.002 + r() * 0.012;
    const bonk = (solIn / 1e9) * pre(F.SOL, blockTime) / pre(F.BONK, blockTime) * (1 - slip);
    t = F.solToBonk({ sig, blockTime, solIn, bonkOut: Math.round(bonk * 1e5), tip: r() > 0.5 ? 100000 : 0 });
  } else if (kind === 1) {
    const usdcIn = Math.round((50 + r() * 400) * 1e6); const slip = 0.0005 + r() * 0.002;
    const sol = (usdcIn / 1e6) / pre(F.SOL, blockTime) * (1 - slip);
    t = F.usdcToWsol({ sig, blockTime, usdcIn, solOut: Math.round(sol * 1e9) });
  } else if (kind === 2 || kind === 4) {
    const memeIn = Math.round((20000 + r() * 200000) * 1e6); const slip = 0.02 + r() * 0.09;
    const sol = (memeIn / 1e6) * pre(F.MEME, blockTime) / pre(F.SOL, blockTime) * (1 - slip);
    t = F.memeToSol({ sig, blockTime, memeIn, solOut: Math.round(sol * 1e9), botFee: Math.round(sol * 1e7) });
  } else {
    t = F.solTransfer({ sig, blockTime, amount: 1e8 });
  }
  txs.set(sig, t); sigs.push({ signature: sig, blockTime, err: null, slot: t.slot });
}

export function mockRpc({ method, params }) {
  if (method === 'getSignaturesForAddress') {
    const [, opt = {}] = params; let start = 0;
    if (opt.before) start = sigs.findIndex((s) => s.signature === opt.before) + 1;
    return { jsonrpc: '2.0', id: 1, result: sigs.slice(start, start + (opt.limit || 1000)) };
  }
  return { jsonrpc: '2.0', id: 1, result: txs.get(params[0]) || null };
}

export function mockCg(path, q) {
  if (path.includes('/multi/')) {
    const list = path.split('/multi/')[1].split(',');
    return { data: list.filter((m) => INFO[m]).map((m) => ({ id: `solana_${m}`, type: 'token', attributes: {
      address: m, name: INFO[m][0], symbol: INFO[m][1], decimals: 6, image_url: null, coingecko_coin_id: null,
      price_usd: String(PRICE[m](NOW)), total_reserve_in_usd: String(INFO[m][2]) } })) };
  }
  if (path.endsWith('/pools')) return { data: [{ attributes: { address: `${path.split('/')[4].slice(0, 30)}Pool` } }] };
  const mint = path.includes('/pools/') ? q.token : path.split('/')[4];
  if (!PRICE[mint]) return { data: { attributes: { ohlcv_list: [] } } };
  const gap = mint === F.MEME ? 3 : 0; // thin pool: a swap only every few minutes
  return { data: { attributes: { ohlcv_list: F.candles(PRICE[mint], Number(q.before_timestamp), Number(q.limit || 100), gap) } } };
}
