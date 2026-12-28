import { test } from "node:test";
import assert from "node:assert/strict";
import { applyBuy, quoteBuyExactSol, type CurveState, type FeeRates } from "../src/pump/curve.ts";
import { DryRunExecutor, Engine, stateFromHub, VIRTUAL_TOKEN_OFFSET, type CurveUpdate, type Executor, type SellResult, type Tracked } from "../src/engine.ts";
import type { Decision } from "../src/strategy.ts";

const SOL = 1_000_000_000n;
const fees: FeeRates = { protocolBps: 95n, creatorBps: 30n };
const fresh: CurveState = { virtualSol: 30n * SOL, virtualToken: 1_073_000_000_000_000n, realToken: 793_100_000_000_000n, totalSupply: 1_000_000_000_000_000n };
const dev = quoteBuyExactSol(fresh, 2n * SOL, fees);
const afterDev = applyBuy(fresh, dev.solIn, dev.tokensOut);
const MINT = "Mint1111111111111111111111111111111111pump";

const withBuys = (sol: bigint): CurveState => {
  const q = quoteBuyExactSol(afterDev, sol, fees);
  return applyBuy(afterDev, q.solIn, q.tokensOut);
};
const upd = (state: CurveState, slot: number, txIndex = 0): CurveUpdate => ({ mint: MINT, state, slot, txIndex, source: "test", receivedAt: Date.now() });
const tick = () => new Promise((r) => setImmediate(r));

function setup(executor: Executor = new DryRunExecutor()) {
  const engine = new Engine(executor);
  const t = engine.track({ id: "dev", mint: MINT, position: { tokens: dev.tokensOut, buyCost: dev.totalCost, overhead: 0n }, targets: { profitPct: 15 }, fees });
  return { engine, t };
}

test("stays put while the target is not met", () => {
  const { engine, t } = setup();
  assert.deepEqual(engine.update(upd(withBuys(SOL), 10)), []);
  assert.equal(t.status, "watching");
  assert.ok(t.decision && t.decision.profitPct > 0 && t.decision.profitPct < 15, `profit ${t.decision?.profitPct}%`);
});

test("sells once when the target is met, never twice", async () => {
  const ex = new DryRunExecutor();
  const { engine, t } = setup(ex);
  assert.equal(engine.update(upd(withBuys(3n * SOL), 10)).length, 1);
  assert.equal(engine.update(upd(withBuys(4n * SOL), 11)).length, 0);
  await tick();
  assert.equal(t.status, "sold");
  assert.equal(ex.sells.length, 1);
  assert.ok(ex.sells[0].decision.netSol >= ex.sells[0].decision.minSolOut);
});

test("ignores updates older than the last applied one", () => {
  const { engine, t } = setup();
  engine.update(upd(withBuys(SOL), 20, 5));
  engine.update(upd(withBuys(10n * SOL), 20, 3)); // earlier in the same slot: stale
  engine.update(upd(withBuys(10n * SOL), 19)); // earlier slot: stale
  assert.equal(t.status, "watching");
  assert.equal(t.last!.txIndex, 5);
});

test("a failed sell goes back to watching and retries on the next qualifying update", async () => {
  let calls = 0;
  const flaky: Executor = {
    async sellAll(_t: Tracked, _d: Decision): Promise<SellResult> {
      calls++;
      return calls === 1 ? { ok: false, error: "TooLittleSolReceived" } : { ok: true, signature: "x" };
    },
  };
  const { engine, t } = setup(flaky);
  engine.update(upd(withBuys(3n * SOL), 30));
  await tick();
  assert.equal(t.status, "watching");
  engine.update(upd(withBuys(3n * SOL + SOL / 10n), 31));
  await tick();
  assert.equal(t.status, "sold");
  assert.equal(calls, 2);
});

test("manual sell ignores the targets and accepts any price", async () => {
  const ex = new DryRunExecutor();
  const { engine, t } = setup(ex);
  engine.update(upd(afterDev, 40));
  engine.manualSell("dev");
  await tick();
  assert.equal(t.status, "sold");
  assert.equal(ex.sells[0].decision.minSolOut, 0n);
});

test("raising the target mid-way re-evaluates against the current curve", async () => {
  const { engine, t } = setup();
  engine.setTargets("dev", { profitPct: 80 });
  engine.update(upd(withBuys(3n * SOL), 50));
  assert.equal(t.status, "watching");
  engine.setTargets("dev", { profitPct: 10 });
  await tick();
  assert.equal(t.status, "sold");
});

test("hub reserves map to a curve state", () => {
  const s = stateFromHub({ vQuote: 32_000_000_000, vTok: 1_006_000_000_000_000 });
  assert.equal(s.virtualSol, 32_000_000_000n);
  assert.equal(s.realToken, 1_006_000_000_000_000n - VIRTUAL_TOKEN_OFFSET);
});

test("probes skip far-off targets and stop at the probe cap", async () => {
  const { solToReachTarget } = await import("../src/engine.ts");
  const engine = new Engine(new DryRunExecutor());
  const base = { mint: MINT, position: { tokens: dev.tokensOut, buyCost: dev.totalCost, overhead: 0n }, fees };
  const near = engine.track({ id: "near", ...base, targets: { profitPct: 15 }, speculative: true, probeMaxGapLamports: 5n * SOL, maxProbes: 1 });
  const far = engine.track({ id: "far", ...base, targets: { profitPct: 300 }, speculative: true, probeMaxGapLamports: 5n * SOL });
  engine.update(upd(afterDev, 1));
  const gap = solToReachTarget(near.position, afterDev, fees, (dev.totalCost * 115n) / 100n, 5n * SOL)!;
  assert.ok(gap > 2n * SOL && gap < 4n * SOL, `+15% needs ~2.9 SOL of buys, got ${gap}`);
  assert.deepEqual(engine.probe(MINT).map((t) => t.id), ["near"]);
  assert.equal(far.status, "watching", "+300% is more than 5 SOL away: no probe");
  await tick();
  near.status = "watching";
  assert.deepEqual(engine.probe(MINT), [], "cap of one probe reached");
  near.maxProbes = 5;
  assert.deepEqual(engine.probe(MINT), [], "cooldown after the last probe");
  near.lastProbeAt = Date.now() - 2_000;
  assert.deepEqual(engine.probe(MINT).map((t) => t.id), ["near"], "allowed again after the cooldown");
});
