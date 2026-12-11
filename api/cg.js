// Serverless proxy for the CoinGecko API. The key stays on the server (env var), never in the browser.
// Only the onchain Solana endpoints FillCheck needs are allowed, so this is not an open proxy.

const ALLOWED = [
  /^onchain\/networks\/solana\/tokens\/multi\/[1-9A-HJ-NP-Za-km-z,]{32,1600}$/,
  /^onchain\/networks\/solana\/tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}\/pools$/,
  /^onchain\/networks\/solana\/tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}\/ohlcv\/minute$/,
  /^onchain\/networks\/solana\/pools\/[1-9A-HJ-NP-Za-km-z]{32,44}\/ohlcv\/minute$/,
];
const PARAMS = new Set(['aggregate', 'before_timestamp', 'limit', 'currency', 'token', 'page',
  'include_inactive_source', 'include_empty_intervals', 'sort']);

export function cgConfig(env = process.env) {
  const plan = (env.COINGECKO_PLAN || 'pro').toLowerCase() === 'demo' ? 'demo' : 'pro';
  return {
    plan,
    key: env.COINGECKO_API_KEY || '',
    base: plan === 'demo' ? 'https://api.coingecko.com/api/v3/' : 'https://pro-api.coingecko.com/api/v3/',
    header: plan === 'demo' ? 'x-cg-demo-api-key' : 'x-cg-pro-api-key',
  };
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://local');
  const path = url.searchParams.get('path') || '';
  if (!ALLOWED.some((r) => r.test(path))) {
    res.statusCode = 400; res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ error: 'path not allowed' }));
  }
  const cfg = cgConfig();
  if (!cfg.key) {
    res.statusCode = 500; res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ error: 'COINGECKO_API_KEY is not set on the server' }));
  }
  const target = new URL(cfg.base + path);
  for (const [k, v] of url.searchParams) if (PARAMS.has(k)) target.searchParams.set(k, v);

  let lastStatus = 0; let body = '';
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const r = await fetch(target, { headers: { accept: 'application/json', [cfg.header]: cfg.key } });
    lastStatus = r.status; body = await r.text();
    if (r.status !== 429 && r.status < 500) break;
    await new Promise((ok) => setTimeout(ok, 1500 * 2 ** attempt));
  }
  res.statusCode = lastStatus;
  res.setHeader('content-type', 'application/json');
  // Candles that end before "now" never change, so let the CDN keep them.
  const before = Number(url.searchParams.get('before_timestamp'));
  const historic = before && before < Date.now() / 1000 - 3600;
  res.setHeader('cache-control', lastStatus === 200
    ? (historic ? 'public, s-maxage=86400' : 'public, s-maxage=60') : 'no-store');
  return res.end(body);
}
