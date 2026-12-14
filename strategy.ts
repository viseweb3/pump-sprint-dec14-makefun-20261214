// SPDX-License-Identifier: MIT
// Mature-curve momentum with a dip-buy reflex (paper money only).
//
// Instead of sniping launches, this bot only trades curves that have
// already proven they can hold real SOL (>= 12 SOL of real reserves, so
// the 1%-of-reserve order cap allows a meaningful ticket and exit
// liquidity actually exists). It watches each such curve's trade flow in
// a rolling slot window and enters on one of two shapes:
//
//   1. Breakout flow — buy volume dominates sell volume at least 3:1 over
//      the window while price grinds up steadily (not one vertical candle,
//      which on a bonding curve usually means we are the exit liquidity).
//   2. Capitulation dip — a sharp selloff drops the curve's real reserves
//      fast, then buy flow returns; enter the first sign of absorption.
//
// Exits are tight because the round-trip curve fee is ~2.5%: take profit
// at +9%, stop at -6%, trail after +6%, and a short time stop. A coin is
// traded at most twice, never averaged down, and positions are capped so
// one bad curve cannot dent the 50% drawdown guardrail.
//
// The guardrail (>= 0.01 SOL round trip on >= 20 coins) is covered by
// minimum-size probe round trips on the most liquid curve available,
// paced across the window; real trades count toward the same tally.
//
// Deterministic: no clock, no randomness, no I/O; only the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const MIN_REAL = 12_000_000_000n; // 12 SOL real reserves to be tradeable
const FLOW_WINDOW = 240; // slots of flow history (~96 seconds)
const MIN_FLOW_SOL = 1_500_000_000n; // window must show real money moving
const BUY_DOMINANCE = 3.0; // buy:sell volume ratio for a breakout
const DIP_DROP = 0.16; // reserves fell this fraction from window peak
const TICKET = 350_000_000n; // 0.35 SOL aim; reserve cap may bind below it
const MIN_TICKET = 40_000_000n;
const TAKE_PROFIT = 0.09;
const STOP_LOSS = -0.06;
const TRAIL_ARM = 0.055;
const TRAIL_GIVEBACK = 0.035;
const MAX_HOLD_SLOTS = 1500; // ~10 minutes
const MAX_OPEN = 5;
const MAX_TRADES_PER_COIN = 2;
const COOLDOWN_SLOTS = 600;
const PROBE_SIZE = 11_000_000n;
const PROBE_MIN_REAL = 2_000_000_000n;
const TARGET_COINS = 23;
const WINDOW_SLOTS = 54_000;
const BUY_SLIP_BPS = 400;
const SELL_SLIP_BPS = 600;

interface FlowTick {
  slot: number;
  buy: bigint;
  sell: bigint;
  realAfter: bigint;
  priceAfter: number; // virtual quote per virtual token, scaled
}

interface Held {
  openedSlot: number;
  kind: 'ticket' | 'probe';
  peakRatio: number;
  exiting: boolean;
}

export function createStrategy(): Bot {
  const flow = new Map<Pubkey, FlowTick[]>();
  const held = new Map<Pubkey, Held>();
  const completed = new Set<Pubkey>();
  const attempted = new Set<Pubkey>();
  const tradeCount = new Map<Pubkey, number>();
  const cooldownUntil = new Map<Pubkey, number>();
  const creators = new Map<Pubkey, Pubkey>();
  const creatorSold = new Set<Pubkey>();
  let startSlot: number | null = null;
  let lastProbeSlot = -10_000;

  function valueRatio(state: BotState, mint: Pubkey): number | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || pos.cost_lamports === 0n) return null;
    if (curve.virtual_token_reserves === 0n) return null;
    const share = Number(pos.token_amount) / Number(curve.virtual_token_reserves);
    const spot = share * Number(curve.virtual_quote_reserves);
    const impact = Math.min(0.3, share * 0.9);
    return (spot * 0.9875 * (1 - impact)) / Number(pos.cost_lamports);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      if (startSlot === null) startSlot = batch.slot;
      const slot = batch.slot;
      const elapsed = slot - startSlot;

      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          creators.set(ev.mint, ev.creator);
        } else if (ev.event === 'TradeEvent') {
          if (!ev.is_buy && creators.get(ev.mint) === ev.user) creatorSold.add(ev.mint);
          const amount = BigInt(ev.quote_amount || ev.sol_amount || '0');
          const vt = Number(BigInt(ev.virtual_token_reserves || '0'));
          const vq = Number(BigInt(ev.virtual_quote_reserves || '0'));
          let ticks = flow.get(ev.mint);
          if (!ticks) {
            ticks = [];
            flow.set(ev.mint, ticks);
          }
          ticks.push({
            slot: ev.slot,
            buy: ev.is_buy ? amount : 0n,
            sell: ev.is_buy ? 0n : amount,
            realAfter: BigInt(ev.real_quote_reserves || ev.real_sol_reserves || '0'),
            priceAfter: vt > 0 ? vq / vt : 0,
          });
          while (ticks.length > 0 && slot - ticks[0].slot > FLOW_WINDOW) ticks.shift();
          if (ticks.length > 600) ticks.splice(0, ticks.length - 600);
        }
      }
      if (flow.size > 3000) {
        for (const [mint, ticks] of flow) {
          if (ticks.length === 0 || slot - ticks[ticks.length - 1].slot > 3000) {
            if (!held.has(mint)) flow.delete(mint);
          }
        }
      }

      for (const fill of batch.fills) {
        if (fill.side === 'sell' && fill.status === 'filled') {
          completed.add(fill.mint);
          held.delete(fill.mint);
          cooldownUntil.set(fill.mint, slot + COOLDOWN_SLOTS);
        }
        if (fill.side === 'buy' && fill.status !== 'filled') held.delete(fill.mint);
      }

      const pendingMints = new Set<Pubkey>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);
      const freeCash = state.freeCashLamports();
      let committed = state.committedPositionCount();

      // --- exits ------------------------------------------------------------
      for (const [mint, h] of [...held]) {
        const pos = state.positions.get(mint);
        if (!pos || pos.token_amount === 0n) {
          if (!pendingMints.has(mint)) held.delete(mint);
          continue;
        }
        if (h.exiting || pendingMints.has(mint)) continue;
        if (state.curves.get(mint)?.complete) continue;
        let exit = h.kind === 'probe';
        if (!exit) {
          const ratio = valueRatio(state, mint);
          if (ratio !== null) {
            if (ratio > h.peakRatio) h.peakRatio = ratio;
            const gain = ratio - 1;
            if (gain >= TAKE_PROFIT || gain <= STOP_LOSS) exit = true;
            else if (h.peakRatio - 1 >= TRAIL_ARM && ratio <= h.peakRatio - TRAIL_GIVEBACK) exit = true;
          }
          if (slot - h.openedSlot > MAX_HOLD_SLOTS) exit = true;
          if (creatorSold.has(mint)) exit = true; // creator dumping: no debate
          // Flow flipped hard against us while we hold: leave early.
          const ticks = flow.get(mint);
          if (ticks && ticks.length > 8) {
            let b = 0n, s = 0n;
            for (const t of ticks) {
              if (slot - t.slot <= 60) { b += t.buy; s += t.sell; }
            }
            if (s > MIN_FLOW_SOL / 2n && s > b * 3n) exit = true;
          }
        }
        if (exit) {
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        }
      }

      // --- entries on mature curves ------------------------------------------
      if (committed < MAX_OPEN && elapsed < WINDOW_SLOTS - 4500) {
        const candidates: { mint: Pubkey; score: number }[] = [];
        for (const curve of state.curves.values()) {
          const mint = curve.mint;
          if (curve.complete || held.has(mint) || pendingMints.has(mint)) continue;
          if (creatorSold.has(mint)) continue;
          if (curve.real_quote_reserves < MIN_REAL) continue;
          if (slot - curve.reserves_slot > 30) continue; // must be trading now
          if ((tradeCount.get(mint) ?? 0) >= MAX_TRADES_PER_COIN) continue;
          if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
          const ticks = flow.get(mint);
          if (!ticks || ticks.length < 10) continue;
          let buyVol = 0n, sellVol = 0n, peakReal = 0n;
          for (const t of ticks) {
            buyVol += t.buy;
            sellVol += t.sell;
            if (t.realAfter > peakReal) peakReal = t.realAfter;
          }
          const total = buyVol + sellVol;
          if (total < MIN_FLOW_SOL) continue;
          const first = ticks[0], last = ticks[ticks.length - 1];
          if (first.priceAfter <= 0 || last.priceAfter <= 0) continue;
          const priceMove = last.priceAfter / first.priceAfter - 1;
          const dominance = sellVol === 0n ? 99 : Number(buyVol) / Number(sellVol);
          const dropFromPeak = peakReal > 0n
            ? 1 - Number(curve.real_quote_reserves) / Number(peakReal)
            : 0;
          // Recent flow (last quarter window) for dip absorption.
          let recentBuy = 0n, recentSell = 0n;
          for (const t of ticks) {
            if (slot - t.slot <= FLOW_WINDOW / 4) { recentBuy += t.buy; recentSell += t.sell; }
          }
          const breakout =
            dominance >= BUY_DOMINANCE && priceMove > 0.03 && priceMove < 0.45;
          const dip =
            dropFromPeak >= DIP_DROP && recentBuy > recentSell && recentBuy > MIN_FLOW_SOL / 4n;
          if (!breakout && !dip) continue;
          const score = breakout ? dominance + priceMove * 4 : 2 + dropFromPeak * 6;
          candidates.push({ mint, score });
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const { mint } of candidates) {
          if (committed >= MAX_OPEN) break;
          const cap = state.maxBuyLamports(mint);
          const size = cap < TICKET ? cap : TICKET;
          if (size < MIN_TICKET || size > freeCash) continue;
          committed += 1;
          attempted.add(mint);
          tradeCount.set(mint, (tradeCount.get(mint) ?? 0) + 1);
          held.set(mint, { openedSlot: slot, kind: 'ticket', peakRatio: 1, exiting: false });
          orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIP_BPS });
        }
      }

      // --- guardrail probes, paced -------------------------------------------
      const covered = completed.size + held.size;
      const due = Math.min(TARGET_COINS, Math.floor((elapsed / (WINDOW_SLOTS * 0.85)) * TARGET_COINS) + 2);
      if (
        covered < TARGET_COINS &&
        covered < due &&
        slot - lastProbeSlot >= 120 &&
        committed < MAX_OPEN + 2 &&
        freeCash > PROBE_SIZE * 4n
      ) {
        let best: Pubkey | null = null;
        let bestReal = PROBE_MIN_REAL;
        for (const curve of state.curves.values()) {
          if (curve.complete || held.has(curve.mint) || attempted.has(curve.mint)) continue;
          if (pendingMints.has(curve.mint)) continue;
          if (slot - curve.reserves_slot > 50) continue;
          if (curve.real_quote_reserves > bestReal) {
            bestReal = curve.real_quote_reserves;
            best = curve.mint;
          }
        }
        if (best !== null && state.maxBuyLamports(best) >= PROBE_SIZE) {
          lastProbeSlot = slot;
          attempted.add(best);
          held.set(best, { openedSlot: slot, kind: 'probe', peakRatio: 1, exiting: false });
          orders.push({ side: 'buy', mint: best, quote_lamports: PROBE_SIZE, max_slippage_bps: BUY_SLIP_BPS });
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
