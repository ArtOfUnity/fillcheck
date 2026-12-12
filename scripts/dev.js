// Local server: serves the static site and runs the /api functions the same way Vercel does.
// `npm run dev` uses your .env keys. `npm run mock` uses synthetic offline data (no keys, no network).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
if (existsSync(join(root, '.env'))) {
  for (const line of readFileSync(join(root, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const MOCK = process.env.MOCK === '1';
const mock = MOCK ? await import('./mock.js') : null;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

const send = (res, code, body, type = 'application/json') => { res.statusCode = code; res.setHeader('content-type', type); res.end(body); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname.startsWith('/api/')) {
      const name = url.pathname.slice(5).replace(/[^a-z]/g, '');
      if (MOCK) {
        if (name === 'config') return send(res, 200, JSON.stringify({ plan: 'pro', hasKey: true, customRpc: false, mock: true }));
        if (name === 'cg') { const q = Object.fromEntries(url.searchParams); return send(res, 200, JSON.stringify(mock.mockCg(q.path, q))); }
        if (name === 'rpc') { let b = ''; for await (const c of req) b += c; return send(res, 200, JSON.stringify(mock.mockRpc(JSON.parse(b)))); }
      }
      const mod = await import(join(root, 'api', `${name}.js`));
      return await mod.default(req, res);
    }
    if (url.pathname.startsWith('/replay/')) {
      const f = join(root, 'demo', 'replay', url.pathname.slice(8).replace(/[^\w.-]/g, ''));
      return send(res, 200, await readFile(f));
    }
    let p = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    if (p === '/') p = '/index.html';
    const file = join(root, 'public', p);
    if (!file.startsWith(root) || p.includes('/api/') || p.includes('.env')) return send(res, 404, 'not found', 'text/plain');
    const body = await readFile(file);
    send(res, 200, body, types[extname(file)] || 'application/octet-stream');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ERR_MODULE_NOT_FOUND') return send(res, 404, 'not found', 'text/plain');
    console.error(e); send(res, 500, JSON.stringify({ error: e.message }));
  }
}).listen(process.env.PORT || 3000, () => console.log(`FillCheck on http://localhost:${process.env.PORT || 3000}${MOCK ? '  (MOCK DATA)' : ''}`));
