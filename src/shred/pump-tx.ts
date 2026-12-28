// Pump trades read straight out of shred transactions (before execution): which coin, who, which way, and the
// limits the trader set, so the curve effect can be predicted with the exact curve math.
import bs58 from "bs58";
import { PUMP_PROGRAM_ID, IDL, decodeInstructionData } from "../pump/idl.ts";
import type { ParsedTx } from "./entries.ts";

const PUMP = PUMP_PROGRAM_ID.toBuffer();
const NAMES = new Map(IDL.instructions.map((i) => [Buffer.from(i.discriminator).toString("hex"), i]));

export type PumpIntent =
  | { kind: "create"; mint: string; user: string; name: string; symbol: string }
  | { kind: "buy_exact_sol"; mint: string; user: string; spend: bigint; minTokensOut: bigint }
  | { kind: "buy_tokens"; mint: string; user: string; tokens: bigint; maxSolCost: bigint }
  | { kind: "sell"; mint: string; user: string; tokens: bigint; minSolOut: bigint };

export type PumpTxIntents = { signature: string; intents: PumpIntent[]; unresolved: number };

/** Account key by instruction-account position; null when it lives in an address lookup table. */
function keyAt(tx: ParsedTx, ixAccounts: number[], pos: number): string | null {
  const i = ixAccounts[pos];
  return i !== undefined && i < tx.accountKeys.length ? bs58.encode(tx.accountKeys[i]) : null;
}

export function pumpIntents(tx: ParsedTx): PumpTxIntents | null {
  const pumpIndex = tx.accountKeys.findIndex((k) => k.equals(PUMP));
  if (pumpIndex < 0) return null; // program ids are always static keys
  const intents: PumpIntent[] = [];
  let unresolved = 0;
  for (const ix of tx.instructions) {
    if (ix.programIdIndex !== pumpIndex || ix.data.length < 8) continue;
    const def = NAMES.get(ix.data.subarray(0, 8).toString("hex"));
    if (!def) continue;
    const pos = (name: string) => def.accounts.findIndex((a) => a.name === name);
    const mintPos = pos("base_mint") >= 0 ? pos("base_mint") : pos("mint");
    const userPos = pos("user");
    if (mintPos < 0 || userPos < 0) continue;
    const mint = keyAt(tx, ix.accounts, mintPos);
    const user = keyAt(tx, ix.accounts, userPos);
    if (!mint || !user) {
      unresolved++;
      continue;
    }
    let args: Record<string, any>;
    try {
      args = decodeInstructionData(def.name, ix.data);
    } catch {
      continue;
    }
    switch (def.name) {
      case "create":
      case "create_v2":
        intents.push({ kind: "create", mint, user, name: args.name, symbol: args.symbol });
        break;
      case "buy_exact_sol_in":
        intents.push({ kind: "buy_exact_sol", mint, user, spend: args.spendable_sol_in, minTokensOut: args.min_tokens_out });
        break;
      case "buy_exact_quote_in_v2":
      case "buy_exact_quote_in_v3":
        intents.push({ kind: "buy_exact_sol", mint, user, spend: args.spendable_quote_in, minTokensOut: args.min_tokens_out });
        break;
      case "buy":
      case "buy_v2":
      case "buy_v3":
        intents.push({ kind: "buy_tokens", mint, user, tokens: args.amount, maxSolCost: args.max_sol_cost });
        break;
      case "sell":
      case "sell_v2":
      case "sell_v3":
        intents.push({ kind: "sell", mint, user, tokens: args.amount, minSolOut: args.min_sol_output });
        break;
    }
  }
  return intents.length || unresolved ? { signature: bs58.encode(tx.signatures[0]), intents, unresolved } : null;
}

/** True when the transaction lists one of `keys` among its static accounts: a trade on our coin through any program
 *  (router, bot, mayhem agent) shows up here even when its amounts cannot be decoded. */
export function touchesAny(tx: ParsedTx, keys: Buffer[]): boolean {
  return tx.accountKeys.some((k) => keys.some((w) => k.equals(w)));
}
