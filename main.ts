// Hourly Solana Trading Bot Sprint (Dec 26) — make.fun bounty entry.
// https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2
//
// Strategy: "tide gauge" — a regime-sized, low-turnover rotation.
//
// The final is 72 hourly bars, long-only, 25% per-name cap, about
// 15 bps of cost per side, and a prize only for beating an equal-weight
// buy-and-hold of all seven symbols. The dev window (136 bars) is a
// broad downtrend, so the design goal is margin over buy-and-hold in
// both directions, not the dev score alone: stay invested enough to
// keep up if the final window rises, cut exposure fast when a
// downtrend is confirmed, and trade rarely because hourly momentum
// is mostly noise and every round trip costs roughly 30 bps.
//
// Mechanics, in the order the hello/batch/orders/bar protocol sees them:
//  - First tradable bar: 45% of equity into a defensive-tilted sleeve
//    of the whole universe (SOL/WETH/JITOSOL heavier). Waiting for a
//    signal forfeits a rising window; full investment is buy-and-hold
//    with extra steps. With a warm-up of 13+ bars the signal already
//    exists, so the bot rotates straight to its target instead.
//  - Every 12 bars: rank by volatility-adjusted momentum (6/12/24-bar
//    returns scaled by realised hourly volatility, plus distance
//    above an EMA(12)), hold the top 4 plus any held name still in
//    the top 6 (stickiness avoids paying to swap near-equal names),
//    weighted by defensive tilt over square-root volatility and
//    capped at 24.5% per name.
//  - Exposure is a clipped linear "tide gauge" of the median 12-bar
//    return and breadth, falling faster than it rises. A confirmed
//    severe downtrend retreats to the two strongest defensive names
//    at low exposure; a deep portfolio drawdown scales exposure down.
//  - Between rotations only a crash brake trades: a median 6-bar
//    return under the trigger cuts every position down.
//  - Sells are sent first and the buys they fund go out on the next
//    bar, because a sell's proceeds cannot fund a same-reply buy.
//    No-trade bands suppress churn inside a rotation.
//
// Deterministic throughout: no clock, environment or randomness,
// universe-order tie-breaking and sorted order emission, so the two
// grading executions produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DEFENSIVE: ReadonlySet<string> = new Set(['SOL', 'WETH', 'JITOSOL']);
// Opening sleeve size. 50% was the first version; 40-45% tested
// better across rolling/mirrored windows (the first rotation at
// bar 12 re-risks quickly if the tape is rising), 55%+ tested worse.
const OPENING_EXPOSURE = 0.45;
const MAX_NAME_WEIGHT = 0.245;
// Asymmetric bands, like the exposure: adds need a 6%-of-equity gap
// (slow to re-risk — most hourly momentum is noise and every add pays
// ~15 bps), trims only 3% (fast to de-risk when a rotation cuts a
// target). Symmetric 4%/4% bands churned in local tests; 5-6% add
// bands with 2-3% trim bands formed a plateau that beat them on the
// dev window and on rolling/mirrored windows alike.
const ADD_BAND = 0.06;
const TRIM_BAND = 0.03;
// Severe retreat fires at a median 12-bar return of -1.75%, not
// -2.5%: on the dev window -2.5% fired a full rotation after breadth
// had already collapsed, so the bot rode the drop at momentum
// weights. Thresholds from -1.5% to -2% behaved identically locally.
const SEVERE_MEDIAN12 = -0.0175;
const CRASH_MEDIAN6 = -0.03;
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 600;

const history = new Map<string, number[]>();
const ema12 = new Map<string, number>();
let queuedTarget: Map<string, number> | null = null;
let queuedForce = false;
let opened = false;
let filledOrders = 0;
let peakEquityUsd = 0;

function latestPrice(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  const info = state.symbols.get(symbol);
  if (close === null || info === undefined) return null;
  return Number(close) / 10 ** info.price_scale;
}

function pricedSymbols(state: BarsState): string[] {
  return state.hello.symbols
    .map((s) => s.symbol)
    .filter((s) => latestPrice(state, s) !== null);
}

function horizonReturn(symbol: string, bars: number): number {
  const closes = history.get(symbol) ?? [];
  const lookback = Math.min(bars, closes.length - 1);
  if (lookback <= 0) return 0;
  return closes[closes.length - 1] / closes[closes.length - 1 - lookback] - 1;
}

function hourlyVolatility(symbol: string): number {
  const closes = history.get(symbol) ?? [];
  const lookback = Math.min(24, closes.length - 1);
  if (lookback < 3) return 0.01;
  const logReturns: number[] = [];
  for (let i = closes.length - lookback; i < closes.length; i++) {
    logReturns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = logReturns.reduce((sum, r) => sum + r, 0) / logReturns.length;
  const variance =
    logReturns.reduce((sum, r) => sum + (r - mean) * (r - mean), 0) / logReturns.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function momentumScore(state: BarsState, symbol: string): number {
  const vol = hourlyVolatility(symbol);
  const price = latestPrice(state, symbol) ?? 0;
  const ema = ema12.get(symbol) ?? price;
  const trend = price > 0 && ema > 0 ? price / ema - 1 : 0;
  return (
    0.3 * (horizonReturn(symbol, 6) / (vol * Math.sqrt(6))) +
    0.45 * (horizonReturn(symbol, 12) / (vol * Math.sqrt(12))) +
    0.25 * (horizonReturn(symbol, 24) / (vol * Math.sqrt(24))) +
    // EMA distance is a tie-breaker, not a signal: at weight 0.25 it
    // double-counted the 12-bar return and churned the ranking;
    // 0-0.15 tested as a plateau locally, so it stays small.
    0.1 * (trend / Math.max(vol, 0.005))
  );
}

/** Target weights (fraction of equity) for a rotation bar. */
function rotationTarget(state: BarsState, drawdownBrake: boolean): Map<string, number> {
  const symbols = pricedSymbols(state);
  const ranked = [...symbols].sort(
    (a, b) => momentumScore(state, b) - momentumScore(state, a),
  );
  const rankOf = new Map(ranked.map((symbol, index) => [symbol, index]));
  const median12 = medianOf(symbols.map((s) => horizonReturn(s, 12)));
  const breadth = symbols.filter((s) => horizonReturn(s, 12) > 0).length;

  // Tide gauge: de-risk about three times as fast as re-risk. The
  // first version (0.70 base, down slope 10) stayed too invested
  // through the dev downtrend; local rolling/mirror tests favoured
  // bases 0.60-0.66 with down slopes 12-18 as a broad plateau, so
  // this sits in the middle of it rather than on its edge.
  let exposure =
    0.62 + 15 * Math.min(median12, 0) + 5 * Math.max(median12, 0) + 0.05 * (breadth - 3.5);
  exposure = Math.max(0.18, Math.min(0.98, exposure));
  if (drawdownBrake) exposure *= 0.6;

  let candidates = ranked.slice(0, 4);
  for (const held of state.positions.keys()) {
    if ((rankOf.get(held) ?? 99) < 6 && !candidates.includes(held)) candidates.push(held);
  }
  if (median12 < SEVERE_MEDIAN12) {
    candidates = ranked.filter((s) => DEFENSIVE.has(s)).slice(0, 2);
    exposure = Math.min(exposure, 0.25);
  }
  if (candidates.length === 0) candidates = ranked.slice(0, 2);

  const rawWeight = new Map<string, number>();
  for (const symbol of candidates) {
    const tilt = DEFENSIVE.has(symbol) ? 1.25 : 0.9;
    rawWeight.set(symbol, tilt / Math.sqrt(hourlyVolatility(symbol)));
  }
  const rawTotal = [...rawWeight.values()].reduce((sum, w) => sum + w, 0);
  const target = new Map<string, number>();
  for (const symbol of candidates) {
    target.set(symbol, Math.min(MAX_NAME_WEIGHT, (exposure * rawWeight.get(symbol)!) / rawTotal));
  }
  // Hand cap overflow to the names still below the cap.
  for (let pass = 0; pass < 4; pass++) {
    const placed = [...target.values()].reduce((sum, w) => sum + w, 0);
    const uncapped = candidates.filter((s) => target.get(s)! < MAX_NAME_WEIGHT - 0.001);
    if (exposure - placed < 0.002 || uncapped.length === 0) break;
    for (const symbol of uncapped) {
      target.set(
        symbol,
        Math.min(MAX_NAME_WEIGHT, target.get(symbol)! + (exposure - placed) / uncapped.length),
      );
    }
  }
  return target;
}

/** The opening sleeve: whole universe, defensive-tilted. */
function openingTarget(state: BarsState): Map<string, number> {
  const symbols = pricedSymbols(state);
  const share = new Map(symbols.map((s) => [s, DEFENSIVE.has(s) ? 0.19 : 0.1075]));
  const total = [...share.values()].reduce((sum, w) => sum + w, 0);
  return new Map([...share].map(([s, w]) => [s, (OPENING_EXPOSURE * w) / total]));
}

function equityUsd(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}

function heldUsd(state: BarsState, symbol: string): number {
  const position = state.positions.get(symbol);
  if (position === undefined) return 0;
  return Number(state.value(symbol, position.qty)) / 10 ** state.hello.capital.quote_scale;
}

function buyOrders(state: BarsState, target: Map<string, number>, force: boolean): OrderInput[] {
  const equity = equityUsd(state);
  const scale = 10 ** state.hello.capital.quote_scale;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of [...target.keys()].sort()) {
    const gapUsd = target.get(symbol)! * equity - heldUsd(state, symbol);
    if (gapUsd <= (force ? 25 : Math.max(40, ADD_BAND * equity))) continue;
    let notional = BigInt(Math.floor(gapUsd * scale));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional) continue;
    cashLeft -= notional;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: notional,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function sellOrders(state: BarsState, target: Map<string, number>, force: boolean): OrderInput[] {
  const equity = equityUsd(state);
  const orders: OrderInput[] = [];
  for (const symbol of [...state.positions.keys()].sort()) {
    const position = state.positions.get(symbol)!;
    const currentUsd = heldUsd(state, symbol);
    const wantedUsd = (target.get(symbol) ?? 0) * equity;
    if (!target.has(symbol)) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else if (
      currentUsd > 0 &&
      currentUsd - wantedUsd > (force ? 25 : Math.max(40, TRIM_BAND * equity))
    ) {
      const fractionPpm = BigInt(Math.floor(((currentUsd - wantedUsd) / currentUsd) * 1_000_000));
      const qty = (position.qty * fractionPpm) / 1_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

/** Send sells now, queue the buys they fund for the next bar. */
function moveToward(state: BarsState, target: Map<string, number>, force = false): OrderInput[] {
  const sells = sellOrders(state, target, force);
  if (sells.length > 0) {
    queuedTarget = target;
    queuedForce = force;
    return sells;
  }
  return buyOrders(state, target, force);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      // Skip a zero/negative close (empty pool print): it would poison
      // every log-return, volatility and momentum score with NaN.
      if (!(close > 0)) continue;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(close);
      history.set(bar.symbol, closes);
      const prevEma = ema12.get(bar.symbol);
      ema12.set(bar.symbol, prevEma === undefined ? close : prevEma + (2 / 13) * (close - prevEma));
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledOrders++;
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const equity = equityUsd(state);
    peakEquityUsd = Math.max(peakEquityUsd, equity);
    const drawdownBrake = peakEquityUsd > 0 && 1 - equity / peakEquityUsd > 0.1;

    if (!opened) {
      if (pricedSymbols(state).length === 0) return [];
      opened = true;
      const barsSeen = Math.max(...pricedSymbols(state).map((s) => (history.get(s) ?? []).length));
      if (barsSeen >= 13) return moveToward(state, rotationTarget(state, drawdownBrake));
      return buyOrders(state, openingTarget(state), false);
    }

    // Retry opening buys the market refused while still nearly flat.
    if (rel <= 2 && queuedTarget === null) {
      const invested = [...state.positions.keys()].reduce((sum, s) => sum + heldUsd(state, s), 0);
      if (equity > 0 && invested / equity < 0.35) {
        const retries = buyOrders(state, openingTarget(state), false);
        if (retries.length > 0) return retries;
      }
    }

    if (queuedTarget !== null) {
      const target = queuedTarget;
      const force = queuedForce;
      queuedTarget = null;
      queuedForce = false;
      return buyOrders(state, target, force);
    }

    if (rel >= 12 && rel % 12 === 0) {
      // No priced symbols: an empty target would liquidate everything
      // into a data gap. Hold positions until prices return.
      if (pricedSymbols(state).length === 0) return [];
      return moveToward(state, rotationTarget(state, drawdownBrake));
    }

    // Crash brake between rotations: cut every position to 60% of
    // its size. Cutting to half sold too much near the trough and
    // paid the round trip to rebuild at the next rotation.
    if (rel >= 6 && rel % 6 === 0 && state.positions.size > 0) {
      const symbols = pricedSymbols(state);
      if (symbols.length > 0) {
        const median6 = medianOf(symbols.map((s) => horizonReturn(s, 6)));
        const invested = [...state.positions.keys()].reduce((sum, s) => sum + heldUsd(state, s), 0);
        if (median6 < CRASH_MEDIAN6 && equity > 0 && invested / equity > 0.35) {
          const cut = new Map<string, number>();
          for (const symbol of state.positions.keys()) {
            cut.set(symbol, (0.6 * heldUsd(state, symbol)) / equity);
          }
          return sellOrders(state, cut, true);
        }
      }
    }

    // Guardrail insurance: the minimum is 8 trades; if fills were
    // refused all window, force one late rotation without bands.
    if (rel === 66 && filledOrders < 10) {
      return moveToward(state, rotationTarget(state, drawdownBrake), true);
    }

    return [];
  },
});
