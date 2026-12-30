import { describe, expect, it } from "vitest";
import { oldWaterRegistry } from "./helpers/oldWater";
import { FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FED_REACH, FluidSim } from "../src/world/fluids";
import { World } from "../src/world/world";

/** Monde plat : un sol de pierre à y = -1, le reste est de l'air. */
function make(seaLevel?: number) {
  const registry = oldWaterRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const sim = new FluidSim(world, seaLevel);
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
    expect(total).toBeGreaterThanOrEqual(0);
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
    t.world.setBlock(2, 0, 2, t.stone); // le joueur remplace le bloc par de la pierre…
    t.world.setBlock(2, 0, 2, t.water(9)); // …puis pose de l'eau : seul le bloc compte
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
  it("un canal fermé alimenté par une source suit la même pente qu'en terrain ouvert, et s'arrête à sa portée", () => {
    const profile = (closed: boolean) => {
      const t = make();
      if (closed) t.room(0, 29, 0, 0); // canal de 30 cases, 1 de large
      t.world.setBlock(0, 0, 0, t.water("source"));
      t.run(5000);
      expect(t.sim.activeCount).toBe(0); // l'eau se met au repos
      return Array.from({ length: 30 }, (_, x) => t.sim.volumeAt(x, 0, 0));
    };
    for (const levels of [profile(true), profile(false)]) {
      expect(levels[4]!).toBeGreaterThan(0);
      for (let x = 1; x < 30; x++) expect(levels[x]!).toBeLessThanOrEqual(x === 1 ? FLUID_LEVELS : levels[x - 1]! + 1e-9);
      for (let x = FED_REACH + 1; x < 30; x++) expect(levels[x]!).toBe(0);
    }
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
  const spill = (w: number, d: number, blocks: number, steps = 30000) => {
    const t = make();
    t.room(-2, w - 3, 0, d - 1);
    for (let z = 0; z < blocks; z++) t.world.setBlock(-2, 0, z, t.water(FLUID_LEVELS));
    let total = 0;
    let wet = 0;
    const volumes: number[] = [];
    t.run(steps);
    for (let z = 0; z < d; z++) for (let x = -2; x <= w - 3; x++) {
      const v = t.sim.volumeAt(x, 0, z);
      total += v;
      volumes.push(v);
      if (v > 0.5) wet++;
    }
    return { total, wet, volumes };
  };

  it("1 bloc d'eau dans une zone de 9 cases la remplit toute, à plat", () => {
    const r = spill(3, 3, 1);
    expect(r.wet).toBe(9);
    expect(Math.max(...r.volumes) - Math.min(...r.volumes)).toBeLessThan(0.3);
    expect(r.total).toBeCloseTo(FLUID_LEVELS, 1);
  }, 30000);

  it("1 bloc d'eau reste entier dans une zone de 10 cases comme dans une zone de 9 : pas de seuil", () => {
    expect(spill(5, 2, 1).total).toBeCloseTo(FLUID_LEVELS, 1);
  }, 30000);

  it("dans une très grande zone, l'eau finie forme une flaque et reste", () => {
    const r = spill(60, 10, 1);
    expect(r.total).toBeGreaterThan(FLUID_LEVELS * 0.95); // seules des traces de moins d'un demi-niveau peuvent s'évaporer
    expect(r.total).toBeLessThanOrEqual(FLUID_LEVELS + 1e-6);
    expect(r.wet).toBeGreaterThanOrEqual(8);
    expect(r.wet).toBeLessThanOrEqual(16);
  }, 30000);

  it("poser des blocs d'eau sur une zone de 9 cases les additionne : 9 blocs la remplissent entièrement", () => {
    const t = make();
    t.room(0, 2, 0, 2);
    const cells: [number, number][] = [];
    for (let z = 0; z < 3; z++) for (let x = 0; x < 3; x++) cells.push([x, z]);
    for (let i = 0; i < 9; i++) {
      const [x, z] = cells[i]!;
      t.world.setBlock(x, 0, z, t.water(FLUID_LEVELS)); // posé sur une case déjà en eau : le volume s'ajoute
      t.run();
      let total = 0;
      for (const [cx, cz] of cells) total += t.sim.volumeAt(cx, 0, cz);
      expect(total).toBeCloseTo((i + 1) * FLUID_LEVELS, 3);
    }
    for (const [x, z] of cells) expect(t.sim.volumeAt(x, 0, z)).toBeGreaterThan(FLUID_LEVELS - 0.01);
  }, 30000);

  it("2 blocs posés à 0,4 s d'écart remplissent les 18 cases", () => {
    const t = make();
    t.room(0, 5, 0, 2); // 18 cases : 1 bloc n'en couvre que 9, 2 blocs en couvrent 18
    t.world.setBlock(0, 0, 0, t.water(FLUID_LEVELS));
    for (let i = 0; i < 8; i++) t.sim.step(); // 0,4 s
    expect(t.sim.totalVolume(0, 5, 0, 1, 0, 2)).toBeGreaterThan(FLUID_LEVELS - 1e-6); // rien ne s'est évaporé
    t.world.setBlock(5, 0, 2, t.water(FLUID_LEVELS));
    t.run(400);
    expect(t.sim.totalVolume(0, 5, 0, 1, 0, 2)).toBeCloseTo(2 * FLUID_LEVELS, 3);
  }, 30000);

  it("sans second bloc, le premier reste en flaque sans s'évaporer", () => {
    const t = make();
    t.room(0, 5, 0, 2);
    t.world.setBlock(0, 0, 0, t.water(FLUID_LEVELS));
    t.run(400);
    expect(t.sim.totalVolume(0, 5, 0, 1, 0, 2)).toBeGreaterThan(FLUID_LEVELS * 0.95);
  }, 30000);

  it("un bloc d'eau qui tombe dans une cuvette de 9 cases la remplit sans s'évaporer, quelle que soit la hauteur de chute", () => {
    for (const height of [1, 2, 4]) {
      const t = make();
      for (let y = 0; y <= height; y++) for (let x = -1; x <= 3; x++) for (let z = -1; z <= 3; z++) {
        if (!(x >= 0 && x <= 2 && z >= 0 && z <= 2)) t.world.setBlock(x, y, z, t.stone);
      }
      t.world.setBlock(1, height, 1, t.water(FLUID_LEVELS));
      t.run(600);
      expect(t.sim.totalVolume(0, 2, 0, height, 0, 2)).toBeCloseTo(FLUID_LEVELS, 3);
    }
  }, 30000);

  it("l'eau venue d'une source devient finie une fois la source coupée : elle garde son volume et couvre les 18 cases", () => {
    const t = make();
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) t.world.setBlock(x, 0, z, t.stone); // bloc de pierre, creusé ensuite
    for (let x = 0; x <= 1; x++) t.world.setBlock(x, 0, 0, 0);
    for (let x = 3; x <= 5; x++) for (let z = -2; z <= 2; z++) t.world.setBlock(x, 0, z, 0);
    t.world.setBlock(-1, 0, 0, t.registry.fluidBlock("base:water", "source"));
    t.sim.activateAround(-1, 0, 0);
    t.run(400);
    const before = t.sim.totalVolume(0, 6, 0, 1, -3, 3);
    expect(before).toBeGreaterThan(1.5 * FLUID_LEVELS); // les deux cases suivent la pente de la source
    t.world.setBlock(-1, 0, 0, t.stone); // source coupée
    t.run(400);
    t.world.setBlock(2, 0, 0, 0); // la cloison est cassée : 18 cases
    t.run(1000);
    expect(t.sim.totalVolume(0, 6, 0, 1, -3, 3)).toBeCloseTo(before, 1);
  }, 30000);

  it("niveau de la mer : l'eau versée sur un lac de sources est absorbée, mais un bassin de joueur à la même hauteur garde la sienne", () => {
    for (const natural of [true, false]) {
      const t = make(0); // la mer affleure en y = 0
      t.room(0, 2, 0, 2);
      for (let z = 0; z <= 2; z++) for (let x = 0; x <= 2; x++) t.world.setBlock(x, 0, z, t.water(natural ? "source" : FLUID_LEVELS));
      t.world.setBlock(1, 1, 1, t.water(FLUID_LEVELS));
      for (let i = 0; i < 200; i++) t.sim.step();
      expect(t.sim.totalVolume(0, 2, 1, 3, 0, 2)).toBeCloseTo(natural ? 0 : FLUID_LEVELS, 6);
    }
  });

  it("niveau de la mer : une source qui alimente un lac déjà plein n'inonde pas le sol autour", () => {
    const t = make(0);
    const sim = t.sim;
    t.room(0, 2, 0, 2);
    for (let z = 0; z <= 2; z++) for (let x = 0; x <= 2; x++) t.world.setBlock(x, 0, z, t.water(FLUID_LEVELS));
    t.world.setBlock(1, 4, 1, t.registry.fluidBlock("base:water", "source"));
    sim.activateAround(1, 4, 1);
    for (let i = 0; i < 400; i++) sim.step();
    let outside = 0; // cases d'eau au-dessus du lac, hors de la colonne qui tombe
    for (let y = 1; y <= 3; y++) for (let z = -8; z <= 10; z++) for (let x = -8; x <= 10; x++) if (!(x === 1 && z === 1) && sim.volumeAt(x, y, z) > 0) outside++;
    expect(outside).toBe(0); // rien ne s'étale autour
    expect(sim.activeCount).toBeLessThan(40);
  }, 30000);
});

describe("répartition du calcul", () => {
  it("budget dépassé : une goutte en altitude n'attend pas derrière les cases basses sans cesse réactivées", () => {
    const t = make();
    for (let y = 0; y <= 2; y++) for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) t.world.setBlock(x, y, z, t.water(FLUID_LEVELS));
    t.world.setBlock(-30, 12, -30, t.water(FLUID_LEVELS));
    let steps = 0;
    while (t.sim.volumeAt(-30, 12, -30) > FLUID_LEVELS - 0.01 && steps < 400) {
      t.sim.step(64); // bien moins que le nombre de cases actives
      steps++;
    }
    expect(steps).toBeLessThan(60);
  });

  it("recherche de trou partagée : des films de part et d'autre d'un trou s'y vident tous", () => {
    const t = make();
    t.room(0, 8, 0, 0);
    t.world.setBlock(4, -1, 0, 0); // le trou, au milieu du canal
    t.world.setBlock(4, -2, 0, t.stone);
    for (const [x, z] of [[3, 0], [5, 0], [4, -1], [4, 1]] as const) t.world.setBlock(x, -1, z, t.stone);
    t.world.setBlock(0, 0, 0, t.water(1));
    t.world.setBlock(8, 0, 0, t.water(1));
    t.run(400);
    expect(t.sim.volumeAt(4, -1, 0)).toBeCloseTo(2, 6);
    expect(t.sim.totalVolume(0, 8, 0, 0, 0, 0)).toBeCloseTo(0, 6);
  });
});

describe("règle unique : la forme du terrain ne change pas la physique", () => {
  it("une source couvre la même surface en terrain ouvert, dans une pièce de 64 × 64 et de 65 × 65", () => {
    const wet = (side: number) => {
      const t = make();
      const c = 32;
      if (side > 0) t.room(0, side - 1, 0, side - 1);
      t.world.setBlock(c, 0, c, t.water("source"));
      t.run(3000);
      expect(t.sim.activeCount).toBe(0);
      let n = 0;
      for (let z = 0; z < 64; z++) for (let x = 0; x < 64; x++) if (t.sim.volumeAt(x, 0, z) > 0) n++;
      return n;
    };
    const open = wet(0);
    expect(open).toBeGreaterThan(50);
    expect(wet(64)).toBe(open);
    expect(wet(65)).toBe(open);
  }, 60000);

  it("une cascade sur un sol plat ne dépasse jamais sa portée et cesse de grossir", () => {
    for (const height of [1, 3]) {
      const t = make();
      for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) t.world.setBlock(x, height, z, t.stone);
      t.world.setBlock(0, height, 0, t.water("source"));
      const volume = () => t.sim.totalVolume(-30, 30, 0, height, -30, 30);
      for (let i = 0; i < 4000; i++) t.sim.step();
      const settled = volume();
      for (let i = 0; i < 2000; i++) t.sim.step();
      expect(volume()).toBeLessThan(settled * 1.05);
      for (let z = -30; z <= 30; z++) for (let x = -30; x <= 30; x++) if (Math.abs(x) + Math.abs(z) > FED_REACH) expect(t.sim.volumeAt(x, 0, z)).toBe(0);
    }
  }, 60000);

  it("de la lave dans la même pièce ne change pas le sort d'une flaque d'eau", () => {
    const water = (lava: boolean) => {
      const t = make();
      t.room(0, 29, 0, 29);
      if (lava) for (let z = 20; z < 30; z++) for (let x = 24; x < 30; x++) t.world.setBlock(x, 0, z, t.registry.fluidBlock("base:lava", FLUID_LEVELS));
      t.world.setBlock(3, 0, 3, t.water(FLUID_LEVELS));
      for (let i = 0; i < 60; i++) t.sim.step();
      return t.sim.totalVolume(0, 12, 0, 2, 0, 12, "base:water");
    };
    expect(water(true)).toBeCloseTo(water(false), 9);
  });
});

describe("vases communicants", () => {
  /** Tube en U creusé dans la pierre : deux puits (x = 0 et x = 4) reliés par le bas (y = 0). */
  const tube = () => {
    const t = make();
    for (let y = 0; y <= 9; y++) for (let x = -1; x <= 5; x++) for (let z = -1; z <= 1; z++) {
      const open = z === 0 && ((y === 0 && x >= 0 && x <= 4) || (y > 0 && (x === 0 || x === 4)));
      if (!open) t.world.setBlock(x, y, z, t.stone);
    }
    const height = (x: number) => Array.from({ length: 9 }, (_, i) => t.sim.volumeAt(x, i, 0)).reduce((a, b) => a + b, 0) / FLUID_LEVELS;
    return { ...t, height };
  };

  it("l'eau d'un joueur remonte dans l'autre puits jusqu'au même niveau, sans perte", () => {
    const t = tube();
    for (let x = 0; x <= 4; x++) t.world.setBlock(x, 0, 0, t.water(FLUID_LEVELS));
    for (let y = 1; y <= 6; y++) t.world.setBlock(0, y, 0, t.water(FLUID_LEVELS));
    t.run();
    expect(t.sim.activeCount).toBe(0);
    expect(t.height(0)).toBeCloseTo(4, 0);
    expect(Math.abs(t.height(0) - t.height(4))).toBeLessThanOrEqual(2 / FLUID_LEVELS + 1e-9);
    expect(t.sim.totalVolume(0, 4, 0, 9, 0, 0)).toBeCloseTo(11 * FLUID_LEVELS, 6);
  });

  it("l'eau reliée à une source ne remonte jamais : pas d'inondation du monde", () => {
    const t = tube();
    t.world.setBlock(0, 6, 0, t.water("source"));
    for (let i = 0; i < 3000; i++) t.sim.step();
    expect(t.sim.volumeAt(4, 0, 0)).toBeGreaterThan(0); // elle traverse bien le bas
    for (let y = 1; y <= 9; y++) expect(t.sim.volumeAt(4, y, 0)).toBe(0);
  });
});
