// Dry run on the live market, nothing is signed or sent. For every fresh SOL-quoted pump coin whose creator bought in
// the create transaction (our launch pattern):
//   mirror: we are that dev with their real buy, on the real curve (exact);
//   shadow: a virtual curve where the dev bought SHADOW_SOL instead, with everyone else's buys (same SOL) and sells
//           (same tokens) replayed on it; the real dev's own trades are left out. An estimate of our 2 SOL launch.
// Usage: node scripts/mirror-devs.ts [minutes=30] [windowMinutes=15] [hub=127.0.0.1:18792]
//   (from the Mac, open the tunnel first: ssh -N -L 18792:127.0.0.1:8792 <server>)
import fs from "node:fs";
import { connectHub, type HubCreate } from "../src/feed/hub.ts";
import { DryRunExecutor, Engine, stateFromHub } from "../src/engine.ts";
import type { Targets } from "../src/strategy.ts";
import { applyBuy, applySell, quoteBuyExactSol, quoteSell, type CurveState, type FeeRates } from "../src/pump/curve.ts";

const runMinutes = Number(process.argv[2] ?? 30);
const windowMs = Number(process.argv[3] ?? 15) * 60_000;
const hubAddr = process.argv[4] ?? "127.0.0.1:18792";
const WSOL = "So11111111111111111111111111111111111111112";
const SOL = 1_000_000_000n;
const FEES: FeeRates = { protocolBps: 95n, creatorBps: 30n };
const TARGETS: Record<string, Targets> = {
  "+15%": { profitPct: 15 },
  "+30%": { profitPct: 30 },
  "+50%": { profitPct: 50 },
  "+100%": { profitPct: 100 },
  "+0.25 SOL": { profitLamports: SOL / 4n },
  "+0.5 SOL": { profitLamports: SOL / 2n },
};
const ceilFee = (sol: bigint, bps: bigint) => (sol * bps + 9_999n) / 10_000n;
const SHADOW_SOL = BigInt(Math.round(Number(process.env.SHADOW_SOL ?? 2) * 1e9));
const FRESH: CurveState = { virtualSol: 30n * SOL, virtualToken: 1_073_000_000_000_000n, realToken: 793_100_000_000_000n, totalSupply: 1_000_000_000_000_000n };

type Coin = {
  mint: string;
  symbol: string;
  creator: string;
  mayhem: boolean;
  createdAt: number;
  devSol: number;
  buyCost: bigint;
  trades: number;
  buyersSol: number;
  maxProfitPct: number;
  hits: Record<string, { afterSec: number; profitPct: number; netSol: number }>;
  shadowHits: Record<string, { afterSec: number; profitPct: number; netSol: number }>;
  shadowMaxProfitPct: number;
  devSold?: { afterSec: number; profitPct: number };
  done?: string;
};

const engine = new Engine(new DryRunExecutor());
const creates = new Map<string, HubCreate & { receivedAt: number }>();
const coins = new Map<string, Coin>();
const shadows = new Map<string, CurveState>();
const finished: Coin[] = [];
let skipped = { noDevBuy: 0, nonSol: 0 };
fs.mkdirSync("data", { recursive: true });
const out = `data/mirror-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}.jsonl`;

engine.on((e) => {
  if (e.type !== "sell") return;
  const shadow = e.tracked.mint.startsWith("shadow:");
  const mint = shadow ? e.tracked.mint.slice(7) : e.tracked.mint;
  const label = e.tracked.id.slice(e.tracked.mint.length + 1);
  const c = coins.get(mint);
  if (!c) return;
  (shadow ? c.shadowHits : c.hits)[label] = { afterSec: Math.round((Date.now() - c.createdAt) / 1000), profitPct: e.decision.profitPct, netSol: Number(e.decision.netSol) / 1e9 };
});

function finish(c: Coin, why: string) {
  c.done = why;
  for (const label of Object.keys(TARGETS)) {
    engine.untrack(`${c.mint}:${label}`);
    engine.untrack(`shadow:${c.mint}:${label}`);
  }
  shadows.delete(c.mint);
  coins.delete(c.mint);
  finished.push(c);
  fs.appendFileSync(out, JSON.stringify(c, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
}

const hub = connectHub({
  addr: hubAddr,
  name: "pump-launcher-mirror",
  handlers: {
    connected: (boot) => console.error(`hub connected (boot ${boot})`),
    disconnected: (err) => console.error(`hub disconnected: ${err}`),
    create: (c, receivedAt) => {
      if (c.quote !== WSOL) return void skipped.nonSol++;
      creates.set(c.signature, { ...c, receivedAt });
      setTimeout(() => {
        if (creates.delete(c.signature)) skipped.noDevBuy++;
      }, 30_000);
    },
    trade: (t, receivedAt) => {
      const cr = creates.get(t.signature);
      if (cr && t.isBuy && t.user === cr.creator && !coins.has(t.mint)) {
        creates.delete(t.signature);
        const solIn = BigInt(t.quoteAmt);
        const buyCost = solIn + ceilFee(solIn, FEES.protocolBps) + ceilFee(solIn, FEES.creatorBps);
        coins.set(t.mint, {
          mint: t.mint, symbol: cr.symbol, creator: cr.creator, mayhem: !!cr.mayhem, createdAt: receivedAt,
          devSol: Number(buyCost) / 1e9, buyCost, trades: 0, buyersSol: 0, maxProfitPct: -100, hits: {}, shadowHits: {}, shadowMaxProfitPct: -100,
        });
        const sq = quoteBuyExactSol(FRESH, SHADOW_SOL, FEES);
        shadows.set(t.mint, applyBuy(FRESH, sq.solIn, sq.tokensOut));
        for (const [label, targets] of Object.entries(TARGETS)) {
          engine.track({ id: `${t.mint}:${label}`, mint: t.mint, position: { tokens: BigInt(t.tokAmt), buyCost, overhead: 0n }, targets, fees: FEES });
          engine.track({ id: `shadow:${t.mint}:${label}`, mint: `shadow:${t.mint}`, position: { tokens: sq.tokensOut, buyCost: sq.totalCost, overhead: 0n }, targets, fees: FEES });
        }
        return;
      }
      const c = coins.get(t.mint);
      if (!c) return;
      c.trades++;
      if (t.isBuy) c.buyersSol += t.quoteAmt / 1e9;
      engine.update({ mint: t.mint, state: stateFromHub(t), slot: t.slot, txIndex: t.txIndex, eventIndex: t.eventIndex, source: "hub", receivedAt });
      const d = engine.tracked.get(`${t.mint}:+15%`)?.decision;
      if (d && d.profitPct > c.maxProfitPct) c.maxProfitPct = d.profitPct;
      // Shadow curve: replay everyone but the real dev.
      const sh = shadows.get(t.mint);
      if (sh && t.user !== c.creator) {
        let next = sh;
        if (t.isBuy) {
          const spend = BigInt(t.quoteAmt) + ceilFee(BigInt(t.quoteAmt), FEES.protocolBps) + ceilFee(BigInt(t.quoteAmt), FEES.creatorBps);
          const q = quoteBuyExactSol(sh, spend, FEES);
          next = applyBuy(sh, q.solIn, q.tokensOut);
        } else {
          const tokens = BigInt(t.tokAmt) > sh.virtualToken / 2n ? sh.virtualToken / 2n : BigInt(t.tokAmt);
          next = applySell(sh, quoteSell(sh, tokens, FEES).solOut, tokens);
        }
        shadows.set(t.mint, next);
        engine.update({ mint: `shadow:${t.mint}`, state: next, slot: t.slot, txIndex: t.txIndex, eventIndex: t.eventIndex, source: "hub", receivedAt });
        const sd = engine.tracked.get(`shadow:${t.mint}:+15%`)?.decision;
        if (sd && sd.profitPct > c.shadowMaxProfitPct) c.shadowMaxProfitPct = sd.profitPct;
      }
      if (!t.isBuy && t.user === c.creator) {
        // The real dev sold: from here the curve no longer has "our" tokens, so the mirror ends.
        c.devSold = { afterSec: Math.round((receivedAt - c.createdAt) / 1000), profitPct: d?.profitPct ?? 0 };
        finish(c, "dev_sold");
      }
    },
  },
});

const expire = setInterval(() => {
  for (const c of coins.values()) if (Date.now() - c.createdAt > windowMs) finish(c, "window");
}, 5000);

function pct(n: number, d: number) {
  return d ? `${((100 * n) / d).toFixed(0)}%` : "-";
}
function median(xs: number[]) {
  if (!xs.length) return "-";
  const s = [...xs].sort((a, b) => a - b);
  return String(s[Math.floor(s.length / 2)]);
}
function block(title: string, cs: Coin[], key: "hits" | "shadowHits", maxKey: "maxProfitPct" | "shadowMaxProfitPct"): string[] {
  const n = cs.length;
  const lines = [`-- ${title}: ${n} coins`];
  if (!n) return lines;
  for (const label of Object.keys(TARGETS)) {
    const hit = cs.filter((c) => c[key][label]);
    lines.push(`  ${label.padEnd(10)} hit ${pct(hit.length, n).padStart(4)} (${hit.length}), median ${median(hit.map((c) => c[key][label].afterSec))}s after create`);
  }
  lines.push(`  max profit reached: median ${median(cs.map((c) => Math.round(c[maxKey])))}%, >=15% in ${pct(cs.filter((c) => c[maxKey] >= 15).length, n)}`);
  return lines;
}
function summary(final: boolean) {
  const all = [...finished, ...(final ? [] : [...coins.values()])];
  const n = all.length;
  const lines = [`\n=== ${final ? "FINAL" : "progress"}: ${n} coins with a dev buy in the create tx (${coins.size} still open), skipped: ${skipped.noDevBuy} without dev buy, ${skipped.nonSol} non-SOL`];
  if (!n) return console.log(lines.join("\n"));
  const devSols = all.map((c) => c.devSol);
  lines.push(`dev buy SOL: median ${median(devSols.map((x) => +x.toFixed(2)))}, max ${Math.max(...devSols).toFixed(2)}; mayhem ${all.filter((c) => c.mayhem).length}`);
  const normal = all.filter((c) => !c.mayhem);
  lines.push(...block("MIRROR, all", all, "hits", "maxProfitPct"));
  lines.push(...block("MIRROR, non-mayhem", normal, "hits", "maxProfitPct"));
  lines.push(...block("MIRROR, dev bought >= 1 SOL", all.filter((c) => c.devSol >= 1), "hits", "maxProfitPct"));
  lines.push(...block(`SHADOW ${Number(SHADOW_SOL) / 1e9} SOL dev, non-mayhem`, normal, "shadowHits", "shadowMaxProfitPct"));
  const sold = all.filter((c) => c.devSold);
  lines.push(`real dev sold within window: ${pct(sold.length, n)} (${sold.length}), median ${median(sold.map((c) => c.devSold!.afterSec))}s, their profit median ${median(sold.map((c) => Math.round(c.devSold!.profitPct)))}%`);
  console.log(lines.join("\n"));
}
const progress = setInterval(() => summary(false), 5 * 60_000);

setTimeout(() => {
  clearInterval(expire);
  clearInterval(progress);
  hub.stop();
  for (const c of [...coins.values()]) finish(c, "run_end");
  summary(true);
  console.log(`per-coin results: ${out}`);
  process.exit(0);
}, runMinutes * 60_000);
