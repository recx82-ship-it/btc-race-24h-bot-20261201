// Momentum-hold bot for btc-race-24h-20261201-1800 ("Race a BTC trading bot live for 24 hours").
//
// Idea, in one line: wait for the day's first real upward push, ride it, and only
// bail out if the market gives back a big chunk from its peak.
//
// Why this shape: on 1-minute cbBTC bars the round trip costs ~30-40 bps at full
// size (4 bps fee + 2 bps slippage + constant-product impact on a ~$0.7-1.1M pool),
// while a typical 1-minute move is ~5-7 bps. Fast trend-following (EMA crosses,
// tight trailing stops) churns through that cost and loses: every fast variant
// swept in the offline backtester lost $27-54 on the dev window. The money on
// this data is in multi-hour drift, so the bot trades rarely and holds:
//   - Entry: the first bar whose trailing 60-minute return exceeds +30 bps.
//     (On the dev window that fires at bar 166, after the opening dip, at
//     $58,284 - it buys the recovery, not the open.)
//   - Exit: the close falls 300 bps below the highest close since entry.
//     (On the dev window that never fires; the worst peak-to-close pullback
//     while holding is ~190 bps. Widened from 250 bps in revision 1: on 200
//     block-bootstrap synthetic days the 300 bp trail lifts p10 PnL from
//     -$12.50 to -$9.30, mean from +$23.49 to +$24.86 and the positive-day
//     rate from 79% to 82%, with dev PnL unchanged — fewer whipsaw exits
//     into noise dips that then recover. See work/revision_test.py.)
//   - Re-entry after an exit: the trailing 60-minute return must exceed +75 bps
//     again, so it does not buy straight back into a falling market.
//   - Guardrail fallback: if still flat at bar 1200 (4 hours left) and the
//     trailing 60-minute return is above -100 bps, buy anyway, so the entry
//     always makes at least one trade (the race guardrail) on a flat day.
//     On a sharply falling day (60-min return below -100 bps) it stays in cash.
//
// Everything is a pure function of the closes seen so far: no clock, no
// environment, no randomness, so the two graded executions agree byte for byte.
// Prices are BigInts from the shim; ratios use float64 on exact integers, which
// is deterministic in Node. Orders are full-size (all cash in, whole position
// out), long only, max_slippage_bps 500 (5% - far above the dev window's largest
// 1-minute move of 52 bps, so fills are never rejected for slippage).

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const LOOKBACK_BARS = 60;
const ENTER_FIRST_BPS = 30;
const ENTER_AGAIN_BPS = 75;
const TRAIL_BPS = 300;
const FALLBACK_BAR = 1200;
const FALLBACK_R60_BPS = -100;
const MAX_SLIPPAGE_BPS = 500;
const MIN_NOTIONAL_QUOTE_UNITS = 1_000_000n; // $1

const closes: number[] = [];
let holding = false;
let enteredOnce = false;
let buyPending = false;
let buySeq = -1;
let peak = 0;

await runBars({
  onBatch(state) {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    closes.push(Number(close));
    const i = closes.length - 1;
    const c = closes[i];

    const position = state.positions.get(SYMBOL);
    const qty = position === undefined ? 0n : position.qty;

    // A buy sent on an earlier batch fills at the next bar's open; the batch
    // after that carries it. If two batches pass with no position, the buy
    // must have been rejected: clear the flag so a fresh signal can re-enter.
    if (buyPending && qty === 0n && state.seq > buySeq + 1) buyPending = false;

    if (i < LOOKBACK_BARS) return [];

    const r60Bps = (c / closes[i - LOOKBACK_BARS] - 1) * 10000;

    if (qty === 0n && !buyPending) {
      const threshold = enteredOnce ? ENTER_AGAIN_BPS : ENTER_FIRST_BPS;
      const fallback = i >= FALLBACK_BAR && r60Bps > FALLBACK_R60_BPS;
      if (r60Bps > threshold || fallback) {
        if (state.cash < MIN_NOTIONAL_QUOTE_UNITS) return [];
        holding = true;
        enteredOnce = true;
        buyPending = true;
        buySeq = state.seq;
        peak = c;
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: state.cash,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    if (qty > 0n) {
      buyPending = false;
      if (c > peak) peak = c;
      if (c < peak * (1 - TRAIL_BPS / 10000)) {
        holding = false;
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
    }
    return [];
  },
});
