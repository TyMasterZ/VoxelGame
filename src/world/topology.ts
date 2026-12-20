/** Topologie d’un monde borné : comment les coordonnées au-delà des bords se rattachent au monde (monde borné, tore). */

/** Liaison entre un repère de plaque et celui de la voisine : canonique = M·repère + T (coordonnées globales). */
export interface Link {
  to: number;
  m00: number;
  m01: number;
  m10: number;
  m11: number;
  tx: number;
  tz: number;
}

/** Placement d'un chunk canonique dans le repère du joueur : repère = M·canonique + T. */
export interface Placement {
  id: number;
  m00: number;
  m01: number;
  m10: number;
  m11: number;
  tx: number;
  tz: number;
}

export const IDENTITY: Placement = { id: 0, m00: 1, m01: 0, m10: 0, m11: 1, tx: 0, tz: 0 };

export interface ChunkRef {
  cx: number;
  cz: number;
  place: Placement;
}

/** Écart ramené à la copie la plus proche d'un monde de période `period` (0 = pas de périodicité). */
export function nearest(d: number, period: number): number {
  return period > 0 ? d - Math.round(d / period) * period : d;
}

export interface Topology {
  /** Côté du monde en blocs si ses bords opposés se rejoignent (tore), sinon 0. */
  readonly period: number;
  /** Cellule canonique d’une cellule du repère du joueur ; faux si elle n’existe pas (hors du monde borné). */
  canonical(x: number, z: number, out: { x: number; z: number }): boolean;
  /** Chunk du repère du joueur → chunk canonique et placement ; null s’il n’y a rien à voir. */
  chunk(ccx: number, ccz: number): ChunkRef | null;
  placement(id: number): Placement;
  /** Point continu qui a franchi un bord : sa position recalée et la liaison utilisée ; null s’il est dans son repère. */
  exit(x: number, z: number): { x: number; z: number; link: Link } | null;
}
