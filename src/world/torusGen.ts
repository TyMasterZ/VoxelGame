import { FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { CHUNK_SIZE, FLAT_HEIGHT, WORLD_MIN_Y, type Chunk } from "./chunk";
import { fbm4, valueNoise4 } from "./noise";
import type { Torus } from "./torus";
import { type OreRule, pickOre, SEA_LEVEL } from "./worldgen";

/** Côté de l'enceinte de sécurité (cube de bedrock creux, épaisseur 1). */
export const SAFE_SIZE = 16;
/** Hauteur du plancher de l'enceinte : elle occupe y ∈ [1, 17[. */
export const SAFE_FLOOR = 1;

/** Coin (x, z) de l'enceinte de sécurité du tore : sous le point d'apparition, au milieu du monde. */
export function torusSafeCube(torus: Torus): { x0: number; z0: number } {
  return { x0: torus.half - SAFE_SIZE / 2, z0: torus.half - SAFE_SIZE / 2 };
}

/**
 * Générateur déterministe du tore. Le relief est un bruit 4D échantillonné sur le tore plat
 * (cos θx, sin θx, cos θz, sin θz) : périodique de période `size` sur x et z, donc sans couture aux bords,
 * avec des distances respectées (échelle size/2π). Biomes en bandes : neige autour de la jonction nord-sud
 * (z = 0), sable à z = size/4 et 3·size/4, herbe ailleurs ; sable au bas du relief. Fond (y = -256) en bedrock.
 */
export function createTorusGenerator(seed: number, registry: BlockRegistry, torus: Torus, ores: readonly OreRule[] = [], fillSea = true): (chunk: Chunk) => void {
  const water = registry.fluidBlock("base:water", FLUID_LEVELS);
  const grass = registry.require("base:grass");
  const dirt = registry.require("base:dirt");
  const stone = registry.require("base:stone");
  const sand = registry.require("base:sand");
  const snow = registry.require("base:snow");
  const bedrock = registry.require("base:bedrock");
  const S = torus.size;
  const R = S / (2 * Math.PI);
  const cube = torusSafeCube(torus);

  const embed = (x: number, z: number): [number, number, number, number] => {
    const tx = (2 * Math.PI * x) / S;
    const tz = (2 * Math.PI * z) / S;
    return [R * Math.cos(tx), R * Math.sin(tx), R * Math.cos(tz), R * Math.sin(tz)];
  };

  interface Column {
    h: Int16Array;
    top: Uint32Array;
    sub: Uint32Array;
  }
  const columns = new Map<string, Column>();
  const columnOf = (x0: number, z0: number): Column => {
    const key = `${x0},${z0}`;
    let c = columns.get(key);
    if (!c) {
      c = { h: new Int16Array(CHUNK_SIZE * CHUNK_SIZE), top: new Uint32Array(CHUNK_SIZE * CHUNK_SIZE), sub: new Uint32Array(CHUNK_SIZE * CHUNK_SIZE) };
      for (let lz = 0; lz < CHUNK_SIZE; lz++) {
        for (let lx = 0; lx < CHUNK_SIZE; lx++) {
          const x = x0 + lx;
          const z = z0 + lz;
          const q = embed(x + 0.5, z + 0.5);
          const n = fbm4(seed, q[0] / 64, q[1] / 64, q[2] / 64, q[3] / 64, 3);
          let h = Math.min(FLAT_HEIGHT - 2, Math.max(2, Math.floor(10 + n * 36)));
          if (x >= cube.x0 - 1 && x <= cube.x0 + SAFE_SIZE && z >= cube.z0 - 1 && z <= cube.z0 + SAFE_SIZE) h = Math.max(h, SAFE_FLOOR + SAFE_SIZE + 2);
          const jitter = valueNoise4(seed + 77, q[0] / 24, q[1] / 24, q[2] / 24, q[3] / 24) - 0.5;
          const zf = (z + 0.5) / S; // 0..1 le long du nord-sud
          const dSnow = Math.min(zf, 1 - zf); // distance à la jonction
          const dSand = Math.min(Math.abs(zf - 0.25), Math.abs(zf - 0.75));
          const i = lz * CHUNK_SIZE + lx;
          c.h[i] = h;
          if (dSnow < 0.07 + jitter * 0.04) {
            c.top[i] = snow;
            c.sub[i] = dirt;
          } else if (h <= SEA_LEVEL + 1 || dSand < 0.04 + jitter * 0.03) {
            c.top[i] = sand;
            c.sub[i] = sand;
          } else {
            c.top[i] = grass;
            c.sub[i] = dirt;
          }
        }
      }
      if (columns.size >= 512) columns.delete(columns.keys().next().value!);
      columns.set(key, c);
    }
    return c;
  };

  return (chunk) => {
    const baseY = chunk.cy * CHUNK_SIZE;
    if (baseY + CHUNK_SIZE <= WORLD_MIN_Y || baseY >= FLAT_HEIGHT) return;
    const x0 = chunk.cx * CHUNK_SIZE;
    const z0 = chunk.cz * CHUNK_SIZE;
    if (x0 < 0 || z0 < 0 || x0 >= S || z0 >= S) return; // hors du monde canonique : du vide
    const col = columnOf(x0, z0);
    for (let lz = 0; lz < CHUNK_SIZE; lz++) {
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const i = lz * CHUNK_SIZE + lx;
        const h = col.h[i]!;
        const x = x0 + lx;
        const z = z0 + lz;
        const inCube = x >= cube.x0 && x < cube.x0 + SAFE_SIZE && z >= cube.z0 && z < cube.z0 + SAFE_SIZE;
        const top = Math.min(Math.max(h, inCube ? SAFE_FLOOR + SAFE_SIZE - 1 : 0), baseY + CHUNK_SIZE - 1);
        for (let y = Math.max(baseY, WORLD_MIN_Y); y <= top; y++) {
          let id: number;
          if (y === WORLD_MIN_Y) id = bedrock;
          else if (inCube && y >= SAFE_FLOOR && y < SAFE_FLOOR + SAFE_SIZE) {
            const edge = x === cube.x0 || x === cube.x0 + SAFE_SIZE - 1 || z === cube.z0 || z === cube.z0 + SAFE_SIZE - 1 || y === SAFE_FLOOR || y === SAFE_FLOOR + SAFE_SIZE - 1;
            if (!edge) continue;
            id = bedrock;
          } else if (y > h) continue;
          else if (y === h) id = col.top[i]!;
          else if (y >= h - 3) id = col.sub[i]!;
          else id = ores.length > 0 ? pickOre(seed, ores, x, y, z, stone) : stone;
          chunk.set(lx, y - baseY, lz, id);
        }
        // Mers et lacs : l'eau comble les creux jusqu'au niveau de la mer (pas dans l'enceinte de sécurité).
        if (fillSea && !inCube) for (let y = Math.max(h + 1, baseY, WORLD_MIN_Y); y <= Math.min(SEA_LEVEL, baseY + CHUNK_SIZE - 1); y++) chunk.set(lx, y - baseY, lz, water);
      }
    }
  };
}
