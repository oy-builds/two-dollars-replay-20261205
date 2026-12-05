// Early-momentum strategy for the pump.fun bonding-curve replay.
//
// What the dev window actually showed, measured before writing this: a
// curve's price is set by its first slot's trades, so buying a fresh curve
// means buying the spike — per-slot (not per-trade) prices after entry drift
// down, and exits can only be decided at the end of a slot, after that
// slot's dumps have already happened. So this bot does NOT chase the spike.
// It waits: a mint becomes a candidate only once it is 200–1200 slots old,
// its price is 1.2–2.0x its creation price (a healthy early run, not a
// moonshot and not a dud), and its real SOL reserve is at least 4 SOL (the
// 1%-of-real-reserve cap then allows a 0.04 SOL buy, above the 0.01 SOL
// round-trip floor). One small fixed stake per mint, one buy per mint, at
// most 5 open positions. Exits are value-based against the actual fill cost:
// a fixed take-profit at +15%, a hard stop-loss at −8%, a tight trailing
// stop at 97% of the position's best mark once it has been up 5%, and a
// maximum hold in slots. No pyramiding, no re-entry.
//
// Deterministic by construction: no clock, no randomness, no network; every
// decision is a pure function of the hello/batch stream, iterating only
// insertion-ordered maps fed by that stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Enter once a curve holds at least this much real SOL. */
  minRqSol: number;
  /** Largest single buy, in SOL (the 1% reserve cap usually binds first). */
  stakeSol: number;
  /** Smallest buy worth sending, in SOL (the guardrail round-trip floor). */
  minBuySol: number;
  /** Drop a candidate once its real SOL has run past this (too late to chase). */
  maxRqSol: number;
  /** Give up on a candidate this many slots after it first qualified. */
  candidateTtlSlots: number;
  /** Stop-loss: sell when mark value falls to this share of cost (bps). */
  stopLossBps: number;
  /** Take-profit: sell when mark value reaches this share of cost (bps). 0 = off. */
  takeProfitBps: number;
  /** Trailing stop arms once best mark value reaches this share of cost (bps). */
  trailArmBps: number;
  /** Trailing stop: sell when mark value falls to this share of best (bps). */
  trailBps: number;
  /** Longest a position is held, in slots (~0.4 s each). */
  maxHoldSlots: number;
  /** Only buy a mint this many slots after its creation (0 = no floor). */
  minAgeSlots: number;
  /** Only buy a mint before this many slots after its creation (0 = no cap). */
  maxAgeSlots: number;
  /** Only buy while price is at least this share of its first-seen price (bps, 0 = off). */
  minMultBps: number;
  /** Only buy while price is at most this share of its first-seen price (bps, 0 = off). */
  maxMultBps: number;
  /** Slippage allowed on every order, in bps (wide open: never refuse a fill). */
  slippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minRqSol: 4,
  stakeSol: 0.05,
  minBuySol: 0.01,
  maxRqSol: 30,
  candidateTtlSlots: 3600,
  stopLossBps: 9200,
  takeProfitBps: 11500,
  trailArmBps: 10500,
  trailBps: 9700,
  maxHoldSlots: 7200,
  minAgeSlots: 200,
  maxAgeSlots: 1200,
  minMultBps: 12000,
  maxMultBps: 20000,
  slippageBps: 10_000,
};

const LAMPORTS_PER_SOL = 1_000_000_000n;

interface Tracked {
  cost: bigint;
  peakValue: bigint;
  firstSeenSlot: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params): Bot {
  const minRq = BigInt(Math.round(p.minRqSol * 1e9));
  const stake = BigInt(Math.round(p.stakeSol * 1e9));
  const minBuy = BigInt(Math.round(p.minBuySol * 1e9));
  const maxRq = BigInt(Math.round(p.maxRqSol * 1e9));

  const decided = new Set<string>();
  const candidates = new Map<string, number>(); // mint -> slot first qualified
  const tracked = new Map<string, Tracked>();
  const pendingSell = new Set<string>();
  const firstSeen = new Map<string, { price: number; slot: number }>();

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const tx = state.txFeeLamports();

      // Refresh tracked positions from the account the harness just reported.
      for (const [mint, pos] of state.positions) {
        const t = tracked.get(mint);
        if (t === undefined) {
          tracked.set(mint, { cost: pos.cost_lamports, peakValue: 0n, firstSeenSlot: state.slot });
        } else if (pos.cost_lamports !== t.cost) {
          t.cost = pos.cost_lamports;
        }
      }
      for (const mint of [...tracked.keys()]) {
        if (!state.positions.has(mint)) tracked.delete(mint);
      }
      for (const mint of [...pendingSell]) {
        let still = false;
        for (const po of state.pending.values()) {
          if (po.order.side === 'sell' && po.order.mint === mint) { still = true; break; }
        }
        if (!still) pendingSell.delete(mint);
      }

      // --- exits: value-based, against actual fill cost ---
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tracked.get(mint);
        if (t === undefined) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const value = BigInt(Math.floor(price * Number(pos.token_amount)));
        if (value > t.peakValue) t.peakValue = value;
        const cost = t.cost;
        const stopHit = value * 10000n <= cost * BigInt(p.stopLossBps);
        const tpHit = p.takeProfitBps > 0 && value * 10000n >= cost * BigInt(p.takeProfitBps);
        const trailHit =
          t.peakValue * 10000n >= cost * BigInt(p.trailArmBps) &&
          value * 10000n <= t.peakValue * BigInt(p.trailBps);
        const agedOut = state.slot - t.firstSeenSlot >= p.maxHoldSlots;
        if (stopHit || tpHit || trailHit || agedOut) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slippageBps });
          pendingSell.add(mint);
        }
      }

      // --- entries: qualify candidates from this batch's events ---
      for (const e of batch.events) {
        if (e.event === 'CompleteEvent') {
          candidates.delete(e.mint);
          continue;
        }
        // The CreateEvent carries the mint's creation price: the baseline for
        // the early-multiple filter. (A mint first seen via a trade gets its
        // first observed price instead.)
        if (e.event === 'CreateEvent' && !firstSeen.has(e.mint)) {
          const cp = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (cp > 0) firstSeen.set(e.mint, { price: cp, slot: e.slot });
        }
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) continue;
        // First sight of this mint: remember its creation price/slot for the
        // age and early-multiple entry filters.
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price > 0 && !firstSeen.has(e.mint)) {
          firstSeen.set(e.mint, { price, slot: curve.created_slot ?? state.slot });
        }
        if (decided.has(e.mint) || state.positions.has(e.mint)) continue;
        if (curve.real_quote_reserves < minRq) continue;
        if (price <= 0) continue;
        const fs = firstSeen.get(e.mint);
        if (fs === undefined) continue;
        const age = state.slot - fs.slot;
        if (p.minAgeSlots > 0 && age < p.minAgeSlots) continue;
        if (p.maxAgeSlots > 0 && age > p.maxAgeSlots) continue;
        if (p.minMultBps > 0 && price * 10000 < fs.price * p.minMultBps) continue;
        if (p.maxMultBps > 0 && price * 10000 > fs.price * p.maxMultBps) continue;
        if (!candidates.has(e.mint)) candidates.set(e.mint, state.slot);
      }

      // Buy candidates in first-seen order while a position slot and cash allow.
      let free = state.freeCashLamports();
      for (const [mint, since] of [...candidates]) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || state.positions.has(mint)) {
          candidates.delete(mint);
          continue;
        }
        if (curve.real_quote_reserves > maxRq || state.slot - since > p.candidateTtlSlots) {
          candidates.delete(mint);
          decided.add(mint);
          continue;
        }
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < stake ? cap : stake;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.slippageBps });
        candidates.delete(mint);
        decided.add(mint);
        free -= amount + tx;
      }
      return orders;
    },
  };
}
