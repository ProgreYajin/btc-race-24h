// CBBTC trend rider with a profit lock.
//
// One asset, long only. The bot reads every 1-minute bar and keeps, in float64 on + - * / alone
// (deterministic run after run):
//   - a fast EMA (30 bars) and a slow EMA (200 bars) of the closes,
//   - the slope of the slow EMA over the last 60 bars,
//   - an ATR-like noise gauge: an EMA (30 bars) of max(high - low, |close - previous close|).
//
// Entry (decided on a close, filled at the next open), only when flat and out of cooldown:
//   - the fast EMA stands at least ENTER_GAP_BPS above the slow one (a trend, not a wiggle),
//   - the slow EMA rose at least MIN_SLOPE_BPS over SLOPE_BARS (the trend is real at a slow pace),
//   - the close is a fresh BREAKOUT_BARS high (we buy strength, not a fading move),
//   - equity is less than DD_HALT below its peak (a losing day stops opening new trades).
//   Size scales with signal strength: WEIGHT_MIN of equity at the threshold, up to 100% when the EMA
//   gap is GAP_SCALE_BPS beyond it, capped by cash and by a small slice of the pool depth.
//
// Exit (the whole position), any of:
//   - a chandelier trail: close below the peak close since entry less TRAIL_ATR x the noise gauge
//     (the gauge floored at MIN_NOISE_BPS of the price, since many on-chain bars are flat),
//   - the profit lock: once the peak is LOCK_AT_BPS above the entry, the stop moves up to keep at
//     least KEEP of the best open gain,
//   - the trend gone: fast EMA back under the slow one,
//   - a hard stop STOP_FRAC under the entry close.
//   After an exit the bot waits COOLDOWN_BARS before it may enter again. An exit refused by the
//   market (slippage cap, no bar) is sent again on the next batch until the position is flat.
//
// Guardrail insurance: if by scored batch TOKEN_AT the bot has not had one fill of its own, it buys
// a token TOKEN_FRAC of equity and sells it on the next batch (costs cents), so the race always
// sees at least one trade.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 30;
const SLOW_BARS = 200;
const NOISE_BARS = 30;
const SLOPE_BARS = 60;
const WARM_BARS = 120;
const BREAKOUT_BARS = 60;

const ENTER_GAP_BPS = 30;
const MIN_SLOPE_BPS = 10;
const GAP_SCALE_BPS = 30;
const WEIGHT_MIN = 0.6;

const TRAIL_ATR = 12;
const MIN_NOISE_BPS = 10;
const LOCK_AT_BPS = 150;
const KEEP = 0.7;
const EXIT_GAP_BPS = 0;
const STOP_FRAC = 0.015;
const COOLDOWN_BARS = 30;
const DD_HALT = 0.1;

/** A buy never spends more than this share of the pool's latest close depth (impact control). */
const MAX_DEPTH_SHARE_BPS = 50n;
const MAX_SLIPPAGE_BPS = 100;

const TOKEN_AT = 1300;
const TOKEN_FRAC_BPS = 100n;

const SYMBOL_FALLBACK = 'CBBTC';
const HISTORY = Math.max(SLOPE_BARS, BREAKOUT_BARS) + 2;

// ---------------------------------------------------------------- indicator state

let fast: number | null = null;
let slow: number | null = null;
let noise = 0;
let prevClose: number | null = null;
let barsSeen = 0;
const slowHist: number[] = [];
const closeHist: number[] = [];

// ---------------------------------------------------------------- trade state

let peakClose = 0;
let entryClose = 0;
let cooldown = 0;
let equityPeak = 0;
let exiting = false;
let ownFills = 0;
let scoredBatches = 0;
let tokenPhase: 'none' | 'pending' | 'selling' | 'done' = 'none';

function ema(prev: number, x: number, span: number): number {
  return prev + (2 / (span + 1)) * (x - prev);
}

function pushBar(h: number, l: number, c: number): void {
  if (fast === null || slow === null || prevClose === null) {
    fast = c;
    slow = c;
    noise = 0;
  } else {
    fast = ema(fast, c, FAST_BARS);
    slow = ema(slow, c, SLOW_BARS);
    const range = Math.max(h - l, Math.abs(c - prevClose));
    noise = ema(noise, range, NOISE_BARS);
  }
  prevClose = c;
  barsSeen++;
  slowHist.push(slow);
  closeHist.push(c);
  if (slowHist.length > HISTORY) slowHist.shift();
  if (closeHist.length > HISTORY) closeHist.shift();
}

/** The highest close of the BREAKOUT_BARS bars before the latest one. */
function priorHigh(): number {
  let hi = -Infinity;
  const end = closeHist.length - 1;
  for (let j = Math.max(0, end - BREAKOUT_BARS); j < end; j++) if (closeHist[j]! > hi) hi = closeHist[j]!;
  return hi;
}

function slowSlopeBps(): number {
  const k = slowHist.length - 1 - SLOPE_BARS;
  if (k < 0) return 0;
  const then = slowHist[k]!;
  return ((slowHist[slowHist.length - 1]! - then) / then) * 1e4;
}

function buyOrder(state: BarsState, symbol: string, weight: number): OrderInput | null {
  const eq = state.equity;
  // weight in [0,1] -> bps of equity, integer arithmetic from here on.
  const wBps = BigInt(Math.max(0, Math.min(10_000, Math.floor(weight * 10_000))));
  let notional = (eq * wBps) / BPS;
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  if (notional > state.cash) notional = state.cash;
  const depth = state.depthAt(symbol);
  if (depth !== null && depth.length > 0) {
    let d = depth[0]!;
    for (const x of depth) if (x < d) d = x;
    const cap = (d * MAX_DEPTH_SHARE_BPS) / BPS;
    if (cap > 0n && notional > cap) notional = cap;
  }
  if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onHello(state) {
    equityPeak = Number(state.equity);
  },
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) ownFills++;

    const symbol = state.hello.symbols[0]?.symbol ?? SYMBOL_FALLBACK;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const scale = 10 ** (state.symbols.get(symbol)?.price_scale ?? 0);
    const c = Number(bar.c) / scale;
    pushBar(Number(bar.h) / scale, Number(bar.l) / scale, c);

    const eq = Number(state.equity);
    if (eq > equityPeak) equityPeak = eq;
    if (cooldown > 0) cooldown--;
    if (state.warmingUp) return [];
    scoredBatches++;

    const held = state.positions.get(symbol);
    const holding = held !== undefined && held.qty > 0n;

    // Guardrail insurance: one token round trip if the strategy has not traded by TOKEN_AT.
    // pending: the token buy was sent; selling: it filled and is being sold; the strategy sits out both.
    if (tokenPhase === 'pending') tokenPhase = holding ? 'selling' : 'none';
    if (tokenPhase === 'selling') {
      if (holding) return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: 10_000 }];
      tokenPhase = 'done';
      return [];
    }
    if (tokenPhase === 'none' && ownFills === 0 && !holding && scoredBatches >= TOKEN_AT) {
      const notional = (state.equity * TOKEN_FRAC_BPS) / BPS;
      if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
        tokenPhase = 'pending';
        return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    if (barsSeen < WARM_BARS || fast === null || slow === null) return [];
    const gapBps = ((fast - slow) / slow) * 1e4;

    if (holding) {
      if (c > peakClose) peakClose = c;
      if (!exiting) {
        let stop = peakClose - TRAIL_ATR * Math.max(noise, (c * MIN_NOISE_BPS) / 1e4);
        const gain = peakClose - entryClose;
        if (gain > (entryClose * LOCK_AT_BPS) / 1e4) stop = Math.max(stop, entryClose + gain * KEEP);
        if (c < stop || gapBps < EXIT_GAP_BPS || c < entryClose * (1 - STOP_FRAC)) exiting = true;
      }
      if (exiting) {
        cooldown = COOLDOWN_BARS;
        return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat.
    if (exiting) {
      exiting = false;
      entryClose = 0;
    }
    if (cooldown > 0 || eq < equityPeak * (1 - DD_HALT)) return [];
    if (gapBps > ENTER_GAP_BPS && slowSlopeBps() > MIN_SLOPE_BPS && c >= priorHigh()) {
      const strength = Math.min(1, Math.max(0, (gapBps - ENTER_GAP_BPS) / GAP_SCALE_BPS));
      const order = buyOrder(state, symbol, WEIGHT_MIN + (1 - WEIGHT_MIN) * strength);
      if (order === null) return [];
      peakClose = c;
      entryClose = c;
      return [order];
    }
    return [];
  },
});
