// Paper run of the launch pipeline on someone else's fresh coin: waits in our shreds for a create with a dev buy in
// the same transaction, pretends that dev position is ours and runs the exact wiring of launch.ts (shreds ->
// forecast -> engine, RPC curve reads as authority), with a dry-run executor that only logs.
// Run on the server: node scripts/paper-launch.ts [--profit-pct 30] [--profit-sol 0.05] [--watch 60] [--coins 3]
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import { connection } from "../src/config.ts";
import { fetchFeeConfig, fetchGlobal, pda } from "../src/pump/pump.ts";
import { applyBuy, feeRates, quoteBuyExactSol, quoteBuyTokens, quoteSell, type CurveState } from "../src/pump/curve.ts";
import { freshCurve } from "../src/launch.ts";
import { Engine, type Executor, type SellResult, type Tracked } from "../src/engine.ts";
import type { Decision } from "../src/strategy.ts";
import { CurveForecast } from "../src/forecast.ts";
import { targetProceeds, type Targets } from "../src/strategy.ts";
import { startShredReceiver } from "../src/shred/receiver.ts";
import { pumpIntents, touchesAny } from "../src/shred/pump-tx.ts";
import { pollCurves } from "../src/feed/poll.ts";

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const targets: Targets = {
  ...(arg("profit-pct", "30") ? { profitPct: Number(arg("profit-pct", "30")) } : {}),
  ...(arg("profit-sol") ? { profitLamports: BigInt(Math.round(Number(arg("profit-sol")) * 1e9)) } : {}),
};
const watchMs = Number(arg("watch", "60")) * 1000;
const wantCoins = Number(arg("coins", "3"));
const fmt = (l: bigint) => (Number(l) / 1e9).toFixed(6);

const conn = connection("processed");
const [global, feeConfig] = await Promise.all([fetchGlobal(conn), fetchFeeConfig(conn)]);
if (!global || !feeConfig) throw new Error("cannot read pump accounts");
// A sell "lands" ~600 ms later (what route-test measured) and succeeds only if the curve then, as RPC reports it,
// still pays at least min_sol_out; otherwise it reverts and costs its fees (5000 + 120k CU at 1M micro-lamports).
const FAILED_SELL_FEE = 125_000n;
class PaperExecutor implements Executor {
  async sellAll(t: Tracked, d: Decision): Promise<SellResult> {
    await new Promise((r) => setTimeout(r, 600));
    const p = papers.get(t.mint);
    const s = p?.lastAuth;
    if (!p || !s) return { ok: false, error: "no curve state" };
    const net = quoteSell(s, t.position.tokens, t.fees).netSol;
    if (net >= d.minSolOut) return { ok: true, proceeds: net, signature: "paper" };
    p.failedSells++;
    return { ok: false, error: `reverted: ${fmt(net)} < min ${fmt(d.minSolOut)}` };
  }
}
const engine = new Engine(new PaperExecutor());
type Paper = { mint: string; curve: PublicKey; forecast: CurveForecast; createSig: string; seenAt: number; slot: number; shredTrades: number; unknown: number; lastAuth?: CurveState; failedSells: number; sold?: { ms: number; proceeds: bigint; profitPct: number }; firstSell?: { ms: number; source: string; minOut: bigint; predicted: bigint; probe: boolean } };
const papers = new Map<string, Paper>();
let started = 0;

engine.on((e) => {
  if (e.type === "sold") {
    const p = papers.get(e.tracked.mint);
    if (p && !p.sold) {
      const proceeds = e.result.proceeds ?? 0n;
      const cost = e.tracked.position.buyCost;
      p.sold = { ms: Date.now() - p.seenAt, proceeds, profitPct: Number(((proceeds - cost) * 10_000n) / cost) / 100 };
      console.log(`  ${p.mint.slice(0, 8)}… SOLD (paper) after ${p.sold.ms} ms: ${fmt(proceeds)} SOL = ${p.sold.profitPct >= 0 ? "+" : ""}${p.sold.profitPct}%`);
    }
    return;
  }
  if (e.type !== "sell") return;
  const p = papers.get(e.tracked.mint);
  if (!p || p.firstSell) return;
  p.firstSell = { ms: Date.now() - p.seenAt, source: e.source, minOut: e.decision.minSolOut, predicted: e.decision.netSol, probe: e.decision.netSol < e.decision.minSolOut };
  console.log(`  ${p.mint.slice(0, 8)}… would SELL after ${p.firstSell.ms} ms via ${e.source}${p.firstSell.probe ? " (speculative probe)" : ""}: min_out ${fmt(e.decision.minSolOut)}, predicted ${fmt(e.decision.netSol)}`);
});

const poller = pollCurves({ mints: () => [...papers.keys()], intervalMs: 400, onUpdate: (u) => {
  const p = papers.get(u.mint);
  if (!p) return;
  p.lastAuth = u.state;
  p.forecast.setAuthoritative(u.state, u.slot, "rpc", { wholeSlot: true });
} });

const rx = await startShredReceiver({
  onTx: (tx, at) => {
    const sig = bs58.encode(tx.signatures[0]);
    const p = pumpIntents(tx);
    const ord = at.batchStart * 1_000_000 + at.entry * 1_000 + at.tx;
    // A new coin with the dev buy inside the create transaction: adopt it.
    const create = p?.intents.find((i) => i.kind === "create");
    if (create && started < wantCoins) {
      const buy = p!.intents.find((i) => i.kind !== "create" && i.mint === create.mint && i.user === create.user);
      if (buy && (buy.kind === "buy_exact_sol" || buy.kind === "buy_tokens")) {
        const fresh: CurveState = freshCurve(global);
        const fees = feeRates(feeConfig, fresh);
        const q = buy.kind === "buy_exact_sol" ? quoteBuyExactSol(fresh, buy.spend, fees) : quoteBuyTokens(fresh, buy.tokens, fees);
        const forecast = new CurveForecast(create.mint, fees, (u) => engine.update(u));
        forecast.ignoreSignature(sig);
        forecast.onUnknownTouch = () => engine.probe(create.mint);
        const position = { tokens: q.tokensOut, buyCost: q.totalCost, overhead: 0n };
        engine.track({ id: create.mint, mint: create.mint, position, targets, fees, speculative: targetProceeds(position, targets) !== null, probeMaxGapLamports: 5_000_000_000n, maxProbes: 20, probeCooldownMs: 1500 });
        forecast.setAuthoritative(applyBuy(fresh, q.solIn, q.tokensOut), at.slot, "shred", { signature: sig });
        papers.set(create.mint, { mint: create.mint, curve: pda.bondingCurve(new PublicKey(create.mint)), forecast, createSig: sig, seenAt: at.completedAt, slot: at.slot, shredTrades: 0, unknown: 0, failedSells: 0 });
        started++;
        console.log(`adopted ${create.mint} (${create.symbol}) dev buy ${fmt(q.totalCost)} SOL in slot ${at.slot}; watching ${watchMs / 1000}s`);
        setTimeout(() => finish(create.mint), watchMs);
        return;
      }
    }
    for (const paper of papers.values()) {
      if (sig === paper.createSig) continue;
      const mine = p?.intents.filter((i) => i.kind !== "create" && i.mint === paper.mint) ?? [];
      if (mine.length) {
        paper.shredTrades++;
        for (const it of mine) paper.forecast.addShredTrade(it, { signature: sig, slot: at.slot, ord, receivedAt: at.completedAt });
      } else if (touchesAny(tx, [new PublicKey(paper.mint).toBuffer(), paper.curve.toBuffer()])) {
        paper.unknown++;
        paper.forecast.addUnknownTouch({ signature: sig, slot: at.slot });
      }
    }
  },
});

let finished = 0;
function finish(mint: string) {
  const p = papers.get(mint)!;
  const t = engine.tracked.get(mint)!;
  const d = t.decision;
  console.log(
    `RESULT ${mint.slice(0, 8)}…: ${p.sold ? `SOLD after ${p.sold.ms} ms at ${p.sold.profitPct >= 0 ? "+" : ""}${p.sold.profitPct}%` : "not sold"}; first sell attempt ${p.firstSell ? `${p.firstSell.ms} ms (${p.firstSell.probe ? "probe" : "known target"})` : "none"}; failed attempts ${p.failedSells} (~${fmt(BigInt(p.failedSells) * FAILED_SELL_FEE)} SOL fees); shred trades ${p.shredTrades}, routed ${p.unknown}; profit if held to the end ${d ? d.profitPct.toFixed(1) : "?"}%`,
  );
  engine.untrack(mint);
  papers.delete(mint);
  if (++finished >= wantCoins) {
    poller.stop();
    rx.close();
    console.log(`done; assembler ${JSON.stringify({ batches: rx.assembler.stats.batches, skipped: rx.assembler.stats.skippedBatches, errors: rx.assembler.stats.batchErrors })}`);
    process.exit(0);
  }
}
setTimeout(() => {
  console.log(`timeout: adopted ${started}/${wantCoins} coins`);
  process.exit(0);
}, watchMs + 300_000);
