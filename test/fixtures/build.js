// Builders for jsonParsed Solana transactions shaped like getTransaction(..., {encoding:'jsonParsed'}).
// Used by unit tests and by the offline mock server. Synthetic data: never shown as real results.
export const WALLET = 'Fi11CheckTestWa11etxxxxxxxxxxxxxxxxxxxxxxxx1';
export const SOL = 'So11111111111111111111111111111111111111112';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
export const MEME = 'MemeTestMint1111111111111111111111111111pump';
export const JUP = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
export const RAY = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
export const PUMPSWAP = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const JITO = '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5';
const RENT = 2039280;

/**
 * accounts: [{pubkey, pre, post, token?: {mint, owner, decimals, pre, post}}]
 * pre/post lamports. token.pre/post raw amounts (null = account absent on that side).
 */
export function tx({ sig, blockTime, fee = 5000, accounts, programs = [], transfers = [], err = null }) {
  const preTokenBalances = []; const postTokenBalances = [];
  accounts.forEach((a, i) => {
    if (!a.token) return;
    const mk = (amount) => ({ accountIndex: i, mint: a.token.mint, owner: a.token.owner, programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      uiTokenAmount: { amount: String(amount), decimals: a.token.decimals, uiAmount: Number(amount) / 10 ** a.token.decimals, uiAmountString: String(Number(amount) / 10 ** a.token.decimals) } });
    if (a.token.pre != null) preTokenBalances.push(mk(a.token.pre));
    if (a.token.post != null) postTokenBalances.push(mk(a.token.post));
  });
  return {
    blockTime, slot: 300000000 + blockTime % 1000,
    meta: {
      err, fee,
      preBalances: accounts.map((a) => a.pre), postBalances: accounts.map((a) => a.post),
      preTokenBalances, postTokenBalances,
      innerInstructions: [{ index: 1, instructions: transfers.map(([source, destination, lamports]) => ({
        program: 'system', programId: '11111111111111111111111111111111', parsed: { type: 'transfer', info: { source, destination, lamports } }, stackHeight: 2 })) }],
      logMessages: [],
    },
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: accounts.map((a, i) => ({ pubkey: a.pubkey, signer: i === 0, writable: true, source: 'transaction' })),
        instructions: [
          { programId: 'ComputeBudget111111111111111111111111111111', accounts: [], data: '3' },
          ...programs.map((p) => ({ programId: p, accounts: [], data: 'x' })),
        ],
      },
    },
  };
}

/** SOL -> BONK through Jupiter. Opens the BONK account (rent), wraps SOL in a temp account, tips Jito. */
export function solToBonk({ sig = 'sigSolBonk', blockTime, solIn, bonkOut, tip = 100000, fee = 85000 }) {
  const lam = 5 * 1e9;
  return tx({ sig, blockTime, fee, programs: [JUP], transfers: [[WALLET, JITO, tip]], accounts: [
    { pubkey: WALLET, pre: lam, post: lam - fee - tip - solIn - RENT },
    { pubkey: 'BonkAtaxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1', pre: 0, post: RENT, token: { mint: BONK, owner: WALLET, decimals: 5, pre: null, post: bonkOut } },
    { pubkey: 'TempWsolxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1', pre: 0, post: 0 }, // created + closed in the tx
    { pubkey: 'PoolVaultxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', pre: 1e12, post: 1e12 + solIn, token: { mint: SOL, owner: 'PoolAuth', decimals: 9, pre: 1e12, post: 1e12 + solIn } },
    { pubkey: JITO, pre: 1e9, post: 1e9 + tip },
  ] });
}

/** USDC -> SOL on Raydium, SOL arrives via a persistent wSOL account that the wallet keeps. */
export function usdcToWsol({ sig = 'sigUsdcSol', blockTime, usdcIn, solOut, fee = 5000 }) {
  const lam = 2 * 1e9;
  return tx({ sig, blockTime, fee, programs: [RAY], accounts: [
    { pubkey: WALLET, pre: lam, post: lam - fee },
    { pubkey: 'UsdcAtaxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1', pre: RENT, post: RENT, token: { mint: USDC, owner: WALLET, decimals: 6, pre: 500e6, post: 500e6 - usdcIn } },
    { pubkey: 'WsolAtaxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1', pre: RENT + 1e8, post: RENT + 1e8 + solOut, token: { mint: SOL, owner: WALLET, decimals: 9, pre: 1e8, post: 1e8 + solOut } },
  ] });
}

/** Sell all of MEME for SOL on PumpSwap; the token account is closed (rent refunded). A bot takes 1% of SOL. */
export function memeToSol({ sig = 'sigMemeSol', blockTime, memeIn, solOut, botFee, fee = 5000 }) {
  const lam = 1e9;
  return tx({ sig, blockTime, fee, programs: [PUMPSWAP], transfers: [[WALLET, 'BotFeeVau1txxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', botFee]], accounts: [
    { pubkey: WALLET, pre: lam, post: lam - fee + solOut - botFee + RENT },
    { pubkey: 'MemeAtaxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1', pre: RENT, post: 0, token: { mint: MEME, owner: WALLET, decimals: 6, pre: memeIn, post: null } },
    { pubkey: 'BotFeeVau1txxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', pre: 1e9, post: 1e9 + botFee },
  ] });
}

/** A plain SOL transfer: not a swap. */
export function solTransfer({ sig = 'sigTransfer', blockTime, amount }) {
  return tx({ sig, blockTime, accounts: [
    { pubkey: WALLET, pre: 3e9, post: 3e9 - amount - 5000 },
    { pubkey: 'Friendxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1', pre: 0, post: amount },
  ], programs: ['11111111111111111111111111111111'] });
}

/** Deterministic minute candles: [ts, o, h, l, c, v], newest first like the API. */
export function candles(priceAt, before, limit, gapEvery = 0) {
  const out = []; let ts = Math.floor(before / 60) * 60 - 60;
  while (out.length < limit && ts > before - 86400 * 30) {
    if (!gapEvery || (ts / 60) % gapEvery === 0) {
      const c = priceAt(ts + 59); const o = priceAt(ts);
      out.push([ts, o, Math.max(o, c) * 1.001, Math.min(o, c) * 0.999, c, 1000]);
    }
    ts -= 60;
  }
  return out;
}
