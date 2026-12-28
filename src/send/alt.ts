// Our address lookup table: the per-program accounts every launch and sell uses (staticAddresses()). Tip accounts
// are deliberately absent (Jito ignores tips paid to lookup-table accounts).
import fs from "node:fs";
import path from "node:path";
import { AddressLookupTableAccount, PublicKey } from "@solana/web3.js";
import { rpc } from "../config.ts";

export const ALT_STATE_FILE = process.env.LAUNCHER_ALT_FILE ?? path.resolve("data/lookup-table.json");

export async function fetchLookupTable(address: PublicKey | string): Promise<AddressLookupTableAccount | null> {
  const key = typeof address === "string" ? new PublicKey(address) : address;
  const r = await rpc<{ value: { data: [string, string] } | null }>("getAccountInfo", [key.toBase58(), { encoding: "base64", commitment: "confirmed" }]);
  if (!r.value) return null;
  return new AddressLookupTableAccount({ key, state: AddressLookupTableAccount.deserialize(Buffer.from(r.value.data[0], "base64")) });
}

/** The table recorded by scripts/create-alt.ts, or null before it exists. */
export async function loadOurLookupTable(file = ALT_STATE_FILE): Promise<AddressLookupTableAccount | null> {
  if (!fs.existsSync(file)) return null;
  const { address } = JSON.parse(fs.readFileSync(file, "utf8"));
  return fetchLookupTable(address);
}

/** Addresses from `wanted` that the table does not hold yet. */
export function missingFrom(table: AddressLookupTableAccount, wanted: PublicKey[]): PublicKey[] {
  const have = new Set(table.state.addresses.map((a) => a.toBase58()));
  return wanted.filter((a) => !have.has(a.toBase58()));
}
