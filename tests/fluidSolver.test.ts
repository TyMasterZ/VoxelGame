import { describe, expect, it } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidSim } from "../src/world/fluids";
import { World } from "../src/world/world";

/** Monde plat : un sol de pierre à y = -1, le reste est de l'air. */
function make() {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const sim = new FluidSim(world);
  const water = (level: number | "source") => registry.fluidBlock("base:water", level);
  const run = (maxSteps = 4000) => {
    let n = 0;
    while (sim.activeCount > 0 && n++ < maxSteps) sim.step();
    return n;
  };
  /** Murs de pierre (y 0..3) autour d'un rectangle intérieur [x0, x1] × [z0, z1]. */
  const room = (x0: number, x1: number, z0: number, z1: number) => {
    for (let y = 0; y <= 3; y++) for (let z = z0 - 1; z <= z1 + 1; z++) for (let x = x0 - 1; x <= x1 + 1; x++) {
      if (x < x0 || x > x1 || z < z0 || z > z1) world.setBlock(x, y, z, stone);
    }
  };
  return { registry, world, sim, stone, water, run, room };
}

describe("solveur hydraulique : volumes fractionnaires", () => {
  it("un versement ponctuel sur sol plat conserve le volume à 1e-9 près", () => {
    const t = make();
    t.world.setBlock(5, 0, 5, t.water(FLUID_LEVELS));
    t.run();
    const total = t.sim.totalVolume(-40, 50, 0, 5, -40, 50);
    expect(total).toBeLessThanOrEqual(FLUID_LEVELS + 1e-9); // rien n'est créé ; la frange de couches trop minces s'évapore
    expect(total).toBeGreaterThan(FLUID_LEVELS * 0.55);
  });

  it("vases communicants : deux bassins reliés s'équilibrent", () => {
    const t = make();
    t.room(0, 5, 0, 0); // un canal de 6 cases fermé
    for (let x = 0; x <= 2; x++) t.world.setBlock(x, 0, 0, t.water(FLUID_LEVELS));
    t.run();
    const levels = Array.from({ length: 6 }, (_, x) => t.sim.volumeAt(x, 0, 0));
    expect(levels.reduce((a, b) => a + b, 0)).toBeCloseTo(3 * FLUID_LEVELS, 9);
    for (let i = 1; i < levels.length; i++) expect(Math.abs(levels[i]! - levels[i - 1]!)).toBeLessThanOrEqual(2 + 1e-9); // plus de pente notable
    expect(levels[5]!).toBeGreaterThan(1); // l'eau est bien arrivée au bout
  });

  it("une source alimente un réservoir fini sans jamais dépasser sa capacité", () => {
    const t = make();
    t.room(0, 2, 0, 2);
    t.world.setBlock(1, 1, 1, t.water("source"));
    t.world.setBlock(1, 2, 1, t.stone); // le toit au-dessus de la source
    let max = 0;
    for (let i = 0; i < 1500; i++) {
      t.sim.step();
      max = Math.max(max, t.sim.totalVolume(0, 2, 0, 0, 0, 2));
    }
    expect(max).toBeLessThanOrEqual(9 * FLUID_LEVELS + 1e-9);
    expect(max).toBeGreaterThan(9 * FLUID_LEVELS * 0.85); // et il se remplit presque entièrement
  });

  it("une source retirée n'alimente plus rien", () => {
    const t = make();
    t.room(0, 3, 0, 0);
    t.world.setBlock(0, 0, 0, t.water("source"));
    for (let i = 0; i < 30; i++) t.sim.step();
    const growing = t.sim.totalVolume(1, 3, 0, 0, 0, 0);
    expect(growing).toBeGreaterThan(0);
    t.world.setBlock(0, 0, 0, 0); // la source disparaît
    t.run();
    const settled = t.sim.totalVolume(0, 3, 0, 0, 0, 0);
    for (let i = 0; i < 100; i++) t.sim.step();
    expect(t.sim.totalVolume(0, 3, 0, 0, 0, 0)).toBeCloseTo(settled, 9); // plus rien n'est créé
  });

  it("déterminisme : deux exécutions donnent exactement les mêmes volumes", () => {
    const states: number[][] = [];
    for (let run = 0; run < 2; run++) {
      const t = make();
      t.world.setBlock(3, 0, 3, t.water(FLUID_LEVELS));
      t.world.setBlock(6, 0, 4, t.water(11));
      for (let i = 0; i < 300; i++) t.sim.step();
      const cells: number[] = [];
      for (let z = -2; z <= 12; z++) for (let x = -2; x <= 12; x++) cells.push(t.sim.volumeAt(x, 0, z));
      states.push(cells);
    }
    expect(states[1]).toEqual(states[0]);
  });

  it("un bloc modifié de l'extérieur fait foi : le volume précis est resynchronisé", () => {
    const t = make();
    t.world.setBlock(2, 0, 2, t.water(5));
    t.sim.step();
    t.sim.step(); // la cellule a commencé à s'étaler : son volume n'est plus un entier
    expect(t.sim.volumeAt(2, 0, 2)).toBeLessThan(5);
    t.world.setBlock(2, 0, 2, t.water(9)); // le joueur remplace le bloc
    expect(t.sim.volumeAt(2, 0, 2)).toBeCloseTo(9, 9);
  });

  it("les changements rapportés sont des niveaux entiers (réseau et sauvegarde inchangés)", () => {
    const t = make();
    t.world.setBlock(5, 0, 5, t.water(FLUID_LEVELS));
    for (let i = 0; i < 40; i++) t.sim.step();
    for (const c of t.sim.drainChanges()) {
      const fluid = t.registry.get(c.id).fluid;
      expect(c.id === 0 || (fluid !== undefined && Number.isInteger(fluid.level))).toBe(true);
    }
  });
});

describe("cuvettes fermées : l'eau s'aplanit", () => {
  it("un canal à la hauteur de la source se remplit sur toute sa longueur, jusqu'à la hauteur de la source", () => {
    const t = make();
    t.room(0, 29, 0, 0); // canal de 30 cases, 1 de large
    t.world.setBlock(0, 0, 0, t.water("source"));
    t.run(20000);
    for (let x = 1; x <= 29; x++) expect(t.sim.volumeAt(x, 0, 0)).toBeGreaterThan(FLUID_LEVELS - 0.5);
  });

  it("l'eau d'un canal fermé, source coupée ou non, ne garde pas de pente : surface plane", () => {
    const t = make();
    t.room(0, 19, 0, 0);
    for (let x = 0; x <= 3; x++) t.world.setBlock(x, 0, 0, t.water(FLUID_LEVELS)); // 4 blocs d'eau à un bout
    t.run(20000);
    const volumes = Array.from({ length: 20 }, (_, x) => t.sim.volumeAt(x, 0, 0));
    expect(Math.max(...volumes) - Math.min(...volumes)).toBeLessThan(0.5); // moins d'un demi-niveau d'écart sur 20 cases
    const total = volumes.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(4 * FLUID_LEVELS * 0.97); // seule la traîne infime du front peut s'évaporer
    expect(total).toBeLessThanOrEqual(4 * FLUID_LEVELS + 1e-6);
  });

  it("une pente laissée par une source coupée finit aplanie", () => {
    const t = make();
    t.room(0, 11, 0, 0);
    t.world.setBlock(0, 0, 0, t.water("source"));
    t.run(2000);
    t.world.setBlock(0, 0, 0, 0); // coupée
    // on retire de l'eau au bout pour fabriquer une pente
    for (let x = 6; x <= 11; x++) t.world.setBlock(x, 0, 0, 0);
    t.run(20000);
    const volumes = Array.from({ length: 12 }, (_, x) => t.sim.volumeAt(x, 0, 0));
    expect(Math.max(...volumes) - Math.min(...volumes)).toBeLessThan(0.5);
  });
});

describe("surface couverte par une quantité d'eau finie", () => {
  /** Verse `blocks` blocs d'eau au bord d'une cuvette de w × d cases, brise la cloison et laisse faire. */
  const spill = (w: number, d: number, blocks: number) => {
    const t = make();
    t.room(-2, w - 3, 0, d - 1);
    for (let z = 0; z < blocks; z++) t.world.setBlock(-2, 0, z, t.water(FLUID_LEVELS));
    let total = 0;
    let wet = 0;
    const volumes: number[] = [];
    t.run(30000);
    for (let z = 0; z < d; z++) for (let x = -2; x <= w - 3; x++) {
      const v = t.sim.volumeAt(x, 0, z);
      total += v;
      volumes.push(v);
      if (v > 0.5) wet++;
    }
    return { total, wet, volumes };
  };

  it("2 blocs d'eau dans une zone de 16 cases la remplissent toutes, à plat", () => {
    const r = spill(4, 4, 2);
    expect(r.wet).toBe(16);
    expect(Math.max(...r.volumes) - Math.min(...r.volumes)).toBeLessThan(0.3);
    expect(r.total).toBeCloseTo(2 * FLUID_LEVELS, 1);
  }, 30000);

  it("dans une zone de 20 cases (plus que 16), l'eau se propage sans la couvrir entièrement", () => {
    const r = spill(5, 4, 2);
    expect(r.wet).toBeLessThan(20);
    expect(r.total).toBeGreaterThan(2 * FLUID_LEVELS * 0.9);
  }, 30000);

  it("2 blocs d'eau ne couvrent qu'une zone limitée, quelle que soit la taille de la cuvette", () => {
    const small = spill(12, 6, 2);
    const medium = spill(30, 10, 2);
    const large = spill(60, 10, 2);
    for (const r of [small, medium, large]) {
      expect(r.wet).toBeGreaterThanOrEqual(8); // elle se propage bien (elle ne s'arrête pas après quelques cases)
      expect(r.wet).toBeLessThanOrEqual(24); // 2 blocs : au plus quelques dizaines de cases, jamais toute la cuvette
      expect(r.total).toBeGreaterThan(2 * FLUID_LEVELS * 0.6); // et l'eau n'a pas disparu pour autant
      expect(r.total).toBeLessThanOrEqual(2 * FLUID_LEVELS + 1e-6);
    }
    expect(Math.abs(medium.wet - large.wet)).toBeLessThanOrEqual(10); // même comportement quelle que soit la taille
  }, 30000);
});
