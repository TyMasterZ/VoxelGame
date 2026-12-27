import type { BlockRegistry } from "./blocks";
import { Bounded } from "./bounded";
import type { WorldProfile } from "./profile";
import { createTestGenerator } from "./testWorld";
import { Torus } from "./torus";
import { createTorusGenerator } from "./torusGen";
import type { ChunkGenerator } from "./world";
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
}

/** Générateur et topologie d'un monde décrit par `spec` (registre déjà complété par les mods). */
export function createTerrain(spec: TerrainSpec, registry: BlockRegistry): { generate: ChunkGenerator; topology: Bounded | Torus } {
  const { seed, profile, ores } = spec;
  if (profile.kind === "bounded") {
    return { generate: withBedrockFloor(registry, createGenerator(seed, registry, ores)), topology: new Bounded(profile.faceChunks) };
  }
  if (profile.kind === "test") {
    const bounded = new Bounded(profile.faceChunks);
    return { generate: withBedrockFloor(registry, createTestGenerator(registry, bounded.half, bounded.half)), topology: bounded };
  }
  if (profile.kind === "torus") {
    const torus = new Torus(profile.faceChunks);
    return { generate: createTorusGenerator(seed, registry, torus, ores), topology: torus };
  }
  throw new Error("Monde inconnu");
}
