import type { BlockRegistry } from "./blocks";
import { CHUNK_HEIGHT, CHUNK_SIZE, type Chunk } from "./chunk";
import { fbm2, hash3 } from "./noise";

export const SEA_LEVEL = 24;

/** Hauteur de la surface (dernier bloc plein) en coordonnées monde. */
export function terrainHeight(seed: number, x: number, z: number): number {
  const n = fbm2(seed, x / 64, z / 64, 4);
  return Math.min(CHUNK_HEIGHT - 2, Math.max(2, Math.floor(10 + n * 36)));
}

/** Règle de minerai résolue : remplace de la pierre dans [minY, maxY] avec la probabilité `chance` par bloc. */
export interface OreRule {
  block: number;
  minY: number;
  maxY: number;
  chance: number;
}

/**
 * Générateur déterministe : mêmes (seed, minerais, chunk) → mêmes blocs. L'ordre des règles
 * compte (la première qui touche un bloc l'emporte) : il doit être identique chez tous les joueurs.
 */
export function createGenerator(seed: number, registry: BlockRegistry, ores: readonly OreRule[] = []): (chunk: Chunk) => void {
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
          else if (ores.length > 0) id = pickOre(seed, ores, wx, y, wz, stone);
          chunk.set(lx, y, lz, id);
        }
      }
    }
  };
}

function pickOre(seed: number, ores: readonly OreRule[], x: number, y: number, z: number, fallback: number): number {
  for (let i = 0; i < ores.length; i++) {
    const o = ores[i]!;
    if (y >= o.minY && y <= o.maxY && hash3(seed + i * 7919, x, y, z) < o.chance) return o.block;
  }
  return fallback;
}
