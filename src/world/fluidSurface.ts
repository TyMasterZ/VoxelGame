/**
 * Forme de la surface des fluides d'un chunk : hauteur dessinée de chaque coin, courant et écume. Tout est déduit des blocs, lus par `blockAt`
 * (coordonnées locales au chunk, voisins compris) ; rien n'est écrit ici.
 */
import { AIR, FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { CHUNK_SIZE } from "./chunk";

/** Fluide présent dans une cellule : nom, niveau (1..FLUID_LEVELS) et source naturelle. */
export interface ShownFluid {
  readonly fluid: string;
  readonly level: number;
  readonly source?: boolean;
}

/** Hauteur de surface (fraction de case) à partir de laquelle un coin qui touche de l'eau posée au-dessus la rejoint ; plus bas, une paroi est dessinée. */
const JOIN_HEIGHT = 0.6;

/** Hauteur maximale d'une nappe à un coin qui touche l'air : celle de sa dernière case sur sol plat. Le bord finit en biseau, sans paroi. */
export const EDGE_HEIGHT = 2 / FLUID_LEVELS;

/** Hauteur dessinée (fraction de case) de la surface libre d'une nappe qui remplit sa case : un peu sous le plafond. Rendu seulement. */
export const WATER_TOP = 14 / 16;

/** Hauteur du bord d'une nappe posée, le long de son contour lissé (case). Rendu seulement. */
export const RIM_HEIGHT = 0.04;

/** Bout d'un jet : de combien le dessus de la première case de la colonne descend, du côté du jet à l'autre (case). Rendu seulement. */
export const JET_DROP = 10 / 16;

/** Début d'une pente : hauteur gardée par la surface au bord, sur la case d'avant la pente (part de ce qu'elle y aurait sans pente). Rendu seulement. */
export const SLOPE_START = 0.6;

/** Épaisseur minimale de l'eau au bord d'une marche (case) : celle d'une flaque. Rendu seulement. */
const SLOPE_MIN = 1 / FLUID_LEVELS;

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/** Troisième composante de `flows` sur la paroi d'une chute : l'eau y descend. */
export const FALLING = -1;
/** Pente (en niveaux, sommée sur deux rangées de cases) à partir de laquelle le courant est dessiné à pleine force. */
const FULL_CURRENT = 3;

export function createSurface(registry: BlockRegistry, blockAt: (x: number, y: number, z: number) => number) {
  /** Fluide montré par chaque id de bloc (null : aucun), lu une fois. */
  const shown: (ShownFluid | null | undefined)[] = [];
  /** Fluide présent dans une cellule (coordonnées locales au chunk, voisins compris), d'après le monde. Une case qui se vide n'en a plus. */
  const fluidAt = (x: number, y: number, z: number): ShownFluid | undefined => {
    const id = blockAt(x, y, z);
    const known = shown[id];
    if (known !== undefined) return known ?? undefined;
    const f = registry.get(id).fluid;
    shown[id] = f && f.level > 0 ? f : null;
    return shown[id] ?? undefined;
  };

  /** Vide où l'eau peut aller : l'air (ou une case qui se vide). Un bloc transparent (vitre) la retient comme un autre. */
  const vacant = (x: number, y: number, z: number): boolean => {
    const id = blockAt(x, y, z);
    return id === AIR || (fluidAt(x, y, z) === undefined && registry.get(id).fluid !== undefined);
  };
  /** Posée sur un sol : ni fluide ni vide dessous. */
  const posed = (x: number, y: number, z: number): boolean => {
    const id = blockAt(x, y - 1, z);
    return id !== AIR && registry.get(id).fluid === undefined;
  };

  /**
   * Eau qui verse d'une marche : suspendue, rien au-dessus, partielle. Dans l'angle rentrant d'un cours d'eau, deux sources la bordent et la
   * remplissent : elle verse aussi, au lieu de faire une colonne.
   */
  const pouring = (x: number, y: number, z: number, fluid: string): boolean => {
    const here = fluidAt(x, y, z);
    if (here?.fluid !== fluid || here.source || fluidAt(x, y + 1, z)?.fluid === fluid || posed(x, y, z)) return false;
    if (here.level < FLUID_LEVELS) return true;
    return vacant(x, y + 1, z) && SIDES.filter(([dx, dz]) => fluidAt(x + dx, y, z + dz)?.fluid === fluid && fluidAt(x + dx, y, z + dz)!.source).length > 1;
  };

  /**
   * Niveau dessiné d'une cellule. Le haut d'une chute (rien au-dessus, pas de sol dessous) n'est jamais plus haut que la cellule amont qui
   * l'alimente : la surface descend jusqu'au bord et continue vers le bas, elle ne remonte pas à cause des oscillations du niveau.
   */
  const levelOf = (x: number, y: number, z: number, here: ShownFluid): number => {
    if (here.source || here.level === FLUID_LEVELS) return here.level;
    if (fluidAt(x, y + 1, z)?.fluid === here.fluid) return here.level;
    if (posed(x, y, z)) return here.level; // posé sur un sol : sa vraie hauteur
    let level = here.level;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const side = fluidAt(x + dx, y, z + dz);
      if (side?.fluid !== here.fluid || side.source) continue;
      if (fluidAt(x + dx, y + 1, z + dz)?.fluid === here.fluid) continue; // une colonne voisine ne limite rien
      level = Math.min(level, side.level);
    }
    return level;
  };

  /**
   * Hauteur de la surface d'un fluide au coin (x, z) de la couche y : moyenne, pondérée par leur quantité d'eau, des cellules qui touchent ce coin
   * (les cellules vides et les solides ne comptent pas : une cellule isolée garde sa hauteur) ; 1 si elle atteint `JOIN_HEIGHT` et que du même fluide touche ce coin dans la couche au-dessus. Deux cellules voisines
   * partagent donc la même hauteur sur leur coin commun : la surface est continue, sans marches.
   * Mémorisée par fluide : la même hauteur est demandée par chaque face et chaque cellule qui touchent ce coin.
   */
  const corners = new Map<string, Float64Array>();
  /** Vrai si le coin est hors du chunk : il n'est pas mémorisé. */
  const outside = (x: number, y: number, z: number): boolean => x < 0 || y < 0 || z < 0 || x > CHUNK_SIZE || y >= CHUNK_SIZE || z > CHUNK_SIZE;
  const cornerHeight = (x: number, y: number, z: number, fluid: string): number => {
    if (outside(x, y, z)) return cornerHeightOf(x, y, z, fluid);
    let memo = corners.get(fluid);
    if (!memo) corners.set(fluid, (memo = new Float64Array(CHUNK_SIZE * 17 * 17).fill(NaN)));
    const at = (y * 17 + z) * 17 + x;
    const known = memo[at]!;
    if (known === known) return known; // déjà calculée (NaN : pas encore)
    return (memo[at] = cornerHeightOf(x, y, z, fluid));
  };
  /** Eau suspendue versée de côté par une case posée : le bout d'un lit qui se jette dans un bassin, un lac ou un vide. */
  const poured = (x: number, y: number, z: number, fluid: string): boolean =>
    [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => {
      const side = fluidAt(x + dx!, y, z + dz!);
      // Une source verse aussi quand elle repose sur de l'eau : la surface d'une rivière profonde.
      if (side?.fluid !== fluid || !(posed(x + dx!, y, z + dz!) || (side.source && fluidAt(x + dx!, y - 1, z + dz!)?.fluid === fluid))) return false;
      // En nappe, une source ou un pied de chute versent aussi : l'eau penche dès sa sortie, et un escalier devient une seule pente.
      return registry.fluidDef(fluid)?.sheet === true || (!side.source && fluidAt(x + dx!, y + 1, z + dz!)?.fluid !== fluid);
    });
  /**
   * Vrai si l'eau se jette à ce coin : toutes les cases de fluide qui le touchent sont suspendues (partielles, rien au-dessus, pas de sol),
   * l'une au moins est versée de côté, et l'eau n'est pas enfermée là (une case ouverte). La surface y descend au ras de ce qui est dessous.
   */
  const spills = (x: number, y: number, z: number, fluid: string): boolean => {
    let open = false;
    let wet = 0;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid) {
        if (!pouring(cx, y, cz, fluid)) return false;
        wet |= 1 << k;
      } else if (vacant(cx, y, cz)) open = true;
    }
    if (!open) return false;
    for (let k = 0; k < 4; k++) if (wet & (1 << k) && poured(x - (k & 1), y, z - (k >> 1), fluid)) return true;
    return false;
  };
  /**
   * Vrai si ce coin est au bord d'un vide ou d'une eau en contrebas : une case posée le touche, et une case vide sans sol aussi. Toute la largeur
   * d'un cours descend ainsi au ras du bord, au lieu de s'y arrêter par une paroi. Une source garde sa hauteur, et une nappe aussi basse
   * que son bord aussi, tant qu'elle ne le passe pas : à plat sur le sol, elle clignoterait avec lui.
   */
  const brink = (x: number, y: number, z: number, fluid: string): boolean => {
    let ends = false;
    let edge = false;
    let high = registry.fluidDef(fluid)?.sheet !== true;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid) {
        if (here.source || here.level === FLUID_LEVELS || fluidAt(cx, y + 1, cz)?.fluid === fluid) return false;
        const rests = posed(cx, y, cz);
        ends ||= rests;
        high ||= !rests || here.level > EDGE_HEIGHT * FLUID_LEVELS;
      } else if (!edge) edge = vacant(cx, y, cz) && !posed(cx, y, cz);
    }
    return ends && edge && high;
  };
  /**
   * Vrai si, à ce coin, une nappe passe le bord d'un vide entre deux parois : une case posée et une case suspendue s'y touchent, sans sol à
   * découvert à côté. L'eau garde sa hauteur jusque-là : c'est la case au-dessus de la chute qui penche.
   */
  const crossesLip = (x: number, y: number, z: number, fluid: string): boolean => {
    if (registry.fluidDef(fluid)?.sheet !== true) return false;
    let ends = false;
    let hangs = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y, cz)?.fluid === fluid) {
        if (posed(cx, y, cz)) ends = true;
        else hangs = true;
      } else if (vacant(cx, y, cz) && posed(cx, y, cz)) return false;
    }
    return ends && hangs;
  };
  /**
   * Vrai si, à ce coin, une surface penchée passe de la couche y à celle du dessus : d'un côté une eau peu profonde posée sur de l'eau, de
   * l'autre une eau de la couche y sans eau au-dessus (à l'air ou sous un bloc). Une chute, dont la case du haut est pleine, n'en est pas une.
   */
  const crossing = (x: number, y: number, z: number, fluid: string): boolean => {
    let over = false;
    let open = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y, cz)?.fluid !== fluid) continue;
      const above = fluidAt(cx, y + 1, cz);
      if (above?.fluid !== fluid) open = true;
      else over ||= pouring(cx, y + 1, cz, fluid) || (!above.source && above.level < FLUID_LEVELS && fluidAt(cx, y + 2, cz)?.fluid !== fluid);
    }
    return over && open;
  };
  /** Vrai pour le haut d'une chute sortie d'un bloc : une case pleine, suspendue, sous un solide. */
  const gushes = (x: number, y: number, z: number, fluid: string): boolean => {
    const here = fluidAt(x, y, z);
    return here?.fluid === fluid && !here.source && here.level === FLUID_LEVELS && !posed(x, y, z) && !vacant(x, y + 1, z) && !fluidAt(x, y + 1, z);
  };
  /**
   * Vrai pour un trou noyé : une case pleine posée, sous un solide, à côté d'une eau qui monte plus haut qu'elle. Elle est pleine jusqu'au bloc du
   * dessus, sans les 2/16 d'air d'une surface libre.
   */
  const drowned = (x: number, y: number, z: number, fluid: string): boolean => {
    const here = fluidAt(x, y, z);
    if (here?.fluid !== fluid || here.source || here.level !== FLUID_LEVELS || vacant(x, y + 1, z) || fluidAt(x, y + 1, z)) return false;
    return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => fluidAt(x + dx!, y, z + dz!)?.fluid === fluid && fluidAt(x + dx!, y + 1, z + dz!)?.fluid === fluid);
  };
  /**
   * Vrai si ce coin est au pied de la langue d'un jet : d'un côté une eau peu profonde sans rien au-dessus, de l'autre une eau de la couche du
   * dessus au-dessus du vide. La colonne qui la reçoit monte jusqu'à elle.
   */
  const lands = (x: number, y: number, z: number, fluid: string): boolean =>
    registry.fluidDef(fluid)?.sheet === true &&
    [0, 1, 2, 3].some((k) => {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid !== fluid || here.source || here.level === FLUID_LEVELS || fluidAt(cx, y + 1, cz)?.fluid === fluid) return false;
      return [k ^ 1, k ^ 2].some((j) => {
        const ox = x - (j & 1);
        const oz = z - (j >> 1);
        return vacant(ox, y, oz) && fluidAt(ox, y + 1, oz)?.fluid === fluid;
      });
    });
  /**
   * Vrai au milieu d'une langue de jet : deux cases suspendues s'y touchent, dont une que rien de posé n'alimente. Leur surface continue, au lieu
   * de retomber au ras comme au bord d'une chute.
   */
  const arches = (x: number, y: number, z: number, fluid: string): boolean => {
    if (registry.fluidDef(fluid)?.sheet !== true) return false;
    let wet = 0;
    let far = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid) {
        if (here.source || here.level === FLUID_LEVELS || fluidAt(cx, y + 1, cz)?.fluid === fluid || !vacant(cx, y - 1, cz)) return false;
        wet++;
        far ||= !poured(cx, y, cz, fluid);
      } else if (vacant(cx, y, cz) && posed(cx, y, cz)) return false;
    }
    return wet >= 2 && far;
  };
  /** Vrai pour la première case de la colonne qui reçoit un jet allant vers (dx, dz) : la langue suspendue finit à son bord. */
  const receives = (x: number, y: number, z: number, fluid: string, dx: number, dz: number): boolean => {
    const here = fluidAt(x, y, z);
    if (here?.fluid !== fluid || here.source || here.level !== FLUID_LEVELS || posed(x, y, z) || fluidAt(x, y + 1, z) || pouring(x, y, z, fluid)) return false;
    const [ux, uz] = [x - dx, z - dz];
    const tongue = fluidAt(ux, y + 1, uz);
    return tongue?.fluid === fluid && !tongue.source && tongue.level < FLUID_LEVELS && !posed(ux, y + 1, uz) && fluidAt(ux, y + 2, uz)?.fluid !== fluid;
  };
  /** Vrai si la langue d'un jet finit à ce coin : elle y descend jusqu'au sol de sa case, où commence la pente de la colonne. */
  const arrives = (x: number, y: number, z: number, fluid: string): boolean =>
    registry.fluidDef(fluid)?.sheet === true &&
    [0, 1, 2, 3].some((k) =>
      SIDES.some(([dx, dz]) => (dx !== 0 ? k & 1 : k >> 1) === (dx + dz > 0 ? 0 : 1) && receives(x - (k & 1), y - 1, z - (k >> 1), fluid, dx, dz)),
    );
  /** Vrai si ce coin est au bord opposé au jet d'une telle case : le dessus y plonge, dans le sens du jet. */
  const dips = (x: number, y: number, z: number, fluid: string): boolean => {
    if (registry.fluidDef(fluid)?.sheet !== true) return false;
    let far = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y + 1, cz)?.fluid === fluid) return false;
      for (const [dx, dz] of SIDES) {
        if (!receives(cx, y, cz, fluid, dx, dz)) continue;
        // Le coin est du côté (dx, dz) de la case ; sinon c'est le bord d'arrivée, qui reste en haut.
        if ((dx !== 0 ? k & 1 : k >> 1) !== (dx + dz > 0 ? 1 : 0)) return false;
        far = true;
      }
    }
    return far;
  };
  /** Vrai si l'eau de cette case descend une pente : versée de côté, son bord opposé est au ras de ce qui est dessous. Un jet, lui, reste en l'air. */
  const descends = (x: number, y: number, z: number, fluid: string): boolean => {
    if (!pouring(x, y, z, fluid) || !poured(x, y, z, fluid)) return false;
    let low = false;
    for (let k = 0; k < 4; k++) {
      const [cx, cz] = [x + (k & 1), z + (k >> 1)];
      if (arrives(cx, y, cz, fluid)) return false;
      low ||= spills(cx, y, cz, fluid) && !crossesLip(cx, y, cz, fluid) && !arches(cx, y, cz, fluid);
    }
    return low;
  };
  /**
   * Vrai si une pente commence à ce coin, entre l'eau d'en haut et la case qui descend : la surface y baisse déjà, sur la case d'avant. Pas là où
   * une autre pente arrive du dessus : d'une marche à la suivante, l'eau descend d'un seul trait.
   */
  const starts = (x: number, y: number, z: number, fluid: string): boolean => {
    if (registry.fluidDef(fluid)?.sheet !== true) return false;
    let down = false;
    let up = false;
    for (let k = 0; k < 4; k++) {
      const [cx, cz] = [x - (k & 1), z - (k >> 1)];
      if (fluidAt(cx, y, cz)?.fluid !== fluid) continue;
      if (fluidAt(cx, y + 1, cz)?.fluid === fluid) return false;
      if (descends(cx, y, cz, fluid)) down = true;
      else up = true;
    }
    return down && up;
  };
  /**
   * Cas courant, sans relief : les quatre cases du coin sont posées sur un sol, sans eau au-dessus. Aucune des règles des chutes, des marches et
   * des jets ne s'y applique. Undefined ailleurs.
   */
  const plain = (x: number, y: number, z: number, fluid: string): number | undefined => {
    let sum = 0;
    let squares = 0;
    let air = false;
    let full = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (!posed(cx, y, cz) || fluidAt(cx, y + 1, cz)) return undefined;
      const here = fluidAt(cx, y, cz);
      if (here?.fluid !== fluid) {
        air ||= vacant(cx, y, cz);
        continue;
      }
      if (here.level === FLUID_LEVELS && !here.source && !vacant(cx, y + 1, cz)) return undefined;
      const h = here.level / FLUID_LEVELS;
      squares += h * h;
      sum += h;
      full ||= h === 1;
    }
    const height = sum > 0 ? squares / sum : 0;
    return air && !full && registry.fluidDef(fluid)?.sheet === true ? Math.min(height, EDGE_HEIGHT) : height;
  };
  const cornerHeightOf = (x: number, y: number, z: number, fluid: string): number => {
    const simple = plain(x, y, z, fluid);
    if (simple !== undefined) return simple;
    // Elle touche le bloc à ses quatre coins : sa surface ne s'arrête pas à la hauteur de ses voisines.
    if ([0, 1, 2, 3].some((k) => gushes(x - (k & 1), y, z - (k >> 1), fluid) || drowned(x - (k & 1), y, z - (k >> 1), fluid))) return 1;
    if (lands(x, y, z, fluid)) return 1;
    if (dips(x, y, z, fluid)) return 1 - JET_DROP;
    if (arrives(x, y, z, fluid)) return 0;
    const lip = crossesLip(x, y, z, fluid) || arches(x, y, z, fluid);
    if (!lip && (spills(x, y, z, fluid) || brink(x, y, z, fluid))) return 0;
    // Les deux couches se rejoignent au plafond de la case du bas : ni marche ni fente. Au bord d'une chute, l'eau étalée dessous, sous une
    // paroi, n'y change rien : la pente reste au-dessus de la chute, sur le côté comme au bout.
    if (crossing(x, y, z, fluid)) return 1;
    if (!lip && crossing(x, y - 1, z, fluid)) return 0;
    let sum = 0;
    let squares = 0;
    let n = 0;
    let air = false;
    let full = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid) {
        // Une cellule sous du même fluide est une colonne : elle va jusqu'au plafond de sa case, quel que soit son niveau.
        const fed = fluidAt(cx, y + 1, cz)?.fluid === fluid;
        const h = fed || here.level === FLUID_LEVELS ? 1 : levelOf(cx, y, cz, here) / FLUID_LEVELS;
        // Chaque case pèse selon sa quantité d'eau : celle qui commence à se mouiller ou finit de se vider ne fait pas sauter la surface.
        squares += h * h;
        sum += h;
        n++;
        full ||= h === 1;
      } else air ||= vacant(cx, y, cz);
    }
    const mean = n > 0 ? sum / n : 0;
    const height = sum > 0 ? squares / sum : 0;
    const sheet = registry.fluidDef(fluid)?.sheet === true;
    if (starts(x, y, z, fluid)) return height * SLOPE_START;
    if (air && !full && !lip && sheet) return Math.min(height, EDGE_HEIGHT);
    // Une couche d'eau posée au-dessus commence au plafond de cette case : la surface la rejoint, sans vide entre les deux. En nappe, toujours au
    // pied d'une chute : même au bord d'une marche, où l'eau est basse.
    if ((mean >= JOIN_HEIGHT || (sheet && full)) && mean < 1) for (let k = 0; k < 4; k++) if (fluidAt(x - (k & 1), y + 1, z - (k >> 1))?.fluid === fluid) return 1;
    return height;
  };

  const drawn = new Map<string, Float64Array>();
  /**
   * Hauteur dessinée d'un coin : celle de `cornerHeight`, sauf pour la surface libre d'une nappe, abaissée à `WATER_TOP`. Un coin que touche une
   * eau posée au-dessus garde le plafond (colonne, chute, passage d'une couche à l'autre), à moins qu'elle repose sur un sol : ni marche ni fente.
   */
  const drawnHeight = (x: number, y: number, z: number, fluid: string): number => {
    if (outside(x, y, z)) return drawnHeightOf(x, y, z, fluid);
    let memo = drawn.get(fluid);
    if (!memo) drawn.set(fluid, (memo = new Float64Array(CHUNK_SIZE * 17 * 17).fill(NaN)));
    const at = (y * 17 + z) * 17 + x;
    const known = memo[at]!;
    return known === known ? known : (memo[at] = drawnHeightOf(x, y, z, fluid));
  };
  const drawnHeightOf = (x: number, y: number, z: number, fluid: string): number => {
    const height = cornerHeight(x, y, z, fluid);
    if (height <= WATER_TOP || registry.fluidDef(fluid)?.sheet !== true) return height;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (gushes(cx, y, cz, fluid) || drowned(cx, y, cz, fluid)) return height;
      if (fluidAt(cx, y + 1, cz)?.fluid === fluid && (vacant(cx, y, cz) || fluidAt(cx, y, cz)?.fluid === fluid)) return height;
    }
    return WATER_TOP;
  };

  const thinned = new Map<string, Map<number, number>>();
  /**
   * De combien descend le point (x, z) au plafond de la couche y - 1, sur une pente (case, 0 ailleurs) : l'eau y a l'épaisseur de son volume, d'un
   * filet pour une flaque à un bloc entier pour un cours plein. Toutes les faces qui touchent ce point descendent avec lui : ni marche ni fente.
   */
  const slack = (x: number, y: number, z: number, fluid: string): number => {
    if (registry.fluidDef(fluid)?.sheet !== true) return 0;
    let memo = thinned.get(fluid);
    if (!memo) thinned.set(fluid, (memo = new Map()));
    const at = ((y + 1) * 19 + z + 1) * 19 + x + 1;
    let known = memo.get(at);
    if (known === undefined) memo.set(at, (known = slackOf(x, y, z, fluid)));
    return known;
  };
  const slackOf = (x: number, y: number, z: number, fluid: string): number => {
    let slope = false;
    let edge = false;
    let [below, under, above, over] = [0, 0, 0, 0];
    for (let k = 0; k < 4; k++) {
      const [cx, cz] = [x - (k & 1), z - (k >> 1)];
      const high = fluidAt(cx, y, cz);
      if (high?.fluid === fluid) {
        // Une eau posée à cette hauteur touche déjà son sol.
        if (posed(cx, y, cz) || !pouring(cx, y, cz, fluid)) return 0;
        slope = true;
        above += high.level;
        over++;
      }
      const low = fluidAt(cx, y - 1, cz);
      if (low?.fluid === fluid) {
        below += low.level;
        under++;
      }
      // Au-dessus d'un vide plus profond, l'eau tombe : elle ne suit pas de sol.
      edge ||= posed(cx, y - 1, cz) && (low?.fluid === fluid || vacant(cx, y - 1, cz));
    }
    if (!slope || !edge || cornerHeight(x, y, z, fluid) !== 0 || arrives(x, y, z, fluid) || (under > 0 && cornerHeight(x, y - 1, z, fluid) !== 1)) return 0;
    const thickness = (under > 0 ? below / under : above / over) / FLUID_LEVELS;
    return thickness >= WATER_TOP ? 0 : 1 - Math.max(SLOPE_MIN, thickness);
  };

  /** Vrai si la case se vide. */
  const draining = (x: number, y: number, z: number, fluid: string): boolean => {
    const f = registry.get(blockAt(x, y, z)).fluid;
    return f?.level === 0 && f.fluid === fluid;
  };
  /** Niveau d'une case pour le courant : 0 au bord d'une chute, null si l'eau n'y va pas. */
  const slopeLevel = (x: number, y: number, z: number, fluid: string): number | null => {
    const here = fluidAt(x, y, z);
    if (here) return here.fluid !== fluid ? null : fluidAt(x, y + 1, z)?.fluid === fluid ? FLUID_LEVELS : here.level;
    return registry.get(blockAt(x, y, z)).solid || fluidAt(x, y - 1, z)?.fluid !== fluid ? null : 0;
  };
  /** Courant (x, z) et écume au coin (x, z) de la surface de la couche y : l'eau suit la pente, et mousse là où elle arrive du dessus. */
  const flows = new Map<string, Map<number, readonly [number, number, number]>>();
  const cornerFlow = (x: number, y: number, z: number, fluid: string): readonly [number, number, number] => {
    const at = (y * 17 + z) * 17 + x;
    let flowsAt = flows.get(fluid);
    if (!flowsAt) flows.set(fluid, (flowsAt = new Map()));
    const known = flowsAt.get(at);
    if (known) return known;
    let foam = 0;
    let still = true;
    let slides = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y + 1, cz)?.fluid === fluid) foam = 1;
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid && here.level < FLUID_LEVELS) still = false;
      slides ||= here?.fluid === fluid && !here.source && fluidAt(cx, y - 1, cz)?.fluid === fluid && !fluidAt(cx, y - 1, cz)!.source && fluidAt(cx, y + 1, cz)?.fluid !== fluid;
    }
    // Nappe qui glisse d'une marche à l'autre : le courant se voit sur toute la pente, la mousse reste au pied.
    slides &&= registry.fluidDef(fluid)?.sheet === true;
    if (slides) foam = 0;
    // Le bout d'un cours, au ras du bassin où il se jette, mousse comme l'eau qui l'entoure.
    if (!foam && !slides && (spills(x, y, z, fluid) || brink(x, y, z, fluid))) for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y, cz)?.fluid === fluid && fluidAt(cx, y - 1, cz)?.fluid === fluid) foam = 1;
    }
    let fx = 0;
    let fz = 0;
    // Quatre cases en ligne de part et d'autre du coin : la pente d'un cours d'eau ne baisse que d'un niveau toutes les deux ou trois cases.
    if (!still || foam) for (let side = -1; side <= 0; side++) for (let i = -2; i <= 0; i++) {
      const a = slopeLevel(x + i, y, z + side, fluid);
      const b = slopeLevel(x + i + 1, y, z + side, fluid);
      if (a !== null && b !== null) fx += a - b;
      const c = slopeLevel(x + side, y, z + i, fluid);
      const d = slopeLevel(x + side, y, z + i + 1, fluid);
      if (c !== null && d !== null) fz += c - d;
    }
    const scale = 1 / Math.max(FULL_CURRENT, Math.hypot(fx, fz));
    const flow = [fx * scale, fz * scale, foam] as const;
    flowsAt.set(at, flow);
    return flow;
  };

  return { fluidAt, vacant, posed, cornerHeight, crossing, drawnHeight, slack, draining, cornerFlow };
}
