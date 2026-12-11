// Read-only Solana RPC relay. Uses SOLANA_RPC_URL (e.g. a free Helius or QuickNode URL) when set,
// so the key stays server-side. Only the two read methods FillCheck needs are allowed.
const METHODS = new Set(['getSignaturesForAddress', 'getTransaction']);

export const rpcUrl = (env = process.env) => env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';

async function readBody(req) {
  if (req.body) return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  const chunks = []; for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export default async function handler(req, res) {
  res.setHeader('content-type', 'application/json');
  if (req.method !== 'POST') { res.statusCode = 405; return res.end('{"error":"POST only"}'); }
  let body;
  try { body = await readBody(req); } catch { res.statusCode = 400; return res.end('{"error":"bad json"}'); }
  if (!body || Array.isArray(body) || !METHODS.has(body.method)) {
    res.statusCode = 400; return res.end('{"error":"method not allowed"}');
  }
  let r; let text = '';
  for (let attempt = 0; attempt < 4; attempt += 1) {
    r = await fetch(rpcUrl(), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: body.method, params: body.params }) });
    text = await r.text();
    if (r.status !== 429 && r.status < 500) break;
    await new Promise((ok) => setTimeout(ok, 800 * 2 ** attempt));
  }
  res.statusCode = r.status;
  if (body.method === 'getTransaction' && r.status === 200) res.setHeader('cache-control', 'public, s-maxage=604800');
  return res.end(text);
}
