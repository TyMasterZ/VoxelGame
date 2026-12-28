/**
 * Nappe sur sol naturel. Une case retient 8 directions d'arrivée (N, S, E, O et diagonales) avec le meilleur niveau pour chacune (4 bits par
 * direction, le tout dans un entier). L'eau perd 2 niveaux par case et ne fait que s'éloigner de sa source : venue de l'est elle continue à
 * l'est, au nord ou au sud ; venue du nord-est, au nord ou à l'est. Les dépendances n'ont donc pas de cycle.
 */
import { HORIZONTAL } from "../cellKey";
import type { Nature } from "./terrain";

export interface SheetCells {
  nature(x: number, y: number, z: number): Nature;
  /** Niveau d'une case `source`. */
  sourceLevel(x: number, y: number, z: number): number;
  /** État actuel d'une case (0 : sèche). */
  state(x: number, y: number, z: number): number;
  /** Cellule canonique ; null hors du monde. */
  canon(x: number, z: number): { x: number; z: number } | null;
}

/** Perte de niveau par case. */
const SLOPE = 2;
/** Rang (0..7) de la direction (sx, sz), à l'indice (sx + 1) × 3 + sz + 1 ; le centre n'en est pas une. */
const RANK = [0, 1, 2, 3, -1, 4, 5, 6, 7];
const shiftOf = (sx: number, sz: number): number => RANK[(sx + 1) * 3 + sz + 1]! * 4;

/** Niveau affiché : le meilleur des directions. */
export function sheetLevel(state: number): number {
  let best = 0;
  for (let s = state; s !== 0; s >>>= 4) best = Math.max(best, s & 15);
  return best;
}

/**
 * Nouvel état de la case (x, y, z), vide ou source, d'après ses 4 voisines. Une source laisse passer la nappe des autres sources (elle n'en
 * montre rien) : la couper ne retire que son eau, sans creuser de trou dans celle des autres.
 */
export function sheetState(cells: SheetCells, x: number, y: number, z: number): number {
  let state = 0;
  const put = (sx: number, sz: number, level: number) => {
    const shift = shiftOf(sx, sz);
    if (level > ((state >>> shift) & 15)) state = ((state & ~(15 << shift)) | (level << shift)) >>> 0;
  };
  for (const [dx, dz] of HORIZONTAL) {
    // L'eau vient de `from` en avançant de (dx, dz).
    const from = cells.canon(x - dx, z - dz);
    if (!from) continue;
    const nature = cells.nature(from.x, y, from.z);
    if (nature === "sol") continue;
    // Une source suspendue ne s'étale pas.
    if (nature === "source" && cells.nature(from.x, y - 1, from.z) !== "vide") put(dx, dz, cells.sourceLevel(from.x, y, from.z) - SLOPE);
    // Au-dessus du vide ou d'une source, la case mouillée ne s'étale plus.
    if (cells.nature(from.x, y - 1, from.z) !== "sol") continue;
    const known = cells.state(from.x, y, from.z);
    if (known === 0) continue;
    for (let sx = -1; sx <= 1; sx++) {
      for (let sz = -1; sz <= 1; sz++) {
        if (sx === 0 && sz === 0) continue;
        const level = ((known >>> shiftOf(sx, sz)) & 15) - SLOPE;
        if (level <= 0) continue;
        if (dx !== 0 && (sx === 0 || sx === dx)) put(dx, sz, level);
        if (dz !== 0 && (sz === 0 || sz === dz)) put(sx, dz, level);
      }
    }
  }
  return state;
}
