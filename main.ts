// Grid Rider — flat-market scalper (D-grid + trend leg).
//
// Strategy (pure causal, no memorised schedule, no look-ahead):
//   Trend leg: when the 60-minute return exceeds +50bp AND the close makes a new
//     60-minute high, buy with all cash. Sell half at +1.0% from entry, exit the
//     rest on a 1.0% trailing stop from the peak or after 240 bars held, then
//     cool down for 3 bars before the next entry.
//   Grid leg: while |60-minute return| stays under 25bp (flat regime), buy $100
//     on every 30bp dip from the last grid anchor and sell $100 on every 30bp
//     rise. The anchor moves to the close on every grid trade.
//   The trend leg decides first each bar; the grid leg only runs when the trend
//   leg sends no order. One position at most, long only, $1,000 start.
//
// Units: prices are raw integers at price_scale 5 ($58,245.73 -> 5824572627),
// quantities at qty_scale 8 (1 BTC = 100,000,000), money at quote_scale 6
// (1 USDC = 1,000,000). All arithmetic is bigint, so the run is deterministic.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

// Trend leg parameters (validated walk-forward + out-of-sample).
const TREND_THR_NUM = 201n; // r60 > 50bp  <=>  close * 200 > close60 * 201
const TREND_THR_DEN = 200n;
const TRAIL_NUM = 99n; // exit when close < peak * 0.99
const TRAIL_DEN = 100n;
const PARTIAL_NUM = 101n; // sell half when close >= entry * 1.01
const PARTIAL_DEN = 100n;
const MAX_HOLD = 240;
const COOLDOWN = 3;

// Grid leg parameters.
const FLAT_THR_NUM = 25n; // |r60| < 25bp  <=>  |close - close60| * 10000 < close60 * 25
const FLAT_THR_DEN = 10000n;
const GRID_STEP_NUM = 997n; // 30bp step down: close <= last * 0.997
const GRID_STEP_DEN = 1000n;
const GRID_STEP_UP_NUM = 1003n; // 30bp step up: close >= last * 1.003
const GRID_STEP_UP_DEN = 1000n;
const GRID_SIZE = 100_000_000n; // $100 in quote units (micro-USDC)

const QUOTE_PER_UNIT = 10_000_000n; // 10^7: price_raw = value_raw * 10^7 / qty_raw

// --- per-run state (fresh on every process start; nothing persists) ---
const closes: bigint[] = [];
const highs: bigint[] = [];
let trendPeak = 0n;
let trendEntry = 0n;
let trendHold = 0;
let trendCooldown = 0;
let trendPartial = false;
let gridLast: bigint | null = null;

function r60Up(): boolean {
  const k = closes.length - 1;
  if (k < 60) return false;
  return closes[k] * TREND_THR_DEN > closes[k - 60] * TREND_THR_NUM;
}

function r60Flat(): boolean {
  const k = closes.length - 1;
  if (k < 60) return false;
  const now = closes[k];
  const old = closes[k - 60];
  const diff = now >= old ? now - old : old - now;
  return diff * FLAT_THR_DEN < old * FLAT_THR_NUM;
}

function newHigh60(): boolean {
  const k = closes.length - 1;
  if (k < 60) return false;
  let m = highs[k - 60];
  for (let i = k - 59; i < k; i++) if (highs[i] > m) m = highs[i];
  return closes[k] >= m;
}

/** Entry price (raw price units) implied by the position's cost incl. fees. */
function entryPrice(state: BarsState): bigint {
  const pos = state.positions.get(SYMBOL);
  if (!pos || pos.qty === 0n) return 0n;
  return (pos.cost * QUOTE_PER_UNIT) / pos.qty;
}

/** Quantity (base units) worth `value` quote units at the current close. */
function qtyForValue(value: bigint, close: bigint): bigint {
  if (close === 0n) return 0n;
  return (value * QUOTE_PER_UNIT) / close;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) {
    // A minute with no CBBTC bar: carry the last close forward so the bar
    // index stays aligned with the batch count, and send no order.
    if (closes.length > 0) {
      closes.push(closes[closes.length - 1]);
      highs.push(highs[highs.length - 1]);
    }
    return [];
  }
  const close = BigInt(bar.c);
  const high = BigInt(bar.h);
  closes.push(close);
  highs.push(high);
  const k = closes.length - 1;
  if (state.warmingUp) return [];

  const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
  // A position worth less than the minimum notional ($1) can never be sold:
  // the harness rejects the order (below_min_notional) and the dust would
  // otherwise block every later trend entry. Treat it as flat — the dust
  // stays in the position and is flattened at the end of the window.
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const posValue = state.value(SYMBOL, qty);
  const effectivelyFlat = qty === 0n || posValue < minNotional;

  // --- trend leg (decides first) ---
  if (trendCooldown > 0) trendCooldown -= 1;
  if (effectivelyFlat) {
    trendPeak = 0n;
    trendEntry = 0n;
    trendHold = 0;
    trendPartial = false;
    if (k >= 60 && trendCooldown === 0 && r60Up() && newHigh60()) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  } else {
    trendHold += 1;
    if (close > trendPeak) trendPeak = close;
    if (trendEntry === 0n) trendEntry = entryPrice(state);
    if (!trendPartial && trendEntry > 0n && close * PARTIAL_DEN >= trendEntry * PARTIAL_NUM) {
      trendPartial = true;
      const half = qty / 2n;
      if (half > 0n) return [{ side: 'sell', symbol: SYMBOL, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if ((close * TRAIL_DEN < trendPeak * TRAIL_NUM || trendHold >= MAX_HOLD) && qty > 0n) {
      trendCooldown = COOLDOWN;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }

  // --- grid leg (only when the trend leg sends nothing) ---
  if (k >= 60 && r60Flat()) {
    if (gridLast === null) gridLast = close;
    if (close * GRID_STEP_DEN <= gridLast * GRID_STEP_NUM && state.cash >= GRID_SIZE) {
      gridLast = close;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: GRID_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (close * GRID_STEP_UP_DEN >= gridLast * GRID_STEP_UP_NUM) {
      if (posValue >= GRID_SIZE) {
        gridLast = close;
        const sellQty = qtyForValue(GRID_SIZE, close);
        if (sellQty > 0n && sellQty <= qty) {
          return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
  }
  return [];
}

await runBars({ onBatch });
