import type { BlockRegistry } from "./blocks";
import { CHUNK_SIZE, type Chunk } from "./chunk";
import { valueNoise3 } from "./noise";
import { ChunkKind, CORE_RADIUS, type Planet } from "./planet";
import { type OreRule, pickOre } from "./worldgen";

/** Biome de surface d'après la latitude et le relief : glace aux pôles, sable à l'équateur et en bas du relief. */
function surfaceBlocks(planet: Planet, seed: number, q: readonly [number, number, number], off: number, ids: { grass: number; dirt: number; sand: number; snow: number }) {
  const lat = Math.abs(planet.latitude(q));
  const jitter = valueNoise3(seed + 77, q[0] / 24, q[1] / 24, q[2] / 24) - 0.5; // lisières irrégulières
  if (lat > 62 + jitter * 12) return { top: ids.snow, sub: ids.dirt };
  if (off <= -planet.amp + 1 || lat < 7 + jitter * 6) return { top: ids.sand, sub: ids.sand };
  return { top: ids.grass, sub: ids.dirt };
}

/** Générateur déterministe d'une planète cubique : mêmes (seed, minerais, chunk) → mêmes blocs. */
export function createPlanetGenerator(seed: number, registry: BlockRegistry, planet: Planet, ores: readonly OreRule[] = []): (chunk: Chunk) => void {
  const ids = { grass: registry.require("base:grass"), dirt: registry.require("base:dirt"), sand: registry.require("base:sand"), snow: registry.require("base:snow") };
  const stone = registry.require("base:stone");
  const bedrock = registry.require("base:bedrock");
  const H = planet.half;
  const lowest = H - planet.amp; // sous cette couche : toujours de la roche
  const highest = H + planet.amp; // au-dessus : toujours de l'air

  return (chunk) => {
    const kind = planet.classify(chunk.cx, chunk.cy, chunk.cz);
    if (kind === ChunkKind.Air) return;
    if (kind === ChunkKind.Solid && ores.length === 0) {
      chunk.data.fill(stone);
      return;
    }
    const baseX = chunk.cx * CHUNK_SIZE;
    const baseY = chunk.cy * CHUNK_SIZE;
    const baseZ = chunk.cz * CHUNK_SIZE;
    for (let ly = 0; ly < CHUNK_SIZE; ly++) {
      for (let lz = 0; lz < CHUNK_SIZE; lz++) {
        for (let lx = 0; lx < CHUNK_SIZE; lx++) {
          const x = baseX + lx;
          const y = baseY + ly;
          const z = baseZ + lz;
          const rho = planet.rho(x, y, z);
          if (rho > highest) continue;
          let id = stone;
          if (rho <= CORE_RADIUS) id = bedrock;
          else {
            let top = H + planet.amp; // couche la plus haute possible ; affinée ci-dessous
            let skin = 0;
            if (rho >= lowest) {
              const q = planet.project(x, y, z);
              top = H + planet.surfaceOffset(seed, q);
              if (rho > top) continue;
              if (rho >= top - 3) {
                const b = surfaceBlocks(planet, seed, q, top - H, ids);
                skin = rho === top ? b.top : b.sub;
              }
            }
            if (skin !== 0) id = skin;
            else if (ores.length > 0) id = pickOre(seed, ores, x, y, z, stone, rho - H + 24);
          }
          chunk.set(lx, ly, lz, id);
        }
      }
    }
  };
}
