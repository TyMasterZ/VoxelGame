/** Construire pendant que des cuves s'équilibrent ne les fige pas : un bloc changé ne suspend que les réseaux qu'il touche. */
import { describe, expect, test } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { isFed } from "../src/world/water/terrain";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

const SIDE = 7;
const HEIGHT = 4;
const PITCH = SIDE + 1;
const CUVES = 24;
/** Loin de tout : une cuve à part, et une case de canal seule, où une pierre posée ne touche aucune cuve. */
const LONE = PITCH * CUVES + 8;
const FAR = LONE + 24;

/** `CUVES` cuves de 7 × 7 × 4 en rang, à parois communes, la première moitié pleine, et une cuve à part. */
function make() {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const tanks = (from: number, count: number, filled: number) => {
    for (let x = 0; x <= PITCH * count; x++) {
      for (let z = 0; z <= PITCH; z++) {
        world.setBlock(from + x, 0, z, canal);
        const wall = x % PITCH === 0 || z % PITCH === 0;
        for (let y = 1; y <= HEIGHT; y++) {
          if (wall) world.setBlock(from + x, y, z, canal);
          else if (x < PITCH * filled) world.setBlock(from + x, y, z, registry.fluidBlock("base:water", FLUID_LEVELS));
        }
      }
    }
  };
  tanks(0, CUVES, CUVES / 2);
  tanks(LONE, 1, 0);
  world.setBlock(FAR, 0, 2, canal);
  const engine = new FluidEngine(world);
  /** Eau passée dans la seconde moitié du rang. */
  const received = () => {
    let sum = 0;
    for (let x = (PITCH * CUVES) / 2 + 1; x < PITCH * CUVES; x++) {
      for (let z = 1; z <= SIDE; z++) {
        for (let y = 1; y <= HEIGHT; y++) {
          const def = registry.get(world.getBlock(x, y, z));
          if (isFed(def)) sum += def.fluid!.level;
        }
      }
    }
    return sum;
  };
  return { world, engine, stone, received };
}

const BEATS = 20;

/** Perce tout le rang et mène `BEATS` battements, en posant et retirant à chacun une pierre (ou en versant un bloc d'eau) en `at`, juste avant la fin du battement. */
function run(at?: [number, number, number], pour = false): number {
  const t = make();
  for (let i = 0; i < 200 * BEAT_STEPS; i++) t.engine.step(2048);
  for (let i = 1; i < CUVES; i++) t.world.setBlock(PITCH * i, 1, 2, 0);
  for (let beat = 0; beat < BEATS; beat++) {
    for (let i = 0; i < BEAT_STEPS; i++) {
      if (at && i === BEAT_STEPS - 1) t.world.setBlock(...at, pour ? t.world.registry.fluidBlock("base:water", FLUID_LEVELS) : beat % 2 === 0 ? t.stone : 0);
      t.engine.step(2048);
    }
  }
  return t.received();
}

describe("bloc changé à répétition pendant un équilibre", () => {
  const free = run();

  test("loin de toute cuve : elles gardent leur vitesse", () => {
    expect(free).toBeGreaterThan(0);
    expect(run([FAR, 1, 2])).toBe(free);
  });

  test("sur une cuve d'un autre réseau : elles gardent leur vitesse", () => {
    expect(run([LONE + 3, HEIGHT, 3])).toBeGreaterThan(free * 0.9);
  });

  test("sur une cuve du même réseau : l'eau avance quand même", () => {
    expect(run([PITCH * CUVES - 3, HEIGHT, 3])).toBeGreaterThan(free * 0.4);
  });

  test("bloc d'eau versé à chaque battement : les cuves s'échangent toujours leur eau", () => {
    expect(run([PITCH * CUVES - 3, HEIGHT, 3], true) - BEATS * FLUID_LEVELS).toBeGreaterThan(free * 0.8);
  });
});

describe("cuves au plus", () => {
  test("une cuve loin des joueurs qui se vide n'est pas oubliée entre deux de ses bilans", () => {
    const registry = createDefaultRegistry();
    const stone = registry.require("base:stone");
    const canal = registry.require("base:canal");
    const world = new World(registry, (chunk) => {
      if (chunk.cy !== -1) return;
      for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
    });
    // Deux cuves de 7 × 7 × 4 à l'écart ; la première est pleine.
    for (const from of [0, 30]) {
      for (let x = 0; x <= PITCH; x++) {
        for (let z = 0; z <= PITCH; z++) {
          world.setBlock(from + x, 0, z, canal);
          const wall = x % PITCH === 0 || z % PITCH === 0;
          for (let y = 1; y <= HEIGHT; y++) {
            if (wall) world.setBlock(from + x, y, z, canal);
            else if (from === 0) world.setBlock(x, y, z, registry.fluidBlock("base:water", FLUID_LEVELS));
          }
        }
      }
    }
    const engine = new FluidEngine(world, { cuves: 1 });
    const volume = () => {
      let sum = 0;
      for (let x = 1; x < PITCH; x++) {
        for (let z = 1; z < PITCH; z++) {
          for (let y = 1; y <= HEIGHT; y++) {
            const def = registry.get(world.getBlock(x, y, z));
            if (isFed(def)) sum += def.fluid!.level;
          }
        }
      }
      return sum;
    };
    const far: [number, number, number][] = [[10000, 1, 10000]];
    world.setBlock(0, 1, 2, 0);
    for (let i = 0; i < 400 * BEAT_STEPS; i++) {
      // Un bloc posé dans l'autre cuve la fait chercher, alors qu'il n'y a place que pour une.
      if (i % 7 === 0 && i < 100 * BEAT_STEPS) world.setBlock(33, HEIGHT, 3, i % 14 === 0 ? stone : 0);
      engine.step(2048, far);
    }
    expect(volume()).toBe(0);
  });
});
