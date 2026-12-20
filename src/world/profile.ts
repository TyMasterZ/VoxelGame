/**
 * Nature du monde : dalle plate infinie (historique, multijoueur), dalle plate bornée par un mur invisible,
 * ou tore (les bords opposés se rejoignent : est ↔ ouest, nord ↔ sud).
 */
export type WorldProfile = { kind: "flat" } | { kind: "bounded"; faceChunks: number } | { kind: "torus"; faceChunks: number };

/** Plus petit monde borné : la vue (12 chunks au plus) doit rester bien en deçà de la moitié du côté. */
export const MIN_FACE_CHUNKS = 32;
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
  if ((r.kind === "bounded" || r.kind === "torus") && typeof n === "number" && Number.isInteger(n) && n >= MIN_FACE_CHUNKS && n <= MAX_FACE_CHUNKS) return { kind: r.kind, faceChunks: n };
  return null;
}
