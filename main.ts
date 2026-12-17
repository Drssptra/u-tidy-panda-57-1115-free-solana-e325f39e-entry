// Free Solana Hourly Bars Sprint entry (bars-replay/v1, solana-bars-1h).
//
// Idea: over a 72-hour window the buy-and-hold baseline owns every asset
// all the time, losers included. This bot instead concentrates on the
// few assets in a clear hourly uptrend, sits in cash when the tape is
// falling, and only rebalances every 6 bars so fees (10 bps a side plus
// slippage and pool impact) are paid for a real swing, never for noise.
//
// Rules, all deterministic (no clock, no environment, no randomness):
//  - Score each symbol by blended 4h/12h momentum, damped by its hourly
//    volatility, and require the fast EMA to be at/above the slow EMA.
//  - At 6-bar checkpoints hold the top-ranked qualifying symbols with
//    weights 25/25/20/15/10% of equity (respecting the 25% weight cap);
//    weaker ranks need progressively less momentum, so a broad uptrend
//    gets broad exposure while a falling tape stays mostly in cash.
//  - Between checkpoints only exits run: a 6% hard stop from average
//    cost and a 4.5% trailing stop once a position is up over 3%.
//  - A sell's proceeds cannot fund a buy in the same reply, so rotation
//    buys that cash cannot cover are deferred to the next bar.
//  - Guardrail: if fewer than 8 trades have been sent by bar 47, entry
//    thresholds drop so the minimum-trades rule is still met.
//  - Slippage caps are tight (180 bps buys, 250-300 bps sells) and any
//    order whose modelled pool impact exceeds 80 bps is skipped.

import { runBars } from "./vendor/makefun-bars.ts";
import type { OrderInput } from "./vendor/makefun-bars.ts";

interface Track {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  peak: number; // highest close since the position was opened
}

const tracks = new Map<string, Track>();
let tradesSent = 0;
let pendingBuys: { symbol: string; weight: number }[] = [];

const RANK_WEIGHTS = [0.25, 0.25, 0.2, 0.15, 0.1];
const RANK_MIN_SCORE = [0.015, 0.008, 0.003, 0.0, -0.005];

function ret(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  return closes[n - 1] / closes[n - 1 - back] - 1;
}

function hourlyVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 18); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // --- update per-symbol history from this batch's bars
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      let track = tracks.get(bar.symbol);
      if (!track) {
        track = { closes: [], emaFast: close, emaSlow: close, peak: 0 };
        tracks.set(bar.symbol, track);
      }
      track.closes.push(close);
      track.emaFast += (2 / 7) * (close - track.emaFast);
      track.emaSlow += (2 / 19) * (close - track.emaSlow);
      if (state.positions.has(bar.symbol)) {
        track.peak = Math.max(track.peak, close);
      }
    }
    if (state.warmingUp) return orders;

    const priceOf = (symbol: string): number => {
      const meta = state.symbols.get(symbol);
      const track = tracks.get(symbol);
      if (!meta || !track || track.closes.length === 0) return 0;
      return track.closes[track.closes.length - 1];
    };
    const avgCostOf = (symbol: string): number => {
      const meta = state.symbols.get(symbol);
      const pos = state.positions.get(symbol);
      if (!meta || !pos || pos.qty === 0n) return 0;
      const quoteScale = state.hello.capital.quote_scale;
      return Number(pos.cost) / 10 ** quoteScale / (Number(pos.qty) / 10 ** meta.qty_scale);
    };
    const sellAll = (symbol: string, slippageBps: number): boolean => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) return false;
      orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: slippageBps });
      tradesSent++;
      const track = tracks.get(symbol);
      if (track) track.peak = 0;
      return true;
    };

    // --- exits that run every bar: hard stop and trailing stop
    const stopped = new Set<string>();
    for (const symbol of state.positions.keys()) {
      const price = priceOf(symbol);
      const avgCost = avgCostOf(symbol);
      const track = tracks.get(symbol);
      if (price <= 0 || avgCost <= 0 || !track) continue;
      const hardStop = price <= avgCost * 0.94;
      const trailingStop =
        track.peak > avgCost * 1.03 && price < track.peak * 0.955;
      if (hardStop || trailingStop) {
        if (sellAll(symbol, 300)) stopped.add(symbol);
      }
    }

    const equity = Number(state.equity);
    const buyToward = (symbol: string, weight: number, cashLeft: bigint): bigint => {
      const pos = state.positions.get(symbol);
      const heldValue = pos ? Number(state.value(symbol, pos.qty)) : 0;
      const targetValue = weight * equity;
      let spend = BigInt(Math.floor(targetValue - heldValue));
      if (spend < BigInt(Math.floor(equity * 0.02))) return cashLeft; // no churn on tiny deltas
      if (spend > cashLeft) spend = cashLeft;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend < minNotional) return cashLeft;
      const impact = state.impactBps(symbol, spend);
      if (impact !== null && impact > 80n) return cashLeft;
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: 180,
      });
      tradesSent++;
      const track = tracks.get(symbol);
      if (track && track.peak === 0) track.peak = priceOf(symbol);
      return cashLeft - spend;
    };

    // --- deferred rotation buys from the previous bar (now funded)
    if (pendingBuys.length > 0 && stopped.size === 0) {
      let cashLeft = state.cash;
      for (const pending of pendingBuys) {
        if (state.positions.size >= state.hello.caps.max_open_positions &&
            !state.positions.has(pending.symbol)) continue;
        cashLeft = buyToward(pending.symbol, pending.weight, cashLeft);
      }
      pendingBuys = [];
      return orders;
    }
    pendingBuys = [];

    // --- 6-bar checkpoints: rank, then rotate toward target weights
    const isCheckpoint = state.seq >= 5 && (state.seq - 5) % 6 === 0;
    if (!isCheckpoint) return orders;

    const scored: { symbol: string; score: number; trendOk: boolean }[] = [];
    for (const symbol of state.symbols.keys()) {
      const track = tracks.get(symbol);
      if (!track || track.closes.length < 4) continue;
      const momentum = 0.6 * ret(track.closes, 12) + 0.4 * ret(track.closes, 4);
      const score = momentum / (1 + 8 * hourlyVol(track.closes));
      const trendOk = track.closes.length < 12 || track.emaFast >= track.emaSlow * 0.998;
      scored.push({ symbol, score, trendOk });
    }
    scored.sort((a, b) => b.score - a.score);

    // Minimum-trades guardrail: late in the window, accept weaker setups.
    const desperate = state.seq >= 47 && tradesSent < 8;
    const targets = new Map<string, number>();
    for (let rank = 0; rank < Math.min(RANK_WEIGHTS.length, scored.length); rank++) {
      const candidate = scored[rank];
      const minScore = desperate ? -0.02 : RANK_MIN_SCORE[rank];
      if (candidate.score <= minScore) continue;
      if (!candidate.trendOk && candidate.score <= 0.03 && !desperate) continue;
      targets.set(candidate.symbol, RANK_WEIGHTS[rank]);
    }

    // Sell held symbols that lost their place, or are far overweight.
    // Hysteresis: a held symbol still ranked top-5 with a near-flat score
    // is kept, so borderline rank flips do not churn fees both ways.
    const keepSet = new Set(
      scored.slice(0, 5).filter((c) => c.score > -0.01 && c.trendOk).map((c) => c.symbol),
    );
    let soldAny = false;
    for (const symbol of [...state.positions.keys()]) {
      if (stopped.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      if (!pos) continue;
      const weight = targets.get(symbol);
      const heldValue = Number(state.value(symbol, pos.qty));
      if (weight === undefined) {
        if (!keepSet.has(symbol) && sellAll(symbol, 250)) soldAny = true;
      } else if (heldValue > (weight + 0.08) * equity && heldValue > 0) {
        const excessFraction = (heldValue - weight * equity) / heldValue;
        const qty = BigInt(Math.floor(Number(pos.qty) * excessFraction));
        if (qty > 0n && state.value(symbol, qty) >= minNotional) {
          orders.push({ side: "sell", symbol, qty, max_slippage_bps: 250 });
          tradesSent++;
          soldAny = true;
        }
      }
    }

    // Buy toward targets with cash on hand; defer the rest one bar if a
    // rotation sale this reply is what would have funded them.
    let cashLeft = state.cash;
    let openCount = state.positions.size;
    for (const [symbol, weight] of targets) {
      if (stopped.has(symbol)) continue;
      const isNew = !state.positions.has(symbol);
      if (isNew && openCount >= state.hello.caps.max_open_positions) continue;
      const before = orders.length;
      cashLeft = buyToward(symbol, weight, cashLeft);
      if (orders.length > before && isNew) openCount++;
      else if (orders.length === before && soldAny && cashLeft < minNotional * 2n) {
        pendingBuys.push({ symbol, weight });
      }
    }
    return orders;
  },
});
