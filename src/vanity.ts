// Grinds mint keypairs whose base58 address ends with a suffix (default "pump"), on all CPU cores.
// The suffix check is arithmetic: the last k base58 digits of an address are its value mod 58^k, so no base58
// string is built per attempt.
import crypto from "node:crypto";
import os from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function suffixTarget(suffix: string): { mod: bigint; value: bigint } {
  let value = 0n;
  for (const ch of suffix) {
    const d = ALPHABET.indexOf(ch);
    if (d < 0) throw new Error(`"${ch}" is not a base58 character`);
    value = value * 58n + BigInt(d);
  }
  return { mod: 58n ** BigInt(suffix.length), value };
}

/** A Solana keypair file body: 64 bytes, seed then public key. */
export type VanityKey = { address: string; secretKey: number[] };

function keypairFromJwk(jwk: crypto.JsonWebKey): { seed: Buffer; pub: Buffer } {
  return { seed: Buffer.from(jwk.d!, "base64url"), pub: Buffer.from(jwk.x!, "base64url") };
}

function encodeBase58(bytes: Buffer): string {
  let n = BigInt("0x" + (bytes.toString("hex") || "0"));
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

function grindLoop(suffix: string, onFound: (k: VanityKey) => boolean, onProgress?: (tries: number) => void): void {
  const { mod, value } = suffixTarget(suffix);
  let tries = 0;
  for (;;) {
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    const { seed, pub } = keypairFromJwk(privateKey.export({ format: "jwk" }));
    tries++;
    if (BigInt("0x" + pub.toString("hex")) % mod === value) {
      if (!onFound({ address: encodeBase58(pub), secretKey: [...seed, ...pub] })) return;
    }
    if (onProgress && tries % 50_000 === 0) onProgress(tries);
  }
}

if (!isMainThread && workerData?.vanity) {
  grindLoop(
    workerData.suffix,
    (k) => {
      parentPort!.postMessage({ found: k });
      return true;
    },
    (tries) => parentPort!.postMessage({ tries }),
  );
}

/** Finds `count` keypairs ending with `suffix` using `threads` workers. */
export function grind(opts: { suffix?: string; count?: number; threads?: number; onKey?: (k: VanityKey) => void; onProgress?: (tries: number) => void }): Promise<VanityKey[]> {
  const suffix = opts.suffix ?? "pump";
  const count = opts.count ?? 1;
  const threads = opts.threads ?? Math.max(1, os.availableParallelism() - 1);
  suffixTarget(suffix); // validate before starting workers
  return new Promise((resolve, reject) => {
    const found: VanityKey[] = [];
    const tries = new Array<number>(threads).fill(0);
    const workers: Worker[] = [];
    const stop = () => workers.forEach((w) => w.terminate());
    for (let i = 0; i < threads; i++) {
      const w = new Worker(new URL(import.meta.url), { workerData: { vanity: true, suffix } });
      w.on("message", (m: { found?: VanityKey; tries?: number }) => {
        if (m.tries) {
          tries[i] = m.tries;
          opts.onProgress?.(tries.reduce((a, b) => a + b, 0));
        }
        if (m.found && found.length < count) {
          found.push(m.found);
          opts.onKey?.(m.found);
          if (found.length === count) {
            stop();
            resolve(found);
          }
        }
      });
      w.on("error", (e) => {
        stop();
        reject(e);
      });
      workers.push(w);
    }
  });
}
