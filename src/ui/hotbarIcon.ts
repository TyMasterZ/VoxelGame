import type { BlockDef, BlockTiles } from "../world/blocks";

const css = (n: number) => "#" + n.toString(16).padStart(6, "0");

/** Fond CSS d'une face : sa texture (image de la tuile) si elle en a une, sinon sa couleur unie. */
export function faceBackground(tile: number, color: number, tileUrl: (tile: number) => string | null): string {
  const url = tile === 0 ? null : tileUrl(tile);
  return url ? `url("${url}") center / 100% 100% no-repeat` : css(color);
}

/** Icône d'un emplacement de hotbar : bandeau du dessus + face latérale, comme avant mais texturé. */
export function slotIcon(def: BlockDef, tiles: BlockTiles, tileUrl: (tile: number) => string | null): { top: string; side: string } {
  return { top: faceBackground(tiles.top, def.top, tileUrl), side: faceBackground(tiles.side, def.side, tileUrl) };
}
