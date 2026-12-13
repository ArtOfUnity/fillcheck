# FillCheck: what did your Solana swaps really cost?

Your swap screen shows a quote. FillCheck shows what you actually paid.

Paste any Solana wallet (or connect Phantom, Solflare or Backpack). FillCheck reads the wallet's recent swaps
straight from the chain, prices both sides of every fill at the **CoinGecko onchain market price from the minute
before the trade**, and totals the gap: slippage, price impact, pool fees, bot fees, priority fees and Jito tips.
Then it breaks the cost down by token liquidity and by venue, so you see where your money leaks, for example how much
more a long-tail memecoin costs you to trade than SOL or USDC.

Built for the CoinGecko × Superteam **Long Tail** hackathon, Trading & Financial Markets track
(it is the track's "execution-quality report" idea). Built from scratch from 1 Dec 2026.

**Live app:** https://fillcheck-opal.vercel.app · **Demo video:** https://youtu.be/pa-eKWFw2Ow

![Report](docs/screenshots/1-report.png)

## Who it is for

Solana traders who use Jupiter, Telegram bots, Pump.fun or direct AMM swaps and have never measured what their
fills cost them. Most do not know whether their 5% "slippage" setting is being used in full, how much their bot takes,
or that long-tail tokens cost 10-20× more to trade than majors.

## What you get

- **Total execution cost** in USD and basis points of value sold, split into price shortfall, network + priority fees and Jito tips.
- **Shortfall per swap** chart over time (hover for details, click to open the transaction on Solscan).
- **By token liquidity**: Deep (>$10M pool reserves), Mid, Long tail (<$250k), from CoinGecko pool data.
- **By venue**: Jupiter, Raydium, Orca, Meteora, Pump.fun, PumpSwap, OKX DEX, Phoenix.
- **Every swap** with amounts, USD values, shortfall, fee + tip and how fresh the price reference was.
- **Not counted** list: swaps that could not be priced are shown with the reason, never guessed.
- **CSV export** for your own analysis or taxes.

## How CoinGecko API is used

CoinGecko onchain data is the core of every number in the report. All calls go through a small server-side proxy
(`api/cg.js`) so the API key never reaches the browser; it only allows the four endpoints below.

| Endpoint | What FillCheck uses it for |
|---|---|
| `GET /onchain/networks/solana/tokens/{address}/ohlcv/minute` (`include_inactive_source=true`) | 1-minute USD candles from each token's most liquid pool. The close of the last candle **before** the trade's minute is the "arrival price" the fill is measured against. Inactive sources keep dead tokens priceable. |
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | Symbol, name, logo, current price and `total_reserve_in_usd` (used for the liquidity tiers). |
| `GET /onchain/networks/solana/tokens/{address}/pools?sort=h24_tx_count_desc` | Finds the busiest pools for a token, with their creation dates. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?token={address}` | Fallback reference: if the token chart has no candle within 15 minutes before a trade (for example because today's top pool was created after the trade, or is barely traded), FillCheck tries the busiest pools that already existed at the trade and keeps the most up-to-date one. Demo keys always use this route. |

Calls are batched: one OHLCV request returns up to 1,000 minutes, and FillCheck only asks again for trades outside
what it already has, so a typical 250-transaction scan needs a few dozen calls. Historic candles are cached by the CDN for a day.
"Data by CoinGecko API" is shown in the header, under the chart, under the table and in the footer.

## How Solana is used

- **Onchain data**: the wallet's history is read with `getSignaturesForAddress` and `getTransaction` (jsonParsed) from Solana mainnet RPC.
- **Exact balance accounting**: for every transaction FillCheck computes the wallet's net change per token from pre/post token balances,
  and for SOL counts the wallet plus the token accounts it owns, so wrapping SOL, opening token accounts (rent) and closing them
  never look like trades. The network fee (incl. priority fee) is read from `meta.fee`; Jito tips are found as transfers to the 8 Jito tip accounts.
- **Venue detection** from the programs the transaction invoked (aggregators win over the AMMs they route through).
- **Wallet connect** (Phantom, Solflare, Backpack) to fill in your address. Read-only: FillCheck never asks you to sign.

## How the numbers are worked out

1. Net asset changes for the wallet per transaction (above). A swap is one or more assets out and one or more in.
2. Arrival price per token: close of the last CoinGecko 1-minute candle that ended before the trade's minute began, so the trade cannot move its own reference.
   Reference older than 15 minutes is flagged "stale ref"; older than 24 hours, the swap is not counted.
3. **Shortfall = USD value sold − USD value received**, both at arrival prices. Includes slippage, price impact, pool fees and any fee a bot or front-end took out of the swap.
   Negative means the fill beat the previous minute's price (the market moved during the minute).
4. Network fee and Jito tip are priced in SOL at the same arrival price. Total cost = shortfall + fee + tip; bps are of USD value sold.
5. Tier of a swap = tier of the least liquid token in it.

The core logic is pure functions in `public/lib/analyze.js` and `public/lib/prices.js`, covered by unit tests (`npm test`).

## Run it yourself

Requires Node 18+. No dependencies to install.

```bash
git clone <this repo> && cd fillcheck
cp .env.example .env      # put your CoinGecko key in COINGECKO_API_KEY
npm run dev               # http://localhost:3000
```

- `COINGECKO_PLAN=pro` for Analyst/Lite/Pro keys, `demo` for a free Demo key (the app then uses the pool OHLCV fallback).
- `SOLANA_RPC_URL` is optional. The public mainnet RPC works for small scans but rate-limits; a free Helius URL is faster.
- `npm test` runs the unit tests. `npm run mock` starts the UI on synthetic offline data (clearly labelled, for development only).

### Deploy on Vercel

Import the repo in Vercel (no framework, no build command), add `COINGECKO_API_KEY`, `COINGECKO_PLAN` and optionally
`SOLANA_RPC_URL` as environment variables, deploy. `public/` is the site, `api/` holds the three serverless functions.

## Project layout

```
public/index.html, app.js, styles.css   the app (no framework, no build step)
public/lib/analyze.js                   swap extraction, arrival price, cost, summaries
public/lib/prices.js                    CoinGecko price loading with batching
api/cg.js                               CoinGecko proxy (key stays server-side, endpoint allow-list)
api/rpc.js                              read-only Solana RPC relay (2 methods allowed)
api/config.js                           tells the browser which CoinGecko plan is configured
test/                                   unit tests and synthetic fixtures
scripts/dev.js, mock.js                 local server and offline mock
```

## Limits

- Swaps are measured against a 1-minute reference, so in very fast markets a single trade can look better or worse than it was by the move within that minute. Large samples average this out; the chart shows each point so outliers are visible.
- Transactions where more than four assets move, or where a token has no CoinGecko price near the trade, are listed under "Not counted".
- Mainnet only.

## Screenshots

Real report for a public trader wallet (`45nB1T8zrZzoj941LkQfCVj1gboasEfz6YzyA5D1jWHJ`, last 100 transactions, captured from the live app on 12 Dec 2026). The demo video replays that same saved run (`demo/replay/trader.json`, open `/?replay=trader` with `npm run dev`) so it does not wait a minute for the public RPC.

| | |
|---|---|
| ![Report](docs/screenshots/1-report.png) | ![Breakdown](docs/screenshots/2-breakdown.png) |
| ![Every swap](docs/screenshots/3-swaps.png) | ![Mobile](docs/screenshots/4-mobile.png) |

Data by [CoinGecko API](https://www.coingecko.com/en/api).

## License

MIT
