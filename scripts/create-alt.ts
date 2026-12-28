// Creates (or tops up) our address lookup table with the dev wallet. Without --yes it only prints the plan and
// simulates; with --yes it sends real transactions that cost about 0.006 SOL of rent plus fees.
// Usage: LAUNCHER_KEYPAIR=/path/dev.json node scripts/create-alt.ts [--yes]
import fs from "node:fs";
import path from "node:path";
import { AddressLookupTableProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction, type TransactionInstruction } from "@solana/web3.js";
import { connection, rpc } from "../src/config.ts";
import { loadKeypair } from "../src/wallet.ts";
import { fetchGlobal } from "../src/pump/pump.ts";
import { staticAddresses } from "../src/launch.ts";
import { ALT_STATE_FILE, loadOurLookupTable, missingFrom } from "../src/send/alt.ts";

const send = process.argv.includes("--yes");
const conn = connection("confirmed");
const payer = loadKeypair();
const global = await fetchGlobal(conn);
if (!global) throw new Error("cannot read pump Global");
const wanted = staticAddresses(global);
const existing = await loadOurLookupTable();

async function run(label: string, ixs: TransactionInstruction[]) {
  const { value } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const tx = new VersionedTransaction(
    new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: value.blockhash, instructions: [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }), ...ixs] }).compileToV0Message(),
  );
  tx.sign([payer]);
  const b64 = Buffer.from(tx.serialize()).toString("base64");
  const sim = await rpc("simulateTransaction", [b64, { encoding: "base64", commitment: "confirmed" }]);
  if (sim.value.err) throw new Error(`${label}: simulation failed ${JSON.stringify(sim.value.err)}\n${(sim.value.logs ?? []).slice(-8).join("\n")}`);
  console.log(`${label}: simulation OK (${sim.value.unitsConsumed} CU)`);
  if (!send) return;
  const sig = await rpc<string>("sendTransaction", [b64, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" }]);
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const st = (await rpc("getSignatureStatuses", [[sig]])).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
      if (st.err) throw new Error(`${label}: landed with error ${JSON.stringify(st.err)}`);
      console.log(`${label}: confirmed ${sig}`);
      return;
    }
  }
  throw new Error(`${label}: not confirmed after 60 s (${sig})`);
}

let tableAddress = existing?.key;
let toAdd = existing ? missingFrom(existing, wanted) : wanted;
console.log(`payer ${payer.publicKey.toBase58()}, balance ${((await conn.getBalance(payer.publicKey)) / 1e9).toFixed(4)} SOL`);
console.log(`addresses wanted ${wanted.length}, table ${tableAddress?.toBase58() ?? "not created"}, to add ${toAdd.length}`);
const rent = await conn.getMinimumBalanceForRentExemption(56 + 32 * wanted.length);
console.log(`rent for a ${wanted.length}-address table: ${(rent / 1e9).toFixed(6)} SOL (returned if the table is closed later)`);
if (!toAdd.length) process.exit(0);

if (!tableAddress) {
  const slot = await conn.getSlot("finalized");
  const [create, address] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
  tableAddress = address;
  // Create and fill in one go when it fits; extend takes at most ~20 addresses per transaction.
  const first = toAdd.slice(0, 20);
  await run("create + extend", [create, AddressLookupTableProgram.extendLookupTable({ lookupTable: address, authority: payer.publicKey, payer: payer.publicKey, addresses: first })]);
  toAdd = toAdd.slice(first.length);
  if (send) {
    fs.mkdirSync(path.dirname(ALT_STATE_FILE), { recursive: true });
    fs.writeFileSync(ALT_STATE_FILE, JSON.stringify({ address: address.toBase58(), authority: payer.publicKey.toBase58(), createdAt: new Date().toISOString() }, null, 1) + "\n");
  }
}
for (let i = 0; i < toAdd.length; i += 20) {
  const chunk = toAdd.slice(i, i + 20);
  if (!send && !existing) {
    console.log(`extend (${chunk.length} more): runs after the table exists`);
    continue;
  }
  await run(`extend ${chunk.length}`, [AddressLookupTableProgram.extendLookupTable({ lookupTable: tableAddress!, authority: payer.publicKey, payer: payer.publicKey, addresses: chunk })]);
}
console.log(send ? `table ${tableAddress!.toBase58()} saved to ${ALT_STATE_FILE}; it is usable from the next slot` : "dry run only: add --yes to send");
