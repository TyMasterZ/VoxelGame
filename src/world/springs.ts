// Résurgence : quelles sources bouillonnent, et où se trouve la surface au-dessus d'elles. Rendu seulement, sans DOM ni three.js.

/** Contenu d'une case vu par le repérage : `eau` = eau alimentée (non source). */
export type SpringCell = "vide" | "bloc" | "eau" | "source";

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/**
 * La source d'eau en (x, y, z) bouillonne-t-elle ? Elle doit être isolée (au plus une source voisine horizontale, aucune au-dessus : les mers,
 * lacs et rivières ne bouillonnent pas) et ne pas être suspendue dans le vide (rien dessous, ou une chute ouverte sur l'air).
 */
export function isSpring(x: number, y: number, z: number, at: (x: number, y: number, z: number) => SpringCell): boolean {
  if (at(x, y + 1, z) === "source") return false;
  let sources = 0;
  for (const [dx, dz] of SIDES) if (at(x + dx, y, z + dz) === "source" && ++sources > 1) return false;
  const below = at(x, y - 1, z);
  if (below === "vide") return false;
  return below !== "eau" || SIDES.every(([dx, dz]) => at(x + dx, y - 1, z + dz) !== "vide");
}

/** Profondeur d'eau (en blocs) à partir de laquelle plus rien ne se voit. */
export const SPRING_MAX_DEPTH = 4;
const LEVELS = 16;

/** Force du bouillonnement selon la hauteur d'eau au-dessus de la source : 1 à la surface, décroît régulièrement, nulle à `SPRING_MAX_DEPTH`. */
export const springStrength = (depth: number): number => Math.max(0, Math.min(1, 1 - depth / SPRING_MAX_DEPTH));

/**
 * Surface libre au-dessus d'une source en couche `y` : `level(cy)` donne l'eau de la case (1 à 16), 0 si elle est vide, -1 pour un bloc.
 * `height` : hauteur dessinée de la surface (plafonnée à `top`, voir `WATER_TOP`) ; `depth` : eau au-dessus de la case de la source.
 * null : rien à montrer (trop profond, ou un bloc couvre la colonne avant la surface).
 */
export function springSurface(y: number, level: (y: number) => number, top: number): { height: number; depth: number } | null {
  let h = y;
  let here = level(y);
  if (here <= 0) return null;
  for (let above = level(h + 1); above > 0; above = level(h + 1)) {
    h++;
    here = above;
    if (h - y > SPRING_MAX_DEPTH) return null;
  }
  if (here >= LEVELS && level(h + 1) < 0) return null;
  const depth = h === y ? 0 : h - y - 1 + here / LEVELS;
  return depth >= SPRING_MAX_DEPTH ? null : { height: h + Math.min(here / LEVELS, top), depth };
}
