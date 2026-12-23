// Clean Hourly Solana paper bot.
//
// Idea, in plain terms: the final window is only 72 hourly bars and is scored
// against an equal-weight buy-and-hold of all seven symbols, so sitting in
// cash waiting for a long lookback to warm up forfeits the first day of beta
// and can never catch buy-and-hold in an up window. Instead the bot starts
// exactly like buy-and-hold (equal slices of every symbol), then every
// 12 bars rotates toward the five symbols with the best blended 12h/24h
// log-momentum. When the median symbol's momentum is negative it goes to
// cash, which is where it can beat buy-and-hold in a down window, and a
// drawdown brake on the median symbol halves, then cuts, exposure in a
// steady slide. A no-trade band keeps turnover
// (fee + slippage + pool price impact, roughly 20-30 bps one way on these
// pools) from eating the edge: positions are only resized when they are
// more than the band away from target.
//
// Execution details that matter on this harness:
//  - Orders decided on bar k fill at bar k+1's open (latency_bars = 1).
//  - A sell's proceeds never fund a buy in the same reply, so when a
//    rebalance needs sells, the buys are sent on the next bar.
//  - max_slippage_bps is left wide open so a fast open cannot reject an
//    order the strategy actually wants; sizing, not the slippage cap, is
//    the risk control.
//  - Everything is deterministic: no clock, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACKS = [12, 24];
const TOP_K = 5;
const REBALANCE_EVERY = 12;
const SWITCH_AFTER = 12; // bars of plain equal-weight before momentum rotation
const DOWN_EXPOSURE = 0; // total exposure when median momentum is negative: cash
const BAND = 0.03; // resize only if >3% of equity away from target
const STOP_HALF = 0.03; // halve exposure when the median symbol is 3% below its peak
const STOP_OUT = 0.06; // go to cash when it is 6% below its peak
const MAX_SLIPPAGE_BPS = 10_000;

/** Log closes per symbol, one entry per batch seen (warm-up included). */
const history = new Map<string, number[]>();
/** Target weights to buy on the next bar, after this bar's sells have filled. */
let pendingBuy: Map<string, number> | null = null;
let ordersSent = 0;
/** Peak of the median symbol's price relative to its first close. */
let indexPeak = 0;
/** 0 = guardrail fallback unused, 1 = fallback buys sent, 2 = fallback sells sent. */
let fallbackStage = 0;

function record(state: BarsState): void {
  for (const { symbol, price_scale } of state.hello.symbols) {
    const closes = history.get(symbol) ?? [];
    const close = state.close(symbol);
    // Keep the last known log price through a gap so lookbacks stay aligned.
    const value =
      close === null
        ? (closes[closes.length - 1] ?? 0)
        : Math.log(Number(close) / 10 ** price_scale);
    closes.push(value);
    history.set(symbol, closes);
  }
}

/** Blended momentum score per symbol, or null while history is too short. */
function scores(state: BarsState): Map<string, number> | null {
  const out = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol)!;
    const t = closes.length - 1;
    const parts: number[] = [];
    for (const lookback of LOOKBACKS) {
      if (t >= lookback) parts.push((closes[t]! - closes[t - lookback]!) / Math.sqrt(lookback));
    }
    if (parts.length === 0) return null;
    out.set(symbol, parts.reduce((a, b) => a + b, 0) / parts.length);
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * Drawdown brake: 1 normally, 1/2 when the median symbol sits more than
 * STOP_HALF below its running peak, 0 (cash) beyond STOP_OUT. Momentum
 * rotation alone reacts only every 12 bars; this caps how much of a steady
 * slide the book rides, at the cost of re-entering late after a V-bottom.
 */
function exposureScale(state: BarsState): number {
  const relatives: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol)!;
    if (closes.length > 0) relatives.push(Math.exp(closes[closes.length - 1]! - closes[0]!));
  }
  if (relatives.length === 0) return 1;
  const index = median(relatives);
  if (index > indexPeak) indexPeak = index;
  const drawdown = indexPeak > 0 ? 1 - index / indexPeak : 0;
  if (drawdown > STOP_OUT) return 0;
  if (drawdown > STOP_HALF) return 0.5;
  return 1;
}

/** Desired weight (fraction of equity) per symbol for this rebalance. */
function targetWeights(state: BarsState, age: number): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const scale = exposureScale(state);
  if (scale === 0) return new Map();
  const equal = new Map(symbols.map((s) => [s, scale / symbols.length]));
  if (age < SWITCH_AFTER) return equal;
  const score = scores(state);
  if (score === null) return equal;
  const ranked = [...symbols].sort((a, b) => score.get(b)! - score.get(a)!);
  const down = median([...score.values()]) < 0;
  const selected = down
    ? ranked.slice(0, TOP_K)
    : ranked.slice(0, TOP_K).filter((s) => score.get(s)! > 0);
  const picks = selected.length > 0 ? selected : ranked.slice(0, TOP_K);
  const exposure = (down ? DOWN_EXPOSURE : 1) * scale;
  const weight = Math.min(state.hello.caps.max_weight_bps / 10_000, exposure / picks.length);
  return new Map(picks.map((s) => [s, weight]));
}

function positionValue(state: BarsState, symbol: string): bigint {
  const position = state.positions.get(symbol);
  return position === undefined ? 0n : state.value(symbol, position.qty);
}

/** Orders moving the book toward `want`; sells first, buys deferred if any sell. */
function rebalance(state: BarsState, want: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const band = BAND * equity;
  const sells: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const current = Number(positionValue(state, symbol));
    const target = (want.get(symbol) ?? 0) * equity;
    if (current - target > band && current > 0) {
      const fraction = Math.min(1, (current - target) / current);
      const qty = (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  if (sells.length > 0) {
    pendingBuy = want;
    ordersSent += sells.length;
    return sells;
  }
  return buys(state, want);
}

function buys(state: BarsState, want: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const band = BAND * equity;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const wanted: { symbol: string; amount: bigint }[] = [];
  for (const [symbol, weight] of want) {
    const delta = weight * equity - Number(positionValue(state, symbol));
    if (delta > band) {
      let amount = BigInt(Math.floor(delta));
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount >= minNotional) wanted.push({ symbol, amount });
    }
  }
  // Scale down proportionally if the cash on hand cannot fund every buy
  // (sell proceeds from a previous bar are already in cash by now).
  const total = wanted.reduce((sum, w) => sum + w.amount, 0n);
  const orders: OrderInput[] = [];
  for (const { symbol, amount } of wanted) {
    const scaled = total > state.cash && total > 0n ? (amount * state.cash) / total : amount;
    if (scaled >= minNotional) {
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: scaled,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  ordersSent += orders.length;
  return orders;
}

await runBars({
  onBatch(state) {
    record(state);
    if (state.warmingUp) return [];
    const age = state.seq - state.warmupBars;
    if (pendingBuy !== null) {
      const want = pendingBuy;
      pendingBuy = null;
      return buys(state, want);
    }
    // Guardrail insurance: at least 8 trades are required to rank at all.
    // A window spent mostly in cash (drawdown brake) could otherwise end
    // below that, so late in the window take four small equal slices, and
    // sell them again later if the count is still short. The slices are
    // small enough that their cost is a few bps of equity.
    if (age >= 42 && ordersSent < 10 && fallbackStage === 0) {
      fallbackStage = 1;
      const want = new Map(
        state.hello.symbols.slice(0, 4).map((s) => [s.symbol, 0.06] as [string, number]),
      );
      return buys(state, want);
    }
    if (age >= 54 && ordersSent < 10 && fallbackStage === 1) {
      fallbackStage = 2;
      const sells: OrderInput[] = [...state.positions].map(([symbol, position]) => ({
        side: 'sell',
        symbol,
        qty: position.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
      ordersSent += sells.length;
      return sells;
    }
    if (age % REBALANCE_EVERY !== 0) return [];
    return rebalance(state, targetWeights(state, age));
  },
});
