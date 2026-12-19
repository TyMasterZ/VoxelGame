import type { BlockRegistry } from "./blocks";
import { CHUNK_HEIGHT, CHUNK_SIZE, type Chunk } from "./chunk";
import { fbm2 } from "./noise";

export const SEA_LEVEL = 24;

/** Hauteur de la surface (dernier bloc plein) en coordonnées monde. */
export function terrainHeight(seed: number, x: number, z: number): number {
  const n = fbm2(seed, x / 64, z / 64, 4);
  return Math.min(CHUNK_HEIGHT - 2, Math.max(2, Math.floor(10 + n * 36)));
}

/** Générateur déterministe : mêmes (seed, chunk) → mêmes blocs. */
export function createGenerator(seed: number, registry: BlockRegistry): (chunk: Chunk) => void {
  const grass = registry.require("base:grass");
  const dirt = registry.require("base:dirt");
  const stone = registry.require("base:stone");
  const sand = registry.require("base:sand");

  return (chunk) => {
    for (let lz = 0; lz < CHUNK_SIZE; lz++) {
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const wx = chunk.cx * CHUNK_SIZE + lx;
        const wz = chunk.cz * CHUNK_SIZE + lz;
        const h = terrainHeight(seed, wx, wz);
        const beach = h <= SEA_LEVEL + 1;
        for (let y = 0; y <= h; y++) {
          let id = stone;
          if (y === h) id = beach ? sand : grass;
          else if (y >= h - 3) id = beach ? sand : dirt;
          chunk.set(lx, y, lz, id);
        }
      }
    }
  };
}
