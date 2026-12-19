import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntry {
  name: string;
  data?: Uint8Array | string;
  /** 0 = stocké, 8 = deflate (défaut 8). */
  method?: number;
  flags?: number;
  /** Écrase les champs de l'en-tête pour fabriquer des archives mensongères. */
  crc?: number;
  size?: number;
  /** Données déjà « compressées » à écrire telles quelles. */
  raw?: Uint8Array;
}

const u16 = (n: number) => Buffer.from([n & 255, (n >> 8) & 255]);
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};

/** Écrit une archive ZIP minimale (sans ZIP64). */
export function makeZip(entries: ZipEntry[], opts: { eocdEntries?: number } = {}): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(typeof e.data === "string" ? Buffer.from(e.data, "utf8") : (e.data ?? new Uint8Array()));
    const method = e.method ?? 8;
    const body = e.raw ? Buffer.from(e.raw) : method === 8 ? deflateRawSync(data) : data;
    const name = Buffer.from(e.name, "utf8");
    const crc = e.crc ?? crc32(data);
    const size = e.size ?? data.length;
    const flags = e.flags ?? 0;
    const local = Buffer.concat([u32(0x04034b50), u16(20), u16(flags), u16(method), u16(0), u16(0x21), u32(crc), u32(body.length), u32(size), u16(name.length), u16(0), name, body]);
    central.push(Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(flags), u16(method), u16(0), u16(0x21), u32(crc), u32(body.length), u32(size), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name]));
    parts.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central);
  const eocd = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(opts.eocdEntries ?? entries.length), u16(opts.eocdEntries ?? entries.length), u32(dir.length), u32(offset), u16(0)]);
  return new Uint8Array(Buffer.concat([...parts, dir, eocd]));
}
