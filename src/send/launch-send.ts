// Sends the launch: create_v2 + dev buy (one transaction, signed by the dev wallet and the vanity mint key) with
// tips, on every route. A launch is not speculative, so it also goes through OpenInfra and Helius Sender.
import bs58 from "bs58";
import type { AddressLookupTableAccount, Keypair } from "@solana/web3.js";
import { planLaunch, toTransaction, type CoinMeta, type LaunchPlan } from "../launch.ts";
import { tipIx } from "./tips.ts";
import type { BlockhashCache } from "./blockhash.ts";
import type { Router, SendResult } from "./routes.ts";
import type { FeeConfig, Global } from "../pump/pump.ts";

export type LaunchSend = { plan: LaunchPlan; signature: string; base64: string; size: number };

export function buildLaunch(p: {
  payer: Keypair;
  mint: Keypair;
  meta: CoinMeta;
  buyLamports: bigint;
  global: Global;
  feeConfig: FeeConfig;
  blockhash: BlockhashCache;
  lookupTables?: AddressLookupTableAccount[];
  creatorFeeBps?: bigint;
  /** 0 leaves the tip out. */
  jitoTipLamports: bigint;
  heliusTipLamports: bigint;
  /** null lets the runtime set the default limit, saving one instruction. */
  computeUnitLimit?: number | null;
  microLamportsPerUnit?: number;
}): LaunchSend {
  const plan = planLaunch({
    payer: p.payer.publicKey,
    mint: p.mint.publicKey,
    meta: p.meta,
    buyLamports: p.buyLamports,
    global: p.global,
    feeConfig: p.feeConfig,
    creatorFeeBps: p.creatorFeeBps,
    compute: { unitLimit: p.computeUnitLimit, microLamportsPerUnit: p.microLamportsPerUnit ?? 200_000 },
  });
  const ixs = [
    ...plan.instructions,
    ...(p.heliusTipLamports > 0n ? [tipIx(p.payer.publicKey, "helius", p.heliusTipLamports)] : []),
    ...(p.jitoTipLamports > 0n ? [tipIx(p.payer.publicKey, "jito", p.jitoTipLamports)] : []),
  ];
  const tx = toTransaction(p.payer.publicKey, ixs, p.blockhash.get().blockhash, p.lookupTables ?? []);
  tx.sign([p.payer, p.mint]);
  const raw = tx.serialize();
  if (raw.length > 1232) throw new Error(`launch transaction is ${raw.length} bytes (limit 1232): create the lookup table or shorten the metadata`);
  return { plan, signature: bs58.encode(tx.signatures[0]), base64: Buffer.from(raw).toString("base64"), size: raw.length };
}

export async function sendLaunch(router: Router, built: LaunchSend): Promise<SendResult[]> {
  return router.send(built.base64);
}
