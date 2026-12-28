import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { grind, suffixTarget } from "../src/vanity.ts";

test("suffix arithmetic matches base58 strings", () => {
  for (let i = 0; i < 200; i++) {
    const kp = Keypair.generate();
    const addr = kp.publicKey.toBase58();
    const { mod, value } = suffixTarget(addr.slice(-3));
    assert.equal(BigInt("0x" + kp.publicKey.toBuffer().toString("hex")) % mod, value);
  }
});

test("rejects non-base58 suffixes", () => {
  assert.throws(() => suffixTarget("p0mp"));
  assert.throws(() => suffixTarget("pIl"));
});

test("grinds a valid keypair for a short suffix", async () => {
  const [k] = await grind({ suffix: "pu", count: 1, threads: 2 });
  const kp = Keypair.fromSecretKey(Uint8Array.from(k.secretKey));
  assert.equal(kp.publicKey.toBase58(), k.address);
  assert.ok(k.address.endsWith("pu"));
});
