// Runtime configuration. Secrets come from the environment or from a private env file
// (default ~/.config/pump-launcher/openinfra.env, override with LAUNCHER_ENV_FILE); they are never logged.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Connection } from "@solana/web3.js";

function loadEnvFile(file: string): Record<string, string> {
  if (!fs.existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const envFile = process.env.LAUNCHER_ENV_FILE ?? path.join(os.homedir(), ".config/pump-launcher/openinfra.env");
const fileEnv = loadEnvFile(envFile);
const get = (k: string, d?: string) => process.env[k] ?? fileEnv[k] ?? d;

export const config = {
  rpcUrl: get("LAUNCHER_RPC_URL", "https://rpc.sol.openinfra.sh")!,
  wsUrl: get("LAUNCHER_WS_URL", "wss://ws.sol.openinfra.sh")!,
  apiKey: get("OPENINFRA_API_KEY"),
  /** Optional: lifts Helius Sender from 1 to 50 requests per second. */
  heliusApiKey: get("HELIUS_API_KEY"),
  /** Optional Jito auth UUID (x-jito-auth). */
  jitoAuth: get("JITO_AUTH_UUID"),
  /** Optional: Pinata JWT for uploading coin metadata to IPFS. */
  pinataJwt: get("PINATA_JWT"),
};

/** Raw JSON-RPC call. Used for reads that web3.js 1.x cannot parse (it rejects version-1 transactions). */
export async function rpc<T = any>(method: string, params: unknown[] = []): Promise<T> {
  if (!config.apiKey) throw new Error(`OPENINFRA_API_KEY is not set (env or ${envFile})`);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(config.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": config.apiKey },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (!body.error) return body.result as T;
    // -32005: per-method rate limit (getTransaction has a low one). Back off and retry a few times.
    if (body.error.code === -32005 && attempt < 5) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    throw new Error(`${method}: ${body.error.message}`);
  }
}

export function connection(commitment: "processed" | "confirmed" = "confirmed"): Connection {
  if (!config.apiKey) throw new Error(`OPENINFRA_API_KEY is not set (env or ${envFile})`);
  return new Connection(config.rpcUrl, {
    commitment,
    httpHeaders: { "x-api-key": config.apiKey },
    wsEndpoint: config.wsUrl,
    disableRetryOnRateLimit: false,
  });
}
