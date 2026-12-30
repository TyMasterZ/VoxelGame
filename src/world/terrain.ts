import type { BlockRegistry } from "./blocks";
import { Bounded } from "./bounded";
import type { WorldProfile } from "./profile";
import { createLandscape } from "./landscape";
import { createMapOverlay, type TestMap } from "./testMap";
import { createTestGenerator } from "./testWorld";
import { Torus } from "./torus";
import { createTorusGenerator } from "./torusGen";
import type { ChunkGenerator, World } from "./world";
import { createGenerator, type OreRule, withBedrockFloor } from "./worldgen";

/**
 * Tout ce qui détermine le relief d'un monde, en données simples : avec le même registre, deux machines (ou le jeu et son Worker
 * de maillage) qui partent de la même description génèrent exactement les mêmes chunks.
 */
export interface TerrainSpec {
  seed: number;
  profile: WorldProfile;
  /** Minerais résolus (ids du registre), dans l'ordre des mods. */
  ores: OreRule[];
  /** Carte de l'éditeur, posée sur le monde de test (sans effet sur les autres mondes). */
  map?: TestMap;
}

/** Générateur et topologie d'un monde décrit par `spec` (registre déjà complété par les mods). */
export function createTerrain(spec: TerrainSpec, registry: BlockRegistry): { generate: ChunkGenerator; topology: Bounded | Torus; openSources?: World["openSources"] } {
  const { seed, profile, ores } = spec;
  if (profile.kind === "bounded") {
    const topology = new Bounded(profile.faceChunks);
    if (!profile.relief) return { generate: withBedrockFloor(registry, createGenerator(seed, registry, ores)), topology };
    const land = createLandscape(seed, registry, ores);
    return { generate: withBedrockFloor(registry, land.generate), topology, openSources: land.openSources };
  }
  if (profile.kind === "test") {
    const bounded = new Bounded(profile.faceChunks);
    const ground = createTestGenerator(registry, bounded.half, bounded.half);
    const overlay = spec.map ? createMapOverlay(spec.map, registry, bounded.half, bounded.half) : null;
    const generate: ChunkGenerator = (chunk) => {
      ground(chunk);
      overlay?.(chunk);
    };
    return { generate: withBedrockFloor(registry, generate), topology: bounded };
  }
  if (profile.kind === "torus") {
    const torus = new Torus(profile.faceChunks);
    return { generate: createTorusGenerator(seed, registry, torus, ores), topology: torus };
  }
  throw new Error("Monde inconnu");
}
