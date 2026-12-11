// Tells the browser which CoinGecko plan the server key is on (no secrets).
import { cgConfig } from './cg.js';
export default function handler(req, res) {
  const c = cgConfig();
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ plan: c.plan, hasKey: Boolean(c.key), customRpc: Boolean(process.env.SOLANA_RPC_URL) }));
}
