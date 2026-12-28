// Curve and fee math against real SOL-quoted pump v3 trades (test/fixtures/trade-events.jsonl, from
// scripts/collect-trades.ts). The TradeEvent carries the reserves after the trade, so the state before it is
// rebuilt by undoing the trade.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { quoteBuyExactSol, quoteBuyTokens, quoteSell, marketCapLamports, type CurveState, type FeeRates } from "../src/pump/curve.ts";

type Ev = Record<string, string | boolean>;
const trades: { signature: string; name: string; args: Record<string, string>; event: Ev }[] = fs
  .readFileSync(new URL("./fixtures/trade-events.jsonl", import.meta.url), "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l));
const big = (v: unknown) => BigInt(v as string);

function before(e: Ev): CurveState {
  const sol = big(e.sol_amount);
  const tok = big(e.token_amount);
  const vs = big(e.virtual_sol_reserves);
  const vt = big(e.virtual_token_reserves);
  const rt = big(e.real_token_reserves);
  return e.is_buy
    ? { virtualSol: vs - sol, virtualToken: vt + tok, realToken: rt + tok, totalSupply: 1_000_000_000_000_000n }
    : { virtualSol: vs + sol, virtualToken: vt - tok, realToken: rt - tok, totalSupply: 1_000_000_000_000_000n };
}
const rates = (e: Ev): FeeRates => ({ protocolBps: big(e.fee_basis_points), creatorBps: big(e.creator_fee_basis_points) });

for (const t of trades) {
  const e = t.event;
  test(`${t.name} ${t.signature.slice(0, 8)} matches the chain`, () => {
    const s = before(e);
    if (t.name === "sell_v3") {
      const q = quoteSell(s, big(t.args.amount), rates(e));
      assert.equal(q.solOut, big(e.sol_amount), "sol out");
      assert.equal(q.protocolFee, big(e.fee), "protocol fee");
      assert.equal(q.creatorFee, big(e.creator_fee), "creator fee");
      assert.ok(q.netSol >= big(t.args.min_sol_output), "net respects min_sol_output");
    } else if (t.name === "buy_exact_quote_in_v3") {
      const q = quoteBuyExactSol(s, big(t.args.spendable_quote_in), rates(e));
      assert.equal(q.solIn, big(e.sol_amount), "sol into curve");
      assert.equal(q.tokensOut, big(e.token_amount), "tokens out");
      assert.equal(q.protocolFee, big(e.fee), "protocol fee");
      assert.equal(q.creatorFee, big(e.creator_fee), "creator fee");
    } else {
      const q = quoteBuyTokens(s, big(t.args.amount), rates(e));
      assert.equal(q.tokensOut, big(e.token_amount), "tokens");
      assert.equal(q.solIn, big(e.sol_amount), "sol into curve");
      assert.equal(q.protocolFee, big(e.fee), "protocol fee");
      assert.equal(q.creatorFee, big(e.creator_fee), "creator fee");
    }
  });
}

test("a fresh curve is worth about 28 SOL", () => {
  const fresh: CurveState = { virtualSol: 30_000_000_000n, virtualToken: 1_073_000_000_000_000n, realToken: 793_100_000_000_000n, totalSupply: 1_000_000_000_000_000n };
  assert.equal(marketCapLamports(fresh), 27_958_993_476n);
});
