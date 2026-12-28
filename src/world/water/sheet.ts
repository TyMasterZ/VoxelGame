/**
 * Nappe d'UNE source sur sol naturel, dans son carré de 15 × 15. Le pas d'une case est le plus court chemin à 4 voisines depuis la source,
 * sans traverser de bloc. Ombre : si le segment droit source-case traverse l'intérieur d'un bloc, le pas vaut au moins la distance de
 * Manhattan + `SHADOW_EXTRA`. Niveau = celui de la source - 2 × pas. L'eau qui
 * sort d'un passage étroit entre deux blocs continue tout droit sans subir leur ombre. Une case a toujours un pas de plus au moins que la voisine qui l'alimente : ni îlot, ni trou sec au milieu de l'eau.
 * La nappe ne dépend que du terrain et de la source : l'eau ne peut pas s'entretenir seule.
 */
import { HORIZONTAL, keyOf } from "../cellKey";
import type { Nature } from "./terrain";

export interface SheetCells {
  nature(x: number, y: number, z: number): Nature;
  /** Cellule canonique ; null hors du monde. */
  canon(x: number, z: number): { x: number; z: number } | null;
}

/** Portée maximale d'une source, en cases. */
export const REACH = 7;
/** Détour minimal (en pas, au-delà de la distance de Manhattan) d'une case cachée derrière un bloc. À régler en jeu. */
export const SHADOW_EXTRA = 2;
/** Largeur maximale d'un passage entre deux blocs : l'eau qui en sort continue tout droit, sans ombre. */
export const GAP_MAX = 3;
/** Perte de niveau par pas. */
const SLOPE = 2;

const SIDE = 2 * REACH + 1;
const indexOf = (dx: number, dz: number): number => (dz + REACH) * SIDE + dx + REACH;

/** Vrai si le segment du centre (0, 0) au centre (dx, dz) traverse l'intérieur de la case (bx, bz) : toucher un coin ne compte pas. */
function crosses(dx: number, dz: number, bx: number, bz: number): boolean {
  let from = 0;
  let to = 1;
  for (const [p, c] of [[dx, bx], [dz, bz]] as const) {
    if (p === 0) {
      if (c !== 0) return false;
      continue;
    }
    const a = (c - 0.5) / p;
    const b = (c + 0.5) / p;
    from = Math.max(from, Math.min(a, b));
    to = Math.min(to, Math.max(a, b));
  }
  return to - from > 1e-6;
}

/** Pour chaque case à portée, les cases intermédiaires que son segment traverse (géométrie fixe, calculée une fois). */
const CROSSED = new Map<number, [number, number][]>();
for (let dz = -REACH; dz <= REACH; dz++) {
  for (let dx = -REACH; dx <= REACH; dx++) {
    if (Math.abs(dx) + Math.abs(dz) > REACH) continue;
    const list: [number, number][] = [];
    for (let bz = Math.min(0, dz); bz <= Math.max(0, dz); bz++) {
      for (let bx = Math.min(0, dx); bx <= Math.max(0, dx); bx++) {
        if ((bx !== 0 || bz !== 0) && (bx !== dx || bz !== dz) && crosses(dx, dz, bx, bz)) list.push([bx, bz]);
      }
    }
    CROSSED.set(indexOf(dx, dz), list);
  }
}

/**
 * Niveaux de la nappe d'une source de niveau `level` en (x, y, z), par clé de case ; la source n'y figure pas. L'eau passe par les autres
 * sources. Au-dessus du vide ou d'une source, une case mouillée ne s'étale plus ; une source suspendue ne s'étale pas.
 */
export function sheet(cells: SheetCells, x: number, y: number, z: number, level: number): Map<number, number> {
  const out = new Map<number, number>();
  if (cells.nature(x, y - 1, z) === "vide") return out;
  const walls = new Map<number, boolean>();
  /** Vrai si un bloc (ou le bord du monde) occupe la case. */
  const wall = (dx: number, dz: number): boolean => {
    const i = indexOf(dx, dz);
    let known = walls.get(i);
    if (known === undefined) {
      const c = cells.canon(x + dx, z + dz);
      walls.set(i, (known = !c || cells.nature(c.x, y, c.z) === "sol"));
    }
    return known;
  };
  /** Vrai si la case est dans un passage d'au plus `GAP_MAX` cases entre deux blocs alignés selon (sx, sz). Un bloc hors de portée ne compte pas. */
  const inGap = (dx: number, dz: number, sx: number, sz: number): boolean => {
    const side = (sign: number): number => {
      for (let n = 1; n <= GAP_MAX; n++) {
        const bx = dx + sign * n * sx;
        const bz = dz + sign * n * sz;
        if (Math.abs(bx) + Math.abs(bz) > REACH) return Infinity;
        if (wall(bx, bz)) return n;
      }
      return Infinity;
    };
    return side(1) + side(-1) - 1 <= GAP_MAX;
  };
  const steps: (number | undefined)[] = [];
  /** Directions (un bit par voisine de `HORIZONTAL`) dans lesquelles l'eau d'une case continue sans ombre. */
  const jets: number[] = [];
  steps[indexOf(0, 0)] = 0;
  // Cases par pas, du plus proche au plus lointain : chacune prend le plus petit pas possible, une de plus au moins que celle qui l'alimente.
  const fronts: [number, number][][] = Array.from({ length: REACH + 1 }, () => []);
  fronts[0]!.push([0, 0]);
  for (let step = 0; step <= REACH; step++) {
    for (const [fx, fz] of fronts[step]!) {
      if (steps[indexOf(fx, fz)] !== step) continue; // atteinte plus tôt par un autre chemin
      if (step > 0) {
        const c = cells.canon(x + fx, z + fz)!;
        const key = keyOf(c.x, y, c.z);
        const reached = level - SLOPE * step;
        if (reached <= 0) continue;
        out.set(key, Math.max(out.get(key) ?? 0, reached));
        if (cells.nature(c.x, y - 1, c.z) !== "sol") continue;
      }
      for (const [n, [ax, az]] of HORIZONTAL.entries()) {
        const dx = fx + ax;
        const dz = fz + az;
        const direct = Math.abs(dx) + Math.abs(dz);
        if (direct > REACH || wall(dx, dz)) continue;
        const i = indexOf(dx, dz);
        const jet = step > 0 && (((jets[indexOf(fx, fz)] ?? 0) >> n) % 2 === 1 || inGap(fx, fz, az, ax));
        const shaded = !jet && CROSSED.get(i)!.some(([bx, bz]) => wall(bx, bz));
        const next = Math.max(step + 1, shaded ? direct + SHADOW_EXTRA : 0);
        const known = steps[i] ?? Infinity;
        if (next > REACH || known < next) continue;
        jets[i] = (known === next ? (jets[i] ?? 0) : 0) | (jet ? 1 << n : 0);
        if (known === next) continue;
        steps[i] = next;
        fronts[next]!.push([dx, dz]);
      }
    }
  }
  return out;
}
