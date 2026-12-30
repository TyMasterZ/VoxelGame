import { describe, expect, it } from "vitest";
import { oldWaterRegistry } from "./helpers/oldWater";
import { FLUID_LEVELS } from "../src/world/blocks";
import { FluidSim } from "../src/world/fluids";
import { meshChunk } from "../src/world/mesher";
import { createTerrain } from "../src/world/terrain";
import { TEST_GROUND } from "../src/world/testWorld";
import { World } from "../src/world/world";

/** Monde de test, horloge des fantômes calée sur la simulation (50 ms par pas). `gate` : vanne à casser, relative au centre du monde. */
function open(gate: readonly [number, number, number]) {
  const registry = oldWaterRegistry();
  const { generate, topology } = createTerrain({ seed: 1, profile: { kind: "test", faceChunks: 8 }, ores: [] }, registry);
  const world = new World(registry, generate);
  world.topology = topology;
  const c = topology.half;
  const sim = new FluidSim(world);
  let ticks = 0;
  world.ghostClock = () => ticks * 50;
  world.setBlock(c + gate[0], gate[1], c + gate[2], 0);
  const levelOf = (id: number) => registry.get(id).fluid?.level ?? 0;
  return {
    sim,
    step: (n: number, each?: () => void) => {
      for (let i = 0; i < n; i++) {
        ticks++;
        sim.step();
        each?.();
      }
    },
    level: (x: number, y: number, z: number) => levelOf(world.getBlock(c + x, y, c + z)),
    shown: (x: number, y: number, z: number) => levelOf(world.shownBlock(c + x, y, c + z)),
    close: () => world.setBlock(c + gate[0], gate[1], c + gate[2], registry.require("base:stone")),
  };
}

describe("cascade une fois son bassin d'arrivée plein", () => {
  it("le niveau du canal, en haut, reste stable", () => {
    const t = open([24, 28, 7]);
    t.step(600);
    const seen = new Set<number>();
    t.step(400, () => seen.add(t.level(22, 28, 7)));
    expect([...seen]).toHaveLength(1);
    expect([...seen][0]).toBeGreaterThan(0);
  });

  it("le pied de la chute reste dessiné sans clignoter", () => {
    const t = open([24, 28, 7]);
    t.step(600);
    const seen = new Set<number>();
    t.step(400, () => seen.add(t.shown(21, 25, 7)));
    expect([...seen]).toHaveLength(1);
    expect([...seen][0]).toBeGreaterThan(0);
  });

  it("l'eau gardée au pied de la chute disparaît quand la chute s'arrête", () => {
    const t = open([24, 28, 7]);
    t.step(600);
    t.close();
    t.step(600);
    for (let y = 25; y <= 27; y++) expect(t.level(21, y, 7)).toBe(0);
    expect(t.sim.volumeAt(21, 25, 7)).toBe(0);
  });
});

describe("couche d'eau au-dessus d'un bassin plein", () => {
  it("elle est plane sur toute la fosse (pas de motif autour de l'arrivée du canal) et l'eau se met au repos", () => {
    const t = open([5, 24, 0]);
    t.step(900);
    const top = new Set<number>();
    for (let x = 10; x <= 12; x++) for (let z = -1; z <= 1; z++) {
      top.add(t.level(x, TEST_GROUND, z));
      expect(t.level(x, TEST_GROUND - 1, z)).toBe(FLUID_LEVELS);
    }
    expect([...top]).toHaveLength(1);
    expect([...top][0]).toBeGreaterThan(0);
    expect(t.sim.activeCount).toBe(0);
  });
});

describe("rivière en escalier qui débouche dans un lac", () => {
  it("la couche du dessus couvre tout le lac, sans marche au bout de la portée de la source, et l'eau se met au repos", () => {
    const t = open([34, 24, 8]);
    t.step(2400);
    const top = new Set<number>();
    for (let x = 44; x <= 46; x++) for (let z = 6; z <= 10; z++) top.add(t.level(x, TEST_GROUND, z));
    expect([...top]).toHaveLength(1);
    expect(Math.abs(t.level(43, TEST_GROUND, 8) - [...top][0]!)).toBeLessThanOrEqual(1);
    expect(t.sim.activeCount).toBe(0);
  });
});

describe("raccord entre deux couches d'eau", () => {
  it("la surface du dessous rejoint le pied de l'eau posée au-dessus", () => {
    const registry = oldWaterRegistry();
    const world = new World(registry, () => {});
    const water = (n: number) => registry.fluidBlock("base:water", n);
    world.setBlock(2, 0, 2, water(16));
    world.setBlock(3, 0, 2, water(14)); // voisine un peu moins haute
    world.setBlock(2, 1, 2, water(4)); // couche du dessus
    const f = meshChunk(world, world.getChunk(0, 0, 0)).fluid!;
    const heights: number[] = [];
    for (let i = 0; i < f.positions.length; i += 3) {
      if (f.normals[i + 1] === 1 && f.positions[i] === 3 && f.positions[i + 1]! <= 1) heights.push(f.positions[i + 1]!);
    }
    expect(heights.length).toBeGreaterThan(0);
    for (const h of heights) expect(h).toBe(1); // aucun vide sous y = 1
  });
});
