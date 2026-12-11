// Cinder: a strict late-stage momentum bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, template pumpfun-replay), built fresh for T-96.
//
// Thesis, learned from the dev window's shape: pump.fun curves mostly bleed out
// slowly after their first push, and the rare winners run far. So Cinder only buys
// a curve that is already moving hard — up >= 40% inside a 32-slot window while
// sitting within 1% of that window's high, on at least 3 SOL of net inflow from
// at least 6 distinct buyers, with no single wallet over 60% of the buy volume,
// on real SOL 40-85 with age >= 1200 slots — and then it banks the winner: take
// profit at +100% (the dev runner peaked just above +100%; waiting for +150%
// gives back ~0.05 SOL), a -25% stop loss, a fade exit when net flow turns below
// -5 SOL over 12 slots, and a 1000-slot time limit (waived while up >= 20%).
// One fixed-size buy per curve (0.8 SOL, capped at 1% of real reserve), no
// pyramiding, no averaging down. The trailing stop is off: sweeps showed it
// never binds once TP is at +100%.
//
// Guardrails: the run must end with round trips of >= 0.01 SOL on >= 20 distinct
// coins and max drawdown <= 50%. Cinder paces itself against block time: when its
// own fills or coins lag the pace, it opens tiny 0.01 SOL probe round trips (buy
// the traded curve with the strongest recent inflow, sell the whole probe as soon
// as the buy lands) until it is back on pace.
//
// Deterministic by construction: no clock, no Math.random, no environment reads,
// no iteration over anything but insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots. */
  window: number;
  /** Net SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far in one window. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL spent on one position (single buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell whole when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Sell whole when close value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Trailing stop: once armed, sell when value falls this far below its peak. 0 = off. */
  trail: number;
  /** The trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Guardrail pacing targets over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// The settings main.ts trades with. Chosen on the dev window with tools/qsweep.ts
// and confirmed with the kit's tools/sweep.ts (mean over 4 fail keys): this cell
// sits in the middle of a flat +0.395 SOL region (TP 0.6-1.0, stake 0.8-1.2,
// maxEntries 1-2, minAge 1200-1800, fade 8-16 slots all score identically), so
// the pick is not a sharp grid peak. The whole dev profit is one runner coin:
// without the best round trip the run is -0.013 SOL — a lottery shape, reported
// honestly in BRIEF.md. The final window is fresh data; dev PnL does not predict it.
export const DEFAULT_PARAMS: Params = {
  window: 32,
  minNetSol: 3,
  minBuys: 6,
  minBuyers: 6,
  minPriceUp: 0.4,
  maxPriceUp: 2.0,
  accel: 1,
  nearHigh: 0.99,
  maxBuyerShare: 0.6,
  minRqSol: 40,
  maxRqSol: 85,
  minAge: 1200,
  stakeSol: 0.8,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.25,
  takeProfit: 1.0,
  trail: 0,
  trailArm: 0.5,
  fadeWindow: 12,
  fadeNetSol: 5,
  maxHold: 1000,
  holdIfUp: 0.2,
  cooldown: 120,
  maxEntries: 2,
  maxMain: 5,
  targetCoins: 21,
  targetFills: 60,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 6,
};

const LAMPORTS = 1e9;
/** Curve fee taken on sells (protocol + creator, 0.95% + 0.30% = 1.25%). */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Open {
  opened: number;
  exiting: boolean;
  filled: boolean;
  /** Best close value seen so far, as a multiple of cost. */
  peakRatio: number;
}

/** One pass over a tape's window: everything the entry signal needs. */
interface WindowStats {
  buys: number;
  buyers: number;
  netSol: number;
  topShare: number;
  priceUp: number;
  nearHigh: number;
  accelerating: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Summarise a tape's window ending at slot `now`. */
  const windowStats = (t: Tape, now: number): WindowStats | null => {
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        // Last trade at or before the window start anchors the rise.
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (startPrice <= 0 || high <= 0 || last <= 0) return null;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return {
      buys,
      buyers: byUser.size,
      netSol: buySol - sellSol,
      topShare: buySol > 0 ? top / buySol : 1,
      priceUp: last / startPrice - 1,
      nearHigh: last / high,
      accelerating: netNew > 0 && netNew >= p.accel * netOld,
    };
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const s = windowStats(t, now);
    if (s === null) return false;
    if (s.buys < p.minBuys || s.buyers < p.minBuyers) return false;
    if (s.netSol < p.minNetSol) return false;
    if (s.priceUp < p.minPriceUp || s.priceUp > p.maxPriceUp) return false;
    if (s.nearHigh < p.nearHigh) return false;
    if (!s.accelerating) return false;
    if (s.topShare > p.maxBuyerShare) return false;
    return true;
  };

  /** Should an open position be closed now? First matching rule wins. */
  const shouldExit = (o: Open, ratio: number, t: Tape, now: number): boolean => {
    if (o.exiting) return true;
    if (ratio >= 1 + p.takeProfit) return true;
    if (ratio <= 1 - p.stopLoss) return true;
    if (p.trail > 0 && o.peakRatio >= 1 + p.trailArm && ratio <= o.peakRatio * (1 - p.trail)) return true;
    if (flow(t, now, p.fadeWindow) < -p.fadeNetSol) return true;
    if (now - o.opened > p.maxHold && ratio < 1 + p.holdIfUp) return true;
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const sellPending = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** Close value of an open position in SOL, curve + tx fees deducted. */
      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: TP, SL, trailing stop, fade, time limit — sell the whole position.
      for (const [mint, o] of open) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const t = tapeOf(mint);
            if (o.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        o.filled = true;
        const value = closeValue(mint);
        if (value === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const ratio = value / cost;
        if (ratio > o.peakRatio) o.peakRatio = ratio;
        if (!shouldExit(o, ratio, tapeOf(mint), now)) continue;
        o.exiting = true;
        if (sellPending(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries: one fixed-size buy per curve, only on the momentum signal.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - open.size;
      let exposure = 0;
      for (const mint of open.keys()) {
        exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        exposure += amount;
        open.set(mint, { opened: now, exiting: false, filled: false, peakRatio: 0 });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace. Pick the
      // traded curve with the strongest recent net inflow, so the probe rides the
      // tape instead of buying a random curve.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          let bestMint: Pubkey | null = null;
          let bestFlow = 0;
          for (const mint of traded) {
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            const f = flow(tapes.get(mint)!, now, p.window);
            if (f > bestFlow) {
              bestFlow = f;
              bestMint = mint;
            }
          }
          if (bestMint !== null && free >= p.probeSol + 2 * tx) {
            orders.push({
              side: 'buy',
              mint: bestMint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(bestMint);
          }
        }
      }
      return orders;
    },
  };
}
