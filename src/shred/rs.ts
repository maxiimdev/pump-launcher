// Reed-Solomon over GF(2^8), compatible with the `reed-solomon-erasure` crate (galois_8) that Agave uses for shred
// FEC: polynomial 0x11D, a Vandermonde matrix made systematic (its top data x data block is the identity).
// Only reconstruction of missing data shards is needed here.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

const mul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
const div = (a: number, b: number) => {
  if (b === 0) throw new Error("division by zero in GF(256)");
  return a === 0 ? 0 : EXP[(LOG[a] + 255 - LOG[b]) % 255];
};
const pow = (a: number, n: number) => (n === 0 ? 1 : a === 0 ? 0 : EXP[(LOG[a] * n) % 255]);

type Matrix = Uint8Array[];

function identity(n: number): Matrix {
  return Array.from({ length: n }, (_, i) => {
    const r = new Uint8Array(n);
    r[i] = 1;
    return r;
  });
}

function multiply(a: Matrix, b: Matrix): Matrix {
  const rows = a.length;
  const inner = b.length;
  const cols = b[0].length;
  return Array.from({ length: rows }, (_, r) => {
    const out = new Uint8Array(cols);
    for (let c = 0; c < cols; c++) {
      let v = 0;
      for (let k = 0; k < inner; k++) v ^= mul(a[r][k], b[k][c]);
      out[c] = v;
    }
    return out;
  });
}

function invert(m: Matrix): Matrix {
  const n = m.length;
  const a = m.map((r) => Uint8Array.from(r));
  const inv = identity(n);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    while (pivot < n && a[pivot][col] === 0) pivot++;
    if (pivot === n) throw new Error("singular matrix");
    [a[col], a[pivot]] = [a[pivot], a[col]];
    [inv[col], inv[pivot]] = [inv[pivot], inv[col]];
    const p = a[col][col];
    if (p !== 1) {
      for (let c = 0; c < n; c++) {
        a[col][c] = div(a[col][c], p);
        inv[col][c] = div(inv[col][c], p);
      }
    }
    for (let r = 0; r < n; r++) {
      if (r === col || a[r][col] === 0) continue;
      const f = a[r][col];
      for (let c = 0; c < n; c++) {
        a[r][c] ^= mul(f, a[col][c]);
        inv[r][c] ^= mul(f, inv[col][c]);
      }
    }
  }
  return inv;
}

const encodingCache = new Map<string, Matrix>();

/** The (data + parity) x data encoding matrix; rows 0..data-1 are the identity. */
export function encodingMatrix(dataShards: number, parityShards: number): Matrix {
  const key = `${dataShards}:${parityShards}`;
  let m = encodingCache.get(key);
  if (!m) {
    const total = dataShards + parityShards;
    const vander = Array.from({ length: total }, (_, r) => Uint8Array.from({ length: dataShards }, (_, c) => pow(r, c)));
    m = multiply(vander, invert(vander.slice(0, dataShards)));
    encodingCache.set(key, m);
  }
  return m;
}

/** Computes parity shards from data shards (used by tests to check compatibility). */
export function encode(data: Uint8Array[], parityShards: number): Uint8Array[] {
  const m = encodingMatrix(data.length, parityShards);
  const len = data[0].length;
  return Array.from({ length: parityShards }, (_, p) => {
    const row = m[data.length + p];
    const out = new Uint8Array(len);
    for (let j = 0; j < data.length; j++) {
      const f = row[j];
      if (f === 0) continue;
      const src = data[j];
      for (let i = 0; i < len; i++) out[i] ^= mul(f, src[i]);
    }
    return out;
  });
}

/**
 * Rebuilds missing data shards. `shards` has data+parity entries in shard order, null where missing; all present
 * shards have the same length. Returns the data shards (present ones as given) or null if fewer than `dataShards`
 * shards are present.
 */
export function reconstructData(shards: (Uint8Array | null)[], dataShards: number): Uint8Array[] | null {
  const parity = shards.length - dataShards;
  const present = shards.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
  if (present.length < dataShards) return null;
  const missing = Array.from({ length: dataShards }, (_, i) => i).filter((i) => !shards[i]);
  if (!missing.length) return shards.slice(0, dataShards) as Uint8Array[];
  const use = present.slice(0, dataShards);
  const m = encodingMatrix(dataShards, parity);
  const decode = invert(use.map((i) => m[i]));
  const len = shards[use[0]]!.length;
  const out = shards.slice(0, dataShards) as (Uint8Array | null)[];
  for (const d of missing) {
    const row = decode[d];
    const shard = new Uint8Array(len);
    for (let j = 0; j < dataShards; j++) {
      const f = row[j];
      if (f === 0) continue;
      const src = shards[use[j]]!;
      for (let i = 0; i < len; i++) shard[i] ^= mul(f, src[i]);
    }
    out[d] = shard;
  }
  return out as Uint8Array[];
}
