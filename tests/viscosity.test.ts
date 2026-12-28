import { describe, expect, it } from "vitest";
import { oldWaterRegistry } from "./helpers/oldWater";
import { FLUID_LEVELS } from "../src/world/blocks";
import { FluidSim } from "../src/world/fluids";
import { flowOf } from "../src/world/viscosity";
import { World } from "../src/world/world";

/** Sol de pierre sous y = 0, le reste vide ; `seaLevel` : surface de la mer. */
function make(seaLevel = -100) {
  const registry = oldWaterRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy === -1) for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) chunk.set(x, y, z, stone);
  });
  const sim = new FluidSim(world, seaLevel);
  const put = (x: number, y: number, z: number, block: string) => world.setBlock(x, y, z, registry.require(block));
  const name = (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).name;
  const level = (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).fluid?.level ?? 0;
  const steps = (n: number) => {
    for (let i = 0; i < n; i++) sim.step();
  };
  /** Case (0, 0, 0) entourée de pierre, sauf à l'est où l'on pose `water`. */
  const contact = (lava: string, water: string) => {
    for (const [x, z] of [[-1, 0], [0, 1], [0, -1], [2, 0], [1, 1], [1, -1]] as const) world.setBlock(x, 0, z, stone);
    put(0, 0, 0, lava);
    put(1, 0, 0, water);
  };
  return { world, sim, stone, put, name, level, steps, contact };
}

describe("réglages tirés de la viscosité", () => {
  it("l'eau garde ses constantes", () => {
    expect(flowOf(1)).toMatchObject({ every: 1, sourceFall: 1 / 16, fallMax: 6 / 16, frontMax: 4 / 16, fallDelay: 5, frontDelay: 3, k: 0.3, passes: 8, finiteK: 0.2, finitePasses: 3, slope: 2 / 16, entry: 1 / 16, finiteSlack: 0, cover: 1 / 9, range: 10, gain: 1, sourceHole: 0.5, hole: 1, limit: 2 / 16, young: true, streams: true });
  });

  it("la lave (8) est lente, épaisse et de courte portée", () => {
    expect(flowOf(8)).toMatchObject({ every: 4, sourceFall: 1 / 16, fallMax: 3 / 16, frontMax: 2 / 16, fallDelay: 20, frontDelay: 24, passes: 4, finitePasses: 6, column: 3 / 16, entry: 2 / 16, finiteSlack: 0.5, cover: 3 / 16, range: 5, gain: 0.5 / 16, sourceHole: 4 / 16, hole: 0.5, young: false, streams: false });
    expect(flowOf(8).k).toBeCloseTo(0.3);
    expect(flowOf(8).finiteK).toBeCloseTo(0.2);
    expect(flowOf(8).slope * 16).toBeCloseTo(2.52);
  });

  it("de 2 à 20, les débits restent stables", () => {
    for (let v = 2; v <= 20; v++) {
      const p = flowOf(v);
      expect(p.k).toBeLessThanOrEqual(0.3 + 1e-9);
      expect(p.finiteK).toBeLessThanOrEqual(0.2 + 1e-9);
      expect(p.passes).toBeLessThanOrEqual(flowOf(1).passes);
      expect(p.range).toBeGreaterThan(0);
    }
  });
});

describe("écoulement de la lave", () => {
  it("elle avance lentement, sans bond de plus de 4 niveaux, puis se fige à l'état établi", () => {
    const t = make();
    t.put(0, 0, 0, "base:lava_source");
    const levels = () => [1, 2, 3, 4].map((x) => t.level(x, 0, 0));
    let previous = levels();
    for (let i = 0; i < 800; i++) {
      t.sim.step();
      const now = levels();
      now.forEach((l, k) => expect(Math.abs(l - previous[k]!), `pas ${i}`).toBeLessThanOrEqual(4));
      previous = now;
      if (i === 20) expect(now[1]).toBe(0);
    }
    expect(previous).toEqual([13, 11, 8, 5]);
    for (let i = 0; i < 200; i++) {
      t.sim.step();
      expect(levels()).toEqual(previous);
    }
    expect(t.sim.activeCount).toBe(0);
  });

  it("absorbée par un lac de lave, elle n'y crée pas de cours d'eau", () => {
    const t = make(0);
    for (let x = 0; x <= 4; x++) for (let z = 0; z <= 4; z++) {
      if (x === 0 || x === 4 || z === 0 || z === 4) t.world.setBlock(x, 0, z, t.stone);
      else t.put(x, 0, z, "base:lava_16");
    }
    t.put(2, 3, 2, "base:lava_source");
    t.steps(600);
    expect((t.sim as unknown as { currents: { feet: Map<number, unknown> } }).currents.feet.size).toBe(0);
  });
});

describe("viscosités de 2 à 20", () => {
  for (const viscosity of [2, 4, 8, 20]) {
    it(`${viscosity} : la chute atteint le sol, s'étale, puis rien ne reste en l'air ni actif après la coupure`, () => {
      const t = make();
      t.world.registry.registerFluid({ name: "m:sirop", color: 0xffffff, alpha: 1, viscosity, hot: false });
      t.put(0, 4, 0, "m:sirop_source");
      t.steps(1500);
      expect(t.level(1, 0, 0)).toBeGreaterThan(0);
      for (let y = 1; y <= 3; y++) expect(t.level(0, y, 0)).toBeGreaterThan(0);
      // Un obstacle coupe la colonne, puis la source disparaît.
      t.put(0, 2, 0, "base:stone");
      t.steps(500);
      t.world.setBlock(0, 4, 0, 0);
      t.steps(2500);
      for (const y of [1, 3, 4]) expect(t.level(0, y, 0)).toBe(0);
      expect(t.sim.activeCount).toBe(0);
    });
  }

  it("au-delà de 20, le fluide est refusé", () => {
    expect(() => oldWaterRegistry().registerFluid({ name: "m:mur", color: 0xffffff, alpha: 1, viscosity: 21, hot: false })).toThrow("Viscosité invalide");
  });
});

describe("lave au contact de l'eau", () => {
  for (const [label, lava, result, after] of [
    ["une source devient de l'obsidienne", "base:lava_source", "base:obsidian", 61],
    ["une case pleine devient de l'obsidienne", "base:lava_16", "base:obsidian", 61],
    ["quatre niveaux deviennent de la pierre", "base:lava_4", "base:stone", 31],
  ] as const) {
    it(`${label}, peu à peu, et l'eau perd un niveau`, () => {
      const t = make();
      t.contact(lava, "base:water_16");
      t.steps(after - 1);
      expect(t.name(0, 0, 0)).toBe(lava);
      t.steps(1);
      expect(t.name(0, 0, 0)).toBe(result);
      expect(t.level(1, 0, 0)).toBe(FLUID_LEVELS - 1);
    });
  }

  it("un film devient de la pierre : le front se referme", () => {
    const t = make();
    t.contact("base:lava_2", "base:water_16");
    t.steps(25);
    expect(t.name(0, 0, 0)).toBe("base:lava_2");
    t.steps(1);
    expect(t.name(0, 0, 0)).toBe("base:stone");
    expect(t.level(1, 0, 0)).toBe(FLUID_LEVELS - 1);
  });

  it("si l'eau repart, la lave ne se solidifie pas", () => {
    const t = make();
    t.contact("base:lava_16", "base:water_16");
    t.world.setBlock(-1, 0, 0, 0);
    t.steps(20);
    expect(t.level(-1, 0, 0)).toBe(0); // figée : elle ne coule pas, même vers une case libre
    t.world.setBlock(1, 0, 0, t.stone);
    t.steps(200);
    expect(t.name(0, 0, 0)).toContain("base:lava_");
    expect(t.level(-1, 0, 0)).toBeGreaterThan(0);
  });

  it("pas de réaction en diagonale", () => {
    const t = make();
    for (const [x, z] of [[-1, 0], [0, -1], [1, 0], [0, 1], [2, 1], [1, 2]] as const) t.world.setBlock(x, 0, z, t.stone);
    t.put(0, 0, 0, "base:lava_16");
    t.put(1, 0, 1, "base:water_16");
    t.steps(200);
    expect(t.name(0, 0, 0)).toBe("base:lava_16");
  });
});
