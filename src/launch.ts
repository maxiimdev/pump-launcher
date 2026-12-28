// Builds the launch transaction (create the coin and buy it as the dev, atomically) and the sell-all transaction.
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
} from "@solana/web3.js";
import { applyBuy, feeRates, quoteBuyExactSol, quoteSell, type CurveState, type FeeRates } from "./pump/curve.ts";
import {
  TOKEN_2022_PROGRAM_ID,
  buyExactSolInIx,
  createAtaIdempotentIx,
  createV2Ix,
  pickBuybackRecipient,
  sellIx,
  type FeeConfig,
  type Global,
} from "./pump/pump.ts";

export type CoinMeta = { name: string; symbol: string; uri: string };

export type LaunchPlan = {
  instructions: TransactionInstruction[];
  /** Tokens the dev buy returns on a fresh curve (the buy is in the same transaction, so nobody trades first). */
  expectedTokens: bigint;
  /** Lamports the buy costs, curve fees included. */
  buyCost: bigint;
  fees: FeeRates;
  curveAfter: CurveState;
};

export type ComputeOptions = { unitLimit?: number | null; microLamportsPerUnit?: number };

export function computeBudgetIxs(o: ComputeOptions = {}): TransactionInstruction[] {
  const ixs = o.unitLimit === null ? [] : [ComputeBudgetProgram.setComputeUnitLimit({ units: o.unitLimit ?? 300_000 })];
  if (o.microLamportsPerUnit) ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: o.microLamportsPerUnit }));
  return ixs;
}

/** The curve every SOL-quoted coin starts from. */
export function freshCurve(global: Global): CurveState {
  return {
    virtualSol: global.initial_virtual_sol_reserves,
    virtualToken: global.initial_virtual_token_reserves,
    realToken: global.initial_real_token_reserves,
    totalSupply: global.token_total_supply,
  };
}

export function planLaunch(p: {
  payer: PublicKey;
  mint: PublicKey;
  meta: CoinMeta;
  buyLamports: bigint;
  global: Global;
  feeConfig: FeeConfig;
  /** Creator fee set at create time, up to Global.max_configurable_creator_fee_bps; 0 keeps the default. */
  creatorFeeBps?: bigint;
  compute?: ComputeOptions;
}): LaunchPlan {
  const curve = freshCurve(p.global);
  const fees = feeRates(p.feeConfig, curve, p.creatorFeeBps ?? 0n);
  const q = quoteBuyExactSol(curve, p.buyLamports, fees);
  const buyback = pickBuybackRecipient(p.global);
  return {
    instructions: [
      ...computeBudgetIxs(p.compute),
      createV2Ix({ mint: p.mint, user: p.payer, ...p.meta, creatorFeeBps: p.creatorFeeBps ?? 0n }),
      createAtaIdempotentIx(p.payer, p.payer, p.mint, TOKEN_2022_PROGRAM_ID),
      // Nothing can trade between create and this buy, so the exact quote is safe as min_tokens_out.
      buyExactSolInIx({ mint: p.mint, user: p.payer, buybackFeeRecipient: buyback, spendLamports: p.buyLamports, minTokensOut: q.tokensOut }),
    ],
    expectedTokens: q.tokensOut,
    buyCost: q.totalCost,
    fees,
    curveAfter: applyBuy(curve, q.solIn, q.tokensOut),
  };
}

export function planSellAll(p: {
  payer: PublicKey;
  mint: PublicKey;
  tokens: bigint;
  minSolOut: bigint;
  global: Global;
  compute?: ComputeOptions;
}): TransactionInstruction[] {
  return [
    ...computeBudgetIxs({ unitLimit: 120_000, ...p.compute }),
    sellIx({ mint: p.mint, user: p.payer, buybackFeeRecipient: pickBuybackRecipient(p.global), amount: p.tokens, minSolOut: p.minSolOut }),
  ];
}

/** A v0 transaction. Pass our address lookup table once it exists: with maximum-length metadata the launch is
 *  1248 bytes without one (limit 1232), and the table also leaves room for a tip. */
export function toTransaction(payer: PublicKey, ixs: TransactionInstruction[], blockhash: string, lookupTables: AddressLookupTableAccount[] = []): VersionedTransaction {
  return new VersionedTransaction(
    new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(lookupTables),
  );
}

/** Addresses every launch and sell uses, for our address lookup table. */
export function staticAddresses(global: Global): PublicKey[] {
  // Build the launch and the sell for two unrelated mints and payers; whatever both share is per-program, not
  // per-coin or per-user.
  const collect = (seed: number) => {
    const payer = new PublicKey(Buffer.alloc(32, seed));
    const mint = new PublicKey(Buffer.alloc(32, seed + 1));
    const ixs = [
      createV2Ix({ mint, user: payer, name: "", symbol: "", uri: "" }),
      createAtaIdempotentIx(payer, payer, mint, TOKEN_2022_PROGRAM_ID),
      buyExactSolInIx({ mint, user: payer, buybackFeeRecipient: global.buyback_fee_recipients[0], spendLamports: 1n, minTokensOut: 1n }),
      ...planSellAll({ payer, mint, tokens: 1n, minSolOut: 1n, global }),
    ];
    const out = new Map<string, PublicKey>();
    for (const ix of ixs) {
      out.set(ix.programId.toBase58(), ix.programId);
      for (const k of ix.keys) out.set(k.pubkey.toBase58(), k.pubkey);
    }
    return out;
  };
  const a = collect(7);
  const b = collect(9);
  const shared = [...a.values()].filter((k) => b.has(k.toBase58()));
  // Every buyback recipient, since each trade picks one at random.
  for (const r of global.buyback_fee_recipients) if (!r.equals(PublicKey.default) && !shared.some((k) => k.equals(r))) shared.push(r);
  return shared;
}

export { quoteSell };
