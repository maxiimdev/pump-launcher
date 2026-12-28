// Loads the dev wallet from a Solana keypair file (JSON array of 64 bytes). The key never leaves this process and is
// never logged; the file must not be readable by group or others.
import fs from "node:fs";
import { Keypair } from "@solana/web3.js";

export function loadKeypair(path = process.env.LAUNCHER_KEYPAIR): Keypair {
  if (!path) throw new Error("LAUNCHER_KEYPAIR is not set");
  const st = fs.statSync(path);
  if (st.mode & 0o077) throw new Error(`${path} is readable by group/others (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`);
  const bytes = JSON.parse(fs.readFileSync(path, "utf8"));
  if (!Array.isArray(bytes) || bytes.length !== 64) throw new Error(`${path} is not a 64-byte Solana keypair file`);
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}
