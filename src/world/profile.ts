/**
 * Nature du monde : toujours borné. Dalle plate entourée d'un mur invisible infranchissable, ou tore (les bords
 * opposés se rejoignent : est ↔ ouest, nord ↔ sud), ou monde de test (dalle plate bornée avec un bassin d'eau au centre). Pas de monde infini : la génération y devient instable
 * loin de l'origine.
 */
export type WorldProfile = { kind: "bounded"; faceChunks: number; /** Générateur du relief : `RELIEF` (montagnes, rivières, lacs) ; absent : le premier, gardé pour les parties qui l'utilisent. */ relief?: typeof RELIEF } | { kind: "torus"; faceChunks: number } | { kind: "test"; faceChunks: number };

/** Version du générateur de relief des nouveaux mondes bornés. Les blocs non modifiés ne sont pas sauvegardés : un ancien monde doit garder le sien. */
export const RELIEF = 3;

/** Profil d'un monde qui vient d'être créé. */
export const newProfile = (kind: WorldProfile["kind"], faceChunks: number): WorldProfile => (kind === "bounded" ? { kind, faceChunks, relief: RELIEF } : { kind, faceChunks });

/** Plus petit monde : la vue (12 chunks au plus) doit rester bien en deçà de la moitié du côté. */
export const MIN_FACE_CHUNKS = 32;
export const MAX_FACE_CHUNKS = 10000;
export const DEFAULT_FACE_CHUNKS = 64;

/** Vrai pour le profil d'un monde créé avec une version antérieure du relief, qui ne peut plus être généré. */
export function isOldRelief(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return r.kind === "bounded" && typeof r.relief === "number" && r.relief < RELIEF;
}

/** Valide un profil venu du disque ou du réseau (donnée non fiable). */
export function parseProfile(raw: unknown): WorldProfile | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const n = r.faceChunks;
  if ((r.kind === "bounded" || r.kind === "torus" || r.kind === "test") && typeof n === "number" && Number.isInteger(n) && n >= MIN_FACE_CHUNKS && n <= MAX_FACE_CHUNKS) {
    if (r.kind !== "bounded" || r.relief === undefined) return { kind: r.kind, faceChunks: n };
    if (r.relief === RELIEF) return { kind: r.kind, faceChunks: n, relief: RELIEF };
  }
  return null;
}
