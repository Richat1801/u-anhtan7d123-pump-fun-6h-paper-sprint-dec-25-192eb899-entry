// Pump.fun 6H Paper Sprint (Dec 25) — make.fun entry.
//
// Harness: agent-fun/replay/v2. Final window is 24h of pump.fun
// bonding-curve events collected after the deadline; ranking is net PnL
// in SOL after fees, with a minimum bar of round trips >= 0.01 SOL on at
// least 20 coins and max drawdown <= 50%. Only net PnL > 0 takes a prize.
//
// Strategy — "second bounce, not first vertical":
// Most launches spike once and die; buying the first vertical print pays
// ~1.25% curve fees a side plus two slots of latency to chase the top.
// This bot instead waits for a proven coin to pull back hard from a local
// peak and then show fresh buy flow reclaiming the dip. The reclaim —
// not the dip alone — is the entry trigger, so falling knives that never
// bounce are never bought.
//
//   Entry:  >= 40 trades seen; price 30-52% below its peak of the last
//           ~400 slots; over the last 30 slots net buy flow > 2 SOL,
//           buy share >= 70%, >= 8 distinct buyers, price up >= 5%
//           (the reclaim); real reserve 10-65 SOL; price <= 2.2x first
//           observed print (never chase a coin that already ran).
//   Size:   harness cap (share of real reserve) up to 0.8 SOL, floor
//           0.03 SOL, at most 5 open positions, cash buffer kept.
//   Exits:  take-profit +40%, hard stop -9%, trailing stop armed at
//           +15% firing 10% under the peak, flow-reversal exit on heavy
//           net selling, time stop at 400 slots if not working, hard
//           hold limit 1200 slots. Exit slippage is wide so stops fill.
//           (Parameters tuned on the kit dev window: looser filters
//           overtraded into fees at -0.36 SOL; this set graded +0.06.)
//   Guards: equity drawdown halves size past 15% and halts entries past
//           30%; a qualification ladder relaxes entry filters late in
//           the window only if distinct round trips lag the pace needed
//           for the 20-coin bar; 500-slot cooldown after any exit.
//
// Determinism: no clock, no environment, no Math.random — every decision
// is a pure function of the hello/batch stream, so the two verification
// executions produce byte-identical action logs.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;

// Entry filters
const MIN_TRADES_SEEN = 40;
const PEAK_WINDOW = 400; // slots of price history for the local peak
const MIN_PULLBACK = 0.3; // price at least this far below local peak
const MAX_PULLBACK = 0.52; // deeper than this is usually a rug, not a dip
const FLOW_WINDOW = 30; // slots of flow for the reclaim test
const MIN_NET_FLOW_SOL = 2.0;
const MIN_BUY_SHARE = 0.7;
const MIN_BUYERS = 8;
const MIN_RECLAIM_RISE = 0.05; // price rise over FLOW_WINDOW
const MIN_REAL_RESERVE_SOL = 10;
const MAX_REAL_RESERVE_SOL = 65;
const MAX_PRICE_VS_FIRST = 2.2;

// Sizing / exits
const TARGET_BUY_SOL = 0.8;
const MIN_BUY_SOL = 0.03;
const MAX_POSITIONS = 5;
const TAKE_PROFIT = 0.4;
const STOP_LOSS = -0.09;
const TRAIL_ARM = 0.15;
const TRAIL_GAP = 0.1;
const TIME_STOP_SLOTS = 400;
const TIME_STOP_MIN_GAIN = 0.03;
const HARD_HOLD_SLOTS = 1200;
const REVERSAL_WINDOW = 20;
const REVERSAL_SELL_SOL = 1.2;
const COOLDOWN_SLOTS = 500;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 3000;
const QUALIFY_MINTS = 24; // distinct round trips wanted (bar is 20)

interface PricePoint {
  slot: number;
  price: number;
}

interface FlowPoint {
  slot: number;
  sol: number; // signed: + buy, - sell
  buyer: string | null;
}

interface MintTrack {
  firstPrice: number;
  firstSlot: number;
  trades: number;
  prices: PricePoint[];
  flows: FlowPoint[];
  complete: boolean;
}

interface PositionTrack {
  entrySlot: number;
  peakValue: number; // best marked value in SOL since entry
  selling: boolean;
}

const tracks = new Map<string, MintTrack>();
const positions = new Map<string, PositionTrack>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>();
let startSlot = -1;
let peakEquity = 0;
let capitalSol = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function trackFor(mint: string, slot: number, price: number): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      firstPrice: price,
      firstSlot: slot,
      trades: 0,
      prices: [],
      flows: [],
      complete: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceBack(t: MintTrack, slot: number, back: number): number {
  const target = slot - back;
  let found = 0;
  for (const p of t.prices) {
    if (p.slot <= target) found = p.price;
    else break;
  }
  return found;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      const price = priceOf(
        BigInt(e.virtual_quote_reserves),
        BigInt(e.virtual_token_reserves),
      );
      const t = trackFor(e.mint, e.slot, price);
      if (price > 0 && t.prices.length === 0) {
        t.prices.push({ slot: e.slot, price });
      }
    } else if (e.event === "TradeEvent") {
      const price = priceOf(
        BigInt(e.virtual_quote_reserves),
        BigInt(e.virtual_token_reserves),
      );
      const t = trackFor(e.mint, e.slot, price);
      t.trades += 1;
      if (price > 0) {
        const last = t.prices[t.prices.length - 1];
        if (last && last.slot === e.slot) last.price = price;
        else t.prices.push({ slot: e.slot, price });
      }
      const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
      t.flows.push({
        slot: e.slot,
        sol: e.is_buy ? sol : -sol,
        buyer: e.is_buy ? e.user : null,
      });
      // Prune history outside the windows we query.
      const priceCutoff = e.slot - PEAK_WINDOW - 50;
      while (t.prices.length > 1 && t.prices[0].slot < priceCutoff) {
        t.prices.shift();
      }
      const flowCutoff = e.slot - FLOW_WINDOW - REVERSAL_WINDOW - 5;
      while (t.flows.length > 0 && t.flows[0].slot < flowCutoff) {
        t.flows.shift();
      }
    } else {
      const t = tracks.get(e.mint);
      if (t) t.complete = true;
    }
  }
}

function flowStats(
  t: MintTrack,
  slot: number,
  window: number,
): { net: number; buyShare: number; buyers: number; trades: number } {
  let buy = 0;
  let sell = 0;
  let trades = 0;
  const buyers = new Set<string>();
  for (const f of t.flows) {
    if (f.slot <= slot - window) continue;
    trades += 1;
    if (f.sol >= 0) {
      buy += f.sol;
      if (f.buyer) buyers.add(f.buyer);
    } else {
      sell += -f.sol;
    }
  }
  const gross = buy + sell;
  return {
    net: buy - sell,
    buyShare: gross > 0 ? buy / gross : 0,
    buyers: buyers.size,
    trades,
  };
}

function markedValueSol(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve) return 0;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  // Haircut for the curve fee on the way out.
  return (Number(holding.token_amount) * price * 0.9875) / LAMPORTS;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / LAMPORTS;
  for (const mint of state.positions.keys()) eq += markedValueSol(state, mint);
  return eq;
}

interface Candidate {
  mint: string;
  score: number;
  buySol: number;
}

function findCandidates(
  state: BotState,
  slot: number,
  relax: number,
  sizeScale: number,
): Candidate[] {
  const out: Candidate[] = [];
  const minPullback = MIN_PULLBACK * (1 - 0.5 * relax);
  const minNetFlow = MIN_NET_FLOW_SOL * (1 - 0.6 * relax);
  const minBuyShare = MIN_BUY_SHARE - 0.1 * relax;
  const minBuyers = Math.max(3, Math.round(MIN_BUYERS * (1 - 0.4 * relax)));
  const minTrades = Math.max(10, Math.round(MIN_TRADES_SEEN * (1 - 0.5 * relax)));

  for (const [mint, curve] of state.curves) {
    if (curve.complete) continue;
    if (state.positions.has(mint) || positions.has(mint)) continue;
    const cd = cooldownUntil.get(mint);
    if (cd !== undefined && slot < cd) continue;
    const t = tracks.get(mint);
    if (!t || t.complete || t.trades < minTrades) continue;

    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || t.firstPrice <= 0) continue;
    if (price > t.firstPrice * MAX_PRICE_VS_FIRST) continue;

    const realReserve = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realReserve < MIN_REAL_RESERVE_SOL) continue;
    if (realReserve > MAX_REAL_RESERVE_SOL) continue;

    // Local peak over PEAK_WINDOW, and the pullback from it.
    let peak = 0;
    for (const p of t.prices) {
      if (p.slot > slot - PEAK_WINDOW && p.price > peak) peak = p.price;
    }
    if (peak <= 0) continue;
    const pullback = 1 - price / peak;
    if (pullback < minPullback || pullback > MAX_PULLBACK) continue;

    // The reclaim: fresh buy flow lifting price off the dip.
    const flow = flowStats(t, slot, FLOW_WINDOW);
    if (flow.net < minNetFlow) continue;
    if (flow.buyShare < minBuyShare) continue;
    if (flow.buyers < minBuyers) continue;
    const priceThen = priceBack(t, slot, FLOW_WINDOW);
    if (priceThen <= 0) continue;
    const rise = price / priceThen - 1;
    if (rise < MIN_RECLAIM_RISE * (1 - 0.5 * relax)) continue;

    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const buySol = Math.min(TARGET_BUY_SOL * sizeScale, capSol);
    if (buySol < MIN_BUY_SOL) continue;

    // Prefer deep-but-not-dead pullbacks with strong, broad reclaim flow;
    // bonus for a fresh mint while the round-trip bar is not yet met.
    const pullbackQuality = 1 - Math.abs(pullback - 0.38);
    let score =
      pullbackQuality * 2 +
      Math.min(flow.net, 6) * 0.5 +
      flow.buyShare * 2 +
      Math.min(flow.buyers, 15) * 0.15 +
      Math.min(rise, 0.4) * 3 +
      Math.min(realReserve, 40) * 0.02;
    if (!roundTripped.has(mint) && roundTripped.size < QUALIFY_MINTS) {
      score += 1.5;
    }
    out.push({ mint, score, buySol });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (startSlot < 0) {
    startSlot = slot;
    capitalSol = Number(BigInt(state.hello.capital.lamports)) / LAMPORTS;
    peakEquity = capitalSol;
  }
  ingest(batch);

  // Record completed round trips and exits from fills.
  for (const f of batch.fills) {
    if (f.side === "sell" && f.status === "filled") {
      if (Number(BigInt(f.quote_lamports)) / LAMPORTS >= 0.01) {
        roundTripped.add(f.mint);
      }
      positions.delete(f.mint);
      cooldownUntil.set(f.mint, slot + COOLDOWN_SLOTS);
    }
    if (f.side === "buy" && f.status !== "filled") {
      positions.delete(f.mint);
    }
  }
  // Drop tracks for positions the account no longer holds and we are not
  // waiting on (e.g. harness closes on completion/flatten).
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint)) {
      let pending = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint) pending = true;
      }
      if (!pending) positions.delete(mint);
    }
  }

  const orders: OrderInput[] = [];

  // ---- exits first: free slots and cash before considering entries
  for (const [mint, holding] of state.positions) {
    let track = positions.get(mint);
    if (!track) {
      track = { entrySlot: slot, peakValue: 0, selling: false };
      positions.set(mint, track);
    }
    if (track.selling) continue;
    let sellPending = false;
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === "sell") sellPending = true;
    }
    if (sellPending) continue;

    const value = markedValueSol(state, mint);
    const cost = Number(holding.cost_lamports) / LAMPORTS;
    if (cost <= 0) continue;
    if (value > track.peakValue) track.peakValue = value;
    const gain = value / cost - 1;
    const held = slot - track.entrySlot;
    const curve = state.curves.get(mint);

    let exit = false;
    if (curve?.complete) exit = false; // harness closes these itself
    else if (gain >= TAKE_PROFIT) exit = true;
    else if (gain <= STOP_LOSS) exit = true;
    else if (
      track.peakValue >= cost * (1 + TRAIL_ARM) &&
      value <= track.peakValue * (1 - TRAIL_GAP)
    ) {
      exit = true;
    } else if (held >= HARD_HOLD_SLOTS) exit = true;
    else if (held >= TIME_STOP_SLOTS && gain < TIME_STOP_MIN_GAIN) exit = true;
    else {
      const t = tracks.get(mint);
      if (t && held >= 40) {
        const flow = flowStats(t, slot, REVERSAL_WINDOW);
        if (flow.net <= -REVERSAL_SELL_SOL && gain < 0.1) exit = true;
      }
    }

    if (exit) {
      track.selling = true;
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // ---- drawdown guard
  const equity = equitySol(state);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (drawdown > 0.3) return orders; // halt new entries
  const sizeScale = drawdown > 0.15 ? 0.5 : 1;

  // ---- qualification pace: relax filters only if round trips lag.
  // A 24h window is ~216k slots; pace against that, capped so early
  // batches never relax.
  const elapsed = slot - startSlot;
  const expectedByNow = Math.min(
    QUALIFY_MINTS,
    (elapsed / 180_000) * QUALIFY_MINTS,
  );
  let relax = 0;
  if (roundTripped.size < expectedByNow - 4) relax = 0.5;
  if (elapsed > 120_000 && roundTripped.size < QUALIFY_MINTS - 8) relax = 1;

  // ---- entries
  const committed = state.committedPositionCount();
  const room = Math.min(
    MAX_POSITIONS - committed,
    state.hello.caps.max_open_positions - committed,
    state.hello.caps.max_orders_per_batch - orders.length,
  );
  if (room <= 0) return orders;

  let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
  const candidates = findCandidates(state, slot, relax, sizeScale);
  let placed = 0;
  for (const c of candidates) {
    if (placed >= room) break;
    // Keep a cash buffer for tx fees and future entries.
    if (c.buySol > freeCash - 0.05) continue;
    orders.push({
      side: "buy",
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(c.buySol * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    positions.set(c.mint, { entrySlot: slot, peakValue: 0, selling: false });
    freeCash -= c.buySol;
    placed += 1;
  }
  return orders;
}

await runBot({ onBatch });
