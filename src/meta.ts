// Coin metadata (the JSON that create_v2's `uri` points to, in the pump.fun format) and where it is hosted.
// pump.fun's own upload API sits behind Cloudflare (403 from our servers), so either pass a ready URI or upload to
// Pinata (PINATA_JWT in the env file). Pinata upload is written to Pinata's v3 API and has not been run yet.
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";

export type MetaInput = {
  name: string;
  symbol: string;
  description?: string;
  twitter?: string;
  telegram?: string;
  website?: string;
};

/** pump.fun limits (create_v2 errors NameTooLong / SymbolTooLong / UriTooLong otherwise). */
export const LIMITS = { name: 32, symbol: 10, uri: 200 };

export function validateMeta(m: MetaInput, uri?: string): void {
  if (!m.name || Buffer.byteLength(m.name) > LIMITS.name) throw new Error(`name must be 1-${LIMITS.name} bytes`);
  if (!m.symbol || Buffer.byteLength(m.symbol) > LIMITS.symbol) throw new Error(`symbol must be 1-${LIMITS.symbol} bytes`);
  if (uri !== undefined && Buffer.byteLength(uri) > LIMITS.uri) throw new Error(`uri must be at most ${LIMITS.uri} bytes`);
}

export function metadataJson(m: MetaInput, imageUrl: string): Record<string, unknown> {
  return {
    name: m.name,
    symbol: m.symbol,
    description: m.description ?? "",
    image: imageUrl,
    showName: true,
    createdOn: "https://pump.fun",
    ...(m.twitter ? { twitter: m.twitter } : {}),
    ...(m.telegram ? { telegram: m.telegram } : {}),
    ...(m.website ? { website: m.website } : {}),
  };
}

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

async function pinataUpload(name: string, body: Blob, jwt: string): Promise<string> {
  const form = new FormData();
  form.append("network", "public");
  form.append("name", name);
  form.append("file", body, name);
  const res = await fetch("https://uploads.pinata.cloud/v3/files", { method: "POST", headers: { Authorization: `Bearer ${jwt}` }, body: form, signal: AbortSignal.timeout(30_000) });
  const json = (await res.json().catch(() => ({}))) as { data?: { cid?: string }; error?: unknown };
  if (!res.ok || !json.data?.cid) throw new Error(`Pinata upload failed: HTTP ${res.status} ${JSON.stringify(json.error ?? json).slice(0, 200)}`);
  return json.data.cid;
}

/** Uploads the image and the metadata JSON to IPFS through Pinata and returns the metadata URI. */
export async function uploadToPinata(m: MetaInput, imagePath: string, opts: { jwt?: string; gateway?: string } = {}): Promise<string> {
  const jwt = opts.jwt ?? process.env.PINATA_JWT ?? config.pinataJwt;
  if (!jwt) throw new Error("PINATA_JWT is not set; pass --uri instead");
  const gateway = opts.gateway ?? "https://ipfs.io/ipfs/";
  const ext = path.extname(imagePath).toLowerCase();
  const type = MIME[ext];
  if (!type) throw new Error(`image must be one of ${Object.keys(MIME).join(" ")}`);
  const imageCid = await pinataUpload(`${m.symbol}${ext}`, new Blob([fs.readFileSync(imagePath)], { type }), jwt);
  const json = JSON.stringify(metadataJson(m, `${gateway}${imageCid}`));
  const metaCid = await pinataUpload(`${m.symbol}.json`, new Blob([json], { type: "application/json" }), jwt);
  return `${gateway}${metaCid}`;
}
