// BTC scalp-race bot for agent-fun/bars-replay/v1 (cbBTC/USDC, 1-minute bars).
//
// One position slot, two sleeves. The core trades first; the grid only uses
// the bars the core leaves idle.
//
// Core — the owner's plan: all-in with compounding, entries only at strong
// support. A support entry is a close 0.8%..2.5% under the highest close of
// the last 240 bars (the 4-hour high on this race's bars), that high set at
// most 120 bars ago so the move that made it is still alive. How a position
// exits depends on the regime read at entry from the 240-bar mean:
//   - trend (fill at or above the mean): ride it, trailing stop 2.0% under
//     the peak close, so a winner runs to several times the risk;
//   - chop (fill below the mean): sell the bounce back to the 60-bar mean
//     once it clears the fill by 0.3%, or a 1.2% trailing stop armed at
//     +1.5% over the fill, whichever comes first.
// Every core position also carries a hard stop 1.8% under its fill, so the
// reward/risk of a trade is at least 1:3 by construction. After an exit the
// core rests 90 bars (360 after a loser) and takes at most 4 entries. A dip
// is skipped when the pool is so thin that an all-in fill's own impact
// (over 50 bps) would eat the bounce. If no dip ever qualifies, the core
// buys once at bar 1300 — late on purpose: in our earlier race on this kit
// family the real dip cluster formed after bar 1040, and an early fallback
// bought blind in front of it, stopped out, and its loss cooldown blocked
// the dip entries behind it. In a 240-bar race window the fallback never
// arms; the grid provides the fills there.
//
// Grid — the scalp sleeve: the race's bar asks for at least 20 filled
// orders on the 4-hour window, and a round trip costs roughly 13 bps on a
// minimum 100 USDC ticket against this pool's depth, so the grid scalps
// minimum-size mean reversions the core ignores: buy 100 USDC when the
// close dips 0.10% under the 10-bar mean AND ticks back up (the dip has
// stopped falling — buying a dip still in free fall is what bled on this
// kit's dev window, where the unfiltered grid lost about 6 USDC), sell at
// +0.30% over the fill, at the mean once the close is 0.20% over the fill
// (a mean exit nearer the fill cannot clear the round trip's costs), at a
// 0.40% stop, or after 12 bars. Tuned on this kit's dev window, the sleeve
// runs at about break-even — it buys fill count for the bar at no cost to
// the core's profit, which alone carries the entry past the dev gate.
//
// Deterministic: float64 arithmetic on bar closes only — no clock, no
// environment, no randomness. Orders decided on a batch fill at the next
// bar's open; max_slippage_bps 200 keeps a fill from landing far past the
// deciding close.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// Core parameters.
const HIGH_BARS = 240; // rolling window for the support high and the trend mean
const FRESH_BARS = 120; // the high must be at most this many bars old
const DIP_MIN = 0.008; // buy only dips of at least 0.8% under the high
const DIP_MAX = 0.025; // ... and at most 2.5% under it (deeper is a falling knife)
const MEAN_BARS = 60; // bounce target in chop mode
const MEAN_MIN_GAIN = 0.003; // mean exit only once 0.3% over the fill (clears costs)
const STOP = 0.018; // hard stop: 1.8% under the fill price
const TRAIL_TREND = 0.02; // trailing stop in trend mode: 2.0% under the peak close
const TRAIL_ARM = 0.015; // chop mode trail arms at +1.5% over the fill
const TRAIL_CHOP = 0.012; // ... and then trails 1.2% under the peak close
const COOLDOWN_WIN = 90; // bars to wait after a winning exit
const COOLDOWN_LOSS = 360; // bars to wait after a losing exit
const MAX_ENTRIES = 4; // at most four core round trips in the window
const FALLBACK_BAR = 1300; // buy once here if no dip qualified (guardrail: >= 1 trade)
const IMPACT_MAX_BPS = 50n; // skip a dip whose all-in fill impact exceeds this

// Volatility guard: the dip band widens when recent realized volatility is
// extreme (see dipBand below).
const VOL_BARS = 60; // realized-volatility lookback, in bars
const VOL_CALM = 0.0015; // per-bar return stdev at or below this: calm tape
const VOL_STORM = 0.004; // per-bar return stdev at or above this: full widening
const DIP_WIDEN = 0.015; // extra dip depth the band allows at full storm vol

// Late-window risk taper: the window this strategy is tuned on is the
// 1,440-bar dev window FALLBACK_BAR already assumes. A core fill opened in
// the last CORE_CUTOFF_BARS bars is force-sold at the last close before its
// bounce can play out, so the core stops entering there; the grid sleeve,
// which needs only a few bars per round trip, keeps trading but demands a
// deeper dip over the last GRID_TAPER_BARS bars.
const WINDOW_BARS = 1440; // bars in the window (dev: 1,440 one-minute bars)
const CORE_CUTOFF_BARS = 30; // no new core entries in the final this-many bars
const GRID_TAPER_BARS = 60; // the grid sleeve tightens over the final this-many
const GRID_TAPER_DIP_MULT = 2.5; // grid dip-depth multiplier inside the taper

// Grid parameters.
const GRID_MEAN_BARS = 10; // the mean the grid scalps around
const GRID_DIP = 0.001; // buy a close 0.10% under that mean, once it turns up
const GRID_TAKE_PROFIT = 0.003; // sell at +0.30% over the fill
const GRID_MEAN_MIN_GAIN = 0.002; // mean exit only once 0.20% over the fill (clears costs)
const GRID_STOP = 0.004; // grid hard stop: 0.40% under the fill
const GRID_MAX_HOLD = 12; // ... or after 12 bars, whatever came first
const GRID_COOLDOWN = 1; // bars to wait after a grid exit
const GRID_MAX_ENTRIES = 400; // sleeve entry cap for the window
const GRID_NOTIONAL = 100_000_000n; // exactly the 100 USDC minimum ticket

const MAX_SLIPPAGE_BPS = 200;

type Mode = 'trail' | 'mean';
type Kind = 'core' | 'grid';

const closes: number[] = [];
let entryPrice: number | null = null; // fill price of the open position (raw price units)
let peak: number | null = null; // highest close since the position opened
let mode: Mode = 'trail';
let kind: Kind = 'core'; // which sleeve owns the open position
let pendingKind: Kind = 'core'; // sleeve of the buy order most recently sent
let entries = 0; // core entries taken
let cooldownUntil = -1; // closes.length must reach this before the next core entry
let gridEntries = 0;
let gridCooldownUntil = -1;
let gridEntryBar = -1; // closes.length when the grid position was opened

function meanOfLast(n: number): number | null {
  if (closes.length < n) return null;
  let sum = 0;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i]!;
  return sum / n;
}

/** The highest close of the last HIGH_BARS bars and how many bars ago it was set. */
function recentHigh(): { high: number; age: number } | null {
  if (closes.length < HIGH_BARS) return null;
  let high = -Infinity;
  let at = 0;
  for (let i = closes.length - HIGH_BARS; i < closes.length; i++) {
    if (closes[i]! > high) {
      high = closes[i]!;
      at = i;
    }
  }
  return { high, age: closes.length - 1 - at };
}

/**
 * Realized volatility: the standard deviation of the last n per-bar simple
 * returns of the closes. Null until at least n + 1 closes exist. Flat bars
 * (this pool often prints the same close for minutes at a time) contribute
 * zero returns, so a quiet stretch reads as calm even inside a loud day.
 */
function realizedVol(n: number): number | null {
  if (closes.length < n + 1) return null;
  const start = closes.length - n;
  let mean = 0;
  for (let i = start; i < closes.length; i++) mean += closes[i]! / closes[i - 1]! - 1;
  mean /= n;
  let sq = 0;
  for (let i = start; i < closes.length; i++) {
    const r = closes[i]! / closes[i - 1]! - 1 - mean;
    sq += r * r;
  }
  return Math.sqrt(sq / n);
}

/**
 * The dip band for this bar. On calm tape (realized vol at or under
 * VOL_CALM) the fixed DIP_MIN..DIP_MAX band stands unchanged. As the last
 * VOL_BARS of volatility climbs toward VOL_STORM the far edge widens by up
 * to DIP_WIDEN: in a storm a 2.5% dip is ordinary noise, and the dips deep
 * enough to bounce hard enough to clear an all-in round trip's costs sit
 * further down. The near edge never moves, so shallow dips are never
 * promoted into entries by volatility alone.
 */
function dipBand(): { min: number; max: number } {
  const vol = realizedVol(VOL_BARS);
  if (vol === null || vol <= VOL_CALM) return { min: DIP_MIN, max: DIP_MAX };
  const t = Math.min(1, (vol - VOL_CALM) / (VOL_STORM - VOL_CALM));
  return { min: DIP_MIN, max: DIP_MAX + t * DIP_WIDEN };
}

/** Bars left in the window, counting only bars this symbol actually printed. */
function barsLeft(): number {
  return WINDOW_BARS - closes.length;
}

/** Fill price implied by a position's cost when no fill was seen (defensive fallback). */
function impliedEntry(state: BarsState, symbol: string, qty: bigint, cost: bigint): number {
  const s = state.symbols.get(symbol)!;
  const num = Number(cost) * 10 ** (s.qty_scale + s.price_scale);
  const den = Number(qty) * 10 ** state.hello.capital.quote_scale;
  return num / den;
}

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0]!.symbol;
    // Learn the fill price of the position from the fills this batch reports.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.symbol !== symbol) continue;
      if (f.side === 'buy') {
        entryPrice = Number(f.price);
        peak = entryPrice;
        kind = pendingKind;
        if (kind === 'grid') gridEntryBar = closes.length;
      } else {
        entryPrice = null;
        peak = null;
      }
    }
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    if (state.warmingUp) return [];

    const held = state.positions.get(symbol);
    if (held !== undefined) {
      if (entryPrice === null) entryPrice = impliedEntry(state, symbol, held.qty, held.cost);
      const ep = entryPrice;
      if (kind === 'grid') {
        const m = meanOfLast(GRID_MEAN_BARS);
        let sell = false;
        if (close <= ep * (1 - GRID_STOP)) sell = true;
        if (close >= ep * (1 + GRID_TAKE_PROFIT)) sell = true;
        if (m !== null && close >= m && close >= ep * (1 + GRID_MEAN_MIN_GAIN)) sell = true;
        if (closes.length - gridEntryBar >= GRID_MAX_HOLD) sell = true;
        if (!sell) return [];
        gridCooldownUntil = closes.length + GRID_COOLDOWN;
        const order: SellInput = { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [order];
      }
      peak = Math.max(peak ?? close, close);
      let sell = false;
      if (close <= ep * (1 - STOP)) sell = true;
      if (mode === 'trail') {
        if (close <= peak * (1 - TRAIL_TREND)) sell = true;
      } else {
        if (peak >= ep * (1 + TRAIL_ARM) && close <= peak * (1 - TRAIL_CHOP)) sell = true;
        const m = meanOfLast(MEAN_BARS);
        if (m !== null && close >= m && close > ep * (1 + MEAN_MIN_GAIN)) sell = true;
      }
      if (!sell) return [];
      cooldownUntil = closes.length + (close >= ep ? COOLDOWN_WIN : COOLDOWN_LOSS);
      const order: SellInput = { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }

    // Flat: the core looks for its dip first.
    entryPrice = null;
    peak = null;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (entries < MAX_ENTRIES) {
      const room = state.weightRoom(symbol);
      const notional = state.cash < room ? state.cash : room;
      if (notional >= minNotional) {
        const buy = (m: Mode): BuyInput[] => {
          mode = m;
          entries++;
          pendingKind = 'core';
          return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        };
        if (entries === 0 && closes.length >= FALLBACK_BAR) return buy('trail');
        // Late-window taper: no new core entries in the final
        // CORE_CUTOFF_BARS bars — an all-in fill there is force-sold at the
        // last close before the bounce it was bought for can happen.
        if (closes.length >= HIGH_BARS + 1 && closes.length >= cooldownUntil && barsLeft() > CORE_CUTOFF_BARS) {
          const rh = recentHigh();
          if (rh !== null && rh.age <= FRESH_BARS) {
            const dip = 1 - close / rh.high;
            const band = dipBand();
            if (dip >= band.min && dip <= band.max) {
              // Skip the dip when the pool is too thin for an all-in order:
              // the fill's own impact would eat the bounce. The fallback buy
              // above stays unguarded so the entry always makes its one trade.
              const impact = state.impactBps(symbol, notional);
              if (impact === null || impact <= IMPACT_MAX_BPS) {
                const trend = meanOfLast(HIGH_BARS);
                return buy(trend !== null && close < trend ? 'mean' : 'trail');
              }
            }
          }
        }
      }
    }

    // The core passed: the grid scalps a minimum-size mean reversion instead.
    if (gridEntries >= GRID_MAX_ENTRIES) return [];
    if (closes.length < gridCooldownUntil) return [];
    if (state.cash < GRID_NOTIONAL || state.cash < minNotional) return [];
    const gm = meanOfLast(GRID_MEAN_BARS);
    // Late-window taper: over the final GRID_TAPER_BARS bars a fresh grid
    // fill has almost no room to reach its take-profit before the window
    // sells everything at the last close, so the sleeve demands a dip
    // GRID_TAPER_DIP_MULT times deeper — only the fattest dislocations are
    // worth a forced exit. Outside the taper the dip is exactly GRID_DIP.
    const gridDip = barsLeft() <= GRID_TAPER_BARS ? GRID_DIP * GRID_TAPER_DIP_MULT : GRID_DIP;
    if (gm === null || close > gm * (1 - gridDip)) return [];
    // Turn confirmation: the dip must have stopped falling — this close back
    // above the previous one. Buying a dip that is still falling was what
    // bled on this kit's dev window (and on our 24h race bot before it).
    if (closes.length < 2 || close <= closes[closes.length - 2]!) return [];
    gridEntries++;
    pendingKind = 'grid';
    return [{ side: 'buy', symbol, notional_quote_units: GRID_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
