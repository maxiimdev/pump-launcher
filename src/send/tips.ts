// Tip transfers for the landing services. Tips go inside the trading transaction itself (last instruction), so a
// reverting bundle pays nothing, and tip accounts are never put in an address lookup table (Jito ignores those).
import { PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";

/** Jito tip accounts (getTipAccounts; Jito documents them as constant). */
export const JITO_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
].map((k) => new PublicKey(k));

/** Helius Sender tip accounts. */
export const HELIUS_TIP_ACCOUNTS = [
  "4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE",
  "D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ",
  "9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta",
  "5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn",
  "2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD",
  "2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ",
  "wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF",
  "3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT",
  "4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey",
  "4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or",
].map((k) => new PublicKey(k));

export const JITO_MIN_TIP = 1_000n;
/** Helius Sender with ?swqos_only=true; the full /fast path needs 1_000_000. */
export const HELIUS_SWQOS_MIN_TIP = 5_000n;

const pick = (list: PublicKey[]) => list[Math.floor(Math.random() * list.length)];

export function tipIx(from: PublicKey, to: "jito" | "helius", lamports: bigint): TransactionInstruction {
  const min = to === "jito" ? JITO_MIN_TIP : HELIUS_SWQOS_MIN_TIP;
  if (lamports < min) throw new Error(`${to} tip ${lamports} is below the minimum ${min}`);
  return SystemProgram.transfer({ fromPubkey: from, toPubkey: pick(to === "jito" ? JITO_TIP_ACCOUNTS : HELIUS_TIP_ACCOUNTS), lamports });
}
