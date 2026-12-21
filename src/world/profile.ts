/**
 * Nature du monde : toujours borné. Dalle plate entourée d'un mur invisible infranchissable, ou tore (les bords
 * opposés se rejoignent : est ↔ ouest, nord ↔ sud), ou monde de test (dalle plate bornée avec un bassin d'eau au centre). Pas de monde infini : la génération y devient instable
 * loin de l'origine.
 */
export type WorldProfile = { kind: "bounded"; faceChunks: number } | { kind: "torus"; faceChunks: number } | { kind: "test"; faceChunks: number };

/** Plus petit monde : la vue (12 chunks au plus) doit rester bien en deçà de la moitié du côté. */
export const MIN_FACE_CHUNKS = 32;
export const MAX_FACE_CHUNKS = 10000;
export const DEFAULT_FACE_CHUNKS = 64;

/** Valide un profil venu du disque ou du réseau (donnée non fiable). */
export function parseProfile(raw: unknown): WorldProfile | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const n = r.faceChunks;
  if ((r.kind === "bounded" || r.kind === "torus" || r.kind === "test") && typeof n === "number" && Number.isInteger(n) && n >= MIN_FACE_CHUNKS && n <= MAX_FACE_CHUNKS) return { kind: r.kind, faceChunks: n };
  return null;
}
