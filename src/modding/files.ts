import { MAX_FILE_BYTES, MAX_TEXTURE_BYTES } from "./api";
import { MOD_FILE_NAMES } from "./package";
import { readZip } from "./zip";

/** Chemin d'une texture PNG de mod (à n'importe quelle profondeur de dossier racine). */
export const TEXTURE_FILE_RE = /(^|[\\/])textures[\\/][^\\/]+\.png$/;

/** Taille maximale d'un fichier de mod selon son chemin, ou null si le jeu ne le lit pas. */
export function modFileLimit(path: string): number | null {
  const norm = path.replace(/\\/g, "/");
  if (norm.startsWith("__MACOSX/") || norm.includes("/__MACOSX/")) return null;
  if (TEXTURE_FILE_RE.test(norm)) return MAX_TEXTURE_BYTES;
  const base = norm.split("/").pop() ?? "";
  return (MOD_FILE_NAMES as readonly string[]).includes(base) ? MAX_FILE_BYTES : null;
}

/** Octets → base64 (par blocs, pour ne pas dépasser la pile d'appels). */
export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Contenu d'un fichier de mod tel que le jeu le stocke : texte UTF-8, ou base64 pour un PNG. */
export function decodeModFile(path: string, bytes: Uint8Array): string {
  if (TEXTURE_FILE_RE.test(path)) return toBase64(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`« ${path.split(/[\\/]/).pop()} » n'est pas un texte UTF-8 valide`);
  }
}

/** Importe un mod depuis une archive ZIP (le dossier racine éventuel est géré plus loin par `normalizeFiles`). */
export async function readModZip(data: Uint8Array): Promise<Map<string, string>> {
  const entries = await readZip(data, modFileLimit);
  const out = new Map<string, string>();
  for (const [path, bytes] of entries) out.set(path, decodeModFile(path, bytes));
  if (out.size === 0) throw new Error("L'archive ne contient aucun fichier de mod (mod.json introuvable)");
  return out;
}
