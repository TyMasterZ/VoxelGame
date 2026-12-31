/**
 * Nappe d'UNE source sur sol naturel, dans le carré de sa portée (15 × 15 pour l'eau ; voir `SheetProfile`). Le pas d'une case est le plus court chemin à 4 voisines depuis la source,
 * sans traverser de bloc. Ombre : si le segment droit source-case traverse l'intérieur d'un bloc, le pas vaut au moins la distance de
 * Manhattan + `SHADOW_EXTRA`. Niveau = celui de la source - pente × pas (2 pour l'eau). Un bloc
 * qui borde un passage étroit ne fait pas d'ombre : l'eau se rouvre derrière. Une case a toujours un pas de plus au moins que la voisine qui l'alimente : ni îlot, ni trou sec au milieu de l'eau.
 * La nappe ne dépend que du terrain et de la source : l'eau ne peut pas s'entretenir seule.
 */
import { FLUID_LEVELS } from "../blocks";
import { HORIZONTAL, keyOf } from "../cellKey";
import type { Nature } from "./terrain";

export interface SheetCells {
  nature(x: number, y: number, z: number): Nature;
  /** Cellule canonique ; null hors du monde. */
  canon(x: number, z: number): { x: number; z: number } | null;
  /** Forme du fluide ; absente : celle de l'eau. */
  profile?: SheetProfile;
}

/** Forme d'une nappe, tirée de la seule viscosité de son fluide. */
export interface SheetProfile {
  /** Perte de niveau par pas, ici comme au front et au bout d'un canal, et pente de la surface d'une cuve en mouvement. */
  slope: number;
  /** Portée d'une source, en cases ; aussi celle d'une sortie de canal dans l'axe. */
  reach: number;
  /** Portée d'une sortie de canal de côté ou de coin. */
  side: number;
  /** Les seuils de hauteur des jets sont multipliés par ce nombre : un fluide épais jaillit moins loin. */
  thick: number;
  /** La nappe avance un pas de jeu sur `every`. */
  every: number;
}

const profiles = new Map<number, SheetProfile>();

export function sheetProfile(viscosity: number): SheetProfile {
  let profile = profiles.get(viscosity);
  if (!profile) {
    const thick = Math.cbrt(viscosity);
    const slope = Math.round(2 * Math.cbrt(thick));
    const reach = Math.ceil(FLUID_LEVELS / slope) - 1;
    profiles.set(viscosity, (profile = { slope, reach, side: Math.ceil(reach / 2), thick, every: Math.round(thick ** 2) }));
  }
  return profile;
}

export const WATER_PROFILE = sheetProfile(1);

/** Portée de l'eau, la plus longue des nappes : les tables de géométrie sont à sa taille. */
const REACH = WATER_PROFILE.reach;
/** Détour minimal (en pas, au-delà de la distance de Manhattan) d'une case cachée derrière un bloc. À régler en jeu. */
export const SHADOW_EXTRA = 2;
/** Largeur maximale d'un passage entre deux blocs alignés : ceux qui le bordent ne font pas d'ombre. */
export const GAP_MAX = 3;
/** Pente de l'eau (voir `SheetProfile.slope`). */
export const SLOPE = WATER_PROFILE.slope;

/** Sens d'arrivée de l'eau d'un pied de chute (bits, dans l'ordre de `HORIZONTAL`) ; 0 si elle n'en a pas, ou tombe de plus d'un bloc. */
export type Flow = number;
/** Niveau maximal d'une case selon son écart de côté, sur une marche : l'eau gagne une case de chaque côté par marche. */
const SIDES: readonly number[] = [8];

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
 * sources. Au-dessus du vide ou d'une source, une case mouillée ne s'étale plus ; une source suspendue ne s'étale pas. `flow` : pied de chute,
 * dont la nappe reste étroite sur une marche d'une case de profondeur et d'un bloc de haut ; ailleurs (palier, bas de l'escalier), elle s'étale en entier.
 */
export function sheet(cells: SheetCells, x: number, y: number, z: number, level: number, flow?: Flow): Map<number, number> {
  const out = new Map<number, number>();
  if (cells.nature(x, y - 1, z) === "vide") return out;
  const { slope, reach } = cells.profile ?? WATER_PROFILE;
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
  /** Vrai si le bloc fait de l'ombre : il ne borde pas un passage de 1 à `GAP_MAX` cases. Un bloc hors de portée ne compte pas. */
  const shades = (bx: number, bz: number): boolean =>
    wall(bx, bz) &&
    !HORIZONTAL.some(([ax, az]) => {
      for (let n = 1; n <= GAP_MAX + 1; n++) {
        const dx = bx + n * ax;
        const dz = bz + n * az;
        if (Math.abs(dx) + Math.abs(dz) > reach) return false;
        if (wall(dx, dz)) return n > 1;
      }
      return false;
    });
  const dirs = HORIZONTAL.filter((_, i) => flow !== undefined && flow > 0 && (flow & (1 << i)) !== 0);
  /** Vrai si l'eau retombe d'un seul bloc dès la case suivante : une marche. Un palier ou une chute plus haute ne la resserrent pas. */
  const dropsAhead = ([ax, az]: readonly [number, number]): boolean => {
    if (wall(ax, az)) return false;
    const c = cells.canon(x + ax, z + az)!;
    return cells.nature(c.x, y - 1, c.z) === "vide" && cells.nature(c.x, y - 2, c.z) === "sol";
  };
  const narrow = dirs.length > 0 && dirs.every(dropsAhead);
  /** Niveau maximal d'une case d'après son écart de côté (le recul compte comme un écart). */
  const ceiling = (dx: number, dz: number): number => {
    if (!narrow) return level;
    const aside = Math.min(...dirs.map(([ax, az]) => Math.abs(dx * az - dz * ax) + Math.max(0, -(dx * ax + dz * az))));
    return aside === 0 ? level : (SIDES[aside - 1] ?? 0);
  };
  /** Niveau de la meilleure case qui alimente chaque case : l'eau descend toujours d'un niveau au moins. */
  const feeds: (number | undefined)[] = [];
  const steps: (number | undefined)[] = [];
  steps[indexOf(0, 0)] = 0;
  // Cases par pas, du plus proche au plus lointain : chacune prend le plus petit pas possible, une de plus au moins que celle qui l'alimente.
  const fronts: [number, number][][] = Array.from({ length: reach + 1 }, () => []);
  fronts[0]!.push([0, 0]);
  for (let step = 0; step <= reach; step++) {
    for (const [fx, fz] of fronts[step]!) {
      if (steps[indexOf(fx, fz)] !== step) continue; // atteinte plus tôt par un autre chemin
      let reached = level;
      if (step > 0) {
        const c = cells.canon(x + fx, z + fz)!;
        const key = keyOf(c.x, y, c.z);
        reached = Math.min(level - slope * step, ceiling(fx, fz), feeds[indexOf(fx, fz)]! - 1);
        if (reached <= 0) continue;
        out.set(key, Math.max(out.get(key) ?? 0, reached));
        if (cells.nature(c.x, y - 1, c.z) !== "sol") continue;
      }
      for (const [ax, az] of HORIZONTAL) {
        const dx = fx + ax;
        const dz = fz + az;
        const direct = Math.abs(dx) + Math.abs(dz);
        if (direct > reach || wall(dx, dz)) continue;
        const i = indexOf(dx, dz);
        const shaded = CROSSED.get(i)!.some(([bx, bz]) => shades(bx, bz));
        const next = Math.max(step + 1, shaded ? direct + SHADOW_EXTRA : 0);
        const known = steps[i] ?? Infinity;
        if (next > reach || known < next) continue;
        feeds[i] = known === next ? Math.max(feeds[i]!, reached) : reached;
        if (known === next) continue;
        steps[i] = next;
        fronts[next]!.push([dx, dz]);
      }
    }
  }
  return out;
}
