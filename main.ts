// Crowd-dip ladder pyramid for the pump.fun 6h paper replay (agent-fun/replay/v2).
//
// Mechanism, in one breath: probe only coins where a broad crowd is already
// pushing net SOL in (many distinct buyers in a short window, strong net
// inflow, price already proven above launch but pulled back off its peak),
// then hammer-add in growing steps while the position proves itself, bank 30%
// at 2.2x and half the rest at 2.4x, trail the remainder from its peak,
// and rotate out fast on stop, flow-stall or time. Size is earned by proof,
// never fixed: the probe is 0.12 SOL, capped by the 1%-of-reserve order cap, adds grow
// 45% a step up to 0.80 SOL spent per coin (8% of the 10 SOL bankroll), and a
// proven runner can therefore move equity by double digits.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const FEE = 0.0125; // protocol 95bps + creator 30bps, the fallback pair

// Entry gate (crowd + dip, relative strength by score below).
const WIN = Number(process.env.P_WIN ?? 60); // slots of tape the crowd is measured over
const MIN_AGE = Number(process.env.P_MIN_AGE ?? 20);
const MAX_AGE = Number(process.env.P_MAX_AGE ?? 600);
const MIN_RQ = Number(process.env.P_MIN_RQ ?? 2); // real SOL reserve bounds at entry
const MAX_RQ = Number(process.env.P_MAX_RQ ?? 70);
const MIN_TRADES_WIN = Number(process.env.P_MIN_TRADES_WIN ?? 10);
const MIN_BUYERS = Number(process.env.P_MIN_BUYERS ?? 9); // distinct buyers inside WIN
const MIN_NET = Number(process.env.P_MIN_NET ?? 3); // net SOL inflow inside WIN
const MIN_PR = Number(process.env.P_MIN_PR ?? 1.3); // price vs launch price: proven, not virgin
const MAX_PR = Number(process.env.P_MAX_PR ?? 3.5);
const DIP_LO = Number(process.env.P_DIP_LO ?? 0.3); // price vs its own peak: a dip, not a collapse
const DIP_HI = Number(process.env.P_DIP_HI ?? 1.01); // ...and not still pinned at the peak
const MAX_SELL_SHARE = Number(process.env.P_MAX_SELL_SHARE ?? 1.0);
const MAX_SINGLE_SHARE = Number(process.env.P_MAX_SINGLE_SHARE ?? 0.75);
const FRESH = Number(process.env.P_FRESH ?? 25); // last trade within this many slots
const PROBE_SOL = Number(process.env.P_PROBE_SOL ?? 0.12);
const MIN_BUY = 0.02;
const MAX_ENTRIES = Number(process.env.P_MAX_ENTRIES ?? 2); // entries per mint over the run
const COOLDOWN = Number(process.env.P_COOLDOWN ?? 1500); // slots after an exit before re-entry
const MAX_EXPOSURE = Number(process.env.P_MAX_EXPOSURE ?? 8.5); // SOL at cost across positions

// Exits.
const STOP = Number(process.env.P_STOP ?? 0.1);
const STOP_MIN_AGE = 15;
const BANK1_MULT = Number(process.env.P_BANK1_MULT ?? 2.2);
const BANK1_FRAC = Number(process.env.P_BANK1_FRAC ?? 0.3);
const BANK2_MULT = Number(process.env.P_BANK2_MULT ?? 2.4);
const BANK2_FRAC = Number(process.env.P_BANK2_FRAC ?? 0.5);
const TRAIL_ARM = Number(process.env.P_TRAIL_ARM ?? 1.08); // trail arms once value reached cost * this
const TRAIL = Number(process.env.P_TRAIL ?? 0.6); // sell when value falls this far from its peak
const STALL_AGE = Number(process.env.P_STALL_AGE ?? 150);
const STALL_SLOTS = Number(process.env.P_STALL_SLOTS ?? 30); // no buy trade for this long = flow stalled
const STALL_MULT_MAX = Number(process.env.P_STALL_MULT_MAX ?? 1.3);
const MAX_HOLD = Number(process.env.P_MAX_HOLD ?? 300); // slots; winners above HOLD_IF_UP may run longer
const HOLD_IF_UP = Number(process.env.P_HOLD_IF_UP ?? 1.6);

// Pyramid adds: only into proven positions.
const MAX_ADDS = Number(process.env.P_MAX_ADDS ?? 10);
const MAX_SPENT = Number(process.env.P_MAX_SPENT ?? 0.8); // SOL per coin, probe included
const ADD_SOL = Number(process.env.P_ADD_SOL ?? 0.3);
const ADD_GROWTH = Number(process.env.P_ADD_GROWTH ?? 0.45);
const ADD_COOLDOWN = Number(process.env.P_ADD_COOLDOWN ?? 25);
const ADD_STEP = Number(process.env.P_ADD_STEP ?? 0.18); // price must be this far above the last add...
const DIP_STEP = Number(process.env.P_DIP_STEP ?? 0.35); // ...or this far below it with profit banked in price
const DIP_MULT_MIN = Number(process.env.P_DIP_MULT_MIN ?? 1.2);
const ADD_MULT_MIN = Number(process.env.P_ADD_MULT_MIN ?? 0.92); // position value vs cost floor for any add

interface Tape { slot: number; buy: boolean; q: number; user: string }
interface MintInfo {
  created: number;
  creator: string;
  pCreate: number;
  peakP: number;
  lastSlot: number;
  lastBuySlot: number;
  tape: Tape[];
  complete: boolean;
  buyersAll: Set<string>;
}
interface Meta {
  entrySlot: number;
  peakVal: number;
  adds: number;
  banked: number;
  lastAddP: number;
  lastAddSlot: number;
  spent: number;
}

const mints = new Map<string, MintInfo>();
const metas = new Map<string, Meta>();
const entriesCount = new Map<string, number>();
const lastExit = new Map<string, number>();
// Own net flow into each curve, to value positions against shifted reserves.
const offset = new Map<string, { q: number; t: number }>();
const recent: { slot: number; mint: string }[] = [];

function off(mint: string): { q: number; t: number } {
  let o = offset.get(mint);
  if (!o) { o = { q: 0, t: 0 }; offset.set(mint, o); }
  return o;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    // Fold fills into meta/offset bookkeeping.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const o = off(f.mint);
      const quote = Number(BigInt(f.quote_lamports)) / SOL;
      const tokens = Number(BigInt(f.token_amount)) / 1e15;
      if (f.side === 'buy') {
        o.q += quote / (1 + FEE);
        o.t += tokens;
        const meta = metas.get(f.mint);
        if (!meta) {
          metas.set(f.mint, {
            entrySlot: f.slot, peakVal: 0, adds: 0, banked: 0,
            lastAddP: 0, lastAddSlot: -999, spent: quote,
          });
          entriesCount.set(f.mint, (entriesCount.get(f.mint) ?? 0) + 1);
        } else {
          meta.adds += 1;
          meta.spent += quote;
        }
      } else {
        o.q -= quote / (1 - FEE);
        o.t -= tokens;
      }
    }
    // Fold events into per-mint tape.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!mints.has(e.mint)) {
          const vq = Number(BigInt(e.virtual_quote_reserves)) / SOL;
          const vt = Number(BigInt(e.virtual_token_reserves)) / 1e15;
          mints.set(e.mint, {
            created: e.slot, creator: e.creator,
            pCreate: vt > 0 ? vq / vt : 0, peakP: 0,
            lastSlot: e.slot, lastBuySlot: -1e9, tape: [], complete: false, buyersAll: new Set(),
          });
        }
      } else if (e.event === 'TradeEvent') {
        const m = mints.get(e.mint);
        if (!m) continue;
        const vq = Number(BigInt(e.virtual_quote_reserves)) / SOL;
        const vt = Number(BigInt(e.virtual_token_reserves)) / 1e15;
        const price = vt > 0 ? vq / vt : 0;
        m.peakP = Math.max(m.peakP, price);
        m.lastSlot = slot;
        const q = Number(BigInt(e.quote_amount)) / SOL;
        m.tape.push({ slot, buy: e.is_buy, q, user: e.user });
        if (e.is_buy) { m.lastBuySlot = slot; m.buyersAll.add(e.user); }
        recent.push({ slot, mint: e.mint });
        while (m.tape.length && m.tape[0].slot <= slot - 300) m.tape.shift();
      } else {
        const m = mints.get(e.mint);
        if (m) m.complete = true;
      }
    }

    const orders: OrderInput[] = [];
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }
    const committed = new Set<string>([...state.positions.keys(), ...pendingBuy]);
    // Meta lifecycle: a position closed by completion, flattening or a filled
    // exit must not leak spent/banked/entry-slot into the next episode.
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
        metas.delete(mint);
        if (!lastExit.has(mint)) lastExit.set(mint, slot);
      }
    }
    const tx = Number(state.txFeeLamports()) / SOL;
    let free = Number(state.freeCashLamports()) / SOL;

    const curveOf = (mint: string) => {
      const c = state.curves.get(mint);
      if (!c) return null;
      return {
        vq: Number(c.virtual_quote_reserves) / SOL,
        vt: Number(c.virtual_token_reserves) / 1e15,
        rq: Number(c.real_quote_reserves) / SOL,
        rt: Number(c.real_token_reserves) / 1e15,
        complete: c.complete,
      };
    };
    // Reserves shifted by our own net flow, scaled to fit like the harness.
    const shifted = (mint: string) => {
      const c = curveOf(mint);
      if (!c) return null;
      const o = off(mint);
      let scale = 1;
      if (o.t > c.rt && o.t > 0) scale = Math.min(scale, c.rt / o.t);
      if (o.q < 0 && -o.q > c.rq) scale = Math.min(scale, c.rq / -o.q);
      return {
        vq: c.vq + o.q * scale, vt: c.vt - o.t * scale,
        rq: c.rq + o.q * scale, rt: c.rt - o.t * scale,
      };
    };
    const sellValue = (mint: string, tokens: number): number => {
      const s = shifted(mint);
      if (!s || tokens <= 0 || s.vt <= 0) return 0;
      const q = (tokens * s.vq) / (s.vt + tokens);
      return Math.min(q, s.rq) * (1 - FEE);
    };

    // Equity guard: below 7.0 SOL of marked equity, no new probes or adds;
    // exits keep running so a bad window cannot compound into a blow-up.
    let equity = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      equity += sellValue(mint, Number(holding.token_amount) / 1e15);
    }
    const guardHalt = equity < Number(process.env.P_GUARD ?? 7.0);
    // Graduated sizing: order size scales down as marked equity falls, so a
    // bad window shrinks tickets instead of hitting a cliff-edge halt.
    const sizeScale = Math.min(1, Math.max(0.25, (equity - 6.5) / 3.5));

    // --- exits and pyramid adds on held positions ---
    for (const [mint, holding] of state.positions) {
      const m = mints.get(mint);
      const c = curveOf(mint);
      if (!m || !c || c.complete) continue;
      let meta = metas.get(mint);
      if (!meta) {
        meta = { entrySlot: slot, peakVal: 0, adds: 0, banked: 0, lastAddP: 0, lastAddSlot: -999, spent: Number(holding.cost_lamports) / SOL };
        metas.set(mint, meta);
      }
      const tokens = Number(holding.token_amount) / 1e15;
      const cost = Number(holding.cost_lamports) / SOL;
      const val = sellValue(mint, tokens);
      meta.peakVal = Math.max(meta.peakVal, val);
      const age = slot - meta.entrySlot;
      const mult = cost > 0 ? val / cost : 0;
      const price = c.vt > 0 ? c.vq / c.vt : 0;
      if (meta.lastAddP === 0) meta.lastAddP = price;

      if (!pendingSell.has(mint)) {
        let sellFrac = 0;
        if (mult <= 1 - STOP && age >= STOP_MIN_AGE) sellFrac = 1;
        else if (meta.banked === 0 && mult >= BANK1_MULT) sellFrac = BANK1_FRAC;
        else if (meta.banked === 1 && mult >= BANK2_MULT) sellFrac = BANK2_FRAC;
        else if (meta.peakVal > cost * TRAIL_ARM && val <= meta.peakVal * (1 - TRAIL)) sellFrac = 1;
        else if (age >= STALL_AGE && slot - m.lastBuySlot >= STALL_SLOTS && mult < STALL_MULT_MAX) sellFrac = 1;
        else if (age >= MAX_HOLD && mult < HOLD_IF_UP) sellFrac = 1;
        if (sellFrac > 0) {
          if (sellFrac < 1) meta.banked += 1;
          const sellTokens = (holding.token_amount * BigInt(Math.round(sellFrac * 10000))) / 10000n;
          if (sellTokens > 0n && orders.length < 16) {
            orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10000 });
            if (sellFrac >= 1) { metas.delete(mint); lastExit.set(mint, slot); }
            continue;
          }
        }
      }
      // Pyramid add into a proven position.
      const s = shifted(mint);
      if (!s || pendingBuy.has(mint) || guardHalt) continue;
      const cap = 0.01 * s.rq;
      if (
        meta.adds < MAX_ADDS && meta.spent < MAX_SPENT && cap >= MIN_BUY &&
        mult >= ADD_MULT_MIN && slot - meta.lastAddSlot >= ADD_COOLDOWN
      ) {
        const priceUp = price >= meta.lastAddP * (1 + ADD_STEP);
        const dip = price <= meta.lastAddP * (1 - DIP_STEP) && mult >= DIP_MULT_MIN;
        if (priceUp || dip) {
          const amt = Math.min(cap, ADD_SOL * Math.pow(1 + ADD_GROWTH, meta.adds) * sizeScale, MAX_SPENT - meta.spent);
          if (amt >= MIN_BUY && free > amt + tx + 0.05 && orders.length < 16) {
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: 10000 });
            meta.lastAddSlot = slot;
            meta.lastAddP = price;
            free -= amt + tx;
          }
        }
      }
    }

    // --- new probes, ranked by relative crowd strength ---
    if (!guardHalt && committed.size < state.hello.caps.max_open_positions) {
      interface Cand { score: number; mint: string; rq: number; price: number }
      const cands: Cand[] = [];
      while (recent.length && recent[0].slot <= slot - FRESH) recent.shift();
      const seen = new Set<string>();
      for (const r of recent) {
        const mint = r.mint;
        if (seen.has(mint)) continue;
        seen.add(mint);
        const m = mints.get(mint);
        if (!m) continue;
        if (committed.has(mint) || m.complete) continue;
        const age = slot - m.created;
        if (age < MIN_AGE || age > MAX_AGE) continue;
        if ((entriesCount.get(mint) ?? 0) >= MAX_ENTRIES) continue;
        if (slot - (lastExit.get(mint) ?? -1e9) < COOLDOWN) continue;
        if (slot - m.lastSlot > FRESH) continue;
        if (m.buyersAll.size < Number(process.env.P_MIN_BUYERS_ALL ?? 20)) continue;
        const c = curveOf(mint);
        if (!c || c.complete || c.rq < MIN_RQ || c.rq > MAX_RQ) continue;
        if (0.01 * c.rq < MIN_BUY) continue;
        const w = m.tape.filter((x) => x.slot > slot - WIN);
        if (w.length < MIN_TRADES_WIN) continue;
        let net = 0, buyQ = 0, sellQ = 0, maxBuy = 0;
        const buyers = new Set<string>();
        for (const x of w) {
          if (x.buy) { net += x.q; buyQ += x.q; buyers.add(x.user); maxBuy = Math.max(maxBuy, x.q); }
          else { net -= x.q; sellQ += x.q; }
        }
        if (buyers.size < MIN_BUYERS || net < MIN_NET) continue;
        if (buyQ > 0 && maxBuy > MAX_SINGLE_SHARE * buyQ) continue;
        if (sellQ > MAX_SELL_SHARE * (buyQ + sellQ)) continue;
        const price = c.vt > 0 ? c.vq / c.vt : 0;
        const pr = m.pCreate > 0 ? price / m.pCreate : 0;
        if (pr < MIN_PR || pr > MAX_PR) continue;
        const dip = m.peakP > 0 ? price / m.peakP : 1;
        if (dip < DIP_LO || dip > DIP_HI) continue;
        const score = net / (c.rq + 2) + 0.15 * buyers.size + (age < 60 ? 2 : 0);
        cands.push({ score, mint, rq: c.rq, price });
      }
      cands.sort((a, b) => b.score - a.score);
      let exposure = 0;
      for (const h of state.positions.values()) exposure += Number(h.cost_lamports) / SOL;
      for (const cand of cands) {
        if (committed.size >= state.hello.caps.max_open_positions || orders.length >= 14) break;
        if (exposure >= MAX_EXPOSURE) break;
        const amt = Math.min(0.01 * cand.rq, PROBE_SOL * sizeScale);
        if (amt < MIN_BUY) continue;
        if (free < amt + tx + 0.05) break;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: 10000 });
        committed.add(cand.mint);
        exposure += amt;
        free -= amt + tx;
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
