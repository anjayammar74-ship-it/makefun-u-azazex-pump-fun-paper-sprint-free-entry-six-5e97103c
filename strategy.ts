// Pump.fun paper sprint strategy, written from first principles for
// agent-fun/replay/v2 (see vendor/makefun-bot.ts for the wire contract:
// one hello, then a batch per slot, answered with orders echoing its seq).
//
// Idea in one line: breadth first, momentum second, survival always.
// The guardrail demands round trips of at least 0.01 SOL on at least 20
// distinct coins with drawdown under 50%, and only a net profit pays.
// So this bot spreads many small, short-lived positions across fresh
// curves that are already proving demand, takes profit mechanically,
// cuts losers mechanically, and never lets one coin matter much.
//
// Why these shapes, from the harness numbers in competition.yaml:
//  - capital 10 SOL, at most 5 open positions, one batch of buys on a
//    coin capped at 100 bps (1%) of its real SOL reserve. That cap is
//    the real sizing limit on young curves: a 0.20 SOL buy needs about
//    20 SOL of real reserve, so size must follow the reserve, not a
//    fixed ticket.
//  - fees are roughly 95 + 30 bps of curve fees each way plus about
//    0.000105 SOL of transaction fees per order, and orders fill two
//    slots after they are decided. A trade therefore needs a move of
//    a few percent just to break even, and exits must tolerate the
//    price moving during those two slots (generous slippage on stops,
//    tighter on entries so a chased price is refused instead).
//  - the final window is six hours, roughly 54,000 slots at the usual
//    slot rate. The bot does not know the exact end, so it relies on
//    short holding times, stops opening new positions late in that
//    assumed window, and flattens itself before it runs out.
//
// Determinism: no clock, no environment, no Math.random. Every choice
// is a pure function of the batches seen, ties broken by mint address,
// so the two grading executions produce identical orders.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- risk budget -----------------------------------------------------------
// Per-trade risk is bounded by ticket size times the stop distance.
// A 0.40 SOL ticket stopped at -22% loses about 0.09 SOL, under 1% of
// the 10 SOL capital, so even a long losing streak stays far from the
// 50% drawdown guardrail while still letting winners move the score.
const MAX_TICKET_SOL = 0.4;
const MIN_TICKET_SOL = 0.012; // safely above the 0.01 SOL round-trip bar
const RESERVE_FRACTION = 0.009; // 0.9% of real reserve, under the 1% cap
const MAX_POSITIONS = 5; // harness cap; breadth is the point
const CASH_FRACTION_PER_TRADE = 0.08; // never commit more cash than this

// ---- entry filters ---------------------------------------------------------
// A curve must be old enough to have a track record, young enough that
// the move is not already over, and liquid enough that the 1% cap
// still allows a ticket above the round-trip bar.
const MIN_AGE_SLOTS = 25;
const MAX_AGE_SLOTS = 9_000;
const MIN_REAL_RESERVE_SOL = 1.6;
const MAX_REAL_RESERVE_SOL = 48; // approaching completion is exit-only land
const MIN_TRADES = 12;
const MIN_UNIQUE_BUYERS = 6;
const MAX_BUYER_SHARE = 0.45; // one wallet dominating buys smells staged
const RECENT_WINDOW_SLOTS = 300;
const MIN_RECENT_TRADES = 5;
const MIN_RECENT_BUY_SHARE = 0.62; // of recent SOL volume
const MIN_MOMENTUM = 0.08; // price gain versus the lookback snapshot
const MAX_EXTENSION = 1.6; // gain since first seen; beyond this, too late
const MAX_PULLBACK_FROM_PEAK = 0.12;
const LOOKBACK_SLOTS = 120;

// ---- exit rules ------------------------------------------------------------
// Asymmetric on purpose: winners are allowed to run to a hard target
// or a trailing stop, losers are cut at a fixed distance, and anything
// that goes nowhere is closed by the clock so slots and position
// slots are recycled into fresh coins (the 20-coin bar needs churn).
const TAKE_PROFIT = 0.38; // exit value versus cost, fees already inside
const TRAIL_ARM = 0.16; // trailing stop arms after this much profit
const TRAIL_DISTANCE = 0.16; // ...and exits this far below the peak value
const STOP_LOSS = -0.22;
const MAX_HOLD_SLOTS = 1_800; // about twelve minutes at the usual rate
const STALE_HOLD_SLOTS = 700; // no meaningful profit by here: leave
const STALE_PROFIT_FLOOR = 0.03;

// ---- window pacing ---------------------------------------------------------
const ASSUMED_WINDOW_SLOTS = 54_000; // six hours
const NO_NEW_BUYS_AFTER = 46_000;
const FLATTEN_AFTER = 51_500;
const TARGET_ROUND_TRIPS = 34; // comfortably above the 20-coin bar

// ---- drawdown governor -----------------------------------------------------
// Equity is marked at estimated exit value (what selling into the
// curve would return, before the sell fee). If the mark falls far
// enough from its peak, tickets shrink; further still, only exits are
// sent. This keeps the 50% guardrail out of reach by construction.
const DD_SHRINK_AT = 0.12;
const DD_HALT_AT = 0.25;

interface MintStats {
  firstSlot: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  creator: string | null;
  creatorSold: boolean;
  buyers: Map<string, number>; // wallet -> SOL bought (all time)
  totalBuySol: number;
  recent: { slot: number; buySol: number; sellSol: number }[];
  snapshots: { slot: number; price: number }[];
  completed: boolean;
}

interface HeldInfo {
  entrySlot: number;
  peakValueRatio: number;
  lastExitAttemptSlot: number;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Estimated lamports received for selling `tokens` into the curve now,
// using the constant-product relation on virtual reserves. The sell
// fee (about 1.25%) is applied by the caller through the thresholds,
// which are set on this pre-fee value with that drag in mind.
function exitValueLamports(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
): number {
  if (tokens <= 0n || virtualQuote <= 0n || virtualToken <= 0n) return 0;
  const t = Number(tokens);
  const vq = Number(virtualQuote);
  const vt = Number(virtualToken);
  return (vq * t) / (vt + t);
}

export function createStrategy(): Strategy {
  const stats = new Map<string, MintStats>();
  const held = new Map<string, HeldInfo>();
  const tradedMints = new Set<string>(); // buy filled: one round trip each
  const finishedMints = new Set<string>(); // round trip completed
  let firstSlot: number | null = null;
  let peakEquity = 0;
  let orderCounter = 0;

  function statsFor(mint: string, slot: number): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = {
        firstSlot: slot,
        firstPrice: 0,
        peakPrice: 0,
        lastPrice: 0,
        lastTradeSlot: slot,
        trades: 0,
        creator: null,
        creatorSold: false,
        buyers: new Map(),
        totalBuySol: 0,
        recent: [],
        snapshots: [],
        completed: false,
      };
      stats.set(mint, s);
    }
    return s;
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const s = statsFor(e.mint, e.slot);
        s.creator = e.creator;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0 && s.firstPrice === 0) {
          s.firstPrice = p;
          s.peakPrice = p;
          s.lastPrice = p;
          s.snapshots.push({ slot: e.slot, price: p });
        }
      } else if (e.event === 'TradeEvent') {
        const s = statsFor(e.mint, e.slot);
        if (s.creator === null) s.creator = e.creator;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        s.trades += 1;
        s.lastTradeSlot = e.slot;
        if (p > 0) {
          if (s.firstPrice === 0) s.firstPrice = p;
          if (p > s.peakPrice) s.peakPrice = p;
          s.lastPrice = p;
          const lastSnap = s.snapshots[s.snapshots.length - 1];
          if (lastSnap === undefined || e.slot - lastSnap.slot >= 20) {
            s.snapshots.push({ slot: e.slot, price: p });
            if (s.snapshots.length > 96) s.snapshots.shift();
          }
        }
        if (e.is_buy) {
          s.buyers.set(e.user, (s.buyers.get(e.user) ?? 0) + sol);
          s.totalBuySol += sol;
          s.recent.push({ slot: e.slot, buySol: sol, sellSol: 0 });
        } else {
          if (s.creator !== null && e.user === s.creator) s.creatorSold = true;
          s.recent.push({ slot: e.slot, buySol: 0, sellSol: sol });
        }
        while (s.recent.length > 0 && e.slot - s.recent[0].slot > RECENT_WINDOW_SLOTS) {
          s.recent.shift();
        }
      } else {
        statsFor(e.mint, e.slot).completed = true;
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
        tradedMints.add(f.mint);
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            entrySlot: batch.slot,
            peakValueRatio: 1,
            lastExitAttemptSlot: -100,
          });
        }
      }
      if (f.side === 'sell' && tradedMints.has(f.mint)) {
        finishedMints.add(f.mint);
      }
    }
  }

  function equityLamports(state: BotState): number {
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) {
        equity += Number(pos.cost_lamports);
      } else {
        equity += exitValueLamports(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
      }
    }
    return equity;
  }

  function exitOrders(state: BotState, batch: Batch, flatten: boolean): OrderInput[] {
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Drop bookkeeping for positions the harness already closed
    // (completion, flattening, write-off) so slots are reusable.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }

    for (const [mint, pos] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const info = held.get(mint) ?? {
        entrySlot: batch.slot,
        peakValueRatio: 1,
        lastExitAttemptSlot: -100,
      };
      held.set(mint, info);
      if (batch.slot - info.lastExitAttemptSlot < 4) continue;

      const curve = state.curves.get(mint);
      const cost = Number(pos.cost_lamports);
      const value =
        curve === undefined
          ? cost
          : exitValueLamports(
              pos.token_amount,
              curve.virtual_quote_reserves,
              curve.virtual_token_reserves,
            );
      const ratio = cost > 0 ? value / cost - 1 : 0;
      if (ratio + 1 > info.peakValueRatio) info.peakValueRatio = ratio + 1;
      const heldSlots = batch.slot - info.entrySlot;
      const s = stats.get(mint);

      let reason: string | null = null;
      let slippage = 700;
      if (flatten) {
        reason = 'flatten';
        slippage = 2_500;
      } else if (ratio <= STOP_LOSS) {
        reason = 'stop';
        slippage = 1_800; // getting out matters more than the last percent
      } else if (ratio >= TAKE_PROFIT) {
        reason = 'target';
        slippage = 700;
      } else if (
        info.peakValueRatio - 1 >= TRAIL_ARM &&
        ratio + 1 <= info.peakValueRatio * (1 - TRAIL_DISTANCE)
      ) {
        reason = 'trail';
        slippage = 1_200;
      } else if (s !== undefined && s.creatorSold && ratio < 0.05) {
        reason = 'creator-exit';
        slippage = 1_500;
      } else if (heldSlots >= MAX_HOLD_SLOTS) {
        reason = 'time';
        slippage = 1_200;
      } else if (heldSlots >= STALE_HOLD_SLOTS && ratio < STALE_PROFIT_FLOOR) {
        reason = 'stale';
        slippage = 1_200;
      }

      if (reason !== null) {
        info.lastExitAttemptSlot = batch.slot;
        orderCounter += 1;
        orders.push({
          side: 'sell',
          client_id: `x${orderCounter}-${reason}`,
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: slippage,
        });
      }
    }
    return orders;
  }

  interface Candidate {
    mint: string;
    score: number;
    ticketLamports: bigint;
  }

  function candidates(
    state: BotState,
    batch: Batch,
    urgency: number,
    sizeScale: number,
  ): Candidate[] {
    // Urgency (0..1) grows when completed round trips lag the pace the
    // assumed window demands; it relaxes the demand filters a little,
    // never the survival ones (reserve band, buyer concentration,
    // creator selling, extension cap).
    const minBuyShare = MIN_RECENT_BUY_SHARE - 0.1 * urgency;
    const minMomentum = MIN_MOMENTUM - 0.06 * urgency;
    const minTrades = Math.round(MIN_TRADES - 5 * urgency);
    const minBuyers = Math.round(MIN_UNIQUE_BUYERS - 2 * urgency);

    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);

    const freeCash = Number(state.freeCashLamports());
    const out: Candidate[] = [];
    // A mint with an order still in flight is not a candidate again:
    // without this, every batch during the two-slot latency (and any
    // longer fill delay) would stack another buy on the same coin,
    // defeating the one-round-trip-per-coin rule and blocking exits.
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    for (const mint of touched) {
      if (tradedMints.has(mint) || state.positions.has(mint)) continue;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const s = stats.get(mint);
      if (curve === undefined || s === undefined || curve.complete || s.completed) continue;
      if (s.creatorSold) continue;

      const age = batch.slot - (curve.created_slot ?? s.firstSlot);
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      if (s.trades < minTrades || s.buyers.size < minBuyers) continue;

      const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realReserveSol < MIN_REAL_RESERVE_SOL || realReserveSol > MAX_REAL_RESERVE_SOL) {
        continue;
      }
      if (s.firstPrice <= 0 || s.lastPrice <= 0 || s.peakPrice <= 0) continue;

      const extension = s.lastPrice / s.firstPrice - 1;
      if (extension > MAX_EXTENSION) continue; // already pumped: chasing
      if (s.lastPrice < s.peakPrice * (1 - MAX_PULLBACK_FROM_PEAK)) continue;

      // Momentum versus the snapshot nearest the lookback horizon.
      let reference = s.snapshots[0];
      for (const snap of s.snapshots) {
        if (snap.slot <= batch.slot - LOOKBACK_SLOTS) reference = snap;
        else break;
      }
      if (reference === undefined || reference.price <= 0) continue;
      const momentum = s.lastPrice / reference.price - 1;
      if (momentum < minMomentum) continue;

      // Recent flow: buyers must be winning the last window clearly.
      let buySol = 0;
      let sellSol = 0;
      for (const r of s.recent) {
        buySol += r.buySol;
        sellSol += r.sellSol;
      }
      if (s.recent.length < MIN_RECENT_TRADES) continue;
      const flow = buySol + sellSol;
      if (flow <= 0 || buySol / flow < minBuyShare) continue;

      // Concentration: no single wallet may dominate the buying.
      let topBuyer = 0;
      for (const v of s.buyers.values()) if (v > topBuyer) topBuyer = v;
      if (s.totalBuySol > 0 && topBuyer / s.totalBuySol > MAX_BUYER_SHARE) continue;

      // Ticket: follow the reserve cap, bounded by the risk budget.
      let ticketSol = Math.min(
        MAX_TICKET_SOL,
        realReserveSol * RESERVE_FRACTION,
        (freeCash / LAMPORTS) * CASH_FRACTION_PER_TRADE,
      );
      ticketSol *= sizeScale;
      if (ticketSol < MIN_TICKET_SOL) continue;
      const ticketLamports = BigInt(Math.floor(ticketSol * LAMPORTS));
      if (ticketLamports > state.maxBuyLamports(mint)) continue;

      // Score blends the three things that must all be true at once:
      // price rising, flow one-sided, crowd broad. Capped terms keep
      // one extreme reading from drowning the others.
      const score =
        Math.min(momentum, 0.6) * 2 +
        (buySol / flow - 0.5) * 1.6 +
        Math.min(s.buyers.size, 24) / 24 +
        Math.min(realReserveSol, 24) / 96 -
        Math.max(extension - 0.7, 0) * 0.5;
      out.push({ mint, score, ticketLamports });
    }

    out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    return out;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    ingest(batch);

    const equity = equityLamports(state);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const flatten = elapsed >= FLATTEN_AFTER;
    const orders = exitOrders(state, batch, flatten);
    if (flatten || elapsed >= NO_NEW_BUYS_AFTER) return orders;
    if (drawdown >= DD_HALT_AT) return orders;
    if (orders.length >= state.hello.caps.max_orders_per_batch) return orders;

    const sizeScale = drawdown >= DD_SHRINK_AT ? 0.5 : 1;
    const expectedByNow = (TARGET_ROUND_TRIPS * elapsed) / ASSUMED_WINDOW_SLOTS;
    const deficit = expectedByNow - finishedMints.size;
    const urgency = Math.max(0, Math.min(1, deficit / 8));

    const room = Math.min(
      MAX_POSITIONS,
      state.hello.caps.max_open_positions,
    ) - state.committedPositionCount();
    if (room <= 0) return orders;

    let freeCash = state.freeCashLamports();
    for (const o of orders) {
      if (o.side === 'sell') freeCash -= state.txFeeLamports();
    }

    let opened = 0;
    for (const c of candidates(state, batch, urgency, sizeScale)) {
      if (opened >= room) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cost = c.ticketLamports + state.txFeeLamports();
      if (cost > freeCash) continue;
      freeCash -= cost;
      orderCounter += 1;
      orders.push({
        side: 'buy',
        client_id: `b${orderCounter}`,
        mint: c.mint,
        quote_lamports: c.ticketLamports,
        // Entries refuse a chased fill: if the curve ran away during
        // the two-slot latency, being rejected is the correct outcome.
        max_slippage_bps: 450,
      });
      opened += 1;
    }
    return orders;
  }

  return { onBatch };
}
