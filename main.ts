// Pump.fun 6h paper replay bot (agent-fun/replay/v2), self-contained.
// Strategy: scalp very young coins showing broad distinct-wallet buy flow
// with low sell pressure and a creator who has not sold. Quick exits:
// take-profit, trailing stop, hard stop, time stop, creator-sell and
// flow-reversal exits. One attempt per mint, at most 5 open positions.
// Deterministic: decisions use only message data (block_time, slot).

import { createInterface } from "node:readline";

const LAMPORTS = 1e9;

// ---- tunables ----
const AGE_MIN_S = 5;
const AGE_MAX_S = 300;
const MIN_BUYERS = 20;
const MAX_SELL_RATIO = 0.15; // cumulative sell SOL / buy SOL
const MIN_REAL_SOL = 6; // real reserves, SOL
const MAX_REAL_SOL = 80;
const TARGET_SIZE_SOL = 0.25;
const MIN_SIZE_SOL = 0.04;
const SIZE_RESERVE_FRAC = 0.0085; // stay under the 1%-of-real-reserve cap
const TAKE_PROFIT = 0.08; // estimated net return
const TRAIL_ARM = 0.05;
const TRAIL_GIVEBACK = 0.03;
const HARD_STOP = -0.06;
const TIME_STOP_S = 45;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;
const MAX_POSITIONS = 5;
// pace guard: aim for >=20 distinct mints inside a 6h final window
const PACE_TARGET_MINTS = 22;
const PACE_WINDOW_S = 6 * 3600;

interface MintState {
  mint: string;
  creator: string;
  bornAt: number; // block_time seconds
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorSold: boolean;
  vSol: number; // virtual SOL reserves (SOL)
  vTok: number; // virtual token reserves (raw units)
  birthPrice: number; // vSol/vTok at creation
  realSol: number;
  lastTradeAt: number;
  recent: { t: number; sol: number; buy: boolean }[];
  tried: boolean;
}

interface Position {
  mint: string;
  tokens: number;
  costSol: number; // quote + fees actually paid
  entryAt: number;
  peakRet: number;
  sellPending: boolean;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const pendingBuys = new Set<string>();
const tradedMints = new Set<string>();
let firstTime = 0;
let now = 0;
let cashSol = 10;
let orderSeq = 0;

function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") return Number(v);
  return 0;
}

function getMint(mint: string): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint,
      creator: "",
      bornAt: now,
      buyers: new Set(),
      buySol: 0,
      sellSol: 0,
      creatorSold: false,
      vSol: 0,
      vTok: 0,
      birthPrice: 0,
      realSol: 0,
      lastTradeAt: now,
      recent: [],
      tried: false,
    };
    mints.set(mint, m);
  }
  return m;
}

function onEvent(ev: any): void {
  const t = num(ev.block_time) || now;
  if (t > now) now = t;
  if (ev.event === "CreateEvent") {
    const m = getMint(ev.mint);
    m.creator = ev.creator || ev.user || "";
    m.bornAt = t;
    m.vSol = num(ev.virtual_sol_reserves) / LAMPORTS;
    m.vTok = num(ev.virtual_token_reserves);
    if (m.vTok > 0) m.birthPrice = m.vSol / m.vTok;
    m.realSol = 0;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const m = getMint(ev.mint);
  if (!m.creator && ev.creator) m.creator = ev.creator;
  const sol = num(ev.sol_amount) / LAMPORTS;
  const isBuy = !!ev.is_buy;
  if (isBuy) {
    m.buySol += sol;
    if (m.buyers.size < 300) m.buyers.add(ev.user);
  } else {
    m.sellSol += sol;
    if (m.creator && ev.user === m.creator) m.creatorSold = true;
  }
  m.vSol = num(ev.virtual_sol_reserves) / LAMPORTS;
  m.vTok = num(ev.virtual_token_reserves);
  m.realSol = num(ev.real_sol_reserves) / LAMPORTS;
  m.lastTradeAt = t;
  m.recent.push({ t, sol, buy: isBuy });
  while (m.recent.length && m.recent[0].t < t - 90) m.recent.shift();
}

// estimated SOL proceeds of selling `tokens` now, after ~1.25% curve fees
function estProceeds(m: MintState, tokens: number): number {
  if (m.vTok <= 0 || tokens <= 0) return 0;
  const gross = (m.vSol * tokens) / (m.vTok + tokens);
  return gross * (1 - 0.0125);
}

function recentFlow(m: MintState, windowS: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const r of m.recent) {
    if (r.t < now - windowS) continue;
    if (r.buy) buy += r.sol;
    else sell += r.sol;
  }
  return { buy, sell };
}

function behindPace(): boolean {
  if (!firstTime) return false;
  const elapsed = now - firstTime;
  if (elapsed < 600) return false;
  const expected = (elapsed / PACE_WINDOW_S) * PACE_TARGET_MINTS;
  return tradedMints.size + positions.size < expected - 1;
}

function entryCandidates(): MintState[] {
  const loose = behindPace();
  const minBuyers = loose ? 8 : MIN_BUYERS;
  const maxAge = loose ? 1200 : AGE_MAX_S;
  const maxSellRatio = loose ? 0.45 : MAX_SELL_RATIO;
  const out: MintState[] = [];
  for (const m of mints.values()) {
    if (m.tried || positions.has(m.mint) || pendingBuys.has(m.mint)) continue;
    const age = now - m.bornAt;
    if (age < AGE_MIN_S || age > maxAge) continue;
    if (m.creatorSold) continue;
    if (m.buyers.size < minBuyers) continue;
    if (m.buySol <= 0 || m.sellSol > maxSellRatio * m.buySol) continue;
    if (m.realSol < MIN_REAL_SOL || m.realSol > MAX_REAL_SOL) continue;
    // do not chase a coin that already multiplied from its birth price
    if (m.birthPrice > 0 && m.vTok > 0 && m.vSol / m.vTok > 2.0 * m.birthPrice) continue;
    if (now - m.lastTradeAt > 20) continue; // flow must be live
    const flow = recentFlow(m, 30);
    if (flow.buy < 4 || flow.sell > 0.3 * flow.buy) continue;
    out.push(m);
  }
  // deterministic ranking: most distinct buyers, then most buy volume
  out.sort((a, b) => b.buyers.size - a.buyers.size || b.buySol - a.buySol || (a.mint < b.mint ? -1 : 1));
  return out;
}

function decide(): any[] {
  const orders: any[] = [];

  // exits first
  for (const pos of positions.values()) {
    if (pos.sellPending) continue;
    const m = mints.get(pos.mint);
    if (!m) continue;
    const ret = pos.costSol > 0 ? estProceeds(m, pos.tokens) / pos.costSol - 1 : 0;
    if (ret > pos.peakRet) pos.peakRet = ret;
    const held = now - pos.entryAt;
    const flow = recentFlow(m, 20);
    let exit = false;
    if (m.creatorSold) exit = true;
    else if (ret >= TAKE_PROFIT) exit = true;
    else if (ret <= HARD_STOP) exit = true;
    else if (pos.peakRet >= TRAIL_ARM && ret <= pos.peakRet - TRAIL_GIVEBACK) exit = true;
    else if (held >= TIME_STOP_S) exit = true;
    else if (held >= 20 && flow.sell > flow.buy && ret < 0) exit = true;
    if (exit && orders.length < 16) {
      pos.sellPending = true;
      orders.push({
        side: "sell",
        client_id: `s${++orderSeq}`,
        mint: pos.mint,
        token_amount: String(Math.floor(pos.tokens)),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // entries
  let slots = MAX_POSITIONS - positions.size - pendingBuys.size;
  if (slots > 0) {
    for (const m of entryCandidates()) {
      if (slots <= 0 || orders.length >= 16) break;
      const size = Math.min(TARGET_SIZE_SOL, SIZE_RESERVE_FRAC * m.realSol, cashSol * 0.5);
      if (size < MIN_SIZE_SOL) continue;
      m.tried = true;
      pendingBuys.add(m.mint);
      slots--;
      orders.push({
        side: "buy",
        client_id: `b${++orderSeq}`,
        mint: m.mint,
        quote_lamports: String(Math.floor(size * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function onFill(f: any): void {
  if (f.side === "buy") {
    pendingBuys.delete(f.mint);
    if (f.status === "filled") {
      tradedMints.add(f.mint);
      const cost =
        (num(f.quote_lamports) + num(f.fee_lamports) + num(f.tx_fee_lamports)) / LAMPORTS;
      positions.set(f.mint, {
        mint: f.mint,
        tokens: num(f.token_amount),
        costSol: cost,
        entryAt: now,
        peakRet: 0,
        sellPending: false,
      });
    }
  } else if (f.side === "sell") {
    const pos = positions.get(f.mint);
    if (f.status === "filled") {
      positions.delete(f.mint);
    } else if (pos) {
      pos.sellPending = false; // retry next batch
    }
  }
}

function prune(): void {
  if (mints.size < 4000) return;
  for (const [mint, m] of mints) {
    if (positions.has(mint) || pendingBuys.has(mint)) continue;
    if (now - m.bornAt > 1800) mints.delete(mint);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    cashSol = num(msg.capital?.lamports) / LAMPORTS || cashSol;
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;

  for (const ev of msg.events || []) onEvent(ev);
  for (const mark of msg.marks || []) {
    const m = getMint(mark.mint);
    m.vSol = num(mark.virtual_quote_reserves) / LAMPORTS;
    m.vTok = num(mark.virtual_token_reserves);
    m.realSol = num(mark.real_quote_reserves) / LAMPORTS;
  }
  for (const f of msg.fills || []) onFill(f);
  if (msg.account) {
    cashSol = num(msg.account.cash_lamports) / LAMPORTS;
    // reconcile token balances with the authoritative account view
    const seen = new Set<string>();
    for (const p of msg.account.positions || []) {
      seen.add(p.mint);
      const pos = positions.get(p.mint);
      if (pos) pos.tokens = num(p.token_amount);
    }
    for (const mint of [...positions.keys()]) {
      if (!seen.has(mint) && !pendingBuys.has(mint)) positions.delete(mint);
    }
  }
  if (!firstTime && now) firstTime = now;
  prune();

  const orders = decide();
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
});
