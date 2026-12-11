// FillCheck core logic. Pure functions, no dependencies: runs in the browser and in Node tests.
//
// 1. extractSwap(): turns one jsonParsed Solana transaction into the wallet's net asset changes.
// 2. arrivalPrice(): picks the last CoinGecko minute close strictly before the trade's minute.
// 3. costSwap(): values both sides at those prices and returns the execution shortfall.
// 4. summarize(): totals, breakdowns by venue and by liquidity tier.

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
const LAMPORTS = 1e9;

// Jito tip accounts (from the Jito block engine getTipAccounts).
export const JITO_TIP_ACCOUNTS = new Set([
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
]);

// Swap venues, in priority order: an aggregator wins over the AMMs it routes through.
export const VENUES = [
  ['JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', 'Jupiter'],
  ['6m2CDdhRgxpH4WjvdzxAYbGxwdGUz5MziiL5jek2kBma', 'OKX DEX'],
  ['6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', 'Pump.fun'],
  ['pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', 'PumpSwap'],
  ['675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', 'Raydium AMM'],
  ['CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', 'Raydium CLMM'],
  ['CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', 'Raydium CPMM'],
  ['whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', 'Orca'],
  ['LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', 'Meteora DLMM'],
  ['Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', 'Meteora'],
  ['cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG', 'Meteora'],
  ['PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY', 'Phoenix'],
];
const VENUE_MAP = new Map(VENUES);

// Amounts below this are rounding noise, not a trade leg.
const SOL_DUST_LAMPORTS = 1000n;

function pubkeyOf(k) { return typeof k === 'string' ? k : k.pubkey; }

function allInstructions(tx) {
  const outer = tx.transaction?.message?.instructions || [];
  const inner = (tx.meta?.innerInstructions || []).flatMap((g) => g.instructions || []);
  return [...outer, ...inner];
}

function detectVenue(tx) {
  const ids = new Set(allInstructions(tx).map((ix) => ix.programId));
  for (const [id, name] of VENUES) if (ids.has(id)) return name;
  return null;
}

function jitoTipLamports(tx, wallet) {
  let tip = 0n;
  for (const ix of allInstructions(tx)) {
    const p = ix.parsed;
    if (ix.program === 'system' && p && (p.type === 'transfer' || p.type === 'transferWithSeed')
        && p.info?.source === wallet && JITO_TIP_ACCOUNTS.has(p.info?.destination)) {
      tip += BigInt(p.info.lamports);
    }
  }
  return tip;
}

/**
 * Net asset changes of `wallet` in one transaction.
 * SOL is counted as everything the wallet holds in lamports: its own account plus the
 * lamports in token accounts it owns (wrapped SOL and rent deposits). That way wrapping,
 * unwrapping and opening token accounts never show up as a fake trade leg.
 * Network fee and Jito tips are added back and reported separately.
 */
export function extractSwap(tx, wallet) {
  if (!tx || !tx.meta) return { skip: 'not found' };
  if (tx.meta.err) return { skip: 'failed transaction' };
  const keys = (tx.transaction?.message?.accountKeys || []).map(pubkeyOf);
  const wIdx = keys.indexOf(wallet);
  if (wIdx < 0) return { skip: 'wallet not in transaction' };

  const pre = tx.meta.preTokenBalances || [];
  const post = tx.meta.postTokenBalances || [];
  const owned = new Map(); // accountIndex -> {mint, decimals, pre, post}
  for (const [list, field] of [[pre, 'pre'], [post, 'post']]) {
    for (const b of list) {
      if (b.owner !== wallet) continue;
      const e = owned.get(b.accountIndex) || { mint: b.mint, decimals: b.uiTokenAmount.decimals, pre: 0n, post: 0n };
      e[field] = BigInt(b.uiTokenAmount.amount);
      owned.set(b.accountIndex, e);
    }
  }

  const fee = keys[0] === wallet ? BigInt(tx.meta.fee || 0) : 0n;
  const tip = jitoTipLamports(tx, wallet);
  const lam = (i) => BigInt(tx.meta.postBalances[i] ?? 0) - BigInt(tx.meta.preBalances[i] ?? 0);
  let solDelta = lam(wIdx) + fee + tip;

  const deltas = new Map(); // mint -> {raw: BigInt, decimals}
  for (const [idx, e] of owned) {
    if (idx !== wIdx) solDelta += lam(idx); // rent + wrapped SOL held in owned token accounts
    if (e.mint === SOL_MINT) continue;       // already inside the lamports above
    const d = deltas.get(e.mint) || { raw: 0n, decimals: e.decimals };
    d.raw += e.post - e.pre;
    deltas.set(e.mint, d);
  }
  if (solDelta > SOL_DUST_LAMPORTS || solDelta < -SOL_DUST_LAMPORTS) {
    deltas.set(SOL_MINT, { raw: solDelta, decimals: 9 });
  }

  const legs = [...deltas].filter(([, d]) => d.raw !== 0n)
    .map(([mint, d]) => ({ mint, amount: Number(d.raw) / 10 ** d.decimals, decimals: d.decimals }));
  const sold = legs.filter((l) => l.amount < 0).map((l) => ({ ...l, amount: -l.amount }));
  const bought = legs.filter((l) => l.amount > 0);
  const base = {
    signature: tx.transaction?.signatures?.[0],
    blockTime: tx.blockTime,
    venue: detectVenue(tx),
    feeSol: Number(fee) / LAMPORTS,
    tipSol: Number(tip) / LAMPORTS,
  };
  if (!sold.length || !bought.length) return { ...base, skip: 'not a swap' };
  if (legs.length > 4) return { ...base, skip: 'too many assets moved' };
  if (!base.venue && legs.length > 2) return { ...base, skip: 'not a swap' };
  return { ...base, sold, bought };
}

/** Minute the trade happened in (unix seconds, floored). */
export const tradeMinute = (t) => Math.floor(t / 60) * 60;

/**
 * Pre-trade ("arrival") price: close of the latest 1-minute candle that ended
 * before the trade's own minute started, so the trade cannot move its own reference.
 * candles: [[ts, o, h, l, c, v], ...] in any order.
 */
export function arrivalPrice(candles, blockTime) {
  const m = tradeMinute(blockTime);
  let best = null;
  for (const c of candles) if (c[0] < m && (!best || c[0] > best[0])) best = c;
  if (!best) return null;
  return { price: best[4], candleTs: best[0], ageSec: m - (best[0] + 60) };
}

/**
 * A "chunk" is one OHLCV response: the newest candles strictly before `before`.
 * It answers the arrival price for blockTime if the trade minute is inside its window:
 * at or below `before`, and after its oldest candle (or the chunk holds all history).
 */
export function chunkCovers(chunk, blockTime) {
  const m = tradeMinute(blockTime);
  if (m > chunk.before) return false;
  if (!chunk.candles.length) return chunk.complete;
  const oldest = Math.min(...chunk.candles.map((c) => c[0]));
  return oldest < m || chunk.complete;
}

export const STALE_SEC = 15 * 60;    // reference older than 15 min: flagged
export const MAX_AGE_SEC = 24 * 3600; // older than a day: no usable market price

/**
 * Value a swap at arrival prices. priceOf(mint, blockTime) -> {price, ageSec} | null.
 */
export function costSwap(swap, priceOf, solPriceNow = null) {
  const value = (legs) => {
    let usd = 0; let worstAge = 0; const missing = [];
    const priced = legs.map((l) => {
      const p = priceOf(l.mint, swap.blockTime);
      if (!p || p.ageSec > MAX_AGE_SEC) { missing.push(l.mint); return { ...l, price: null }; }
      worstAge = Math.max(worstAge, p.ageSec);
      usd += l.amount * p.price;
      return { ...l, price: p.price, ageSec: p.ageSec };
    });
    return { usd, worstAge, missing, priced };
  };
  const inV = value(swap.sold);
  const outV = value(swap.bought);
  const missing = [...inV.missing, ...outV.missing];
  if (missing.length) return { ...swap, skip: 'no CoinGecko price near trade time', missing };
  if (inV.usd <= 0) return { ...swap, skip: 'zero value' };

  const solP = priceOf(SOL_MINT, swap.blockTime)?.price ?? solPriceNow ?? 0;
  const shortfallUsd = inV.usd - outV.usd;
  const feeUsd = swap.feeSol * solP;
  const tipUsd = swap.tipSol * solP;
  const refAgeSec = Math.max(inV.worstAge, outV.worstAge);
  return {
    ...swap,
    sold: inV.priced,
    bought: outV.priced,
    valueInUsd: inV.usd,
    valueOutUsd: outV.usd,
    shortfallUsd,
    shortfallBps: (shortfallUsd / inV.usd) * 1e4,
    feeUsd,
    tipUsd,
    totalCostUsd: shortfallUsd + feeUsd + tipUsd,
    totalCostBps: ((shortfallUsd + feeUsd + tipUsd) / inV.usd) * 1e4,
    refAgeSec,
    stale: refAgeSec > STALE_SEC,
  };
}

/** Liquidity tier of a token from CoinGecko total_reserve_in_usd. */
export function tierOf(reserveUsd) {
  if (reserveUsd == null || Number.isNaN(reserveUsd)) return 'Unknown';
  if (reserveUsd >= 10_000_000) return 'Deep (>$10M)';
  if (reserveUsd >= 250_000) return 'Mid ($250k–$10M)';
  return 'Long tail (<$250k)';
}
export const TIERS = ['Deep (>$10M)', 'Mid ($250k–$10M)', 'Long tail (<$250k)', 'Unknown'];

function group(trades, keyFn, order) {
  const m = new Map();
  for (const t of trades) {
    const k = keyFn(t);
    const g = m.get(k) || { key: k, n: 0, volumeUsd: 0, shortfallUsd: 0, feeUsd: 0, tipUsd: 0 };
    g.n += 1; g.volumeUsd += t.valueInUsd; g.shortfallUsd += t.shortfallUsd; g.feeUsd += t.feeUsd; g.tipUsd += t.tipUsd;
    m.set(k, g);
  }
  const out = [...m.values()].map((g) => ({
    ...g,
    totalCostUsd: g.shortfallUsd + g.feeUsd + g.tipUsd,
    shortfallBps: g.volumeUsd ? (g.shortfallUsd / g.volumeUsd) * 1e4 : 0,
    totalCostBps: g.volumeUsd ? ((g.shortfallUsd + g.feeUsd + g.tipUsd) / g.volumeUsd) * 1e4 : 0,
  }));
  if (order) out.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  else out.sort((a, b) => b.volumeUsd - a.volumeUsd);
  return out;
}

/**
 * The tier of a trade is the least liquid token it touched (stablecoins and SOL are deep,
 * so a SOL->memecoin trade lands in the memecoin's tier).
 */
export function tradeTier(trade, tokenInfo) {
  let worst = 0;
  for (const l of [...trade.sold, ...trade.bought]) {
    const i = TIERS.indexOf(tierOf(tokenInfo[l.mint]?.reserveUsd));
    worst = Math.max(worst, i);
  }
  return TIERS[worst];
}

export function summarize(trades, tokenInfo = {}) {
  const tot = group(trades, () => 'all')[0] || {
    n: 0, volumeUsd: 0, shortfallUsd: 0, feeUsd: 0, tipUsd: 0, totalCostUsd: 0, shortfallBps: 0, totalCostBps: 0,
  };
  return {
    total: tot,
    byVenue: group(trades, (t) => t.venue || 'Other'),
    byTier: group(trades, (t) => tradeTier(t, tokenInfo), TIERS),
    worst: [...trades].sort((a, b) => b.totalCostUsd - a.totalCostUsd).slice(0, 3),
  };
}

/** Effective fill price: units of bought token per unit of sold token (main legs). */
export function fillPrice(trade) {
  const s = [...trade.sold].sort((a, b) => (b.price ?? 0) * b.amount - (a.price ?? 0) * a.amount)[0];
  const b = [...trade.bought].sort((a, b2) => (b2.price ?? 0) * b2.amount - (a.price ?? 0) * a.amount)[0];
  return { sold: s, bought: b };
}

export function toCsv(trades, symbolOf) {
  const head = ['time_utc', 'signature', 'venue', 'sold', 'sold_amount', 'bought', 'bought_amount',
    'value_in_usd', 'value_out_usd', 'shortfall_usd', 'shortfall_bps', 'network_fee_usd', 'jito_tip_usd',
    'total_cost_usd', 'reference_age_sec'];
  const rows = trades.map((t) => {
    const { sold, bought } = fillPrice(t);
    return [new Date(t.blockTime * 1000).toISOString(), t.signature, t.venue || 'Other',
      symbolOf(sold.mint), sold.amount, symbolOf(bought.mint), bought.amount,
      t.valueInUsd.toFixed(4), t.valueOutUsd.toFixed(4), t.shortfallUsd.toFixed(4), t.shortfallBps.toFixed(1),
      t.feeUsd.toFixed(4), t.tipUsd.toFixed(4), t.totalCostUsd.toFixed(4), t.refAgeSec];
  });
  return [head, ...rows].map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
}

export { VENUE_MAP };
