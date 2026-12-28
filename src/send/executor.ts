// The live executor: builds the sell-all transaction (compute budget, sell_v3 with min_sol_output, tips), signs it
// with the dev key, sends it on every allowed route and watches the signature.
//   speculative sell (the known curve does not reach the target): by default the same routes as any sell, since a
//     reverted sell costs only ~0.00001 SOL in fees; speculativeMode "revert-protected" limits it to Jito bundles
//     (free when they revert, but Jito dropped every bundle from the server as Invalid in the 2026-11-11 test);
//   confirmed or manual sell: the same signed bytes to every route.
// sellAll() answers within `decideWindowMs`; a transaction that has not landed by then keeps being tracked until its
// blockhash expires, and onLateLand() reports it if it lands after all.
import bs58 from "bs58";
import { PublicKey, type AddressLookupTableAccount, type Keypair } from "@solana/web3.js";
import { planSellAll, toTransaction } from "../launch.ts";
import { tipIx } from "./tips.ts";
import type { BlockhashCache } from "./blockhash.ts";
import type { Router, SendResult } from "./routes.ts";
import type { Executor, SellResult, Tracked } from "../engine.ts";
import type { Decision } from "../strategy.ts";
import type { Global } from "../pump/pump.ts";
import { rpc } from "../config.ts";

export type SigStatus = { err: unknown; confirmationStatus?: string } | null;

export type LiveExecutorConfig = {
  payer: Keypair;
  global: Global;
  router: Router;
  blockhash: BlockhashCache;
  lookupTables?: AddressLookupTableAccount[];
  /** 0 leaves the tip out (use 0 when the route is not in the router). */
  jitoTipLamports: bigint;
  heliusTipLamports: bigint;
  computeUnitLimit?: number;
  microLamportsPerUnit?: number;
  /** "all" (default): speculative sells use every route; "revert-protected": Jito bundles only. */
  speculativeMode?: "all" | "revert-protected";
  decideWindowMs?: number;
  trackForMs?: number;
  pollMs?: number;
  statuses?: (sigs: string[]) => Promise<SigStatus[]>;
  log?: (e: Record<string, unknown>) => void;
  onLateLand?: (id: string, signature: string) => void;
};

const defaultStatuses = async (sigs: string[]): Promise<SigStatus[]> => (await rpc<{ value: SigStatus[] }>("getSignatureStatuses", [sigs])).value;

type Built = { signature: string; base64: string; size: number; blockhash: string; builtAt: number; tokens: bigint };

export class LiveExecutor implements Executor {
  private readonly c: Required<Omit<LiveExecutorConfig, "lookupTables" | "log" | "onLateLand">> & Pick<LiveExecutorConfig, "lookupTables" | "log" | "onLateLand">;
  /** Pre-signed sells, so reacting to a signal costs a send and nothing else. Keyed by position, min out, mode. */
  private readonly ready = new Map<string, Built>();
  /** Added to the CU price of each build: every signed sell differs, so a retry is never dropped as a duplicate. */
  private nonce = 0;


  constructor(c: LiveExecutorConfig) {
    this.c = {
      computeUnitLimit: 120_000,
      microLamportsPerUnit: 200_000,
      decideWindowMs: 2_500,
      trackForMs: 60_000,
      pollMs: 300,
      statuses: defaultStatuses,
      speculativeMode: "all",
      ...c,
    };
  }

  private key(t: Tracked, minSolOut: bigint, speculative: boolean): string {
    return `${t.id}:${minSolOut}:${speculative && this.c.speculativeMode === "revert-protected" ? "rp" : "all"}`;
  }

  /** Builds and signs sells for these min-outs ahead of time; call it every second or so (fresh blockhash). */
  prepare(t: Tracked, minSolOuts: bigint[]): void {
    for (const minSolOut of minSolOuts) {
      for (const speculative of this.c.speculativeMode === "revert-protected" ? [false, true] : [false]) {
        try {
          const b = this.buildSell(t, { minSolOut } as Decision, speculative);
          this.ready.set(this.key(t, minSolOut, speculative), b);
        } catch {
          // no fresh blockhash yet: sellAll builds on demand
        }
      }
    }
  }

  /** Builds and signs the sell. Exposed for dry runs and tests. */
  buildSell(t: Tracked, d: Pick<Decision, "minSolOut">, speculative: boolean): Built {
    const payer = this.c.payer.publicKey;
    const bh = this.c.blockhash.get();
    const ixs = [
      ...planSellAll({
        payer,
        mint: new PublicKey(t.mint),
        tokens: t.position.tokens,
        minSolOut: d.minSolOut,
        global: this.c.global,
        compute: { unitLimit: this.c.computeUnitLimit, microLamportsPerUnit: this.c.microLamportsPerUnit + (this.nonce++ % 1000) },
      }),
      ...(this.c.heliusTipLamports > 0n && !(speculative && this.c.speculativeMode === "revert-protected") ? [tipIx(payer, "helius", this.c.heliusTipLamports)] : []),
      ...(this.c.jitoTipLamports > 0n ? [tipIx(payer, "jito", this.c.jitoTipLamports)] : []), // last, in the same transaction as the sell
    ];
    const tx = toTransaction(payer, ixs, bh.blockhash, this.c.lookupTables ?? []);
    tx.sign([this.c.payer]);
    const raw = tx.serialize();
    return { signature: bs58.encode(tx.signatures[0]), base64: Buffer.from(raw).toString("base64"), size: raw.length, blockhash: bh.blockhash, builtAt: Date.now(), tokens: t.position.tokens };
  }

  async sellAll(t: Tracked, d: Decision): Promise<SellResult> {
    const t0 = performance.now();
    const speculative = d.minSolOut > d.netSol;
    const k = this.key(t, d.minSolOut, speculative);
    let built = this.ready.get(k);
    this.ready.delete(k); // one use only
    const prebuilt = !!built && built.tokens === t.position.tokens && Date.now() - built.builtAt < 30_000;
    if (!prebuilt) {
      try {
        built = this.buildSell(t, d, speculative);
      } catch (e) {
        return { ok: false, error: `build: ${(e as Error).message}` };
      }
    }
    const b = built!;
    const readyMs = +(performance.now() - t0).toFixed(2);
    this.c.log?.({ event: "sell_sending", id: t.id, signature: b.signature, prebuilt, readyMs });
    const sent: SendResult[] = await this.c.router.send(b.base64, { revertProtectedOnly: speculative && this.c.speculativeMode === "revert-protected" });
    this.c.log?.({ event: "sell_sent", id: t.id, signature: b.signature, speculative, minSolOut: String(d.minSolOut), prebuilt, readyMs, routes: sent });
    built = b;
    if (!sent.some((r) => r.ok)) return { ok: false, signature: built.signature, error: `no route accepted: ${sent.map((r) => `${r.route}: ${r.error}`).join("; ")}` };

    const deadline = Date.now() + this.c.decideWindowMs;
    const expires = Date.now() + this.c.trackForMs;
    for (;;) {
      const st = await this.status(built.signature);
      if (st) {
        if (st.err) return { ok: false, signature: built.signature, error: `landed with error ${JSON.stringify(st.err)}` };
        return { ok: true, signature: built.signature, proceeds: d.netSol };
      }
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, this.c.pollMs));
    }
    // Not landed yet: let the engine go on (a new signal can send a new sell) and keep watching this one.
    void this.watchLate(t.id, built.signature, expires);
    return { ok: false, signature: built.signature, error: "not landed within the decision window" };
  }

  private async status(sig: string): Promise<SigStatus> {
    try {
      return (await this.c.statuses([sig]))[0] ?? null;
    } catch {
      return null;
    }
  }

  private async watchLate(id: string, sig: string, until: number): Promise<void> {
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, this.c.pollMs * 3));
      const st = await this.status(sig);
      if (st) {
        if (!st.err) this.c.onLateLand?.(id, sig);
        return;
      }
    }
  }
}
