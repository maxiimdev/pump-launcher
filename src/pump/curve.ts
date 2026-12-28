// Bonding-curve math for SOL-quoted pump coins, exact to the lamport (checked against real TradeEvents in
// test/curve.test.ts). Constant product on virtual reserves; each fee is ceil(sol * bps / 10_000) on the SOL
// that enters or leaves the curve. The buyback fee is a share of the protocol fee, not an extra charge.
import type { BondingCurve, FeeConfig } from "./pump.ts";

export type CurveState = { virtualSol: bigint; virtualToken: bigint; realToken: bigint; totalSupply: bigint };
export type FeeRates = { protocolBps: bigint; creatorBps: bigint };

const BPS = 10_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const feeOf = (sol: bigint, bps: bigint) => ceilDiv(sol * bps, BPS);

export function stateOf(curve: BondingCurve): CurveState {
  return {
    virtualSol: curve.virtual_quote_reserves,
    virtualToken: curve.virtual_token_reserves,
    realToken: curve.real_token_reserves,
    totalSupply: curve.token_total_supply,
  };
}

export function marketCapLamports(s: CurveState): bigint {
  return s.virtualToken === 0n ? 0n : (s.virtualSol * s.totalSupply) / s.virtualToken;
}

/** Fee rates for a trade at the curve's current market cap. A creator fee set at create time (creator_fee_bps on
 *  the curve) overrides the tier's creator fee. */
export function feeRates(cfg: FeeConfig, s: CurveState, curveCreatorBps = 0n): FeeRates {
  const mcap = marketCapLamports(s);
  let fees = cfg.flat_fees;
  for (const t of cfg.fee_tiers) if (mcap >= t.market_cap_lamports_threshold) fees = t.fees;
  return { protocolBps: fees.protocol_fee_bps + fees.lp_fee_bps, creatorBps: curveCreatorBps > 0n ? curveCreatorBps : fees.creator_fee_bps };
}

export type BuyQuote = { solIn: bigint; protocolFee: bigint; creatorFee: bigint; totalCost: bigint; tokensOut: bigint };
export type SellQuote = { solOut: bigint; protocolFee: bigint; creatorFee: bigint; netSol: bigint };

/** buy_exact_quote_in: spend at most `spend` lamports in total. The curve receives the largest amount whose
 *  fees still fit in `spend`. */
export function quoteBuyExactSol(s: CurveState, spend: bigint, f: FeeRates): BuyQuote {
  let solIn = (spend * BPS) / (BPS + f.protocolBps + f.creatorBps);
  while (solIn > 0n && solIn + feeOf(solIn, f.protocolBps) + feeOf(solIn, f.creatorBps) > spend) solIn--;
  // The program prices the tokens one lamport below the SOL it takes (checked against mainnet events).
  let tokensOut = solIn > 0n ? ((solIn - 1n) * s.virtualToken) / (s.virtualSol + solIn - 1n) : 0n;
  if (tokensOut > s.realToken) tokensOut = s.realToken;
  const protocolFee = feeOf(solIn, f.protocolBps);
  const creatorFee = feeOf(solIn, f.creatorBps);
  return { solIn, protocolFee, creatorFee, totalCost: solIn + protocolFee + creatorFee, tokensOut };
}

/** buy (exact tokens): SOL that enters the curve for `tokens`, plus fees. */
export function quoteBuyTokens(s: CurveState, tokens: bigint, f: FeeRates): BuyQuote {
  const t = tokens > s.realToken ? s.realToken : tokens;
  const solIn = ceilDiv(t * s.virtualSol, s.virtualToken - t);
  const protocolFee = feeOf(solIn, f.protocolBps);
  const creatorFee = feeOf(solIn, f.creatorBps);
  return { solIn, protocolFee, creatorFee, totalCost: solIn + protocolFee + creatorFee, tokensOut: t };
}

/** sell: SOL that leaves the curve for `tokens`, and what the seller keeps after fees. */
export function quoteSell(s: CurveState, tokens: bigint, f: FeeRates): SellQuote {
  const solOut = (tokens * s.virtualSol) / (s.virtualToken + tokens);
  const protocolFee = feeOf(solOut, f.protocolBps);
  const creatorFee = feeOf(solOut, f.creatorBps);
  return { solOut, protocolFee, creatorFee, netSol: solOut - protocolFee - creatorFee };
}

export function applyBuy(s: CurveState, solIn: bigint, tokensOut: bigint): CurveState {
  return { ...s, virtualSol: s.virtualSol + solIn, virtualToken: s.virtualToken - tokensOut, realToken: s.realToken - tokensOut };
}
export function applySell(s: CurveState, solOut: bigint, tokens: bigint): CurveState {
  return { ...s, virtualSol: s.virtualSol - solOut, virtualToken: s.virtualToken + tokens, realToken: s.realToken + tokens };
}
