import type { BlockRegistry } from "./blocks";
import { CHUNK_SIZE, FLAT_HEIGHT, type Chunk } from "./chunk";
import type { Globe } from "./globe";
import { fbm3, valueNoise3 } from "./noise";
import { type OreRule, pickOre, SEA_LEVEL } from "./worldgen";

/** Côté de l'enceinte de sécurité (cube de bedrock creux, épaisseur 1). */
export const SAFE_SIZE = 16;
/** Hauteur du plancher de l'enceinte : elle occupe y ∈ [1, 17[. */
export const SAFE_FLOOR = 1;

/** Position de l'enceinte : sous le point d'apparition (milieu de la plaque 0, sur l'équateur). */
export function safeCube(globe: Globe): { u0: number; v0: number } {
  return { u0: globe.half - SAFE_SIZE / 2, v0: globe.half - SAFE_SIZE / 2 };
}

/** Hauteur du sol au point de la surface du cube (continue d'une plaque à l'autre). */
function terrainHeight(seed: number, q: readonly [number, number, number]): number {
  const n = fbm3(seed, q[0] / 64, q[1] / 64, q[2] / 64, 3);
  return Math.min(FLAT_HEIGHT - 2, Math.max(2, Math.floor(10 + n * 36)));
}

/**
 * Générateur déterministe du globe : mêmes (seed, minerais, chunk canonique) → mêmes blocs. Une plaque est
 * un monde plat de 64 blocs ; le relief et les biomes se calculent sur le point 3D de la colonne sur le cube,
 * donc sans coupure aux bords. Le fond (y = 0) est en bedrock ; l'enceinte de sécurité est creusée sous le spawn.
 */
export function createGlobeGenerator(seed: number, registry: BlockRegistry, globe: Globe, ores: readonly OreRule[] = []): (chunk: Chunk) => void {
  const grass = registry.require("base:grass");
  const dirt = registry.require("base:dirt");
  const stone = registry.require("base:stone");
  const sand = registry.require("base:sand");
  const snow = registry.require("base:snow");
  const bedrock = registry.require("base:bedrock");
  const cube = safeCube(globe);

  interface Column {
    h: Int16Array;
    top: Uint8Array;
    sub: Uint8Array;
  }
  const columns = new Map<string, Column>();
  const columnOf = (face: number, u0: number, v0: number): Column => {
    const key = `${face},${u0},${v0}`;
    let c = columns.get(key);
    if (!c) {
      c = { h: new Int16Array(CHUNK_SIZE * CHUNK_SIZE), top: new Uint8Array(CHUNK_SIZE * CHUNK_SIZE), sub: new Uint8Array(CHUNK_SIZE * CHUNK_SIZE) };
      for (let lz = 0; lz < CHUNK_SIZE; lz++) {
        for (let lx = 0; lx < CHUNK_SIZE; lx++) {
          const u = u0 + lx;
          const v = v0 + lz;
          const q = globe.surfacePoint(face, u + 0.5, v + 0.5);
          let h = terrainHeight(seed, q);
          if (face === 0 && u >= cube.u0 - 1 && u <= cube.u0 + SAFE_SIZE && v >= cube.v0 - 1 && v <= cube.v0 + SAFE_SIZE) h = Math.max(h, SAFE_FLOOR + SAFE_SIZE + 2);
          // Biomes : neige aux pôles, sable à l'équateur et au bas du relief, herbe entre les deux (lisières irrégulières).
          const lat = Math.abs((Math.asin(q[1] / Math.hypot(q[0], q[1], q[2])) * 180) / Math.PI);
          const jitter = valueNoise3(seed + 77, q[0] / 24, q[1] / 24, q[2] / 24) - 0.5;
          const i = lz * CHUNK_SIZE + lx;
          c.h[i] = h;
          if (lat > 62 + jitter * 12) {
            c.top[i] = snow;
            c.sub[i] = dirt;
          } else if (h <= SEA_LEVEL + 1 || lat < 7 + jitter * 6) {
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
    if (baseY < 0 || baseY >= FLAT_HEIGHT) return;
    const loc = globe.locate(chunk.cx * CHUNK_SIZE, chunk.cz * CHUNK_SIZE);
    if (!loc || loc.u < 0 || loc.v < 0 || loc.u >= globe.size || loc.v >= globe.size) return; // hors des plaques : du vide
    const col = columnOf(loc.face, loc.u, loc.v);
    for (let lz = 0; lz < CHUNK_SIZE; lz++) {
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const i = lz * CHUNK_SIZE + lx;
        const h = col.h[i]!;
        const u = loc.u + lx;
        const v = loc.v + lz;
        const wx = chunk.cx * CHUNK_SIZE + lx;
        const wz = chunk.cz * CHUNK_SIZE + lz;
        const inCube = loc.face === 0 && u >= cube.u0 && u < cube.u0 + SAFE_SIZE && v >= cube.v0 && v < cube.v0 + SAFE_SIZE;
        const top = Math.min(Math.max(h, inCube ? SAFE_FLOOR + SAFE_SIZE - 1 : 0), baseY + CHUNK_SIZE - 1);
        for (let y = baseY; y <= top; y++) {
          let id: number;
          if (y === 0) id = bedrock;
          else if (inCube && y >= SAFE_FLOOR && y < SAFE_FLOOR + SAFE_SIZE) {
            const edge = u === cube.u0 || u === cube.u0 + SAFE_SIZE - 1 || v === cube.v0 || v === cube.v0 + SAFE_SIZE - 1 || y === SAFE_FLOOR || y === SAFE_FLOOR + SAFE_SIZE - 1;
            if (!edge) continue; // intérieur : de l'air
            id = bedrock;
          } else if (y > h) continue;
          else if (y === h) id = col.top[i]!;
          else if (y >= h - 3) id = col.sub[i]!;
          else id = ores.length > 0 ? pickOre(seed, ores, wx, y, wz, stone) : stone;
          chunk.set(lx, y - baseY, lz, id);
        }
      }
    }
  };
}
