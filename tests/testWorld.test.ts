import { describe, expect, it } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { FluidSim } from "../src/world/fluids";
import { Bounded } from "../src/world/bounded";
import { parseProfile } from "../src/world/profile";
import { TEST_BASIN_DEPTH, TEST_BASIN_RADIUS, TEST_GROUND, createTestGenerator, testScenarioCell } from "../src/world/testWorld";
import { withBedrockFloor } from "../src/world/worldgen";
import { World } from "../src/world/world";

function make() {
  const registry = createDefaultRegistry();
  const bounded = new Bounded(32);
  const world = new World(registry, withBedrockFloor(registry, createTestGenerator(registry, bounded.half, bounded.half)));
  world.topology = bounded;
  return { registry, world, c: bounded.half };
}

describe("monde de test", () => {
  it("le profil « test » est accepté", () => {
    expect(parseProfile({ kind: "test", faceChunks: 32 })).toEqual({ kind: "test", faceChunks: 32 });
  });

  it("sol plat à y = 24, herbe en surface", () => {
    const { registry, world, c } = make();
    for (const [dx, dz] of [[20, 0], [-30, 15], [0, 40], [60, -60]] as const) {
      expect(registry.get(world.getBlock(c + dx, TEST_GROUND, c + dz)).name).toBe("base:grass");
      expect(world.getBlock(c + dx, TEST_GROUND + 1, c + dz)).toBe(0);
    }
  });

  it("bassin 9 × 9 de sources d'eau à fleur de sol, au centre", () => {
    const { registry, world, c } = make();
    const r = TEST_BASIN_RADIUS;
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let y = TEST_GROUND - TEST_BASIN_DEPTH + 1; y <= TEST_GROUND; y++) expect(registry.get(world.getBlock(c + dx, y, c + dz)).fluid?.source).toBe(true);
        expect(registry.get(world.getBlock(c + dx, TEST_GROUND - TEST_BASIN_DEPTH, c + dz)).name).toBe("base:stone");
      }
    }
    expect(registry.get(world.getBlock(c + r + 1, TEST_GROUND, c)).name).toBe("base:grass"); // juste autour : de l'herbe
  });

  it("scénario 18 cases : 2 blocs d'eau, une cloison d'herbe, une fosse de 15 cases ; la cloison cassée, l'eau couvre les 18 cases", () => {
    const { registry, world, c } = make();
    let water = 0;
    let pit = 0;
    for (let dz = 0; dz <= 14; dz++) for (let dx = -6; dx <= 6; dx++) {
      const cell = testScenarioCell(dx, dz);
      const name = registry.get(world.getBlock(c + dx, TEST_GROUND, c + dz)).name;
      if (cell === "eau") { water++; expect(name).toBe("base:water_16"); }
      if (cell === "vide") { pit++; expect(name).toBe("base:air"); }
      if (cell === "herbe") expect(name).toBe("base:grass");
    }
    expect([water, pit]).toEqual([2, 15]);
    const sim = new FluidSim(world);
    world.setBlock(c - 1, TEST_GROUND, c + 9, 0); // on casse la cloison
    for (let i = 0; i < 400; i++) sim.step();
    expect(sim.totalVolume(c - 4, c + 3, TEST_GROUND, TEST_GROUND, c + 6, c + 12)).toBeCloseTo(2 * FLUID_LEVELS, 3);
    let wet = 0;
    for (let dz = 6; dz <= 12; dz++) for (let dx = -4; dx <= 3; dx++) if (sim.volumeAt(c + dx, TEST_GROUND, c + dz) > 0) wet++;
    expect(wet).toBe(18);
  });
});
