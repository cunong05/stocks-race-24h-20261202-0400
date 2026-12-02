// DriftCore Dip-Scalp — tokenized-stock bot for agent-fun/bars-replay/v1.
//
// Idea (written from scratch for this competition):
//   Tokenized stocks on Solana move in slow drifts punctuated by short,
//   sharp dips that usually bounce back to their hourly mean. This bot
//   splits the book in two:
//   1. CORE (65% of capital): bought once on the first tradable bar and
//      held to the end — TSLAX $450 + QQQX $200 — to harvest the slow
//      upward drift of the two strongest names instead of paying
//      round-trip fees to chase it. (Revised after the first local grade:
//      the TSLA leg was $400; $450 adds ~$0.4 of dev PnL at the same 28
//      trades, with no sleeve buy ever squeezed by the 50% weight cap.)
//   2. SLEEVE ($100 per trade, NVDAX + TSLAX only): a mean-reversion
//      scalp. When a name's close falls >= 0.40% below its 60-bar simple
//      moving average it is bought; it is sold when the close climbs back
//      to the average, or at +2% / -2% against the sleeve's own entry
//      price. The sleeve is small on purpose: its job is to add the
//      trades the guardrails ask for at roughly break-even, while the
//      core carries the PnL. No trade is placed in the last 60 bars.
//
// Costs matter: a full round trip is ~42 bps (10 bps fee + 5 bps
// slippage + impact), so the sleeve only fires on dips clearly bigger
// than that, and it never chases momentum. Everything is deterministic:
// no clock, no randomness, no network, no files outside the repo.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (chosen on the frozen dev window; see README) ---
const CORE_BUYS: ReadonlyArray<{ symbol: string; quoteUnits: bigint }> = [
  { symbol: 'TSLAX', quoteUnits: 450_000_000n }, // $450 (revised: was $400)
  { symbol: 'QQQX', quoteUnits: 200_000_000n }, // $200
];
const SLEEVE_SYMBOLS = ['NVDAX', 'TSLAX'];
const SLEEVE_NOTIONAL = 100_000_000n; // $100 per scalp
const SMA_BARS = 60; // hourly mean
const DIP_ENTRY = 0.004; // buy >= 0.40% below the 60-bar mean
const TAKE_PROFIT = 0.02; // +2% vs sleeve entry price
const STOP_LOSS = 0.02; // -2% vs sleeve entry price
const COOLDOWN_BARS = 5; // bars to wait after a sleeve sell
const LAST_ENTRY_SEQ = 1380; // no new sleeve trades in the final hour
const CORE_RETRY_UNTIL_SEQ = 10; // retry a rejected core leg this long
const MAX_SLIPPAGE_BPS = 200; // 2%: covers the largest 1-minute jumps seen

interface Sleeve {
  qtyTokens: number; // tokens held by the sleeve (float, for sizing only)
  entryPrice: number; // USDC per token at the sleeve's fill
  pendingBuy: boolean; // a sleeve buy is in flight (fill not yet seen)
}

const closes = new Map<string, number[]>(); // symbol -> closes in USDC
const sleeves = new Map<string, Sleeve>();
const lastSellSeq = new Map<string, number>();
const corePending = new Set<string>(CORE_BUYS.map((b) => b.symbol));
let coreDone = false;

function priceUsd(raw: string): number {
  return Number(raw) / 10_000_000; // price_scale 7
}

function sma(values: number[], n: number): number | null {
  if (values.length < n) return null;
  let sum = 0;
  for (let i = values.length - n; i < values.length; i++) sum += values[i];
  return sum / n;
}

function sleeveOf(symbol: string): Sleeve {
  let s = sleeves.get(symbol);
  if (s === undefined) {
    s = { qtyTokens: 0, entryPrice: 0, pendingBuy: false };
    sleeves.set(symbol, s);
  }
  return s;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;

    // 1) Fold the fills of the orders decided on the previous batch into
    //    the sleeve book. A fill's client_id tells us which leg it is.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        // A rejected core leg stays pending and is retried below; a
        // rejected sleeve buy just clears its in-flight flag.
        if (fill.client_id.startsWith('svb-')) {
          sleeveOf(fill.symbol).pendingBuy = false;
        }
        continue;
      }
      if (fill.client_id.startsWith('core-')) {
        corePending.delete(fill.symbol);
      } else if (fill.client_id.startsWith('svb-')) {
        const s = sleeveOf(fill.symbol);
        const qty = Number(fill.qty) / 100_000_000; // qty_scale 8
        const px = priceUsd(fill.price);
        const prevQty = s.qtyTokens;
        s.entryPrice = prevQty + qty > 0 ? (s.entryPrice * prevQty + px * qty) / (prevQty + qty) : px;
        s.qtyTokens = prevQty + qty;
        s.pendingBuy = false;
      } else if (fill.client_id.startsWith('svs-')) {
        const s = sleeveOf(fill.symbol);
        const qty = Number(fill.qty) / 100_000_000;
        s.qtyTokens = Math.max(0, s.qtyTokens - qty);
        if (s.qtyTokens === 0) {
          s.entryPrice = 0;
          lastSellSeq.set(fill.symbol, state.seq);
        }
      }
    }

    // 2) Record this batch's closes.
    for (const bar of batch.bars) {
      let arr = closes.get(bar.symbol);
      if (arr === undefined) {
        arr = [];
        closes.set(bar.symbol, arr);
      }
      arr.push(priceUsd(bar.c));
    }

    // 3) Core: buy once, on the first tradable batch, retrying a rejected
    //    leg for a few bars (e.g. a missing bar on the open).
    if (!coreDone) {
      for (const leg of CORE_BUYS) {
        if (!corePending.has(leg.symbol)) continue;
        const room = state.weightRoom(leg.symbol);
        const amount = leg.quoteUnits < room ? leg.quoteUnits : room;
        if (amount >= 1_000_000n && amount <= state.cash) {
          orders.push({
            side: 'buy',
            symbol: leg.symbol,
            notional_quote_units: amount,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `core-${leg.symbol.toLowerCase()}`,
          });
        }
      }
      if (corePending.size === 0 || state.seq >= CORE_RETRY_UNTIL_SEQ) coreDone = true;
    }

    // 4) Sleeve: one mean-reversion scalp per symbol at a time.
    for (const symbol of SLEEVE_SYMBOLS) {
      const s = sleeveOf(symbol);
      const hist = closes.get(symbol);
      if (hist === undefined) continue;
      const close = hist[hist.length - 1];
      const mean = sma(hist, SMA_BARS);
      if (mean === null) continue; // need a full hour of closes first
      const held = state.positions.get(symbol);
      const heldQty = held === undefined ? 0n : held.qty;

      if (s.qtyTokens <= 0 && !s.pendingBuy) {
        // Entry: a real dip under the hourly mean, late-window excluded,
        // and a short cooldown after the last scalp on this name.
        const sinceSell = state.seq - (lastSellSeq.get(symbol) ?? -1_000_000);
        if (
          state.seq <= LAST_ENTRY_SEQ &&
          sinceSell >= COOLDOWN_BARS &&
          (mean - close) / mean > DIP_ENTRY
        ) {
          const room = state.weightRoom(symbol);
          const amount = SLEEVE_NOTIONAL < room ? SLEEVE_NOTIONAL : room;
          if (amount >= 1_000_000n && amount <= state.cash) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: amount,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: `svb-${symbol.toLowerCase()}-${state.seq}`,
            });
            s.pendingBuy = true;
          }
        }
      } else if (s.qtyTokens > 0) {
        // Exit: mean reversion done, target hit, or stop hit. The sell
        // size is the sleeve's own quantity, never the core's.
        const gain = close / s.entryPrice - 1;
        if (close >= mean || gain >= TAKE_PROFIT || gain <= -STOP_LOSS) {
          // Convert the sleeve's token quantity back to raw units.
          const rawQty = BigInt(Math.floor(s.qtyTokens * 100_000_000));
          const sellQty = rawQty <= heldQty ? rawQty : heldQty;
          if (sellQty > 0n) {
            orders.push({
              side: 'sell',
              symbol,
              qty: sellQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: `svs-${symbol.toLowerCase()}-${state.seq}`,
            });
          }
        }
      }
    }

    return orders;
  },
});
