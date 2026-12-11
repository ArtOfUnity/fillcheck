import test from 'node:test';
import assert from 'node:assert/strict';
import { extractSwap, costSwap, arrivalPrice, chunkCovers, summarize, tierOf, toCsv } from '../public/lib/analyze.js';
import { PriceBook } from '../public/lib/prices.js';
import * as F from './fixtures/build.js';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
const T = 1765360000; // a fixed unix time

test('SOL -> BONK via Jupiter: rent, temp wSOL, fee and Jito tip are not trade legs', () => {
  const s = extractSwap(F.solToBonk({ blockTime: T, solIn: 1.5e9, bonkOut: 7_000_000_00000 }), F.WALLET);
  assert.equal(s.skip, undefined);
  assert.equal(s.venue, 'Jupiter');
  assert.deepEqual(s.sold.map((l) => [l.mint, l.amount]), [[F.SOL, 1.5]]);
  assert.deepEqual(s.bought.map((l) => [l.mint, l.amount]), [[F.BONK, 7_000_000]]);
  near(s.feeSol, 0.000085);
  near(s.tipSol, 0.0001);
});

test('USDC -> wSOL kept in a wSOL account counts as SOL received', () => {
  const s = extractSwap(F.usdcToWsol({ blockTime: T, usdcIn: 200e6, solOut: 1.25e9 }), F.WALLET);
  assert.equal(s.venue, 'Raydium AMM');
  assert.deepEqual(s.sold.map((l) => [l.mint, l.amount]), [[F.USDC, 200]]);
  assert.deepEqual(s.bought.map((l) => [l.mint, l.amount]), [[F.SOL, 1.25]]);
  assert.equal(s.tipSol, 0);
});

test('closing the sold token account refunds rent, which is not a trade leg; bot fee reduces SOL received', () => {
  const s = extractSwap(F.memeToSol({ blockTime: T, memeIn: 123_456_789, solOut: 0.8e9, botFee: 0.008e9 }), F.WALLET);
  assert.equal(s.venue, 'PumpSwap');
  assert.deepEqual(s.sold.map((l) => [l.mint, l.amount]), [[F.MEME, 123.456789]]);
  assert.equal(s.bought.length, 1);
  near(s.bought[0].amount, 0.792);
});

test('plain transfer and failed tx are not swaps', () => {
  assert.equal(extractSwap(F.solTransfer({ blockTime: T, amount: 1e9 }), F.WALLET).skip, 'not a swap');
  const failed = F.solToBonk({ blockTime: T, solIn: 1e9, bonkOut: 1 }); failed.meta.err = { InstructionError: [1, 'x'] };
  assert.equal(extractSwap(failed, F.WALLET).skip, 'failed transaction');
  assert.equal(extractSwap(null, F.WALLET).skip, 'not found');
});

test('arrival price uses the candle before the trade minute, never the trade minute itself', () => {
  const m = Math.floor(T / 60) * 60;
  const cs = [[m - 120, 1, 1, 1, 10, 1], [m - 60, 1, 1, 1, 11, 1], [m, 1, 1, 1, 99, 1]];
  const p = arrivalPrice(cs, T);
  assert.equal(p.price, 11); assert.equal(p.candleTs, m - 60); assert.equal(p.ageSec, 0);
  // sparse pool: last candle 20 minutes earlier
  const p2 = arrivalPrice([[m - 1260, 1, 1, 1, 5, 1]], T);
  assert.equal(p2.ageSec, 1200);
  assert.equal(arrivalPrice([[m, 1, 1, 1, 5, 1]], T), null);
});

test('chunk coverage', () => {
  const m = Math.floor(T / 60) * 60;
  const chunk = { before: m, candles: [[m - 600, 0, 0, 0, 1, 0], [m - 60, 0, 0, 0, 1, 0]], complete: false };
  assert.equal(chunkCovers(chunk, T), true);
  assert.equal(chunkCovers(chunk, T + 120), false); // newer than the window
  assert.equal(chunkCovers(chunk, T - 600), false); // older than the oldest candle, more history may exist
  assert.equal(chunkCovers({ ...chunk, complete: true }, T - 6000), true); // no older data exists
});

test('costSwap: shortfall, fees, tips in USD and bps', () => {
  const s = extractSwap(F.solToBonk({ blockTime: T, solIn: 2e9, bonkOut: 9_000_000_00000 }), F.WALLET);
  const prices = { [F.SOL]: 150, [F.BONK]: 0.00003 };
  const c = costSwap(s, (mint) => ({ price: prices[mint], ageSec: 0 }));
  near(c.valueInUsd, 300); near(c.valueOutUsd, 270);
  near(c.shortfallUsd, 30); near(c.shortfallBps, 1000);
  near(c.feeUsd, 0.000085 * 150); near(c.tipUsd, 0.0001 * 150);
  near(c.totalCostUsd, 30 + 0.02775);
  assert.equal(c.stale, false);
  const stale = costSwap(s, (mint) => ({ price: prices[mint], ageSec: 3600 }));
  assert.equal(stale.stale, true);
  const missing = costSwap(s, (mint) => (mint === F.BONK ? null : { price: 150, ageSec: 0 }));
  assert.equal(missing.skip, 'no CoinGecko price near trade time');
  assert.deepEqual(missing.missing, [F.BONK]);
  const tooOld = costSwap(s, (mint) => ({ price: prices[mint], ageSec: 90000 }));
  assert.ok(tooOld.skip);
});

test('summarize: tiers use the least liquid token; groups add up', () => {
  const p = { [F.SOL]: 150, [F.BONK]: 0.00003, [F.USDC]: 1, [F.MEME]: 0.01 };
  const priceOf = (mint) => ({ price: p[mint], ageSec: 30 });
  const a = costSwap(extractSwap(F.solToBonk({ blockTime: T, solIn: 1e9, bonkOut: 4_900_000_00000 }), F.WALLET), priceOf);
  const b = costSwap(extractSwap(F.usdcToWsol({ blockTime: T, usdcIn: 150e6, solOut: 0.995e9 }), F.WALLET), priceOf);
  const c = costSwap(extractSwap(F.memeToSol({ blockTime: T, memeIn: 10_000e6, solOut: 0.6e9, botFee: 0.006e9 }), F.WALLET), priceOf);
  const info = { [F.SOL]: { reserveUsd: 5e8 }, [F.USDC]: { reserveUsd: 3e8 }, [F.BONK]: { reserveUsd: 2e7 }, [F.MEME]: { reserveUsd: 40_000 } };
  const s = summarize([a, b, c], info);
  assert.equal(s.total.n, 3);
  near(s.total.volumeUsd, a.valueInUsd + b.valueInUsd + c.valueInUsd, 1e-9);
  near(s.total.shortfallUsd, a.shortfallUsd + b.shortfallUsd + c.shortfallUsd, 1e-9);
  assert.deepEqual(s.byTier.map((g) => [g.key, g.n]), [['Deep (>$10M)', 2], ['Long tail (<$250k)', 1]]);
  near(s.byTier[1].shortfallUsd, 100 - 0.594 * 150, 1e-9);
  assert.equal(tierOf(null), 'Unknown');
  const csv = toCsv([a], (m) => (m === F.SOL ? 'SOL' : 'BONK'));
  assert.match(csv.split('\n')[1], /"SOL","1","BONK","4900000"/);
});

test('PriceBook fetches few chunks and prices every trade (token mode and pool mode)', async () => {
  const priceAt = (ts) => 100 + (ts % 3600) / 100;
  const calls = [];
  const cg = async (path, q) => {
    calls.push(path);
    if (path.includes('/multi/')) return { data: [{ attributes: { address: F.SOL, symbol: 'SOL', total_reserve_in_usd: '500000000', price_usd: '150' } }] };
    if (path.endsWith('/pools')) return { data: [{ attributes: { address: 'PoolAddr1111111111111111111111111111111111' } }] };
    return { data: { attributes: { ohlcv_list: F.candles(priceAt, Number(q.before_timestamp), Number(q.limit)) } } };
  };
  const times = [T, T - 300, T - 3000, T - 86400 * 3];
  for (const mode of ['token', 'pool']) {
    calls.length = 0;
    const book = new PriceBook(cg, mode);
    await book.load(times.map((t) => ({ mint: F.SOL, blockTime: t })));
    const ohlcvCalls = calls.filter((c) => c.includes('ohlcv')).length;
    assert.equal(ohlcvCalls, 2, `${mode}: one chunk for the recent cluster, one for the old trade`);
    for (const t of times) {
      const m = Math.floor(t / 60) * 60;
      const p = book.priceOf(F.SOL, t);
      near(p.price, priceAt(m - 60 + 59));
    }
    assert.equal(book.info[F.SOL].symbol, 'SOL');
  }
});

test('PriceBook falls back to older pools when the token chart has no history that far back', async () => {
  const young = T - 86400; // today's top pool only exists since yesterday
  const cg = async (path, q) => {
    if (path.includes('/multi/')) return { data: [] };
    if (path.endsWith('/pools')) return { data: [
      { attributes: { address: 'YoungPool', pool_created_at: new Date(young * 1000).toISOString() } },
      { attributes: { address: 'YoungPool2', pool_created_at: new Date(young * 1000).toISOString() } },
      { attributes: { address: 'YoungPool3', pool_created_at: new Date(young * 1000).toISOString() } },
      { attributes: { address: 'OldPool', pool_created_at: '2025-01-01T00:00:00Z' } }] };
    const before = Number(q.before_timestamp);
    const isOld = path.includes('OldPool');
    const all = F.candles(() => (isOld ? 50 : 60), before, Number(q.limit)).filter((c) => isOld || c[0] >= young);
    return { data: { attributes: { ohlcv_list: all } } };
  };
  const book = new PriceBook(cg, 'token');
  const old = T - 86400 * 5;
  await book.load([{ mint: F.SOL, blockTime: T }, { mint: F.SOL, blockTime: old }]);
  assert.equal(book.priceOf(F.SOL, T).price, 60);
  assert.equal(book.priceOf(F.SOL, old).price, 50);
});

test('PriceBook prefers a busier pool when the token chart is stale at the trade', async () => {
  const cg = async (path, q) => {
    if (path.includes('/multi/')) return { data: [] };
    if (path.endsWith('/pools')) return { data: [{ attributes: { address: 'BusyPool', pool_created_at: '2025-01-01T00:00:00Z' } }] };
    const before = Number(q.before_timestamp);
    if (path.includes('/tokens/')) return { data: { attributes: { ohlcv_list: [[before - 7200, 1, 1, 1, 70, 1]] } } };
    return { data: { attributes: { ohlcv_list: F.candles(() => 80, before, Number(q.limit)) } } };
  };
  const book = new PriceBook(cg, 'token');
  await book.load([{ mint: F.SOL, blockTime: T }]);
  const p = book.priceOf(F.SOL, T);
  assert.equal(p.price, 80); assert.equal(p.ageSec, 0);
});
