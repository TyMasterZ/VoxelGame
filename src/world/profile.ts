import { CHUNK_SIZE } from "./chunk";

/** Nature du monde : dalle plate infinie (historique) ou planète cubique. */
export type WorldProfile = { kind: "flat" } | { kind: "planet"; faceChunks: number };

export const MIN_FACE_CHUNKS = 4;
export const MAX_FACE_CHUNKS = 10000;
export const DEFAULT_FACE_CHUNKS = 64;
export const FLAT_PROFILE: WorldProfile = { kind: "flat" };

/** Valide un profil venu du disque ou du réseau (donnée non fiable) ; `undefined` = monde plat historique. */
export function parseProfile(raw: unknown): WorldProfile | null {
  if (raw === undefined) return FLAT_PROFILE;
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === "flat") return FLAT_PROFILE;
  const n = r.faceChunks;
  if (r.kind === "planet" && typeof n === "number" && Number.isInteger(n) && n >= MIN_FACE_CHUNKS && n <= MAX_FACE_CHUNKS) return { kind: "planet", faceChunks: n };
  return null;
}

/** Demi-côté de la planète en blocs (une face fait `faceChunks` chunks de 16 blocs). */
export const planetHalf = (faceChunks: number): number => (faceChunks * CHUNK_SIZE) / 2;
