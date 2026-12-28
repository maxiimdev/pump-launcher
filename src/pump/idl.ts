// Generic Anchor IDL helpers for the pump program: account resolution from PDA seeds, Borsh encoding of
// instruction args and decoding of program accounts. Everything is driven by src/pump/idl.json (the live IDL),
// so a program upgrade only needs a fresh IDL file.
import { PublicKey, type AccountMeta, TransactionInstruction } from "@solana/web3.js";
import idlJson from "./idl.json" with { type: "json" };

type Seed =
  | { kind: "const"; value: number[] }
  | { kind: "account"; path: string; account?: string }
  | { kind: "arg"; path: string };
type IdlAccountItem = {
  name: string;
  writable?: boolean;
  signer?: boolean;
  optional?: boolean;
  address?: string;
  pda?: { seeds: Seed[]; program?: Seed };
};
type IdlType =
  | string
  | { defined: { name: string } }
  | { option: IdlType }
  | { vec: IdlType }
  | { array: [IdlType, number] };
type IdlField = { name?: string; type: IdlType } | IdlType;
type IdlTypeDef = {
  name: string;
  type: { kind: "struct"; fields?: IdlField[] } | { kind: "enum"; variants: { name: string; fields?: IdlField[] }[] };
};
type IdlInstruction = { name: string; discriminator: number[]; accounts: IdlAccountItem[]; args: { name: string; type: IdlType }[] };
type Idl = {
  address: string;
  instructions: IdlInstruction[];
  accounts: { name: string; discriminator: number[] }[];
  types: IdlTypeDef[];
  events?: { name: string; discriminator: number[] }[];
};

export const IDL = idlJson as unknown as Idl;
export const PUMP_PROGRAM_ID = new PublicKey(IDL.address);
const TYPES = new Map(IDL.types.map((t) => [t.name, t]));
const INSTRUCTIONS = new Map(IDL.instructions.map((i) => [i.name, i]));

export function instruction(name: string): IdlInstruction {
  const ix = INSTRUCTIONS.get(name);
  if (!ix) throw new Error(`pump IDL has no instruction ${name}`);
  return ix;
}

// ---------- account resolution ----------

/** Known values for account resolution: account names -> pubkeys, plus dotted account-data fields such as
 *  "bonding_curve.creator" and instruction args (for `arg` seeds). */
export type ResolveContext = {
  accounts: Record<string, PublicKey>;
  fields?: Record<string, PublicKey>;
  args?: Record<string, unknown>;
};

function seedBytes(seed: Seed, ctx: ResolveContext, resolved: Map<string, PublicKey>): Buffer | undefined {
  if (seed.kind === "const") return Buffer.from(seed.value);
  if (seed.kind === "account") {
    if (seed.path.includes(".")) return ctx.fields?.[seed.path]?.toBuffer();
    return resolved.get(seed.path)?.toBuffer();
  }
  const v = ctx.args?.[seed.path];
  if (v instanceof PublicKey) return v.toBuffer();
  if (typeof v === "string") return Buffer.from(v);
  if (typeof v === "bigint") {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(v);
    return b;
  }
  return undefined;
}

/** Resolves every account of an instruction in IDL order. Throws if one cannot be resolved. */
export function resolveAccounts(ixName: string, ctx: ResolveContext): AccountMeta[] {
  const ix = instruction(ixName);
  const resolved = new Map<string, PublicKey>();
  for (const a of ix.accounts) {
    if (ctx.accounts[a.name]) resolved.set(a.name, ctx.accounts[a.name]);
    else if (a.address) resolved.set(a.name, new PublicKey(a.address));
    // Anchor's event-CPI `program` account is the program itself; some IDL entries omit its address.
    else if (a.name === "program") resolved.set(a.name, PUMP_PROGRAM_ID);
  }
  // PDAs can depend on each other (associated_bonding_curve needs bonding_curve), so iterate to a fixed point.
  for (let pass = 0; pass < ix.accounts.length; pass++) {
    let progress = false;
    for (const a of ix.accounts) {
      if (resolved.has(a.name) || !a.pda) continue;
      const parts = a.pda.seeds.map((s) => seedBytes(s, ctx, resolved));
      if (parts.some((p) => p === undefined)) continue;
      let programId = PUMP_PROGRAM_ID;
      if (a.pda.program) {
        const p = seedBytes(a.pda.program, ctx, resolved);
        if (!p) continue;
        programId = new PublicKey(p);
      }
      resolved.set(a.name, PublicKey.findProgramAddressSync(parts as Buffer[], programId)[0]);
      progress = true;
    }
    if (!progress) break;
  }
  return ix.accounts.map((a) => {
    const pubkey = resolved.get(a.name);
    if (!pubkey) throw new Error(`${ixName}: cannot resolve account ${a.name}`);
    return { pubkey, isSigner: !!a.signer, isWritable: !!a.writable };
  });
}

// ---------- Borsh encoding ----------

function fieldsOf(def: IdlTypeDef): IdlField[] {
  if (def.type.kind !== "struct") throw new Error(`${def.name} is not a struct`);
  return def.type.fields ?? [];
}
const fieldType = (f: IdlField): IdlType => (typeof f === "object" && "type" in f ? f.type : (f as IdlType));
const fieldName = (f: IdlField, i: number): string => (typeof f === "object" && "name" in f && f.name ? f.name : String(i));

function encodeValue(type: IdlType, value: unknown, out: Buffer[]): void {
  if (typeof type === "string") {
    switch (type) {
      case "bool":
        out.push(Buffer.from([value ? 1 : 0]));
        return;
      case "u8":
        out.push(Buffer.from([Number(value)]));
        return;
      case "u16": {
        const b = Buffer.alloc(2);
        b.writeUInt16LE(Number(value));
        out.push(b);
        return;
      }
      case "u32": {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(Number(value));
        out.push(b);
        return;
      }
      case "u64": {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(BigInt(value as bigint));
        out.push(b);
        return;
      }
      case "i64": {
        const b = Buffer.alloc(8);
        b.writeBigInt64LE(BigInt(value as bigint));
        out.push(b);
        return;
      }
      case "pubkey":
        out.push((value as PublicKey).toBuffer());
        return;
      case "string": {
        const s = Buffer.from(String(value), "utf8");
        const len = Buffer.alloc(4);
        len.writeUInt32LE(s.length);
        out.push(len, s);
        return;
      }
    }
    throw new Error(`encode: unsupported type ${type}`);
  }
  if ("option" in type) {
    if (value === null || value === undefined) out.push(Buffer.from([0]));
    else {
      out.push(Buffer.from([1]));
      encodeValue(type.option, value, out);
    }
    return;
  }
  if ("vec" in type) {
    const arr = value as unknown[];
    const len = Buffer.alloc(4);
    len.writeUInt32LE(arr.length);
    out.push(len);
    for (const v of arr) encodeValue(type.vec, v, out);
    return;
  }
  if ("array" in type) {
    for (const v of value as unknown[]) encodeValue(type.array[0], v, out);
    return;
  }
  const def = TYPES.get(type.defined.name);
  if (!def) throw new Error(`encode: unknown type ${type.defined.name}`);
  const fields = fieldsOf(def);
  // Single-field tuple structs (OptionBool, OptionU64) take the bare value.
  if (fields.length === 1 && fieldName(fields[0], 0) === "0" && (typeof value !== "object" || value === null)) {
    encodeValue(fieldType(fields[0]), value, out);
    return;
  }
  const obj = value as Record<string, unknown>;
  fields.forEach((f, i) => encodeValue(fieldType(f), obj[fieldName(f, i)], out));
}

export function encodeInstructionData(ixName: string, args: Record<string, unknown>): Buffer {
  const ix = instruction(ixName);
  const out: Buffer[] = [Buffer.from(ix.discriminator)];
  // The program accepts trailing optional args left off the wire, so a missing arg ends the data; a missing
  // arg followed by a present one is a caller error.
  const present = ix.args.map((a) => args[a.name] !== undefined);
  const last = present.lastIndexOf(true);
  ix.args.forEach((a, i) => {
    if (i > last) return;
    if (!present[i]) throw new Error(`${ixName}: missing arg ${a.name}`);
    encodeValue(a.type, args[a.name], out);
  });
  return Buffer.concat(out);
}

export function buildInstruction(ixName: string, ctx: ResolveContext, args: Record<string, unknown>): TransactionInstruction {
  return new TransactionInstruction({
    programId: PUMP_PROGRAM_ID,
    keys: resolveAccounts(ixName, { ...ctx, args: { ...args, ...ctx.args } }),
    data: encodeInstructionData(ixName, args),
  });
}

// ---------- Borsh decoding ----------

class Reader {
  offset = 0;
  readonly buf: Buffer;
  constructor(buf: Buffer) {
    this.buf = buf;
  }
  take(n: number): Buffer {
    if (this.offset + n > this.buf.length) throw new RangeError("decode: out of data");
    const b = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return b;
  }
}

function decodeValue(type: IdlType, r: Reader): unknown {
  if (typeof type === "string") {
    switch (type) {
      case "bool":
        return r.take(1)[0] !== 0;
      case "u8":
        return r.take(1)[0];
      case "u16":
        return r.take(2).readUInt16LE();
      case "u32":
        return r.take(4).readUInt32LE();
      case "u64":
        return r.take(8).readBigUInt64LE();
      case "i64":
        return r.take(8).readBigInt64LE();
      case "u128": {
        const b = r.take(16);
        return b.readBigUInt64LE(0) + (b.readBigUInt64LE(8) << 64n);
      }
      case "pubkey":
        return new PublicKey(r.take(32));
      case "string":
        return r.take(r.take(4).readUInt32LE()).toString("utf8");
    }
    throw new Error(`decode: unsupported type ${type}`);
  }
  if ("option" in type) return r.take(1)[0] ? decodeValue(type.option, r) : null;
  if ("vec" in type) {
    const n = r.take(4).readUInt32LE();
    return Array.from({ length: n }, () => decodeValue(type.vec, r));
  }
  if ("array" in type) return Array.from({ length: type.array[1] }, () => decodeValue(type.array[0], r));
  const def = TYPES.get(type.defined.name);
  if (!def) throw new Error(`decode: unknown type ${type.defined.name}`);
  if (def.type.kind === "enum") {
    const v = def.type.variants[r.take(1)[0]];
    return v.fields?.length ? { [v.name]: v.fields.map((f) => decodeValue(fieldType(f), r)) } : v.name;
  }
  const out: Record<string, unknown> = {};
  fieldsOf(def).forEach((f, i) => (out[fieldName(f, i)] = decodeValue(fieldType(f), r)));
  return out;
}

/** Decodes instruction data (discriminator + args) back into an args object. Tuple structs come back as
 *  objects keyed "0", so encodeInstructionData(name, decodeInstructionData(name, data)) round-trips. */
export function decodeInstructionData(ixName: string, data: Buffer): Record<string, unknown> {
  const ix = instruction(ixName);
  if (!data.subarray(0, 8).equals(Buffer.from(ix.discriminator))) throw new Error(`not a ${ixName} instruction`);
  const r = new Reader(data.subarray(8));
  const out: Record<string, unknown> = {};
  for (const a of ix.args) {
    if (r.offset >= r.buf.length) break; // trailing optional args left off the wire
    out[a.name] = decodeValue(a.type, r);
  }
  return out;
}

/** Decodes a program account. Accounts may be longer than the IDL layout (padding for upgrades), and older
 *  accounts may be shorter: fields past the end of the data are left undefined. */
export function decodeAccount<T = Record<string, unknown>>(name: string, data: Buffer): T {
  const meta = IDL.accounts.find((a) => a.name === name);
  if (!meta) throw new Error(`pump IDL has no account ${name}`);
  if (!data.subarray(0, 8).equals(Buffer.from(meta.discriminator))) throw new Error(`not a ${name} account`);
  const def = TYPES.get(name);
  if (!def) throw new Error(`pump IDL has no type ${name}`);
  const r = new Reader(data.subarray(8));
  const out: Record<string, unknown> = {};
  for (const [i, f] of fieldsOf(def).entries()) {
    try {
      out[fieldName(f, i)] = decodeValue(fieldType(f), r);
    } catch (e) {
      if (e instanceof RangeError) break;
      throw e;
    }
  }
  return out as T;
}

/** Decodes an Anchor event emitted through the event authority CPI (data = 8-byte event-CPI tag + event). */
export function decodeEvent(name: string, data: Buffer): Record<string, unknown> {
  const meta = IDL.events?.find((e) => e.name === name);
  if (!meta) throw new Error(`pump IDL has no event ${name}`);
  const def = TYPES.get(name);
  if (!def) throw new Error(`pump IDL has no type ${name}`);
  const body = data.subarray(0, 8).equals(Buffer.from(meta.discriminator)) ? data.subarray(8) : data.subarray(16);
  const r = new Reader(body);
  const out: Record<string, unknown> = {};
  for (const [i, f] of fieldsOf(def).entries()) {
    try {
      out[fieldName(f, i)] = decodeValue(fieldType(f), r);
    } catch (e) {
      if (e instanceof RangeError) break;
      throw e;
    }
  }
  return out;
}
