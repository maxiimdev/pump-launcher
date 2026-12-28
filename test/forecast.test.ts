import { test } from "node:test";
import assert from "node:assert/strict";
import { applyBuy, quoteBuyExactSol, quoteSell, type CurveState, type FeeRates } from "../src/pump/curve.ts";
import { CurveForecast } from "../src/forecast.ts";
import { DryRunExecutor, Engine, type CurveUpdate } from "../src/engine.ts";

const SOL = 1_000_000_000n;
const fees: FeeRates = { protocolBps: 95n, creatorBps: 30n };
const fresh: CurveState = { virtualSol: 30n * SOL, virtualToken: 1_073_000_000_000_000n, realToken: 793_100_000_000_000n, totalSupply: 1_000_000_000_000_000n };
const dev = quoteBuyExactSol(fresh, 2n * SOL, fees);
const afterDev = applyBuy(fresh, dev.solIn, dev.tokensOut);
const MINT = "OurMint11111111111111111111111111111111pump";
const at = (sig: string, slot: number, ord: number) => ({ signature: sig, slot, ord, receivedAt: Date.now() });
const buy = (spend: bigint, minTokensOut = 1n) => ({ kind: "buy_exact_sol" as const, mint: MINT, user: "sniper", spend, minTokensOut });

function setup() {
  const updates: CurveUpdate[] = [];
  const f = new CurveForecast(MINT, fees, (u) => updates.push(u));
  f.setAuthoritative(afterDev, 100, "test");
  return { f, updates };
}

test("block-0 sniper buys from shreds move the predicted curve before anything confirms", () => {
  const { f } = setup();
  f.addShredTrade(buy(3n * SOL), at("s1", 100, 5));
  const q = quoteBuyExactSol(afterDev, 3n * SOL, fees);
  assert.deepEqual(f.last!.state, applyBuy(afterDev, q.solIn, q.tokensOut));
});

test("a buy that would fail its own slippage limit is left out", () => {
  const { f } = setup();
  f.addShredTrade(buy(SOL, 10n ** 15n), at("s1", 100, 5));
  assert.equal(f.last!.applied, 0);
  assert.equal(f.last!.skippedAsFailing, 1);
  assert.deepEqual(f.last!.state, afterDev);
});

test("trades out of arrival order are applied in chain order", () => {
  const a = setup();
  a.f.addShredTrade(buy(SOL), at("x", 101, 9));
  a.f.addShredTrade(buy(2n * SOL), at("y", 101, 2));
  const b = setup();
  b.f.addShredTrade(buy(2n * SOL), at("y", 101, 2));
  b.f.addShredTrade(buy(SOL), at("x", 101, 9));
  assert.deepEqual(a.f.last!.state, b.f.last!.state);
});

test("a confirmed trade event replaces its shred prediction instead of counting it twice", () => {
  const { f } = setup();
  f.addShredTrade(buy(3n * SOL), at("s1", 101, 5));
  const predicted = f.last!.state;
  f.setAuthoritative(predicted, 101, "hub", { signature: "s1" });
  assert.equal(f.pendingCount, 0);
  assert.deepEqual(f.last!.state, predicted);
});

test("our own launch signature is ignored", () => {
  const { f } = setup();
  f.ignoreSignature("launch");
  f.addShredTrade(buy(2n * SOL), at("launch", 100, 0));
  assert.equal(f.pendingCount, 0);
});

test("engine sells on a shred prediction, with min_sol_output guarding the target", async () => {
  const ex = new DryRunExecutor();
  const engine = new Engine(ex);
  engine.track({ id: "dev", mint: MINT, position: { tokens: dev.tokensOut, buyCost: dev.totalCost, overhead: 0n }, targets: { profitPct: 15 }, fees });
  const f = new CurveForecast(MINT, fees, (u) => engine.update(u));
  f.setAuthoritative(afterDev, 100, "test");
  assert.equal(ex.sells.length, 0);
  f.addShredTrade(buy(3n * SOL), at("sniper", 100, 7)); // a sniper lands 3 SOL in our block
  await new Promise((r) => setImmediate(r));
  assert.equal(ex.sells.length, 1);
  const d = ex.sells[0].decision;
  assert.ok(d.netSol >= d.minSolOut);
  assert.equal(d.netSol, quoteSell(f.last!.state, dev.tokensOut, fees).netSol);
});

test("a trade of unknown size makes a speculative position fire a sell at the target price", async () => {
  const ex = new DryRunExecutor();
  const engine = new Engine(ex);
  const t = engine.track({ id: "dev", mint: MINT, position: { tokens: dev.tokensOut, buyCost: dev.totalCost, overhead: 0n }, targets: { profitPct: 15 }, fees, speculative: true });
  const f = new CurveForecast(MINT, fees, (u) => engine.update(u));
  f.onUnknownTouch = () => engine.probe(MINT);
  f.setAuthoritative(afterDev, 100, "test");
  f.addUnknownTouch({ signature: "routed", slot: 100 });
  assert.equal(t.status, "selling");
  const d = ex.sells[0].decision;
  assert.equal(d.minSolOut, dev.totalCost + (dev.totalCost * 1500n) / 10_000n, "min_sol_output is the target, not the current price");
  assert.ok(d.netSol < d.minSolOut, "the known curve alone does not reach the target");
  f.addUnknownTouch({ signature: "routed2", slot: 100 });
  assert.equal(ex.sells.length, 1, "one sell in flight at a time");
});

test("positions without the speculative flag ignore unknown trades", () => {
  const engine = new Engine(new DryRunExecutor());
  const t = engine.track({ id: "dev", mint: MINT, position: { tokens: dev.tokensOut, buyCost: dev.totalCost, overhead: 0n }, targets: { profitPct: 15 }, fees });
  engine.update({ mint: MINT, state: afterDev, slot: 1, source: "test", receivedAt: Date.now() });
  assert.deepEqual(engine.probe(MINT), []);
  assert.equal(t.status, "watching");
});
