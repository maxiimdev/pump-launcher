// Fallback curve source: reads the bonding curves of the tracked mints with one getMultipleAccounts call per
// interval. It keeps the engine fed when the hub is down, and costs ~1 request per interval whatever the count.
import { PublicKey } from "@solana/web3.js";
import { rpc } from "../config.ts";
import { decodeAccount } from "../pump/idl.ts";
import { pda, type BondingCurve } from "../pump/pump.ts";
import { stateOf } from "../pump/curve.ts";
import type { CurveUpdate } from "../engine.ts";

export function pollCurves(opts: {
  mints: () => string[];
  onUpdate: (u: CurveUpdate) => void;
  intervalMs?: number;
  commitment?: "processed" | "confirmed";
  onError?: (e: unknown) => void;
}): { stop(): void } {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const loop = async () => {
    if (stopped) return;
    const mints = opts.mints();
    if (mints.length) {
      try {
        // getMultipleAccounts takes up to 100 keys per call.
        for (let i = 0; i < mints.length; i += 100) {
          const batch = mints.slice(i, i + 100);
          const res = await rpc<{ context: { slot: number }; value: ({ data: [string, string] } | null)[] }>("getMultipleAccounts", [
            batch.map((m) => pda.bondingCurve(new PublicKey(m)).toBase58()),
            { encoding: "base64", commitment: opts.commitment ?? "processed" },
          ]);
          res.value.forEach((acc, j) => {
            if (!acc) return;
            const curve = decodeAccount<BondingCurve>("BondingCurve", Buffer.from(acc.data[0], "base64"));
            // The account state is the end of the slot, so it supersedes any trade event of that slot.
            opts.onUpdate({ mint: batch[j], state: stateOf(curve), slot: res.context.slot, txIndex: Number.MAX_SAFE_INTEGER, source: "rpc", receivedAt: Date.now() });
          });
        }
      } catch (e) {
        opts.onError?.(e);
      }
    }
    if (!stopped) timer = setTimeout(loop, opts.intervalMs ?? 1000);
  };
  void loop();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
