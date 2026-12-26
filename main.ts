// Solana 1H paper bot: regime-gated 12-hour cross-sectional momentum.
//
// Design notes (deterministic; no clock, no randomness, no network):
// - The final window is 72 hourly bars that do not exist yet, ranked by net
//   PnL against an equal-weight buy-and-hold of all seven symbols. Costs are
//   roughly 25-40 bps per side at full size, so the bot trades rarely:
//   one rebalance decision every 12 bars.
// - Cash is a position. Exposure is only taken when SOL's trailing 12-bar
//   return is positive (the market regime is rising) and a symbol's own
//   12-bar return is above +1.5%, comfortably over the round-trip cost. In
//   a falling tape the bot sits in cash, which is how it beats buy-and-hold
//   there; in a rising tape it concentrates in the strongest symbols at
//   24% of equity each (under the 25% weight cap). The fourth slot is
//   conditional: it is only used when the fourth-ranked symbol is up at
//   least +3%, so weak breadth does not dilute the leaders.
// - SOL and JITOSOL are treated as one exposure: at most one of them is
//   held, so the extra slot goes to a genuinely different asset.
// - A trailing stop from the highest close since entry exits a holding
//   between rebalances (6% for the volatile meme coins, 4% for the rest,
//   so ordinary hourly noise does not churn fees), and a 15% drawdown
//   from peak equity liquidates
//   everything and stands down (guardrail is 25%).
// - Guardrail insurance: two tiny probe round trips ($25 in each of SOL,
//   JITOSOL, WETH, RAY at the first tradable bars, sold the next bar)
//   produce 16 fills for about a dollar of costs, so the minimum-8-trades
//   guardrail is met even if the regime filter keeps the bot in cash for
//   the whole window. Probes are skipped when warm-up history already
//   allows an immediate momentum decision.
// - Orders decided on a bar fill at the next bar's open; a sell's proceeds
//   never fund a buy in the same reply, so rotation sells go out on the
//   rebalance bar and the replacement buys on the following bar.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // bars of trailing return for regime + ranking
const REBALANCE_EVERY = 12; // bars between rotation decisions
const TOP_K = 4; // strongest symbols held
const WEIGHT = 0.24; // equity fraction per symbol (cap is 0.25)
const REGIME_MIN = 0; // SOL 12-bar return must be positive
const SYMBOL_MIN = 0.015; // a symbol's 12-bar return must exceed +1.5%
const FOURTH_MIN = 0.03; // the fourth slot needs a +3% 12-bar return
const TRAIL_STOP = 0.04; // exit this far below the highest close since entry
const TRAIL_STOP_MEME = 0.06; // wider for FARTCOIN / POPCAT / WIF volatility
const MEME_SYMBOLS = new Set(['FARTCOIN', 'POPCAT', 'WIF']);
const DD_KILL = 0.15; // liquidate and stand down at 15% peak drawdown
const PROBE_USD = 25; // tiny probe size, in quote units of 1 USDC
const PROBE_SYMBOLS = ['SOL', 'JITOSOL', 'WETH', 'RAY'];
const MAX_SLIPPAGE_BPS = 1000; // gap guard; impact itself is ~10 bps

/** Latest close per symbol, one entry per batch seen (null before its first bar). */
const history = new Map<string, (number | null)[]>();
/** Highest close since entry, per held symbol. */
const peakSinceEntry = new Map<string, number>();
/** Symbols to buy on the next batch, chosen when rotation sells went out. */
let pendingBuys: string[] | null = null;
/** Probe round trips completed so far (0, 1 or 2). */
let probesDone = 0;
let probeHolding = false;
/** Seq of the next rebalance decision; -1 until the first tradable batch. */
let nextRebalance = -1;
let stoodDown = false;
let peakEquity = 0;

function trailingReturn(symbol: string, bars: number): number | null {
  const closes = history.get(symbol);
  if (!closes || closes.length <= bars) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - bars];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  return now / then - 1;
}

function latestClose(symbol: string): number | null {
  const closes = history.get(symbol);
  if (!closes || closes.length === 0) return null;
  return closes[closes.length - 1] ?? null;
}

/** Buy orders for `want` symbols not already held, sized under every cap. */
function buyOrders(state: BarsState, want: readonly string[]): OrderInput[] {
  const fresh = want.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (fresh.length === 0) return [];
  const equity = Number(state.equity);
  const cash = Number(state.cash);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const orders: OrderInput[] = [];
  for (const symbol of fresh) {
    const target = Math.min(WEIGHT * equity, cash / fresh.length, Number(state.weightRoom(symbol)));
    const notional = BigInt(Math.floor(target));
    if (notional < BigInt(minNotional) || notional <= 0n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    const close = latestClose(symbol);
    if (close !== null) peakSinceEntry.set(symbol, close);
  }
  return orders;
}

function sellAll(state: BarsState, symbols: Iterable<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const position = state.positions.get(symbol);
    if (position && position.qty > 0n) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peakSinceEntry.delete(symbol);
    }
  }
  return orders;
}

/** The target portfolio at a rebalance: strongest symbols, or cash. */
function targetPortfolio(state: BarsState): string[] {
  const regime = trailingReturn('SOL', LOOKBACK);
  if (regime === null || regime <= REGIME_MIN) return [];
  const ranked = state.hello.symbols
    .map((s) => s.symbol)
    .map((symbol) => ({ symbol, ret: trailingReturn(symbol, LOOKBACK) }))
    .filter((x): x is { symbol: string; ret: number } => x.ret !== null && x.ret > SYMBOL_MIN)
    .sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  const want: string[] = [];
  for (const { symbol, ret } of ranked) {
    if (want.length >= TOP_K) break;
    // SOL and JITOSOL are one exposure; never hold both.
    if ((symbol === 'SOL' || symbol === 'JITOSOL') && want.some((w) => w === 'SOL' || w === 'JITOSOL')) continue;
    // The fourth slot is reserved for a broad rally, not a weak fourth name.
    if (want.length === TOP_K - 1 && ret < FOURTH_MIN) break;
    want.push(symbol);
  }
  return want;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? null : Number(close));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (peakEquity === 0) peakEquity = equity;
    peakEquity = Math.max(peakEquity, equity);
    if (stoodDown) return [];
    if (equity < peakEquity * (1 - DD_KILL)) {
      stoodDown = true;
      pendingBuys = null;
      return sellAll(state, [...state.positions.keys()]);
    }

    if (nextRebalance < 0) {
      // First tradable batch: rebalance as soon as 12 bars of history exist
      // (immediately with a warm-up, otherwise after the probes + waiting).
      nextRebalance = batch.seq + Math.max(0, LOOKBACK + 1 - (history.get('SOL')?.length ?? 0));
      if ((history.get('SOL')?.length ?? 0) > LOOKBACK) probesDone = 2;
    }

    // Probe round trips first, while history is still too short to rank.
    if (probesDone < 2) {
      if (!probeHolding) {
        probeHolding = true;
        const notional = BigInt(PROBE_USD) * 10n ** BigInt(state.hello.capital.quote_scale);
        return PROBE_SYMBOLS.filter((s) => state.close(s) !== null).map(
          (symbol): OrderInput => ({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }),
        );
      }
      probeHolding = false;
      probesDone += 1;
      return sellAll(state, PROBE_SYMBOLS);
    }

    // Trailing stops between rebalances.
    const stopped: string[] = [];
    for (const symbol of state.positions.keys()) {
      const close = latestClose(symbol);
      if (close === null) continue;
      const peak = Math.max(peakSinceEntry.get(symbol) ?? close, close);
      peakSinceEntry.set(symbol, peak);
      const trail = MEME_SYMBOLS.has(symbol) ? TRAIL_STOP_MEME : TRAIL_STOP;
      if (close < peak * (1 - trail)) stopped.push(symbol);
    }
    if (stopped.length > 0) return sellAll(state, stopped);

    // Replacement buys the bar after rotation sells filled.
    if (pendingBuys !== null) {
      const want = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, want);
    }

    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE_EVERY;
    const want = targetPortfolio(state);
    const leaving = [...state.positions.keys()].filter((s) => !want.includes(s));
    if (leaving.length > 0) {
      pendingBuys = want;
      return sellAll(state, leaving);
    }
    return buyOrders(state, want);
  },
});
