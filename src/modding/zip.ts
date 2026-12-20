/**
 * Lecteur ZIP minimal pour importer un mod : entrées stockées (0) ou deflate (8), pas de chiffrement,
 * pas de ZIP64, pas d'écriture. Le fichier vient d'un tiers : tailles déclarées et réelles sont bornées
 * (bombe de décompression), les en-têtes sont vérifiés et le CRC-32 de chaque entrée lue est contrôlé.
 */

export const MAX_ZIP_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 5000;
/** Total décompressé de toutes les entrées retenues : un mod légitime tient dans une fraction de cela. */
export const MAX_UNZIPPED_BYTES = 2 * 1024 * 1024;

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Décompresse du deflate brut en s'arrêtant (erreur) dès que `max` octets sont dépassés. */
async function inflateRaw(data: Uint8Array, max: number, name: string): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel();
        throw new Error(`« ${name} » dépasse ${Math.floor(max / 1024)} Kio une fois décompressé`);
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes("décompressé")) throw e;
    throw new Error(`« ${name} » : données compressées corrompues`);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Lit les entrées voulues d'une archive. `limit(chemin)` renvoie la taille maximale acceptée pour
 * une entrée (en octets, décompressée) ou `null` pour l'ignorer. Les chemins sont normalisés avec `/`.
 */
export async function readZip(data: Uint8Array, limit: (path: string) => number | null): Promise<Map<string, Uint8Array>> {
  if (data.length > MAX_ZIP_BYTES) throw new Error(`Archive trop lourde (${Math.floor(MAX_ZIP_BYTES / 1024 / 1024)} Mio maximum)`);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const bad = () => new Error("Archive ZIP invalide ou corrompue");

  // Fin de l'annuaire central : dans les 64 Kio + 22 octets de queue.
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad();
  const entries = view.getUint16(eocd + 10, true);
  const dirSize = view.getUint32(eocd + 12, true);
  const dirOffset = view.getUint32(eocd + 16, true);
  if (entries === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) throw new Error("Archives ZIP64 non gérées");
  if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0) throw new Error("Archives ZIP en plusieurs parties non gérées");
  if (entries > MAX_ENTRIES) throw new Error(`Archive avec trop de fichiers (${MAX_ENTRIES} maximum)`);
  if (dirOffset + dirSize > eocd) throw bad();

  const out = new Map<string, Uint8Array>();
  /** Plages de données compressées déjà utilisées : deux entrées ne doivent pas lire les mêmes octets. */
  const used: [number, number][] = [];
  let unzipped = 0;
  const decoder = new TextDecoder("utf-8");
  let p = dirOffset;
  for (let n = 0; n < entries; n++) {
    if (p + 46 > data.length || view.getUint32(p, true) !== SIG_CENTRAL) throw bad();
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    const compSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    if (p + 46 + nameLen > data.length) throw bad();
    const rawName = decoder.decode(data.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, "/");
    p += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith("/")) continue; // dossier
    const max = limit(rawName);
    if (max === null) continue;
    if (out.has(rawName)) throw new Error(`Archive avec un fichier en double : « ${rawName} »`);
    if (flags & 1) throw new Error(`« ${rawName} » est chiffré : non géré`);
    if (method !== 0 && method !== 8) throw new Error(`« ${rawName} » : méthode de compression ${method} non gérée`);
    if (size > max) throw new Error(`« ${rawName} » dépasse ${Math.floor(max / 1024)} Kio`);
    unzipped += size;
    if (unzipped > MAX_UNZIPPED_BYTES) throw new Error(`L'archive dépasse ${MAX_UNZIPPED_BYTES / 1024 / 1024} Mio une fois décompressée`);

    if (localOffset + 30 > data.length || view.getUint32(localOffset, true) !== SIG_LOCAL) throw bad();
    const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    if (start + compSize > data.length) throw bad();
    // Plusieurs entrées qui pointent vers les mêmes octets multiplieraient la taille décompressée sans coût dans l'archive.
    if (compSize > 0) {
      if (used.some(([a, b]) => start < b && a < start + compSize)) throw new Error("Archive ZIP invalide : des fichiers se chevauchent");
      used.push([start, start + compSize]);
    }
    const raw = data.subarray(start, start + compSize);

    let content: Uint8Array;
    if (method === 0) {
      if (compSize !== size) throw bad();
      content = raw.slice();
    } else {
      content = await inflateRaw(raw, max, rawName);
    }
    if (content.length !== size || crc32(content) !== crc) throw new Error(`« ${rawName} » est corrompu (somme de contrôle)`);
    out.set(rawName, content);
  }
  return out;
}
