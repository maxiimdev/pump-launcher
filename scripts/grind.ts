// Fills the vanity mint pool: node scripts/grind.ts [count=5] [suffix=pump] [dir=keys/mints]
// Each key is written as <address>.json (Solana keypair format, mode 0600). The launcher takes one per launch.
import fs from "node:fs";
import path from "node:path";
import { Keypair } from "@solana/web3.js";
import { grind } from "../src/vanity.ts";

const count = Number(process.argv[2] ?? 5);
const suffix = process.argv[3] ?? "pump";
const dir = process.argv[4] ?? "keys/mints";
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const started = Date.now();
let last = 0;
await grind({
  suffix,
  count,
  onProgress: (tries) => {
    if (Date.now() - last < 5000) return;
    last = Date.now();
    const rate = tries / ((Date.now() - started) / 1000);
    process.stderr.write(`  ${(tries / 1e6).toFixed(1)}M tries, ${(rate / 1000).toFixed(0)}k/s\n`);
  },
  onKey: (k) => {
    // Sanity check: the secret really derives the address.
    const kp = Keypair.fromSecretKey(Uint8Array.from(k.secretKey));
    if (kp.publicKey.toBase58() !== k.address || !k.address.endsWith(suffix)) throw new Error(`bad key ${k.address}`);
    fs.writeFileSync(path.join(dir, `${k.address}.json`), JSON.stringify(k.secretKey), { mode: 0o600 });
    console.log(`${k.address}  (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  },
});
