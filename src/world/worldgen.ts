import { FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { CHUNK_SIZE, FLAT_HEIGHT, WORLD_MIN_Y, type Chunk } from "./chunk";
import { fbm2, hash3 } from "./noise";

export const SEA_LEVEL = 24;

/** Hauteur de la surface (dernier bloc plein) en coordonnées monde. */
export function terrainHeight(seed: number, x: number, z: number): number {
  const n = fbm2(seed, x / 64, z / 64, 4);
  return Math.min(FLAT_HEIGHT - 2, Math.max(2, Math.floor(10 + n * 36)));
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
export function createGenerator(seed: number, registry: BlockRegistry, ores: readonly OreRule[] = [], fillSea = true): (chunk: Chunk) => void {
  const water = registry.fluidBlock("base:water", FLUID_LEVELS);
  const grass = registry.require("base:grass");
  const dirt = registry.require("base:dirt");
  const stone = registry.require("base:stone");
  const sand = registry.require("base:sand");

  // Les 4 chunks empilés d'une colonne partagent leurs hauteurs : on les garde un moment.
  const heights = new Map<string, Int16Array>();
  const columnHeights = (cx: number, cz: number): Int16Array => {
    const key = `${cx},${cz}`;
    let h = heights.get(key);
    if (!h) {
      h = new Int16Array(CHUNK_SIZE * CHUNK_SIZE);
      for (let lz = 0; lz < CHUNK_SIZE; lz++) {
        for (let lx = 0; lx < CHUNK_SIZE; lx++) h[lz * CHUNK_SIZE + lx] = terrainHeight(seed, cx * CHUNK_SIZE + lx, cz * CHUNK_SIZE + lz);
      }
      if (heights.size >= 512) heights.delete(heights.keys().next().value!);
      heights.set(key, h);
    }
    return h;
  };

  return (chunk) => {
    const baseY = chunk.cy * CHUNK_SIZE;
    if (baseY + CHUNK_SIZE <= WORLD_MIN_Y || baseY >= FLAT_HEIGHT) return; // sous le fond ou au-dessus du relief : de l'air
    const column = columnHeights(chunk.cx, chunk.cz);
    const yStart = Math.max(baseY, WORLD_MIN_Y);
    for (let lz = 0; lz < CHUNK_SIZE; lz++) {
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const wx = chunk.cx * CHUNK_SIZE + lx;
        const wz = chunk.cz * CHUNK_SIZE + lz;
        const h = column[lz * CHUNK_SIZE + lx]!;
        const beach = h <= SEA_LEVEL + 1;
        const top = Math.min(h, baseY + CHUNK_SIZE - 1);
        for (let y = yStart; y <= top; y++) {
          let id = stone;
          if (y === h) id = beach ? sand : grass;
          else if (y >= h - 3) id = beach ? sand : dirt;
          else if (ores.length > 0) id = pickOre(seed, ores, wx, y, wz, stone);
          chunk.set(lx, y - baseY, lz, id);
        }
        // Mers et lacs : l'eau comble les creux jusqu'au niveau de la mer.
        if (fillSea) for (let y = Math.max(h + 1, baseY); y <= Math.min(SEA_LEVEL, baseY + CHUNK_SIZE - 1); y++) chunk.set(lx, y - baseY, lz, water);
      }
    }
  };
}

/** `depth` : hauteur utilisée pour les plages des règles (par défaut y ; une planète la dérive de la profondeur). */
export function pickOre(seed: number, ores: readonly OreRule[], x: number, y: number, z: number, fallback: number, depth = y): number {
  for (let i = 0; i < ores.length; i++) {
    const o = ores[i]!;
    if (depth >= o.minY && depth <= o.maxY && hash3(seed + i * 7919, x, y, z) < o.chance) return o.block;
  }
  return fallback;
}

/** Ajoute un sol de bedrock incassable (y = WORLD_MIN_Y) à un générateur : le fond du monde borné. */
export function withBedrockFloor(registry: BlockRegistry, generate: (chunk: Chunk) => void, floorY = WORLD_MIN_Y): (chunk: Chunk) => void {
  const bedrock = registry.require("base:bedrock");
  return (chunk) => {
    generate(chunk);
    const ly = floorY - chunk.cy * CHUNK_SIZE;
    if (ly < 0 || ly >= CHUNK_SIZE) return;
    for (let lz = 0; lz < CHUNK_SIZE; lz++) for (let lx = 0; lx < CHUNK_SIZE; lx++) chunk.set(lx, ly, lz, bedrock);
  };
}
