/** Taille d'une tuile de texture (pixels) : toutes les textures sont carrées de ce côté. */
export const TILE_SIZE = 16;
/** Nombre de tuiles par ligne de l'atlas. */
export const ATLAS_COLS = 16;

export const atlasRows = (tileCount: number): number => Math.max(1, Math.ceil(tileCount / ATLAS_COLS));

/** Marge (fraction de tuile) pour ne jamais échantillonner la tuile voisine. */
const INSET = 0.01;

/**
 * Coordonnées UV d'un point (fu, fv) ∈ [0,1]² d'une face, fv = 0 en bas de la face, dans la tuile
 * `tile` d'un atlas de `rows` lignes (la ligne 0 est en haut de l'image, donc v inversé).
 */
export function tileUv(tile: number, rows: number, fu: number, fv: number): [number, number] {
  const col = tile % ATLAS_COLS;
  const row = Math.floor(tile / ATLAS_COLS);
  const u = (col + INSET + fu * (1 - 2 * INSET)) / ATLAS_COLS;
  const v = 1 - (row + INSET + (1 - fv) * (1 - 2 * INSET)) / rows;
  return [u, v];
}
