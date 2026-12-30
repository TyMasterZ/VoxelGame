import { describe, expect, test } from "vitest";
import { createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import type { Viewer } from "../src/world/fluids";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

/** Côté intérieur d'une cuve, hauteur de ses parois, et écart entre deux cuves. */
const SIDE = 5;
const DEPTH = 4;
const PITCH = SIDE + 3;

/** `n` × `n` cuves séparées, une source dans un coin de chacune, sur un sol de pierre ; renvoie leur volume (seizièmes) après des battements. */
function tanks(n: number) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const source = registry.fluidBlock("base:water", "source");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const engine = new FluidEngine(world);
  const origins: [number, number][] = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) origins.push([i * PITCH, j * PITCH]);
  for (const [ox, oz] of origins) {
    for (let z = -1; z <= SIDE; z++) {
      for (let x = -1; x <= SIDE; x++) {
        world.setBlock(ox + x, 0, oz + z, canal);
        if (x === -1 || x === SIDE || z === -1 || z === SIDE) for (let y = 1; y <= DEPTH; y++) world.setBlock(ox + x, y, oz + z, canal);
      }
    }
    world.setBlock(ox, 1, oz, source);
  }
  return (beats: number, viewer: Viewer) => {
    for (let i = 0; i < beats * BEAT_STEPS; i++) engine.step(2048, [viewer]);
    let volume = 0;
    for (const [ox, oz] of origins) {
      for (let y = 1; y <= DEPTH; y++) {
        for (let z = 0; z < SIDE; z++) {
          for (let x = 0; x < SIDE; x++) {
            const fluid = registry.get(world.getBlock(ox + x, y, oz + z)).fluid;
            if (fluid && !fluid.source) volume += fluid.level;
          }
        }
      }
    }
    return volume;
  };
}

describe("cuves loin des joueurs", () => {
  const near: Viewer = [2, 1, 2];
  const far: Viewer = [1000, 1, 1000];
  /** Volume ajouté pendant 8 battements, près puis loin, après une découverte près des joueurs. */
  const added = (n: number, viewer: Viewer) => {
    const run = tanks(n);
    const start = run(12, near);
    return run(8, viewer) - start;
  };

  test("un petit réseau est rempli en avance", () => {
    expect(added(1, far)).toBeGreaterThan(2 * added(1, near));
  });

  test("un grand réseau n'enchaîne pas ses bilans : même cadence que près des joueurs", () => {
    const watched = added(10, near);
    expect(watched).toBeGreaterThan(0);
    expect(added(10, far)).toBe(watched);
  }, 30_000);
});
