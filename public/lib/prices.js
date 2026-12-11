// Loads CoinGecko onchain data needed to price a set of swaps.
// `cg(path, query)` is injected: in the app it calls our /api/cg proxy, in tests a fixture.
import { arrivalPrice, chunkCovers, tradeMinute, SOL_MINT } from './analyze.js';

const LIMIT = 1000;

async function pool(items, n, fn) {
  const out = []; let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  });
  await Promise.all(workers);
  return out;
}

export class PriceBook {
  /** mode: 'token' (paid plans: token OHLCV, most liquid pool) or 'pool' (Demo plan: top pool OHLCV). */
  constructor(cg, mode = 'token') {
    this.cg = cg; this.mode = mode;
    this.chunks = new Map(); // mint -> [chunk]
    this.topPool = new Map(); // mint -> pool address (pool mode)
    this.info = {};           // mint -> {symbol, name, image, reserveUsd, priceUsd, coingeckoId}
    this.calls = 0;
  }

  async call(path, query) { this.calls += 1; return this.cg(path, query); }

  async loadInfo(mints) {
    const list = [...new Set(mints)];
    for (let i = 0; i < list.length; i += 30) {
      const batch = list.slice(i, i + 30);
      const j = await this.call(`onchain/networks/solana/tokens/multi/${batch.join(',')}`, { include_inactive_source: 'true' });
      for (const d of j?.data || []) {
        const a = d.attributes || {};
        this.info[a.address] = {
          symbol: a.symbol, name: a.name, image: a.image_url && a.image_url !== 'missing.png' ? a.image_url : null,
          reserveUsd: a.total_reserve_in_usd != null ? Number(a.total_reserve_in_usd) : null,
          priceUsd: a.price_usd != null ? Number(a.price_usd) : null,
          coingeckoId: a.coingecko_coin_id || null,
          lastTrade: a.last_trade_timestamp || null,
        };
      }
    }
  }

  async resolvePool(mint) {
    if (this.topPool.has(mint)) return this.topPool.get(mint);
    const j = await this.call(`onchain/networks/solana/tokens/${mint}/pools`, { page: '1' });
    const addr = j?.data?.[0]?.attributes?.address || null;
    this.topPool.set(mint, addr);
    return addr;
  }

  async fetchChunk(mint, before) {
    let j;
    if (this.mode === 'pool') {
      const p = await this.resolvePool(mint);
      if (!p) return { before, candles: [], complete: true };
      j = await this.call(`onchain/networks/solana/pools/${p}/ohlcv/minute`, {
        aggregate: '1', before_timestamp: String(before), limit: String(LIMIT), currency: 'usd', token: mint,
      });
    } else {
      j = await this.call(`onchain/networks/solana/tokens/${mint}/ohlcv/minute`, {
        aggregate: '1', before_timestamp: String(before), limit: String(LIMIT), currency: 'usd', include_inactive_source: 'true',
      });
    }
    const candles = (j?.data?.attributes?.ohlcv_list || []).map((c) => c.map(Number)).sort((a, b) => a[0] - b[0]);
    return { before, candles, complete: candles.length < LIMIT };
  }

  /** needs: [{mint, blockTime}] */
  async load(needs, onProgress = () => {}) {
    const byMint = new Map();
    for (const { mint, blockTime } of needs) {
      if (!byMint.has(mint)) byMint.set(mint, []);
      byMint.get(mint).push(blockTime);
    }
    if (!byMint.has(SOL_MINT) && needs.length) byMint.set(SOL_MINT, needs.map((n) => n.blockTime));
    await this.loadInfo([...byMint.keys()]);
    let done = 0;
    await pool([...byMint], 3, async ([mint, times]) => {
      const chunks = this.chunks.get(mint) || [];
      this.chunks.set(mint, chunks);
      const sorted = [...new Set(times)].sort((a, b) => b - a);
      for (const t of sorted) {
        if (chunks.some((c) => chunkCovers(c, t))) continue;
        chunks.push(await this.fetchChunk(mint, tradeMinute(t)));
      }
      done += 1; onProgress(done, byMint.size);
    });
  }

  priceOf(mint, blockTime) {
    const c = (this.chunks.get(mint) || []).find((ch) => chunkCovers(ch, blockTime));
    return c ? arrivalPrice(c.candles, blockTime) : null;
  }
}
