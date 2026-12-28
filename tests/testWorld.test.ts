import { describe, expect, it } from "vitest";
import { oldWaterRegistry } from "./helpers/oldWater";
import { FLUID_LEVELS } from "../src/world/blocks";
import { FluidSim } from "../src/world/fluids";
import { Bounded } from "../src/world/bounded";
import { parseProfile } from "../src/world/profile";
import { TEST_BASIN_DEPTH, TEST_BASIN_RADIUS, TEST_GROUND, createTestGenerator, testFeatureColumn, testScenarioCell } from "../src/world/testWorld";
import { withBedrockFloor } from "../src/world/worldgen";
import { World } from "../src/world/world";

function make() {
  const registry = oldWaterRegistry();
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

  const nameAt = (w: World, c: number, dx: number, y: number, dz: number) => w.registry.get(w.getBlock(c + dx, y, c + dz)).name;

  it("relief : la cascade (plateau de 4 blocs, bassin de sources, canal, vanne, bassin d'arrivée)", () => {
    const { registry, world, c } = make();
    expect(nameAt(world, c, 28, 28, 4)).toBe("base:grass"); // plateau
    expect(nameAt(world, c, 28, 29, 4)).toBe("base:air");
    for (const y of [27, 28]) expect(registry.get(world.getBlock(c + 26, y, c + 7)).fluid?.source).toBe(true); // bassin de sources
    expect(nameAt(world, c, 24, 28, 7)).toBe("base:grass"); // la vanne
    expect(nameAt(world, c, 23, 28, 7)).toBe("base:air"); // le canal, creusé d'un bloc
    expect(nameAt(world, c, 23, 27, 7)).toBe("base:grass");
    expect(nameAt(world, c, 19, 24, 7)).toBe("base:air"); // l'arrivée, creusée d'un bloc dans le sol
    expect(nameAt(world, c, 19, 23, 7)).toBe("base:grass");
  });

  it("cascade : la vanne cassée, l'eau tombe du plateau et remplit le bassin d'arrivée", () => {
    const { registry, world, c } = make();
    const sim = new FluidSim(world);
    world.setBlock(c + 24, 28, c + 7, 0);
    for (let i = 0; i < 400; i++) sim.step();
    expect(registry.get(world.getBlock(c + 21, 26, c + 7)).fluid).toBeDefined(); // la chute
    let wet = 0;
    for (let dz = 5; dz <= 9; dz++) for (let dx = 18; dx <= 21; dx++) if (registry.get(world.getBlock(c + dx, 24, c + dz)).fluid) wet++;
    expect(wet).toBe(20);
  });

  it("relief : canal et fosse (vanne, canal d'une case, fosse de 3 × 3 × 4) et fosses vides", () => {
    const { world, c } = make();
    expect(nameAt(world, c, 5, 24, 0)).toBe("base:grass"); // la vanne
    for (let dx = 6; dx <= 9; dx++) {
      expect(nameAt(world, c, dx, 24, 0)).toBe("base:air");
      expect(nameAt(world, c, dx, 23, 0)).toBe("base:grass");
      expect(nameAt(world, c, dx, 24, 1)).toBe("base:grass"); // berge
    }
    for (let y = 21; y <= 24; y++) expect(nameAt(world, c, 11, y, 0)).toBe("base:air"); // la fosse
    expect(nameAt(world, c, 11, 20, 0)).toBe("base:grass");
    expect(nameAt(world, c, 7, 21, -8)).toBe("base:air"); // fosse vide
    expect(nameAt(world, c, 13, 17, -8)).toBe("base:air"); // puits de 8 blocs
    expect(nameAt(world, c, 13, 16, -8)).toBe("base:grass");
  });

  it("canal et fosse : la vanne cassée, l'eau du bassin coule dans le canal et remplit la fosse", () => {
    const { registry, world, c } = make();
    const sim = new FluidSim(world);
    world.setBlock(c + 5, 24, c, 0);
    for (let i = 0; i < 700; i++) sim.step();
    expect(registry.get(world.getBlock(c + 8, 24, c)).fluid).toBeDefined(); // le canal
    expect(registry.get(world.getBlock(c + 11, 21, c)).fluid?.level).toBe(16); // le fond de la fosse
  });

  it("pente continue et du même ordre pour un canal qui mène à une fosse et pour celui d'une cascade", () => {
    const { registry, world, c } = make();
    const sim = new FluidSim(world);
    world.setBlock(c + 5, 24, c, 0); // vanne du canal vers la fosse
    world.setBlock(c + 24, 28, c + 7, 0); // vanne de la cascade
    for (let i = 0; i < 300; i++) sim.step();
    const level = (x: number, y: number, z: number) => registry.get(world.getBlock(c + x, y, c + z)).fluid?.level ?? 0;
    const canal = [5, 6, 7, 8].map((x) => level(x, 24, 0));
    const cascade = [24, 23, 22].map((x) => level(x, 28, 7));
    for (const profile of [canal, cascade]) {
      for (let i = 1; i < profile.length; i++) {
        expect(profile[i - 1]! - profile[i]!).toBeGreaterThanOrEqual(1); // le niveau baisse à chaque case : pas de palier
        expect(profile[i - 1]! - profile[i]!).toBeLessThanOrEqual(7); // et sans marche brutale
      }
    }
    expect(canal[0]!).toBeGreaterThanOrEqual(9); // les deux partent d'un niveau élevé
    expect(cascade[0]!).toBeGreaterThanOrEqual(9);
  });

  it("relief : la rivière en escalier (source, vanne, 4 paliers qui descendent d'un bloc, lac)", () => {
    const { registry, world, c } = make();
    expect(registry.get(world.getBlock(c + 33, 24, c + 8)).fluid?.source).toBe(true);
    expect(nameAt(world, c, 34, 24, 8)).toBe("base:grass"); // la vanne
    for (const [dx, floor] of [[36, 23], [39, 22], [42, 21], [45, 20]] as const) {
      expect(nameAt(world, c, dx, floor, 8)).toBe("base:grass"); // le fond du palier
      expect(nameAt(world, c, dx, floor + 1, 8)).toBe("base:air");
    }
    expect(nameAt(world, c, 40, 24, 7)).toBe("base:grass"); // les berges restent au niveau du sol
  });

  it("rivière : la vanne cassée, l'eau descend les paliers jusqu'au lac", () => {
    const { registry, world, c } = make();
    const sim = new FluidSim(world);
    world.setBlock(c + 34, 24, c + 8, 0);
    for (let i = 0; i < 700; i++) sim.step();
    for (const [dx, y] of [[36, 24], [42, 22], [45, 21]] as const) expect(registry.get(world.getBlock(c + dx, y, c + 8)).fluid).toBeDefined();
  });

  it("relief : l'escalier de 7 marches d'un bloc, pour verser de l'eau à la main", () => {
    const { world, c } = make();
    for (let dx = -15; dx <= -9; dx++) {
      const top = TEST_GROUND + (dx + 15);
      expect(testFeatureColumn(dx, 5)?.top).toBe(top);
      expect(nameAt(world, c, dx, top, 5)).toBe("base:grass");
      expect(nameAt(world, c, dx, top + 1, 5)).toBe("base:air");
    }
  });

  it("cascade et rivière lancées ensemble : l'eau reste canalisée, le niveau de la mer évite le débordement sur la plaine", () => {
    const { registry, world, c } = make();
    const sim = new FluidSim(world);
    world.setBlock(c + 24, 28, c + 7, 0);
    world.setBlock(c + 34, 24, c + 8, 0);
    for (let i = 0; i < 1500; i++) sim.step();
    expect(sim.activeCount).toBeLessThan(400); // pas d'inondation de la carte
    let plain = 0; // cases d'eau au niveau du sol de la plaine, hors canaux et bassins
    for (let dz = -20; dz <= 30; dz++) for (let dx = 8; dx <= 60; dx++) {
      if (testFeatureColumn(dx, dz) !== null) continue;
      if (registry.get(world.getBlock(c + dx, TEST_GROUND + 1, c + dz)).fluid) plain++;
    }
    expect(plain).toBeLessThan(10);
  }, 60000);
});
