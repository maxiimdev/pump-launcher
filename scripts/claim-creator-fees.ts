// Collects our creator fees: everything in the dev wallet's creator vault above its rent minimum (the 0.30% creator
// fee of every trade on our coins, swept there by pump.fun every few minutes, plus ~0.0009 SOL per launch).
// Usage: LAUNCHER_KEYPAIR=keys/dev.json LAUNCHER_ENV_FILE=.openinfra.env \
//   node scripts/claim-creator-fees.ts [--min 0.0001] [--yes]
import bs58 from "bs58";
import { connection, rpc } from "../src/config.ts";
import { loadKeypair } from "../src/wallet.ts";
import { claimableCreatorFees, collectCreatorFeeIx, creatorVault } from "../src/pump/pump.ts";
import { computeBudgetIxs, toTransaction } from "../src/launch.ts";

const argv = process.argv.slice(2);
const i = argv.indexOf("--min");
const min = BigInt(Math.round(Number(i >= 0 ? argv[i + 1] : "0.0001") * 1e9));
const conn = connection("confirmed");
const payer = loadKeypair();
const claimable = await claimableCreatorFees(conn, payer.publicKey);
console.log(`creator vault ${creatorVault(payer.publicKey).toBase58()}: ${(Number(claimable) / 1e9).toFixed(6)} SOL claimable`);
if (claimable < min) {
  console.log(`below --min ${(Number(min) / 1e9).toFixed(6)} SOL; nothing to do`);
  process.exit(0);
}
const { value } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
const tx = toTransaction(payer.publicKey, [...computeBudgetIxs({ unitLimit: 30_000, microLamportsPerUnit: 10_000 }), collectCreatorFeeIx(payer.publicKey)], value.blockhash);
tx.sign([payer]);
const b64 = Buffer.from(tx.serialize()).toString("base64");
const sim = await rpc("simulateTransaction", [b64, { encoding: "base64", sigVerify: true, commitment: "confirmed" }]);
if (sim.value.err) throw new Error(`simulation failed ${JSON.stringify(sim.value.err)}`);
if (!argv.includes("--yes")) {
  console.log("simulation OK; add --yes to collect");
  process.exit(0);
}
const sig = await rpc<string>("sendTransaction", [b64, { encoding: "base64", skipPreflight: true, maxRetries: 3 }]);
for (let n = 0; n < 60; n++) {
  await new Promise((r) => setTimeout(r, 500));
  const st = (await rpc("getSignatureStatuses", [[sig]])).value[0];
  if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
    console.log(st.err ? `landed with error ${JSON.stringify(st.err)}` : `collected ${(Number(claimable) / 1e9).toFixed(6)} SOL: ${sig}`);
    process.exit(st.err ? 1 : 0);
  }
}
console.log(`not confirmed after 30 s: ${bs58.encode(tx.signatures[0])}`);
process.exit(1);
