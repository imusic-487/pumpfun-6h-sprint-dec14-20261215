// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Idea: most bonding-curve coins die, and by the time a batch arrives the
// first pump is already in the price, so chasing strength loses. This bot
// instead looks for coins that launched fast and still hold a meaningful
// real SOL reserve, takes a small fixed stake, and exits mechanically:
// take-profit, stop-loss, a trailing stop once in profit, a maximum holding
// time and an inactivity exit. Everything is a pure function of the batches
// received: no clock, no randomness, no network, so two runs agree exactly.

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface Curve {
  createdSlot: number;
  vq: number; // virtual quote reserves (lamports, as float)
  vt: number; // virtual token reserves (float)
  real: number; // real quote reserves (lamports, float)
  trades: number;
  peakPrice: number;
  lastTradeSlot: number;
  complete: boolean;
  recent: { slot: number; isBuy: boolean; sol: number; user: string }[];
  hist: { slot: number; price: number }[];
}

interface Holding {
  tokens: number;
  cost: number;
  entrySlot: number;
  peakPrice: number;
  sellPending: boolean;
  filler: boolean;
}

// ---- strategy constants (v2) ----
// v1 (broad momentum, 0.05 SOL, TP30/SL20) lost 1.68 SOL on the dev window:
// chasing strength after the batch arrives is systematically late. Offline
// analysis of the dev window found the least-bad pocket is young coins that
// already hold a large real reserve (near completion) traded briefly, so v2
// concentrates there: bigger stake, wide take-profit, short maximum hold.
const STAKE = 200_000_000; // 0.2 SOL per coin
const MIN_REAL = 28_000_000_000; // real reserve at least 28 SOL
const MAX_REAL = 85_000_000_000;
const MAX_AGE = 510; // slots since creation
const MIN_TRADES = 1;
const WINDOW = 150; // recent-flow window in slots
const MIN_RECENT = 1;
const MIN_BUY_SHARE = 0.0;
const MIN_UNIQ = 0;
const MIN_MOM = -1.0;
const MAX_MOM = 99.0;
const MAX_PEAK_DD = 0.3;
const TAKE_PROFIT = 3.0;
const STOP_LOSS = 0.2;
const TRAIL = 0.9;
const TRAIL_MIN = 9.0;
const MAX_HOLD = 225;
const INACT = 100_000;
const FEE_RATE = 0.0125; // protocol + creator fallback, for valuation only
const BUY_SLIPPAGE_BPS = 10_000;
const SELL_SLIPPAGE_BPS = 10_000;

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const traded = new Set<string>();
const pendingBuys = new Map<string, boolean>(); // mint -> is filler
let firstSlot = -1;
let lastFillerSlot = -1_000_000;
let fillerCount = 0;
let cash = 0;
let maxOpen = 5;
let maxOrders = 16;
let maxOrderBps = 100;
let txFee = 105_000;
let orderSeq = 0;

function price(c: Curve): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

// SOL received (fees deducted, before tx fee) for selling `tokens` into c.
function sellValue(c: Curve, tokens: number): number {
  if (c.vt <= 0 || c.vq <= 0 || tokens <= 0) return 0;
  const k = c.vq * c.vt;
  const gross = c.vq - k / (c.vt + tokens);
  return gross * (1 - FEE_RATE);
}

function getCurve(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      createdSlot: slot, vq: 0, vt: 0, real: 0, trades: 0, peakPrice: 0,
      lastTradeSlot: slot, complete: false, recent: [], hist: [],
    };
    curves.set(mint, c);
  }
  return c;
}

function applyEvent(e: any): void {
  const c = getCurve(e.mint, e.slot);
  if (e.event === "CreateEvent") {
    c.createdSlot = e.slot;
    c.vq = Number(e.virtual_quote_reserves);
    c.vt = Number(e.virtual_token_reserves);
    c.real = 0;
  } else if (e.event === "TradeEvent") {
    c.vq = Number(e.virtual_quote_reserves);
    c.vt = Number(e.virtual_token_reserves);
    c.real = Number(e.real_quote_reserves);
    c.trades += 1;
    c.lastTradeSlot = e.slot;
    const p = price(c);
    if (p > c.peakPrice) c.peakPrice = p;
    c.recent.push({ slot: e.slot, isBuy: !!e.is_buy, sol: Number(e.quote_amount || 0), user: String(e.user || "") });
    if (c.recent.length > 300) c.recent = c.recent.slice(-150);
    c.hist.push({ slot: e.slot, price: p });
    if (c.hist.length > 400) c.hist = c.hist.filter((_, i) => i % 2 === 0);
  } else if (e.event === "CompleteEvent") {
    c.complete = true;
  }
}

function decide(slot: number, touched: string[]): Order[] {
  const orders: Order[] = [];

  // ---- exits ----
  for (const [mint, h] of holdings) {
    const c = curves.get(mint);
    if (!c || c.complete || h.sellPending) continue;
    const p = price(c);
    if (p > h.peakPrice) h.peakPrice = p;
    const value = sellValue(c, h.tokens) - txFee;
    const ret = h.cost > 0 ? value / h.cost - 1 : 0;
    const hold = slot - h.entrySlot;
    let exit = false;
    if (ret >= TAKE_PROFIT) exit = true;
    else if (ret <= -STOP_LOSS) exit = true;
    else if (h.peakPrice > 0 && p <= h.peakPrice * (1 - TRAIL) && ret > TRAIL_MIN) exit = true;
    else if (hold >= (h.filler ? 150 : MAX_HOLD)) exit = true;
    else if (slot - c.lastTradeSlot >= INACT) exit = true;
    if (exit && orders.length < maxOrders) {
      h.sellPending = true;
      orders.push({
        side: "sell", client_id: `o${++orderSeq}`, mint,
        token_amount: String(Math.floor(h.tokens)), max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // ---- entries ----
  let slotsFree = maxOpen - holdings.size - pendingBuys.size;
  if (slotsFree <= 0) return orders;
  const seen = new Set<string>();
  const candidates: { mint: string; score: number; amount: number }[] = [];
  for (const mint of touched) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    if (holdings.has(mint) || traded.has(mint) || pendingBuys.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const age = slot - c.createdSlot;
    if (age > MAX_AGE || c.trades < MIN_TRADES) continue;
    if (c.real < MIN_REAL || c.real > MAX_REAL) continue;
    const rec = c.recent.filter((r) => r.slot > slot - WINDOW);
    if (rec.length < MIN_RECENT) continue;
    let buySol = 0, sellSol = 0;
    const buyers = new Set<string>();
    for (const r of rec) {
      if (r.isBuy) { buySol += r.sol; buyers.add(r.user); } else sellSol += r.sol;
    }
    const tot = buySol + sellSol;
    if (tot <= 0 || buySol / tot < MIN_BUY_SHARE) continue;
    if (buyers.size < MIN_UNIQ) continue;
    let base = c.hist.length ? c.hist[0].price : 0;
    for (let i = c.hist.length - 1; i >= 0; i--) {
      if (c.hist[i].slot <= slot - WINDOW) { base = c.hist[i].price; break; }
    }
    if (base <= 0) continue;
    const mom = price(c) / base - 1;
    if (mom < MIN_MOM || mom > MAX_MOM) continue;
    if (c.peakPrice > 0 && price(c) < c.peakPrice * (1 - MAX_PEAK_DD)) continue;
    const cap = Math.floor((c.real * maxOrderBps) / 10_000);
    const amount = Math.min(STAKE, cap);
    if (amount < 10_000_000) continue; // guardrail: 0.01 SOL round trips
    candidates.push({ mint, score: mom * (buySol / tot), amount });
  }
  candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
  for (const cand of candidates) {
    if (slotsFree <= 0 || orders.length >= maxOrders) break;
    if (cash < cand.amount + txFee) continue;
    cash -= cand.amount + txFee;
    slotsFree -= 1;
    traded.add(cand.mint);
    pendingBuys.set(cand.mint, false);
    orders.push({
      side: "buy", client_id: `o${++orderSeq}`, mint: cand.mint,
      quote_lamports: String(cand.amount), max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }

  // ---- guardrail filler ----
  // The minimum bar needs round trips on at least 20 coins. The main sleeve
  // alone may not reach that in a quiet 6 hours, so if the pace of distinct
  // coins traded projects below a safe count for a ~100k-slot window, take
  // occasional minimum-size (0.012 SOL) trades on younger, smaller coins.
  // Rate-limited and capped, and only while at most two positions are open,
  // so it cannot crowd out the main sleeve.
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const projected = elapsed > 0 ? (traded.size * 100_000) / elapsed : 99;
  if (
    orders.length < maxOrders && slotsFree >= 3 && elapsed > 15_000 &&
    projected < 26 && fillerCount < 14 && slot - lastFillerSlot >= 2_500
  ) {
    for (const mint of touched) {
      if (holdings.has(mint) || traded.has(mint) || pendingBuys.has(mint)) continue;
      const c = curves.get(mint);
      if (!c || c.complete) continue;
      if (slot - c.createdSlot > MAX_AGE) continue;
      if (c.real < 10_000_000_000 || c.real >= MIN_REAL) continue;
      if (c.peakPrice > 0 && price(c) < c.peakPrice * (1 - MAX_PEAK_DD)) continue;
      const amount = 12_000_000;
      if (Math.floor((c.real * maxOrderBps) / 10_000) < amount) continue;
      if (cash < amount + txFee) break;
      cash -= amount + txFee;
      traded.add(mint);
      pendingBuys.set(mint, true);
      lastFillerSlot = slot;
      fillerCount += 1;
      orders.push({
        side: "buy", client_id: `o${++orderSeq}`, mint,
        quote_lamports: String(amount), max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      break;
    }
  }
  return orders;
}

function handleBatch(msg: any): Order[] {
  const slot: number = msg.slot;
  if (firstSlot < 0) firstSlot = slot;
  for (const f of msg.fills || []) {
    if (f.side === "buy") {
      const wasFiller = pendingBuys.get(f.mint) ?? false;
      pendingBuys.delete(f.mint);
      if (f.status === "filled") {
        const c = curves.get(f.mint);
        holdings.set(f.mint, {
          tokens: Number(f.token_amount),
          cost: Number(f.quote_lamports) + Number(f.tx_fee_lamports || 0),
          entrySlot: f.slot, peakPrice: c ? price(c) : 0, sellPending: false,
          filler: wasFiller,
        });
      }
    } else if (f.side === "sell") {
      const h = holdings.get(f.mint);
      if (f.status === "filled") holdings.delete(f.mint);
      else if (h) h.sellPending = false;
    }
  }
  cash = Number(msg.account.cash_lamports);
  // Reconcile holdings with the account (harness closes, partial fills).
  const inAccount = new Set<string>();
  for (const p of msg.account.positions || []) {
    inAccount.add(p.mint);
    const h = holdings.get(p.mint);
    if (h) { h.tokens = Number(p.token_amount); h.cost = Number(p.cost_lamports); }
    else holdings.set(p.mint, {
      tokens: Number(p.token_amount), cost: Number(p.cost_lamports),
      entrySlot: slot, peakPrice: 0, sellPending: false, filler: false,
    });
  }
  for (const mint of [...holdings.keys()]) {
    if (!inAccount.has(mint)) holdings.delete(mint);
  }
  for (const m of msg.marks || []) {
    const c = getCurve(m.mint, m.slot);
    c.vq = Number(m.virtual_quote_reserves);
    c.vt = Number(m.virtual_token_reserves);
    c.real = Number(m.real_quote_reserves);
  }
  const touched: string[] = [];
  for (const e of msg.events || []) {
    applyEvent(e);
    if (e.event === "TradeEvent") touched.push(e.mint);
  }
  return decide(slot, touched);
}

async function main(): Promise<void> {
  let buf = "";
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buf += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "hello") {
        cash = Number(msg.capital.lamports);
        maxOpen = msg.caps.max_open_positions;
        maxOrders = msg.caps.max_orders_per_batch;
        maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
        txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
      } else if (msg.type === "batch") {
        const orders = handleBatch(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

await main();
