// Sells the whole position in one coin and closes the token account (rent comes back).
// Usage: LAUNCHER_KEYPAIR=keys/dev.json LAUNCHER_ENV_FILE=.openinfra.env \
//   node scripts/sell.ts --mint <mint> [--min-sol 0] [--routes openinfra,helius] [--sell-cu-price 1000000] [--yes]
import readline from "node:readline";
import { PublicKey } from "@solana/web3.js";
import { connection, rpc } from "../src/config.ts";
import { loadKeypair } from "../src/wallet.ts";
import { TOKEN_2022_PROGRAM_ID, ata, closeTokenAccountIx, fetchBondingCurve, fetchFeeConfig, fetchGlobal, pickBuybackRecipient, sellIx } from "../src/pump/pump.ts";
import { feeRates, quoteSell, stateOf } from "../src/pump/curve.ts";
import { computeBudgetIxs, toTransaction } from "../src/launch.ts";
import { tipIx } from "../src/send/tips.ts";
import { Router, heliusSenderRoute, openInfraRoute, type Route } from "../src/send/routes.ts";
import { loadOurLookupTable } from "../src/send/alt.ts";

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const fmt = (l: bigint | number) => (Number(l) / 1e9).toFixed(6);
if (!arg("mint")) throw new Error("--mint is required");
const mint = new PublicKey(arg("mint")!);
const routeNames = arg("routes", "openinfra,helius")!.split(",");
const ROUTES: Record<string, () => Route> = { openinfra: () => openInfraRoute(), helius: () => heliusSenderRoute({ region: "fra" }) };
const router = new Router(routeNames.map((r) => ROUTES[r]()));
const conn = connection("processed");
const payer = loadKeypair();
const [global, feeConfig, curve, table] = await Promise.all([fetchGlobal(conn), fetchFeeConfig(conn), fetchBondingCurve(conn, mint), loadOurLookupTable()]);
if (!global || !feeConfig || !curve) throw new Error("cannot read pump accounts for this mint");
if (curve.complete) throw new Error("this coin has left the bonding curve (migrated); sell it on PumpSwap instead");
const userAta = ata(payer.publicKey, mint, TOKEN_2022_PROGRAM_ID);
const tokens = BigInt((await rpc("getTokenAccountBalance", [userAta.toBase58(), { commitment: "processed" }])).value.amount);
const q = quoteSell(stateOf(curve), tokens, feeRates(feeConfig, stateOf(curve), curve.creator_fee_bps));
const minSol = BigInt(Math.round(Number(arg("min-sol", "0")) * 1e9));
console.log(`selling ${tokens} raw tokens of ${mint.toBase58()} -> ~${fmt(q.netSol)} SOL now (minimum accepted ${fmt(minSol)})`);
if (!argv.includes("--yes")) {
  const rl = readline.createInterface({ input: process.stdin });
  process.stdout.write("Type SELL and Enter: ");
  const a = (await rl[Symbol.asyncIterator]().next()).value?.trim();
  rl.close();
  if (a !== "SELL") process.exit(0);
}
const { value } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
const ixs = [
  ...computeBudgetIxs({ unitLimit: 140_000, microLamportsPerUnit: Number(arg("sell-cu-price", "1000000")) }),
  ...(tokens > 0n ? [sellIx({ mint, user: payer.publicKey, buybackFeeRecipient: pickBuybackRecipient(global), amount: tokens, minSolOut: minSol })] : []),
  closeTokenAccountIx(userAta, payer.publicKey),
  ...(routeNames.includes("helius") ? [tipIx(payer.publicKey, "helius", 10_000n)] : []),
];
const tx = toTransaction(payer.publicKey, ixs, value.blockhash, table ? [table] : []);
tx.sign([payer]);
const b64 = Buffer.from(tx.serialize()).toString("base64");
const sim = await rpc("simulateTransaction", [b64, { encoding: "base64", sigVerify: true, commitment: "processed" }]);
if (sim.value.err) throw new Error(`simulation failed ${JSON.stringify(sim.value.err)}: ${(sim.value.logs ?? []).slice(-5).join(" | ")}`);
const res = await router.send(b64);
console.log(res.map((r) => `${r.route}: ${r.ok ? "ok" : r.error}`).join(", "));
const sig = (await import("bs58")).default.encode(tx.signatures[0]);
for (let i = 0; i < 100; i++) {
  await new Promise((r) => setTimeout(r, 300));
  const st = (await rpc("getSignatureStatuses", [[sig]])).value[0];
  if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
    console.log(st.err ? `landed with error ${JSON.stringify(st.err)}` : `sold and token account closed: ${sig}`);
    process.exit(st.err ? 1 : 0);
  }
}
console.log(`not confirmed after 30 s: ${sig}`);
process.exit(1);
