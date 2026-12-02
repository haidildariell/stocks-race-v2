// stocks-race v2 — tokenized-stock day-shape bot (agent-fun/bars-replay/v1).
//
// Idea, measured on the frozen dev window (1 Dec 04:00Z - 2 Dec 04:00Z):
// the four xStocks drift up only slightly over a day (+0.2% to +1.3%) while the
// fast trend-following baselines all lose to whipsaw plus the ~42 bps round
// trip. The money in the window sits in one shape: an early dip, one broad
// rally, then a slow bleed. So this bot:
//   - buys each asset in three small tranches at the open (bars 0, 30, 60),
//     8.33% of equity each, 25% per asset in total;
//   - exits half of a position when the rally turns (its best gain so far is
//     over 1.2% and the trailing 60-bar return turns under -0.3%), or at a
//     +3.5% take-profit, whichever comes first;
//   - exits the rest on a tight trailing stop (0.7% under the peak since
//     entry, armed only after a 1.2% peak gain), so a win is banked near the
//     top instead of bleeding away;
//   - hard-stops any position at -2% under its average cost;
//   - after a full exit, takes small 5% dip-recovery trades on the two
//     volatile assets (NVDAX, TSLAX) only: a 120-bar drop over 1.0% that is
//     already turning up hard (30-bar return over +0.10%), sold at +1.2%,
//     -0.7%, or after 240 bars.
// No new orders in the last 30 bars; everything left is flattened by the
// harness at the last close. Deterministic: decisions come only from the
// bars, fills and account the harness sends; no clock, no network, no files,
// no randomness.
//
// Dev grade (local, kit harness): net PnL about +$13.35, 22 trades,
// max drawdown about -0.76%.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tuned constants (all fractions of price, or basis points) ----
const LEG_BPS = 833; // one entry tranche: 8.33% of equity
const TAC_BPS = 500; // tactical dip trade: 5% of equity
const ARM = 0.012; // peak gain that arms the rally-turn and trailing exits
const MT_WINDOW = 60; // bars for the rally-turn return
const MT = 0.003; // rally-turn trigger: 60-bar return under -0.3%
const TAKE_PROFIT = 0.035; // sell half at +3.5% over average cost
const TRAIL = 0.007; // second-half exit: 0.7% under the peak since entry
const HARD_STOP = 0.02; // sell everything at -2% under average cost
const DIP_WINDOW = 120; // bars for the tactical dip signal
const DIP = 0.01; // tactical entry: 120-bar return under -1.0%
const TURN_WINDOW = 30; // bars for the tactical turn-up confirmation
const TAC_TP = 0.012; // tactical exit: +1.2% over average cost
const TAC_SL = 0.007; // tactical exit: -0.7% under average cost (losers cut faster)
const TURN_MIN = 0.001; // tactical entry: 30-bar return over +0.10% (a real turn-up, not a flat blip)
const TAC_MAX_AGE = 240; // tactical exit: older than 240 bars
const TACTICAL_MIN_BAR = 130; // tactical entries only after this bar
const TRANCHE_BARS = [0, 30, 60]; // entry-tranche schedule (scored bars)
const NO_NEW_BAR = 1411; // no orders at all from this scored bar on
const COOLDOWN_BARS = 60; // bars of silence after a full exit
const MAX_SLIPPAGE_BPS = 200; // generous vs the ~5 bps model slippage
const MIN_NOTIONAL = 1000000n; // 1 USDC, the harness minimum
const TACTICAL_SYMBOLS = ['NVDAX', 'TSLAX'];

interface SymState {
  closes: bigint[];
  peak: bigint;
  peakGain: number;
  cool: number;
  legs: number;
  stage: number;
  age: number;
  tac: boolean;
}

function freshState(): SymState {
  return { closes: [], peak: 0n, peakGain: 0, cool: 0, legs: 0, stage: 0, age: 0, tac: false };
}

function resetAfterExit(rec: SymState): void {
  rec.peak = 0n;
  rec.peakGain = 0;
  rec.cool = COOLDOWN_BARS;
  rec.legs = 0;
  rec.stage = 0;
  rec.age = 0;
  rec.tac = false;
}

const states = new Map<string, SymState>();

function stateOf(symbol: string): SymState {
  let rec = states.get(symbol);
  if (rec === undefined) {
    rec = freshState();
    states.set(symbol, rec);
  }
  return rec;
}

/** Trailing return over `window` closes, or null when history is too short. */
function trailingReturn(rec: SymState, window: number): number | null {
  const n = rec.closes.length;
  if (n <= window) return null;
  const now = Number(rec.closes[n - 1]);
  const then = Number(rec.closes[n - 1 - window]);
  if (then <= 0) return null;
  return now / then - 1;
}

/** The exit decision for one held position, in priority order: the -2%
 *  hard stop, then the tactical exits, then the two-stage core exit
 *  (half on take-profit / armed rally-turn, the rest on the armed trailing
 *  stop). Returns the order to send, if any, and whether the position is
 *  fully closed. The caller resets the symbol state on a full close. */
function decideHeldExit(rec: SymState, symbol: string, qty: bigint, gain: number, close: bigint): { order: OrderInput | null; soldAll: boolean } {
  const sellAll = (): { order: OrderInput; soldAll: boolean } => ({
    order: { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS },
    soldAll: true,
  });
  // Hard stop: never let one position bleed past -2% under its cost.
  if (gain < -HARD_STOP) return sellAll();
  if (rec.tac) {
    if (gain > TAC_TP || gain < -TAC_SL || rec.age > TAC_MAX_AGE) return sellAll();
    return { order: null, soldAll: false };
  }
  if (rec.stage === 0) {
    const turn = trailingReturn(rec, MT_WINDOW);
    if (gain > TAKE_PROFIT || (rec.peakGain > ARM && turn !== null && turn < -MT)) {
      const half = qty / 2n;
      if (half > 0n) {
        rec.stage = 1;
        return { order: { side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS }, soldAll: false };
      }
    }
    return { order: null, soldAll: false };
  }
  // Stage 1: the rest goes on the armed trailing stop.
  if (rec.peakGain > ARM && rec.peak > 0n && Number(close) / Number(rec.peak) - 1 < -TRAIL) return sellAll();
  return { order: null, soldAll: false };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const idx = state.seq - state.warmupBars;
  if (state.warmingUp || idx >= NO_NEW_BAR) return [];
  const orders: OrderInput[] = [];
  let cashBudget = state.cash;

  for (const symbol of state.symbols.keys()) {
    const rec = stateOf(symbol);
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar !== undefined) rec.closes.push(BigInt(bar.c));
    const close = state.close(symbol);
    if (close === null) continue;
    if (rec.cool > 0) rec.cool--;

    const held = state.positions.get(symbol);
    const qty = held === undefined ? 0n : held.qty;
    const cost = held === undefined ? 0n : held.cost;
    if (qty > 0n && cost > 0n) {
      rec.age++;
      const value = state.value(symbol, qty);
      const gain = Number(value) / Number(cost) - 1;
      if (close > rec.peak) rec.peak = close;
      if (gain > rec.peakGain) rec.peakGain = gain;

      // Entry top-ups on the fixed schedule, before any exit is considered.
      if (!rec.tac && rec.legs < TRANCHE_BARS.length && (idx === 30 || idx === 60)) {
        const notional = buyNotional(state, symbol, LEG_BPS, cashBudget);
        if (notional !== null) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashBudget -= notional;
          rec.legs++;
        }
        continue;
      }

      // Hard stop, tactical exit, and the two-stage core exit live in one
      // place now (decideHeldExit): a single decision point per held bar.
      const exit = decideHeldExit(rec, symbol, qty, gain, close);
      if (exit.order !== null) orders.push(exit.order);
      if (exit.soldAll) resetAfterExit(rec);
      continue;
    }

    // Flat: first entry tranche at the open, or a tactical dip trade later.
    if (rec.legs === 0 && idx === 0) {
      const notional = buyNotional(state, symbol, LEG_BPS, cashBudget);
      if (notional !== null) {
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashBudget -= notional;
        rec.legs = 1;
        rec.peak = close;
      }
      continue;
    }
    if (
      rec.cool === 0 &&
      idx >= TACTICAL_MIN_BAR &&
      TACTICAL_SYMBOLS.includes(symbol)
    ) {
      const dip = trailingReturn(rec, DIP_WINDOW);
      const turn = trailingReturn(rec, TURN_WINDOW);
      if (dip !== null && dip < -DIP && turn !== null && turn > TURN_MIN) {
        const notional = buyNotional(state, symbol, TAC_BPS, cashBudget);
        if (notional !== null) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashBudget -= notional;
          rec.legs = 1;
          rec.peak = close;
          rec.tac = true;
        }
      }
    }
  }
  return orders;
}

/** A buy sized at `bps` of equity, capped by the cash left for this reply
 *  and by the 50%-of-equity position cap; null when it cannot be placed. */
function buyNotional(state: BarsState, symbol: string, bps: number, cashBudget: bigint): bigint | null {
  let notional = (state.equity * BigInt(bps)) / 10000n;
  const cashCap = (cashBudget * 98n) / 100n;
  if (notional > cashCap) notional = cashCap;
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  if (notional < MIN_NOTIONAL) return null;
  return notional;
}

await runBars({ onBatch });
