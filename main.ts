// Steady Scalper — a Sharpe-first paper bot for the pump.fun replay.
//
// Ranking is hourly Sharpe over six hourly equity marks, not raw PnL, and a
// prize needs net PnL > 0 after fees. The bot therefore optimises for many
// small, repeatable wins with almost no losing hours, instead of chasing one
// moonshot. What the dev window (24 h, 2026-11-02→03) actually taught, after
// testing the obvious families against a faithful 2-slot-latency simulator
// and against the real engine:
//   * Chasing the launch burst loses. Fills land ~2 slots after the decision,
//     so a buy decided on the burst fills near the spike top and the price
//     dumps ~3% within seconds; a -3% stop then realises about -10% because
//     the exit fill lands far past the trigger. Momentum entries, dip entries
//     and trailing-only exits all lose in the faithful simulator.
//   * What loses least — consistently, in every 6-hour slice of the dev
//     window — is trading only deep, crowd-backed coins: real reserves
//     >= 10 SOL and at least 10 distinct buyers among the coin's last 40
//     trades. Those coins are past the initial dump phase, move slower, and
//     win ~38-40% of round trips with max drawdown under 2% per 6-hour slice.
//   * Wide stops beat tight ones here (the exit-fill overshoot punishes a
//     tight stop), and a tight trailing exit (arm at +2% peak, exit on a -1%
//     pullback) locks small gains before the next dump.
// So the final rules are:
//   * small fixed size (0.06 SOL) spread over as many distinct mints as
//     possible (the bar needs 20 round trips; this bot aims far above it),
//   * enter only a deep, crowd-backed coin: >= 10 SOL real depth, >= 3 buys
//     in the last ~2 min, >= 10 distinct buyers in its last 40 trades,
//     price +2%..+100% vs creation,
//   * exit from the fill's own cost basis (SOL spent per token received),
//     not the decision-time price: TP +20%, SL -12%, trailing (peak +2%,
//     pullback -1%), ~10-minute time exit, stale exit after ~6 min without
//     a trade. No slippage cap: a 5% cap rejects exactly the fills whose
//     pump kept running (adverse selection), and a rejected sell strands
//     the position in a dump.
//   * drawdown governor: halt new entries past 12% drawdown, flatten
//     everything past 25% (the hard cap is 50%).
//   * fully deterministic: every decision is a pure function of the events
//     seen. No clock, no environment, no Math.random. All price comparisons
//     are exact BigInt cross-multiplications, never floats.
//   * defensive: every event and every batch is processed inside try/catch;
//     a malformed event is skipped, never allowed to kill the run.

import {
  runBot,
  type Batch,
  type BotState,
  type ChainEvent,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const TARGET_BUY_LAMPORTS = 60_000_000n; // 0.06 SOL per position
const MIN_BUY_LAMPORTS = 15_000_000n; // 0.015 SOL; above the 0.01 SOL round-trip floor
const MIN_REAL_RESERVE_LAMPORTS = 10_000_000_000n; // 10 SOL of real depth before entry
const ENTRY_MIN_RISE_BPS = 200; // >= +2% vs creation price (a sanity floor only)
const ENTRY_MAX_RISE_BPS = 10000; // <= +100% vs creation price (avoids absurd tops)
const PRESSURE_WINDOW_SLOTS = 300; // ~2 min buy/sell window
const MIN_RECENT_BUYS = 3; // need at least this many buys in the window
const RECENT_TRADES_KEPT = 40; // last N trades per mint, for the buyer-diversity gate
const MIN_DISTINCT_BUYERS = 10; // distinct wallets buying among those last 40 trades
const TAKE_PROFIT_BPS = 2000; // +20%
const STOP_LOSS_BPS = 1200; // -12% (wide: exit fills overshoot a tight stop badly)
const TRAIL_TRIGGER_BPS = 200; // peak >= +2% arms the trailing exit
const TRAIL_DROP_BPS = 100; // then a -1% pullback from the peak exits
const MAX_HOLD_SLOTS = 1500; // ~10 min time exit
const STALE_SLOTS = 900; // no trade for ~6 min -> exit
const EXIT_COOLDOWN_SLOTS = 900; // ~6 min before re-entering the same mint
const REENTRY_MIN_GAP_SLOTS = 100; // ~40 s between buy attempts on one mint
const MAX_ENTRIES_PER_MINT = 2; // never over-trade a single coin
 // No slippage cap on either side: a 5% cap rejects exactly the fills whose
 // pump kept running (adverse selection), and a rejected sell strands the
 // position in a dump. Take the fill.
const BUY_SLIPPAGE_BPS = 10000; // effectively no cap
const SELL_SLIPPAGE_BPS = 10000; // effectively no cap
const MAX_ORDERS_PER_BATCH = 16;
const DRAWDOWN_HALT_BPS = 1200; // 12%: stop opening new positions
const DRAWDOWN_FLATTEN_BPS = 2500; // 25%: sell everything, stop for the run

// ------------------------------------------------------------------ prices

/** A price as a (virtual quote, virtual token) reserve pair; price = vs / vt. */
interface Price {
  vs: bigint;
  vt: bigint;
}

/** True when price a is at least bps above price b: a >= b * (1 + bps/10000). */
function risesAtLeast(a: Price, b: Price, bps: number): boolean {
  if (b.vs <= 0n || b.vt <= 0n || a.vs <= 0n || a.vt <= 0n) return false;
  const f = BigInt(10000 + bps);
  return a.vs * b.vt * 10000n >= b.vs * a.vt * f;
}

/** True when price a is at least bps below price b: a <= b * (1 - bps/10000). */
function fallsAtLeast(a: Price, b: Price, bps: number): boolean {
  if (b.vs <= 0n || b.vt <= 0n || a.vs <= 0n || a.vt <= 0n) return false;
  const f = BigInt(10000 - bps);
  return a.vs * b.vt * 10000n <= b.vs * a.vt * f;
}

function priceOf(vs: bigint, vt: bigint): Price | null {
  if (vs <= 0n || vt <= 0n) return null;
  return { vs, vt };
}

// ------------------------------------------------------------------ per-mint memory

interface MintState {
  mint: string;
  createdSlot: number | null;
  price0: Price | null;
  buys: number;
  sells: number;
  windowSlot: number;
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
  lastAttemptSlot: number;
  complete: boolean;
  /** Last RECENT_TRADES_KEPT trades: [isBuy, user wallet]. */
  recent: Array<[boolean, string]>;
}

function newMint(mint: string): MintState {
  return {
    mint,
    createdSlot: null,
    price0: null,
    buys: 0,
    sells: 0,
    windowSlot: -1,
    lastTradeSlot: -1,
    entries: 0,
    lastExitSlot: -1,
    lastAttemptSlot: -1,
    complete: false,
    recent: [],
  };
}

interface OpenPosition {
  mint: string;
  entry: Price;
  entrySlot: number;
  peak: Price;
  costLamports: bigint;
  tokenAmount: bigint;
}

// ------------------------------------------------------------------ the bot

class SteadyScalper {
  private mints = new Map<string, MintState>();
  private positions = new Map<string, OpenPosition>();
  private peakEquity = 0n;
  private flattened = false;
  private maxPositions = 5;

  private mintState(mint: string): MintState {
    let m = this.mints.get(mint);
    if (m === undefined) {
      m = newMint(mint);
      this.mints.set(mint, m);
    }
    return m;
  }

  /** Fold one chain event into the mint's memory. Never throws. */
  private onEvent(e: ChainEvent): void {
    try {
      const m = this.mintState(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        if (p !== null) m.price0 = p;
        m.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        if (p !== null && m.price0 === null) m.price0 = p; // first seen through a trade
        if (m.windowSlot < 0 || e.slot - m.windowSlot > PRESSURE_WINDOW_SLOTS) {
          m.windowSlot = e.slot;
          m.buys = 0;
          m.sells = 0;
        }
        if (e.is_buy) m.buys += 1;
        else m.sells += 1;
        m.lastTradeSlot = e.slot;
        // Keep the recent-trade window for the buyer-diversity gate.
        m.recent.push([e.is_buy, e.user]);
        if (m.recent.length > RECENT_TRADES_KEPT) m.recent.shift();
      } else {
        // CompleteEvent: the curve is done; never trade it again.
        m.complete = true;
      }
    } catch (err) {
      // A malformed event is skipped; the run goes on.
      console.error(`event error: ${err}`);
    }
  }

  /** Distinct wallets buying among the mint's recent trades. */
  private distinctBuyers(m: MintState): number {
    const seen = new Set<string>();
    for (const [isBuy, user] of m.recent) {
      if (isBuy) seen.add(user);
    }
    return seen.size;
  }

  /** Fold the batch's fills into position/entry bookkeeping. Never throws. */
  private onFills(state: BotState, batch: Batch): void {
    try {
      for (const f of batch.fills) {
        try {
          if (f.status !== 'filled') continue;
          if (f.side === 'buy') {
            const m = this.mintState(f.mint);
            m.entries += 1;
            // Entry price = the fill's own cost basis (SOL spent per token
            // received), not the decision-time price: the fill lands 2 slots
            // later, and on a fast pump the two can differ by several percent.
            // Measuring TP/SL from the decision price would understate wins
            // and overstate losses.
            const q = BigInt(f.quote_lamports);
            const t = BigInt(f.token_amount);
            const curve = state.curves.get(f.mint);
            const now =
              q > 0n && t > 0n
                ? { vs: q, vt: t }
                : (curve
                    ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
                    : null);
            if (now !== null && !this.positions.has(f.mint)) {
              this.positions.set(f.mint, {
                mint: f.mint,
                entry: now,
                entrySlot: f.slot,
                peak: now,
                costLamports: q + BigInt(f.tx_fee_lamports),
                tokenAmount: t,
              });
            }
          } else {
            // A sell fill (ours or the harness's close) ends the position.
            this.positions.delete(f.mint);
            const m = this.mintState(f.mint);
            m.lastExitSlot = batch.slot;
          }
        } catch (err) {
          // One bad fill never blocks the rest.
          console.error(`fill error batch=${batch.seq}: ${err}`);
        }
      }
      // Reconcile with the account: a position the account no longer holds is gone
      // (harness closes report through fills, but stay safe if one is missed).
      for (const mint of [...this.positions.keys()]) {
        if (!state.positions.has(mint) && !state.pending.has(mint)) {
          this.positions.delete(mint);
          this.mintState(mint).lastExitSlot = batch.slot;
        }
      }
    } catch (err) {
      // Bookkeeping must never break the batch.
      console.error(`fills bookkeeping error batch=${batch.seq}: ${err}`);
    }
  }

  /** Mark-to-market equity in lamports (float only for the drawdown guard). */
  private equity(state: BotState): bigint {
    let total = state.cash;
    try {
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) continue;
        const value =
          (pos.token_amount * curve.virtual_quote_reserves) /
          curve.virtual_token_reserves;
        total += value;
      }
    } catch {
      // Fall back to cash alone.
    }
    return total;
  }

  private currentPrice(state: BotState, mint: string): Price | null {
    const curve = state.curves.get(mint);
    if (curve === undefined) return null;
    return priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }

  /** Decide the orders for one batch. Never throws; worst case it returns []. */
  decide(state: BotState, batch: Batch): OrderInput[] {
    try {
      this.onFills(state, batch);
      for (const e of batch.events) this.onEvent(e);

      const orders: OrderInput[] = [];
      const slot = batch.slot;

      // ---- drawdown governor -------------------------------------------
      const eq = this.equity(state);
      if (this.peakEquity === 0n || eq > this.peakEquity) this.peakEquity = eq;
      const drawdownBps =
        this.peakEquity > 0n
          ? Number(((this.peakEquity - eq) * 10000n) / this.peakEquity)
          : 0;
      if (drawdownBps >= DRAWDOWN_FLATTEN_BPS && !this.flattened) {
        this.flattened = true;
      }
      const haltEntries = this.flattened || drawdownBps >= DRAWDOWN_HALT_BPS;

      // ---- exits first ---------------------------------------------------
      const pendingSell = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      }
      // Safety net: a position the account holds but this bot does not track
      // (e.g. a fill whose entry price was lost) is adopted at the current
      // price so the exit rules can manage it instead of riding to flatten.
      for (const [mint, held] of state.positions) {
        if (held.token_amount <= 0n) continue;
        if (this.positions.has(mint)) continue;
        const price = this.currentPrice(state, mint);
        if (price === null) continue;
        this.positions.set(mint, {
          mint,
          entry: price,
          entrySlot: slot,
          peak: price,
          costLamports: held.cost_lamports,
          tokenAmount: held.token_amount,
        });
      }
      for (const [mint, pos] of this.positions) {
        try {
          if (pendingSell.has(mint)) continue;
          const held = state.positions.get(mint);
          if (held === undefined || held.token_amount <= 0n) continue;
          const price = this.currentPrice(state, mint);
          if (price === null) continue;
          if (risesAtLeast(price, pos.peak, 1)) pos.peak = price;
          const m = this.mintState(mint);
          const takeProfit = risesAtLeast(price, pos.entry, TAKE_PROFIT_BPS);
          const stopLoss = fallsAtLeast(price, pos.entry, STOP_LOSS_BPS);
          const trailing =
            risesAtLeast(pos.peak, pos.entry, TRAIL_TRIGGER_BPS) &&
            fallsAtLeast(price, pos.peak, TRAIL_DROP_BPS);
          const tooOld = slot - pos.entrySlot > MAX_HOLD_SLOTS;
          const stale =
            m.lastTradeSlot >= 0 && slot - m.lastTradeSlot > STALE_SLOTS;
          const panic = this.flattened;
          if (takeProfit || stopLoss || trailing || tooOld || stale || panic) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: held.token_amount,
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            });
          }
        } catch (err) {
          // One bad position never blocks the others.
          console.error(`exit error batch=${batch.seq}: ${err}`);
        }
      }

      // ---- entries -------------------------------------------------------
      if (!haltEntries) {
        const open = state.committedPositionCount();
        const pendingBuy = new Set<string>();
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
        }
        const room = this.maxPositions - open;
        let added = 0;
        if (room > 0) {
          for (const e of batch.events) {
            if (added >= room) break;
            if (orders.length >= MAX_ORDERS_PER_BATCH) break;
            if (e.event !== 'TradeEvent') continue;
            try {
              const mint = e.mint;
              if (this.positions.has(mint) || pendingBuy.has(mint)) continue;
              const m = this.mintState(mint);
              if (m.complete) continue;
              if (m.entries >= MAX_ENTRIES_PER_MINT) continue;
              if (m.lastExitSlot >= 0 && slot - m.lastExitSlot < EXIT_COOLDOWN_SLOTS) continue;
              if (m.lastAttemptSlot >= 0 && slot - m.lastAttemptSlot < REENTRY_MIN_GAP_SLOTS) continue;
              if (m.price0 === null) continue;
              const price = this.currentPrice(state, mint);
              if (price === null) continue;
              // Real depth must allow a meaningful size (cap is 1% of real reserve).
              const curve = state.curves.get(mint);
              if (curve === undefined) continue;
              if (curve.real_quote_reserves < MIN_REAL_RESERVE_LAMPORTS) continue;
              const cap = state.maxBuyLamports(mint);
              if (cap < MIN_BUY_LAMPORTS) continue;
              // Deep, crowd-backed coin only: real depth plus broad buying.
              // The launch burst itself is NOT the edge — fills land on the
              // spike top and the coin mean-reverts. Depth + many distinct
              // buyers is what survives the first dump.
              if (!risesAtLeast(price, m.price0, ENTRY_MIN_RISE_BPS)) continue;
              if (risesAtLeast(price, m.price0, ENTRY_MAX_RISE_BPS)) continue;
              // Recent buy activity in the window.
              if (m.buys < MIN_RECENT_BUYS) continue;
              // Buyer diversity: a crowd, not one wallet pumping alone.
              if (this.distinctBuyers(m) < MIN_DISTINCT_BUYERS) continue;
              // Size: target, capped by the per-mint 1% rule and by free cash.
              let size = TARGET_BUY_LAMPORTS;
              if (size > cap) size = cap;
              const free = state.freeCashLamports();
              const afford = free - state.txFeeLamports();
              if (afford < MIN_BUY_LAMPORTS) continue;
              if (size > afford) size = afford;
              if (size < MIN_BUY_LAMPORTS) continue;
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: size,
                max_slippage_bps: BUY_SLIPPAGE_BPS,
              });
              m.lastAttemptSlot = slot;
              pendingBuy.add(mint);
              added += 1;
            } catch (err) {
              console.error(`entry error batch=${batch.seq}: ${err}`);
              // One bad mint never blocks the others.
            }
          }
        }
      }

      return orders.slice(0, MAX_ORDERS_PER_BATCH);
    } catch (err) {
      console.error(`decide failed on batch ${batch.seq}: ${err}`);
      return [];
    }
  }

  onHello(state: BotState): void {
    this.maxPositions = state.hello.caps.max_open_positions;
    this.peakEquity = BigInt(state.hello.capital.lamports);
  }
}

const bot = new SteadyScalper();

await runBot({
  onHello(state) {
    bot.onHello(state);
  },
  onBatch(state, batch) {
    return bot.decide(state, batch);
  },
});
