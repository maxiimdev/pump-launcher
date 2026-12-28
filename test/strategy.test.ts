import { test } from "node:test";
import assert from "node:assert/strict";
import { applyBuy, quoteBuyExactSol, type CurveState, type FeeRates } from "../src/pump/curve.ts";
import { decide, targetProceeds, type Position } from "../src/strategy.ts";

const SOL = 1_000_000_000n;
const fresh: CurveState = { virtualSol: 30n * SOL, virtualToken: 1_073_000_000_000_000n, realToken: 793_100_000_000_000n, totalSupply: 1_000_000_000_000_000n };
const fees: FeeRates = { protocolBps: 95n, creatorBps: 30n };

// The dev buys 2 SOL at creation.
const dev = quoteBuyExactSol(fresh, 2n * SOL, fees);
const afterDev = applyBuy(fresh, dev.solIn, dev.tokensOut);
const position: Position = { tokens: dev.tokensOut, buyCost: dev.totalCost, overhead: 0n };

/** Others buy `sol` lamports in total after the dev. */
const othersBuy = (sol: bigint) => {
  const q = quoteBuyExactSol(afterDev, sol, fees);
  return applyBuy(afterDev, q.solIn, q.tokensOut);
};

test("nobody buys: no sell, and selling now would lose the fees", () => {
  const d = decide(position, afterDev, fees, { profitPct: 15 });
  assert.equal(d.sell, false);
  assert.ok(d.profit < 0n);
  assert.ok(d.profitPct > -3 && d.profitPct < -2, `round-trip loss ${d.profitPct}%`);
});

test("+15% target needs a bit under 3 SOL of other buys", () => {
  assert.equal(decide(position, othersBuy(2_500_000_000n), fees, { profitPct: 15 }).sell, false);
  const d = decide(position, othersBuy(3_000_000_000n), fees, { profitPct: 15 });
  assert.equal(d.sell, true);
  assert.equal(d.reason, "pct");
  assert.ok(d.netSol >= d.minSolOut);
});

test("+0.5 SOL target needs about 4.3-4.6 SOL of other buys", () => {
  assert.equal(decide(position, othersBuy(4_000_000_000n), fees, { profitLamports: SOL / 2n }).sell, false);
  const d = decide(position, othersBuy(4_700_000_000n), fees, { profitLamports: SOL / 2n });
  assert.equal(d.sell, true);
  assert.equal(d.reason, "lamports");
  assert.ok(d.profit >= SOL / 2n);
});

test("with both targets the lower bar triggers and sets min_sol_output", () => {
  const t = { profitPct: 50, profitLamports: SOL / 2n };
  assert.equal(targetProceeds(position, t), position.buyCost + SOL / 2n);
  const d = decide(position, othersBuy(4_700_000_000n), fees, t);
  assert.equal(d.sell, true);
  assert.equal(d.minSolOut, position.buyCost + SOL / 2n);
});

test("overhead counts against profit unless disabled", () => {
  const p = { ...position, overhead: 30_000_000n };
  const s = othersBuy(3_000_000_000n);
  assert.ok(decide(p, s, fees, { profitPct: 15 }).profit < decide(p, s, fees, { profitPct: 15, includeOverhead: false }).profit);
});

test("no target: never sells", () => {
  assert.equal(decide(position, othersBuy(20n * SOL), fees, {}).sell, false);
});
