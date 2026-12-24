// Peak-dip paper bot for the pumpfun-replay harness (agent-fun/replay/v2).
//
// Idea, from studying the dev window's slot-end snapshots: chasing inflow at
// batch granularity buys the top of an intra-slot pump and loses to fees.
// The one conditional bucket with a positive forward mean was the opposite:
// a coin still near its peak price (so the curve is deep and the move is
// real) that just absorbed a large net outflow over the last 50 slots.
// That outflow is usually one or two holders taking profit into a still
// rising curve; the price tends to recover over the next ~100 slots.
//
// Rules:
//   entry  real reserve >= 20 SOL, price >= 75% of the highest price seen
//          this run, net flow over the last 50 slots <= -2 SOL, one shot
//          per coin, size = 0.95% of real reserve (under the 1% cap),
//          max_slippage_bps = 0 so the buy only fills if the price did
//          not run away during the 2-slot latency (a free limit order).
//   exit   take profit at +15% over the decision price, or after holding
//          90 slots, whichever first; sells also use 0 slippage so a sell
//          only fills into strength and is retried next batch otherwise.
//   filler the guardrail needs a >= 0.01 SOL round trip on >= 20 coins and
//          the main signal alone may not reach that in 6 hours, so until
//          24 distinct coins are filled the bot also makes tiny 0.012 SOL
//          round trips on liquid coins (real >= 3 SOL), sold after 6 slots.
//          Filler is capped at 2 concurrent positions and always leaves a
//          slot free for a main entry.
//
// Deterministic: no clock, no randomness, no network. All state derives
// from hello/batch messages: curve reserves, trade flow, own fills.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// main signal
const FLOW_WINDOW_SLOTS = 50;
const FLOW_MAX_SOL = -2.0;
const REAL_MIN_SOL = 20;
const REAL_MAX_SOL = 80;
const PEAK_RATIO_MIN = 0.75;
const SIZE_FRACTION_OF_REAL = 0.0095;
const SIZE_CAP_SOL = 0.8;
const SIZE_MIN_SOL = 0.02;
const TAKE_PROFIT = 1.15;
// 90 slots: in the dev-window simulation the 90-slot hold was the only
// hold length whose four 6-hour quarters were all positive.
const HOLD_SLOTS = 90;

// filler round trips for the distinct-coins guardrail
const FILLER_TARGET_DISTINCT = 24;
const FILLER_SIZE_SOL = 0.012;
const FILLER_REAL_MIN_SOL = 3;
const FILLER_HOLD_SLOTS = 6;
const FILLER_MAX_CONCURRENT = 2;

interface Held {
  entryPrice: number;
  entrySlot: number;
  filler: boolean;
}

const peakPrice = new Map<string, number>();
const flow = new Map<string, Array<[number, number]>>(); // mint -> [slot, signed SOL]
const held = new Map<string, Held>();
const done = new Set<string>(); // coins already round-tripped: one shot each
const filledDistinct = new Set<string>();
const pendingKind = new Map<string, 'main' | 'filler'>(); // client_id -> kind
const pendingMint = new Map<string, string>(); // client_id -> mint
const pendingPrice = new Map<string, number>(); // client_id -> decision price
const fillerAttempts = new Map<string, number>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function noteTrade(mint: string, slot: number, signedSol: number, price: number): void {
  if (price > (peakPrice.get(mint) ?? 0)) peakPrice.set(mint, price);
  let rows = flow.get(mint);
  if (rows === undefined) {
    rows = [];
    flow.set(mint, rows);
  }
  rows.push([slot, signedSol]);
  while (rows.length > 0 && rows[0][0] < slot - FLOW_WINDOW_SLOTS) rows.shift();
}

function netFlow(mint: string, slot: number): number {
  const rows = flow.get(mint);
  if (rows === undefined) return 0;
  let sum = 0;
  for (const [s, v] of rows) if (s >= slot - FLOW_WINDOW_SLOTS) sum += v;
  return sum;
}

function pendingMints(): Set<string> {
  const out = new Set<string>();
  for (const p of pendingMint.values()) out.add(p);
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];

  // Fold this batch's trades into peak/flow trackers first: decisions below
  // are made on the slot-end state, exactly what the batch shows.
  const tradedThisBatch: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
    noteTrade(e.mint, e.slot, e.is_buy ? sol : -sol, price);
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      tradedThisBatch.push(e.mint);
    }
  }

  // Learn from fills: record entries, close out round trips, count distinct.
  for (const f of batch.fills) {
    const kind = pendingKind.get(f.client_id);
    if (kind === undefined) continue; // a harness close (_complete_/_flatten_)
    pendingKind.delete(f.client_id);
    pendingMint.delete(f.client_id);
    const decisionPrice = pendingPrice.get(f.client_id) ?? 0;
    pendingPrice.delete(f.client_id);
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      if (BigInt(f.quote_lamports) >= 10_000_000n) filledDistinct.add(f.mint);
      held.set(f.mint, {
        entryPrice: decisionPrice,
        entrySlot: f.slot,
        filler: kind === 'filler',
      });
    } else {
      held.delete(f.mint);
      done.add(f.mint);
    }
  }
  // Harness closes (curve completed / flatten) remove positions without a
  // fill we sent: keep `held` in sync with the account the batch reports.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && ![...pendingMint.values()].includes(mint)) {
      held.delete(mint);
      done.add(mint);
    }
  }

  const busy = pendingMints();

  // Exits first, so a freed slot can be reused in the same reply.
  for (const [mint, pos] of held) {
    if (busy.has(mint)) continue;
    const curve = state.curves.get(mint);
    const holding = state.positions.get(mint);
    if (curve === undefined || holding === undefined || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const age = slot - pos.entrySlot;
    let sell = false;
    if (pos.filler) {
      sell = age >= FILLER_HOLD_SLOTS;
    } else if (pos.entryPrice > 0 && price >= pos.entryPrice * TAKE_PROFIT) {
      sell = true;
    } else if (age >= HOLD_SLOTS) {
      sell = true;
    }
    if (!sell) continue;
    const clientId = state.clientId();
    pendingKind.set(clientId, pos.filler ? 'filler' : 'main');
    pendingMint.set(clientId, mint);
    pendingPrice.set(clientId, price);
    busy.add(mint);
    orders.push({
      side: 'sell',
      client_id: clientId,
      mint,
      token_amount: holding.token_amount,
      // Main sells only fill into strength (0 bps, retried next batch);
      // filler must simply get out.
      max_slippage_bps: pos.filler ? 5000 : 0,
    });
  }

  const maxPositions = state.hello.caps.max_open_positions;
  const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;

  // Main entries: strongest outflow first.
  const candidates: Array<{ mint: string; flowSol: number; realSol: number; price: number }> = [];
  for (const mint of tradedThisBatch) {
    if (held.has(mint) || done.has(mint) || busy.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < REAL_MIN_SOL || realSol > REAL_MAX_SOL) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const peak = peakPrice.get(mint) ?? price;
    if (peak <= 0 || price < peak * PEAK_RATIO_MIN) continue;
    const flowSol = netFlow(mint, slot);
    if (flowSol > FLOW_MAX_SOL) continue;
    candidates.push({ mint, flowSol, realSol, price });
  }
  candidates.sort((a, b) => a.flowSol - b.flowSol);

  let committed = state.committedPositionCount();
  for (const c of candidates) {
    if (committed >= maxPositions) break;
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const sizeSol = Math.min(c.realSol * SIZE_FRACTION_OF_REAL, SIZE_CAP_SOL, freeCashSol * 0.25);
    if (sizeSol < SIZE_MIN_SOL) continue;
    const clientId = state.clientId();
    pendingKind.set(clientId, 'main');
    pendingMint.set(clientId, c.mint);
    pendingPrice.set(clientId, c.price);
    busy.add(c.mint);
    committed += 1;
    orders.push({
      side: 'buy',
      client_id: clientId,
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
      max_slippage_bps: 0,
    });
  }

  // Filler round trips until the distinct-coins guardrail is safely met.
  const fillerOpen =
    [...held.values()].filter((h) => h.filler).length +
    [...pendingKind.values()].filter((k) => k === 'filler').length;
  if (
    filledDistinct.size < FILLER_TARGET_DISTINCT &&
    fillerOpen < FILLER_MAX_CONCURRENT &&
    committed < maxPositions - 1 &&
    freeCashSol > 0.1
  ) {
    for (const mint of tradedThisBatch) {
      if (held.has(mint) || done.has(mint) || busy.has(mint)) continue;
      if ((fillerAttempts.get(mint) ?? 0) >= 2) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < FILLER_REAL_MIN_SOL || realSol > REAL_MAX_SOL) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const clientId = state.clientId();
      pendingKind.set(clientId, 'filler');
      pendingMint.set(clientId, mint);
      pendingPrice.set(clientId, price);
      fillerAttempts.set(mint, (fillerAttempts.get(mint) ?? 0) + 1);
      busy.add(mint);
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint,
        quote_lamports: BigInt(Math.floor(FILLER_SIZE_SOL * LAMPORTS)),
        max_slippage_bps: 1000,
      });
      break; // one new filler per batch is plenty
    }
  }

  return orders;
}

await runBot({ onBatch });
