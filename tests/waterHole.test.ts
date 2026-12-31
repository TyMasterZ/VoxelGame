/** Sortie par un trou : rien avant que l'eau de la cuve l'atteigne, puis la même hauteur qu'elle dans la case du trou. */
import { describe, expect, test } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

/**
 * Cuve intérieure x, z 1..size, fond de canal en y = 0, parois jusqu'à 4, source au fond en x = 1 et trou dans la paroi est, à la hauteur `hole`,
 * en z = 2. `twin` : une seconde cuve de l'autre côté de cette paroi. Dehors, le sol est naturel.
 */
function make({ size, hole, twin = false }: { size: number; hole: number; twin?: boolean }) {
  const registry = createDefaultRegistry();
  const canal = registry.require("base:canal");
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const east = twin ? 2 * size + 2 : size + 1;
  for (let z = 0; z <= size + 1; z++) {
    for (let x = 0; x <= east; x++) {
      world.setBlock(x, 0, z, canal);
      if (x === 0 || x === size + 1 || x === east || z === 0 || z === size + 1) for (let y = 1; y <= 4; y++) world.setBlock(x, y, z, canal);
    }
  }
  world.setBlock(size + 1, hole, 2, 0);
  world.setBlock(1, 1, 1, registry.fluidBlock("base:water", "source"));
  const engine = new FluidEngine(world);
  const level = (x: number, y: number, z = 2) => {
    const fluid = registry.get(world.getBlock(x, y, z)).fluid;
    return fluid?.source ? FLUID_LEVELS : (fluid?.level ?? 0);
  };
  const beat = () => {
    for (let i = 0; i < BEAT_STEPS; i++) engine.step(2048);
  };
  return { world, engine, level, beat };
}

describe("sortie d'une cuve par un trou", () => {
  for (const [name, size, hole] of [["à mi-hauteur", 5, 2], ["au ras du sol", 3, 1]] as const) {
    test(`trou ${name} : sec tant que la case qui le touche l'est, puis à sa hauteur`, () => {
      const t = make({ size, hole });
      const seen = new Set<number>();
      let before = 0;
      for (let beat = 0; beat < 60; beat++) {
        t.beat();
        const inner = t.level(size, hole);
        const shown = t.level(size + 1, hole);
        // Rien au-delà non plus : ni nappe au pied de la face extérieure, ni chute dessous.
        const beyond = [t.level(size + 2, hole), t.level(size + 2, hole - 1), t.level(size + 1, hole - 1)];
        if (before === 0) expect([shown, ...beyond], `battement ${beat}`).toEqual([0, 0, 0, 0]);
        else expect(shown, `battement ${beat}`).toBe(inner);
        if (shown > 0) seen.add(shown);
        before = inner;
      }
      expect(seen).toContain(FLUID_LEVELS);
      expect([...seen].some((level) => level < FLUID_LEVELS)).toBe(true);
    });
  }

  test("entre deux cuves, la case du trou suit la surface, et l'autre cuve ne reçoit rien avant", () => {
    const t = make({ size: 5, hole: 2, twin: true });
    for (let beat = 0; beat < 80; beat++) {
      t.beat();
      const inner = t.level(5, 2);
      if (inner === 0) expect([t.level(6, 2), t.level(7, 1)], `battement ${beat}`).toEqual([0, 0]);
      // Le reste d'un partage de seizièmes peut se poser d'un côté : à 1/16 près.
      else expect(Math.abs(t.level(6, 2) - inner), `battement ${beat}`).toBeLessThanOrEqual(1);
    }
  });

  test("au repos, plus rien ne s'écrit, et le trou noyé reste plein", () => {
    const t = make({ size: 3, hole: 1 });
    for (let beat = 0; beat < 200; beat++) t.beat();
    expect(t.level(4, 1)).toBe(FLUID_LEVELS);
    t.engine.drainChanges();
    for (let beat = 0; beat < 20; beat++) t.beat();
    expect(t.engine.drainChanges()).toEqual([]);
  });

  test("source coupée : la surface passée sous le trou, il est sec", () => {
    const t = make({ size: 5, hole: 2 });
    for (let beat = 0; beat < 60; beat++) t.beat();
    expect(t.level(6, 2)).toBeGreaterThan(0);
    t.world.setBlock(1, 1, 1, 0);
    for (let beat = 0; beat < 200; beat++) t.beat();
    expect([t.level(5, 2), t.level(6, 2), t.level(7, 2)]).toEqual([0, 0, 0]);
  });
});
