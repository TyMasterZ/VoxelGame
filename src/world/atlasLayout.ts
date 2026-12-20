/** Taille d'une tuile de texture (pixels) : toutes les textures sont carrées de ce côté. */
export const TILE_SIZE = 16;
/** Largeur minimale de l'atlas, en tuiles. */
export const MIN_ATLAS_COLS = 16;

/** Colonnes de l'atlas : il reste presque carré, donc sa capacité suit la taille de texture du GPU au carré, pas sa hauteur. */
export const atlasCols = (tileCount: number): number => Math.max(MIN_ATLAS_COLS, Math.ceil(Math.sqrt(Math.max(1, tileCount))));

export const atlasRows = (tileCount: number): number => Math.max(1, Math.ceil(tileCount / atlasCols(tileCount)));

/** Marge (fraction de tuile) pour ne jamais échantillonner la tuile voisine. */
const INSET = 0.01;

/**
 * Coordonnées UV d'un point (fu, fv) ∈ [0,1]² d'une face, fv = 0 en bas de la face, dans la tuile
 * `tile` d'un atlas de `cols` colonnes et `rows` lignes (la ligne 0 est en haut de l'image, donc v inversé).
 */
export function tileUv(tile: number, cols: number, rows: number, fu: number, fv: number): [number, number] {
  const col = tile % cols;
  const row = Math.floor(tile / cols);
  const u = (col + INSET + fu * (1 - 2 * INSET)) / cols;
  const v = 1 - (row + INSET + (1 - fv) * (1 - 2 * INSET)) / rows;
  return [u, v];
}
