// Take-profit rule for the dev position: sell everything as soon as selling now would return the cost plus the
// target. The sell carries min_sol_output = cost + target, so if the price moves away before it lands (or a
// pre-confirmation signal was wrong) the sell fails instead of selling below target.
import { quoteSell, type CurveState, type FeeRates } from "./pump/curve.ts";

export type Position = {
  tokens: bigint;
  /** Lamports paid for the tokens, curve fees included. */
  buyCost: bigint;
  /** Other launch costs (rent, tx fees, tips) counted against profit when includeOverhead is set. */
  overhead: bigint;
};

export type Targets = {
  /** Sell when profit / cost reaches this percentage (e.g. 15 for +15%). */
  profitPct?: number;
  /** Sell when profit reaches this many lamports. */
  profitLamports?: bigint;
  /** Count `overhead` in the cost basis. Default true. */
  includeOverhead?: boolean;
};

export type Decision = {
  sell: boolean;
  /** What selling everything now would return after fees. */
  netSol: bigint;
  cost: bigint;
  profit: bigint;
  profitPct: number;
  /** Lowest acceptable sell proceeds: the cost plus the smallest target that triggered. */
  minSolOut: bigint;
  reason?: "pct" | "lamports";
};

export function costBasis(p: Position, t: Targets): bigint {
  return p.buyCost + (t.includeOverhead === false ? 0n : p.overhead);
}

/** Smallest proceeds that satisfy a target, or null when no target is set. */
export function targetProceeds(p: Position, t: Targets): bigint | null {
  const cost = costBasis(p, t);
  const options: bigint[] = [];
  if (t.profitPct !== undefined) options.push(cost + (cost * BigInt(Math.round(t.profitPct * 100))) / 10_000n);
  if (t.profitLamports !== undefined) options.push(cost + t.profitLamports);
  return options.length ? options.reduce((a, b) => (a < b ? a : b)) : null;
}

export function decide(p: Position, s: CurveState, f: FeeRates, t: Targets): Decision {
  const cost = costBasis(p, t);
  const netSol = p.tokens > 0n ? quoteSell(s, p.tokens, f).netSol : 0n;
  const profit = netSol - cost;
  const profitPct = cost > 0n ? Number((profit * 1_000_000n) / cost) / 10_000 : 0;
  const goal = targetProceeds(p, t);
  const base = { netSol, cost, profit, profitPct, minSolOut: goal ?? 0n };
  if (goal === null || p.tokens === 0n || netSol < goal) return { ...base, sell: false };
  const pctGoal = t.profitPct !== undefined ? cost + (cost * BigInt(Math.round(t.profitPct * 100))) / 10_000n : null;
  return { ...base, sell: true, reason: pctGoal !== null && goal === pctGoal ? "pct" : "lamports" };
}
