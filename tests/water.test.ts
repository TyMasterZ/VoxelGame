import { describe, expect, test } from "vitest";
import { AIR, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { Bounded } from "../src/world/bounded";
import { keyOf } from "../src/world/cellKey";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { DRAIN_KEY, meshChunk, type MeshData } from "../src/world/mesher";
import type { Topology } from "../src/world/topology";
import { Torus } from "../src/world/torus";
import { sheet, SHADOW_EXTRA, type SheetCells } from "../src/world/water/sheet";
import { createTerrain } from "../src/world/terrain";
import { BEAT_STEPS, WaterSim, type WaterLimits } from "../src/world/water/waterSim";
import { DRAIN_MAX, DRAIN_MS, World } from "../src/world/world";

/** Rayon de la zone observée autour de l'origine. */
const R = 16;

/** Un sol de pierre à y = -1, le reste est de l'air. */
function make(topology?: Topology, limits?: Partial<WaterLimits>) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const source = registry.fluidBlock("base:water", "source");
  const generate = (chunk: { cy: number; set(x: number, y: number, z: number, id: number): void }) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  };
  const world = new World(registry, generate);
  if (topology) world.topology = topology;
  const engine = new FluidEngine(world, limits);
  const set = (x: number, z: number, id: number, y = 0) => world.setBlock(x, y, z, id);
  const level = (x: number, z: number, y = 0) => {
    const f = registry.get(world.getBlock(x, y, z)).fluid;
    return f && !f.source ? f.level : 0;
  };
  const beat = () => {
    for (let i = 0; i < BEAT_STEPS; i++) engine.step();
  };
  /** Niveaux de l'eau alimentée de la couche 0, case « x,z » par case (les sèches sont absentes). */
  const snapshot = () => {
    const out = new Map<string, number>();
    for (let z = -R; z <= R; z++) for (let x = -R; x <= R; x++) if (level(x, z) > 0) out.set(`${x},${z}`, level(x, z));
    return out;
  };
  /**
   * Avance jusqu'au repos et vérifie à chaque battement l'invariant : une case que les sources restantes alimentent ne baisse pas sous ce
   * qu'elles lui donnent, ne se vide pas et ne laisse pas de trou. Renvoie l'état après chaque battement.
   */
  const settle = (maxBeats = 60) => {
    const history = [snapshot()];
    for (let i = 0; i < maxBeats && engine.water.activeCount > 0; i++) {
      beat();
      history.push(snapshot());
    }
    expect(engine.water.activeCount).toBe(0);
    const final = history[history.length - 1]!;
    for (let i = 1; i < history.length; i++) {
      for (const [cell, target] of final) expect(history[i]!.get(cell) ?? 0, `battement ${i}, case ${cell}`).toBeGreaterThanOrEqual(Math.min(history[i - 1]!.get(cell) ?? 0, target));
    }
    return history;
  };
  return { registry, world, engine, stone, source, set, level, beat, snapshot, settle, generate };
}

/** Losange attendu autour d'une source en (sx, sz). */
function diamond(...sources: [number, number][]): Map<string, number> {
  const out = new Map<string, number>();
  for (let z = -R; z <= R; z++) for (let x = -R; x <= R; x++) {
    if (sources.some(([sx, sz]) => sx === x && sz === z)) continue;
    const best = Math.max(0, ...sources.map(([sx, sz]) => FLUID_LEVELS - 2 * (Math.abs(x - sx) + Math.abs(z - sz))));
    if (best > 0) out.set(`${x},${z}`, best);
  }
  return out;
}

describe("nappe sur sol naturel", () => {
  test("une source donne un losange de 7 cases (112 cases), une case de plus tous les 5 pas", () => {
    const t = make();
    t.set(0, 0, t.source);
    for (let i = 0; i < BEAT_STEPS - 1; i++) t.engine.step();
    expect(t.snapshot().size).toBe(0);
    t.engine.step();
    for (let k = 1; k <= 7; k++) {
      expect(t.snapshot()).toEqual(new Map([...diamond([0, 0])].filter(([, l]) => l >= FLUID_LEVELS - 2 * k)));
      t.beat();
    }
    expect(t.snapshot()).toEqual(diamond([0, 0]));
    expect(t.snapshot().size).toBe(112);
    expect(t.engine.water.activeCount).toBe(0);
  });

  test("obstacle : un mur se contourne, avec moins d'eau derrière", () => {
    const t = make();
    for (let z = -1; z <= 1; z++) t.set(2, z, t.stone);
    t.set(0, 0, t.source);
    t.settle();
    expect(t.level(1, 0)).toBe(14);
    expect(t.level(1, -2)).toBe(10); // en vue : le losange
    expect(t.level(3, -2)).toBe(2); // à l'ombre : distance de Manhattan 5, comptée 7
    expect(t.level(3, 0)).toBe(0); // sans voisine plus haute
    expect(t.level(4, 0)).toBe(0);
  });

  test("plusieurs sources : la plus forte gagne ; en couper une ne retire que ses cases", () => {
    const t = make();
    t.set(0, 0, t.source);
    t.set(6, 0, t.source);
    t.settle();
    expect(t.snapshot()).toEqual(diamond([0, 0], [6, 0]));
    t.set(0, 0, AIR);
    t.settle();
    expect(t.snapshot()).toEqual(diamond([6, 0]));
  });

  test("la nappe d'une source traverse une autre source sans la remplacer", () => {
    const t = make();
    t.set(0, 0, t.source);
    t.set(2, 0, t.source);
    t.settle();
    expect(t.world.getBlock(2, 0, 0)).toBe(t.source);
    t.set(2, 0, AIR);
    t.settle();
    expect(t.snapshot()).toEqual(diamond([0, 0]));
  });

  test("source coupée : retrait depuis la source, une case tous les 5 pas", () => {
    const t = make();
    t.set(0, 0, t.source);
    t.settle();
    t.set(0, 0, AIR);
    for (let k = 1; k <= 7; k++) {
      t.beat();
      // La case à la distance d (niveau 16 − 2d) est vidée au battement d ; derrière, 2/16 de plus par case vers l'aval.
      const rest = [...diamond([0, 0])].map(([cell, l]) => [cell, Math.min(l, FLUID_LEVELS - l - 2 * k)] as const).filter(([, l]) => l > 0);
      expect(t.snapshot()).toEqual(new Map(rest));
    }
    expect(t.snapshot().size).toBe(0);
    t.beat();
    expect(t.engine.water.activeCount).toBe(0);
  });

  test("bloc posé puis retiré pendant l'écoulement : l'eau encore alimentée ne bouge pas", () => {
    const t = make();
    t.set(0, 0, t.source);
    t.beat();
    t.beat();
    t.set(1, 0, t.stone);
    t.settle();
    expect(t.level(2, 0)).toBe(4); // droit derrière : après ses voisines à l'ombre, sans ligne sèche
    expect(t.level(2, 1)).toBe(6); // à l'ombre : 3 pas de chemin, comptés 3 + 2
    t.set(1, 0, AIR);
    t.settle();
    expect(t.snapshot()).toEqual(diamond([0, 0]));
  });

  test("lot borné : les cases en trop attendent le battement suivant, sans baisse ni trou", () => {
    const t = make(undefined, { batch: 5 });
    t.set(0, 0, t.source);
    t.settle(2000);
    expect(t.snapshot()).toEqual(diamond([0, 0]));
    t.set(6, 0, t.source);
    t.settle(2000);
    t.set(0, 0, AIR);
    t.settle(2000);
    expect(t.snapshot()).toEqual(diamond([6, 0]));
  });

  test("un fluide de l'ancien moteur qui bouge contre la nappe ne l'arrête pas", () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, make().generate);
    // La nappe seule : l'ancien moteur fondrait entre elles les laves posées coup sur coup par le test.
    const water = new WaterSim(world);
    const level = (x: number, z: number) => registry.get(world.getBlock(x, 0, z)).fluid?.level ?? 0;
    world.setBlock(0, 0, 0, registry.fluidBlock("base:water", "source"));
    // Une case de lave qui change de niveau à chaque pas, au bord de la nappe.
    for (let i = 0; i < 100; i++) {
      world.setBlock(2, 0, 1, registry.fluidBlock("base:lava", 3 + (i % 2)));
      water.step();
    }
    expect(level(1, 0)).toBe(14);
    expect(level(0, 5)).toBe(6);
    expect(level(7, 0)).toBe(2);
    expect(registry.get(world.getBlock(2, 0, 1)).fluid?.fluid).toBe("base:lava");
  });

  test("petit monde généré, sources ouvertes non branchées : rien n'est écrit tant qu'on ne touche à rien", () => {
    const registry = createDefaultRegistry();
    const { generate, topology } = createTerrain({ seed: 3, profile: { kind: "bounded", faceChunks: 64, relief: 4 }, ores: [] }, registry);
    const world = new World(registry, generate);
    world.topology = topology;
    const engine = new FluidEngine(world);
    const viewers = [[440, 40, 700]] as const;
    for (let i = 0; i < 100; i++) engine.step(2048, viewers);
    expect(engine.drainChanges()).toEqual([]);
    expect(engine.water.activeCount).toBe(0);
    // Un bloc posé haut dans le ciel, loin de toute eau : toujours rien.
    world.setBlock(440, 150, 700, registry.require("base:stone"));
    for (let i = 0; i < 100; i++) engine.step(2048, viewers);
    expect(engine.drainChanges()).toEqual([]);
  });

  test("budget : le battement s'allonge sans trou", () => {
    const t = make();
    t.set(0, 0, t.source);
    for (let i = 0; i < 2000; i++) t.engine.step(3);
    expect(t.snapshot()).toEqual(diamond([0, 0]));
  });

  test("mer et lac : rien au repos, et un changement au bord ne fait pas recalculer toute l'étendue", () => {
    const t = make();
    for (let z = -R; z <= R; z++) for (let x = -R; x <= R; x++) t.set(x, z, t.source);
    for (let i = 0; i < 200; i++) t.engine.step();
    expect(t.engine.water.activeCount).toBe(0);
    const before = t.engine.water.work.cells;
    for (let i = 0; i < 100; i++) t.engine.step();
    expect(t.engine.water.work.cells).toBe(before); // au repos : aucun calcul
    t.set(R, 0, AIR);
    for (let i = 0; i < 100; i++) t.engine.step();
    expect(t.engine.water.work.cells - before).toBeLessThan(600); // le rivage proche, pas les 1 089 cases
    expect(t.engine.water.activeCount).toBe(0);
    expect(t.level(R, 0)).toBe(FLUID_LEVELS); // entre des sources, la case se remplit entièrement
  });

  test("au bord du vide l'eau tombe et ne s'étale plus ; une source suspendue ne fait que tomber", () => {
    const t = make();
    // Une tranchée d'un bloc de large, profonde d'un bloc.
    for (let z = -R; z <= R; z++) {
      t.set(3, z, AIR, -1);
      t.set(3, z, t.stone, -2);
    }
    t.set(0, 0, t.source);
    t.set(0, 12, t.source, 5);
    t.settle();
    expect(t.level(3, 0)).toBe(10); // la case au-dessus du vide garde sa pente
    expect(t.level(4, 0)).toBe(0);
    expect(t.level(3, 0, -1)).toBe(FLUID_LEVELS); // la chute, qui repart au fond de la tranchée
    expect(t.level(3, 7, -1)).toBeGreaterThan(0);
    expect(t.level(1, 12, 5)).toBe(0); // rien ne s'étale en l'air
    for (let y = 0; y < 5; y++) expect(t.level(0, 12, y), `${y}`).toBe(FLUID_LEVELS);
    expect(t.level(1, 12)).toBe(14); // son pied, au sol
  });

  test("un bloc d'eau posé sans source s'étale puis se retire entièrement (voir waterPuddle)", () => {
    const t = make();
    t.set(0, 0, t.registry.fluidBlock("base:water", FLUID_LEVELS));
    expect(t.level(0, 0)).toBe(FLUID_LEVELS);
    for (let i = 0; i < 20; i++) t.beat();
    expect(t.engine.water.activeCount).toBe(0);
    expect(t.world.getBlock(0, 0, 0)).toBe(AIR);
    expect(t.snapshot().size).toBe(0);
    // Toutes les cases écrites sont diffusées vides.
    const changes = t.engine.drainChanges();
    expect(changes).toHaveLength(9);
    expect(changes.every((c) => c.id === AIR)).toBe(true);
  });

  test("eau et lave se bloquent sans réagir", () => {
    const t = make();
    t.set(0, 0, t.source);
    t.set(4, 0, t.registry.fluidBlock("base:lava", "source"));
    for (let i = 0; i < 600; i++) t.engine.step();
    const names: string[] = [];
    for (let z = -R; z <= R; z++) for (let x = -R; x <= R; x++) names.push(t.registry.get(t.world.getBlock(x, 0, z)).name);
    expect(names).not.toContain("base:obsidian");
    expect(names).not.toContain("base:stone");
    expect(t.registry.get(t.world.getBlock(4, 0, 0)).name).toBe("base:lava_source");
    expect(names.some((n) => /^base:lava_\d+$/.test(n))).toBe(true); // la lave coule toujours
    expect(t.level(1, 0)).toBe(14);
  });

  test("tore : la nappe passe le bord", () => {
    const torus = new Torus(2); // 32 × 32
    const t = make(torus);
    t.set(0, 0, t.source);
    for (let i = 0; i < 60; i++) t.engine.step();
    expect(t.level(31, 0)).toBe(14);
    expect(t.level(26, 0)).toBe(4);
    expect(t.level(31, 31)).toBe(12);
  });

  test("bord du monde : l'eau s'arrête au mur invisible", () => {
    const t = make(new Bounded(2));
    t.set(0, 0, t.source);
    for (let i = 0; i < 60; i++) t.engine.step();
    expect(t.level(1, 0)).toBe(14);
    // Le mur ne renvoie rien : le quart de losange, et rien de l'autre côté.
    const quarter = new Map([...diamond([0, 0])].filter(([cell]) => !cell.includes("-")));
    expect(t.snapshot()).toEqual(quarter);
  });

  test("terrain modifié en plein battement : rien de périmé n'est écrit", () => {
    for (const phase of [1, 2, 3, 4]) {
      const t = make();
      t.set(0, 0, t.source);
      t.beat();
      t.beat();
      for (let i = 0; i < phase; i++) t.engine.step();
      t.set(3, 0, t.stone); // case qui allait se mouiller
      for (let i = 0; i < 100; i++) t.engine.step();
      expect(t.world.getBlock(3, 0, 0)).toBe(t.stone);
      const walled = make();
      walled.set(3, 0, walled.stone);
      walled.set(0, 0, walled.source);
      walled.settle();
      expect(t.snapshot()).toEqual(walled.snapshot());
      for (let i = 0; i < phase; i++) t.engine.step();
      t.set(0, 0, AIR);
      for (let i = 0; i < 100; i++) t.engine.step();
      expect(t.snapshot().size).toBe(0);
    }
  });

  test("un bloc posé et cassé sans arrêt près de la source ne fige pas la nappe", () => {
    const t = make();
    t.set(0, 0, t.source);
    let put = false;
    const agitate = (steps: number) => {
      for (let i = 0; i < steps; i++) {
        if (i % 3 === 0) t.set(5, 0, (put = !put) ? t.stone : AIR);
        t.engine.step();
      }
    };
    agitate(80);
    expect(t.level(-7, 0)).toBe(2);
    expect(t.level(0, 7)).toBe(2);
    t.set(0, 0, AIR);
    agitate(80);
    expect(t.snapshot().size).toBe(0);
  });

  test("des blocs changés près d'un rivage ne font pas relire les sources", () => {
    const t = make();
    for (let x = -R; x <= R; x++) t.set(x, 0, t.source);
    t.settle();
    const before = t.engine.water.work.tiles;
    for (let i = 0; i < 200; i++) t.set((i % 20) - 10, 4, i % 40 < 20 ? t.stone : AIR);
    expect(t.engine.water.work.tiles - before).toBeLessThanOrEqual(12);
    // Les sources qui changent ensuite sont bien vues.
    for (let x = -R; x <= R; x++) t.set(x, 0, AIR);
    t.settle();
    expect(t.snapshot().size).toBe(0);
  });

  test("source qui perd ou retrouve son appui", () => {
    const t = make();
    t.set(0, 0, t.source);
    t.settle();
    t.set(0, 0, t.stone, -2); // l'eau tombera dans un trou fermé
    t.set(0, 0, AIR, -1);
    t.settle();
    expect(t.snapshot().size).toBe(0);
    expect(t.level(0, 0, -1)).toBe(FLUID_LEVELS);
    t.set(0, 0, t.stone, -1);
    t.settle();
    expect(t.snapshot()).toEqual(diamond([0, 0]));
  });

  test("joueur parti en plein écoulement, puis revenu : la nappe se termine", () => {
    const t = make();
    t.set(0, 0, t.source);
    for (let i = 0; i < 17; i++) t.engine.step(2048, [[0, 1, 0]]);
    const left = t.snapshot().size;
    expect(left).toBeGreaterThan(0);
    for (let i = 0; i < 60; i++) t.engine.step(2048, [[500, 1, 0]]);
    expect(t.snapshot().size).toBeLessThan(diamond([0, 0]).size);
    for (let i = 0; i < 60; i++) t.engine.step(2048, [[0, 1, 0]]);
    expect(t.snapshot()).toEqual(diamond([0, 0]));
  });

  test("loin des joueurs rien n'avance ; la nappe reprend à leur approche", () => {
    const t = make();
    t.set(0, 0, t.source);
    for (let i = 0; i < 40; i++) t.engine.step(2048, [[500, 1, 0]]);
    expect(t.snapshot().size).toBe(0);
    for (let i = 0; i < 60; i++) t.engine.step(2048, [[0, 1, 0]]);
    expect(t.snapshot()).toEqual(diamond([0, 0]));
  });
});

/**
 * Formes de référence, source au centre : rangées z = -1 à 7, colonnes x = -7 à 7 (les rangées z < -1 sont celles du losange). « S » la
 * source, « # » un bloc, « . » une case sèche, sinon le niveau en hexadécimal.
 */
const SHAPES: { name: string; walls: [number, number][]; rows: string[] }[] = [
  {
    name: "bloc (2,2)",
    walls: [[2, 2]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..2468aca#242..",
      "...2468a82.....",
      "....246864.....",
      ".....24642.....",
      "......242......",
      ".......2.......",
    ],
  },
  {
    name: "bloc (1,1)",
    walls: [[1, 1]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468ace#68642.",
      "..2468ac642....",
      "...2468a82.....",
      "....24686......",
      ".....2464......",
      "......242......",
      ".......2.......",
    ],
  },
  {
    name: "bloc (3,3)",
    walls: [[3, 3]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..2468aca8642..",
      "...2468a86#....",
      "....246864.....",
      ".....24642.....",
      "......242......",
      ".......2.......",
    ],
  },
  {
    name: "bloc (3,1)",
    walls: [[3, 1]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca#2...",
      "..2468aca86....",
      "...2468a8642...",
      "....2468642....",
      ".....24642.....",
      "......242......",
      ".......2.......",
    ],
  },
  {
    name: "bloc dans l'axe (0,2)",
    walls: [[0, 2]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..2468a#a8642..",
      "...246868642...",
      "....2424242....",
      ".....2.2.2.....",
      "...............",
      "...............",
    ],
  },
  {
    name: "photo 1",
    walls: [[-1, 2], [0, 2], [-2, 3], [1, 4]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..2468##a8642..",
      "...24#468642...",
      "......24#42....",
      ".......2.......",
      "...............",
      "...............",
    ],
  },
  {
    name: "mur de 3 à 4 cases",
    walls: [[-1, 4], [0, 4], [1, 4]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..2468aca8642..",
      "...2468a8642...",
      "....24###42....",
      "...............",
      "...............",
      "...............",
    ],
  },
  {
    name: "diagonale courte, sans îlot",
    walls: [[1, 3], [2, 2], [3, 1]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca#2...",
      "..2468aca#.....",
      "...2468a#......",
      "....24682......",
      ".....246.......",
      "......24.......",
      ".......2.......",
    ],
  },
  {
    name: "diagonale longue",
    walls: [[0, 4], [1, 3], [2, 2], [3, 1], [4, 0]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca#2..",
      ".2468aceca#....",
      "..2468aca#.....",
      "...2468a#......",
      "....246#.......",
      ".....242.......",
      "......2........",
      "...............",
    ],
  },
  {
    name: "2 blocs (2,1) et (2,2)",
    walls: [[2, 1], [2, 2]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468acec#4242.",
      "..2468aca#2....",
      "...2468a82.....",
      "....246864.....",
      ".....24642.....",
      "......242......",
      ".......2.......",
    ],
  },
  {
    name: "bloc collé à la source",
    walls: [[0, 1]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468ac#ca8642.",
      "..24686468642..",
      "...242424242...",
      "......2.2......",
      "...............",
      "...............",
      "...............",
    ],
  },
  {
    name: "mur de 3 à 2 cases",
    walls: [[-1, 2], [0, 2], [1, 2]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..2468###8642..",
      "...242...242...",
      "...............",
      "...............",
      "...............",
      "...............",
    ],
  },
  {
    name: "passage d'une case entre deux murs",
    walls: [[0, 3], [1, 3], [3, 2], [3, 3]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..2468aca8#.2..",
      "...2468##6#....",
      "....2464242....",
      ".....242.2.....",
      "...............",
      "...............",
    ],
  },
  {
    name: "deux blocs seuls séparés d'une case : pas d'ombre",
    walls: [[-3, 2], [-1, 2]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..24#8#ca8642..",
      "...2468a8642...",
      "....2468642....",
      ".....24642.....",
      "......242......",
      ".......2.......",
    ],
  },
  {
    name: "passage de 2 cases",
    walls: [[-1, 2], [2, 2]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..2468#ca#642..",
      "...2468a8642...",
      "....2468642....",
      ".....24642.....",
      "......242......",
      ".......2.......",
    ],
  },
  {
    name: "passage de 3 cases",
    walls: [[-2, 2], [2, 2]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..246#aca#642..",
      "...2468a8642...",
      "....2468642....",
      ".....24642.....",
      "......242......",
      ".......2.......",
    ],
  },
  {
    name: "V",
    walls: [[-2, 4], [-1, 3], [0, 2], [1, 3], [2, 4]],
    rows: [
      ".2468aceca8642.",
      "2468aceSeca8642",
      ".2468aceca8642.",
      "..2468a#a8642..",
      "...246#.#642...",
      "....2#...#2....",
      "...............",
      "...............",
      "...............",
    ],
  },
];

/** Terrain de la nappe seule : sol à y = -1 et les blocs donnés. */
function flat(walls: [number, number][]): SheetCells {
  return {
    nature: (x, y, z) => (y < 0 || walls.some(([wx, wz]) => wx === x && wz === z) ? "sol" : "vide"),
    canon: (x, z) => ({ x, z }),
  };
}

/** Vérifie que chaque case ne change que dans un sens au fil des battements. */
function monotone(history: Map<string, number>[]): void {
  for (const cell of new Set(history.flatMap((h) => [...h.keys()]))) {
    const levels = history.map((h) => h.get(cell) ?? 0);
    const sorted = [...levels].sort((a, b) => a - b);
    if (levels[0]! > levels[levels.length - 1]!) sorted.reverse();
    expect(levels, `case ${cell}`).toEqual(sorted);
  }
}

describe("retrait au pied d'une large chute", () => {
  test("une case prise entre deux pieds qui se vident part avec eux : un seul trou, pas un damier", () => {
    const t = make();
    const feet = [-4, -2, 0, 2, 4];
    for (const x of feet) t.set(x, 0, t.source, 3);
    for (let i = 0; i < 40; i++) t.beat();
    const row = () => Array.from({ length: 9 }, (_, i) => (t.level(i - 4, 0) > 0 ? "#" : ".")).join("");
    expect(row()).toBe("#########");
    for (const x of feet) t.set(x, 0, AIR, 3);
    const rows = [row()];
    for (let i = 0; i < 40; i++) {
      t.beat();
      if (row() !== rows.at(-1)) rows.push(row());
    }
    expect(rows).toEqual(["#########", "........."]);
  });
});

describe("obstacles", () => {
  /** Bat jusqu'au repos et renvoie l'état de chaque battement. */
  const run = (t: ReturnType<typeof make>) => {
    const history = [t.snapshot()];
    for (let i = 0; i < 80 && t.engine.water.activeCount > 0; i++) {
      t.beat();
      history.push(t.snapshot());
    }
    expect(t.engine.water.activeCount).toBe(0);
    return history;
  };

  test.each(SHAPES)("$name", ({ walls, rows }) => {
    const t = make();
    for (const [x, z] of walls) t.set(x, z, t.stone);
    t.set(0, 0, t.source);
    t.settle();
    const drawn = rows.map((_, j) =>
      Array.from({ length: 15 }, (_, i) => {
        const [x, z] = [i - 7, j - 1];
        if (walls.some(([wx, wz]) => wx === x && wz === z)) return "#";
        if (x === 0 && z === 0) return "S";
        return t.level(x, z) > 0 ? t.level(x, z).toString(16) : ".";
      }).join(""),
    );
    expect(drawn).toEqual(rows);
    const above = (levels: Map<string, number>) => new Map([...levels].filter(([cell]) => Number(cell.split(",")[1]) < -1));
    expect(above(t.snapshot())).toEqual(above(diamond([0, 0])));
  });

  test("les mêmes formes par rotation et par miroir", () => {
    const turns: ((x: number, z: number) => [number, number])[] = [
      (x, z) => [-z, x],
      (x, z) => [-x, -z],
      (x, z) => [z, -x],
      (x, z) => [-x, z],
      (x, z) => [x, -z],
      (x, z) => [z, x],
      (x, z) => [-z, -x],
    ];
    const levels = (walls: [number, number][], turn: (x: number, z: number) => [number, number]) => {
      const out = sheet(flat(walls), 0, 0, 0, FLUID_LEVELS);
      const lines: string[] = [];
      for (let z = -7; z <= 7; z++) for (let x = -7; x <= 7; x++) {
        const level = out.get(keyOf(x, 0, z));
        if (level !== undefined) lines.push(`${turn(x, z)} ${level}`);
      }
      return lines.sort();
    };
    for (const { walls } of SHAPES) {
      for (const turn of turns) expect(levels(walls.map(([x, z]) => turn(x, z)), (x, z) => [x, z])).toEqual(levels(walls, turn));
    }
    expect(SHADOW_EXTRA).toBe(2);
  });

  test("deux sources dont une à l'ombre : le maximum des nappes, puis chacune coupée sans creux dans l'autre", () => {
    const walls: [number, number][] = [[2, -1], [2, 0], [2, 1]];
    const alone = (source: [number, number]) => {
      const t = make();
      for (const [x, z] of walls) t.set(x, z, t.stone);
      t.set(...source, t.source);
      t.settle();
      return t.snapshot();
    };
    const sources: [number, number][] = [[0, 0], [4, 2]];
    for (const [cut, kept] of [sources, [...sources].reverse()] as [number, number][][]) {
      const t = make();
      for (const [x, z] of walls) t.set(x, z, t.stone);
      for (const s of sources) t.set(...s, t.source);
      t.settle();
      for (const [cell, level] of [...alone(sources[0]!), ...alone(sources[1]!)]) {
        if (cell !== "0,0" && cell !== "4,2") expect(t.snapshot().get(cell), cell).toBeGreaterThanOrEqual(level);
      }
      t.set(...cut!, AIR);
      const history = t.settle();
      // Hors de la case coupée, qui se remplit depuis l'autre source.
      for (const h of history) h.delete(`${cut}`);
      monotone(history);
      const rest = alone(kept!);
      rest.delete(`${cut}`);
      expect(history[history.length - 1]).toEqual(rest);
    }
  });

  test.each([0, 2, 4, 20])("bloc posé puis cassé après %i battements : chaque case ne change que dans un sens", (beats) => {
    const t = make();
    t.set(0, 0, t.source);
    for (let i = 0; i < beats; i++) t.beat();
    const walls: [number, number][] = [[1, 0], [1, 1], [0, 2]];
    for (const [x, z] of walls) t.set(x, z, t.stone);
    const placed = run(t);
    // Les cases sèches sous les blocs ont disparu à la pose ; les autres avancent ou reculent sans revenir.
    monotone(placed);
    const reference = make();
    for (const [x, z] of walls) reference.set(x, z, reference.stone);
    reference.set(0, 0, reference.source);
    reference.settle();
    expect(t.snapshot()).toEqual(reference.snapshot());

    for (const [x, z] of walls) t.set(x, z, AIR);
    monotone(run(t));
    expect(t.snapshot()).toEqual(diamond([0, 0]));
  });

  test("bloc cassé pendant que la coupure avance : rien ne remonte", () => {
    const t = make();
    t.set(1, 0, t.stone);
    t.set(0, 0, t.source);
    t.settle();
    t.set(0, 0, AIR);
    t.beat();
    t.beat();
    t.set(1, 0, AIR);
    monotone(run(t));
    expect(t.snapshot().size).toBe(0);
  });

  test("rivage de 100 sources : le travail reste borné, et nul au repos", () => {
    const t = make();
    for (let x = 0; x < 100; x++) t.set(x, 0, t.source);
    for (let i = 0; i < 200; i++) t.engine.step();
    expect(t.engine.water.activeCount).toBe(0);
    expect(t.level(50, 7)).toBe(2);
    expect(t.level(50, -7)).toBe(2);
    // 1 500 cases à portée : quelques calculs par case, une nappe par source et par battement au plus.
    expect(t.engine.water.work.cells).toBeLessThan(15000);
    expect(t.engine.water.work.sheets).toBeLessThan(2000);
    const before = { ...t.engine.water.work };
    for (let i = 0; i < 100; i++) t.engine.step();
    expect(t.engine.water.work).toEqual(before);
    // Une coupure au milieu ne recalcule que ses alentours.
    t.set(50, 0, AIR);
    for (let i = 0; i < 100; i++) t.engine.step();
    expect(t.engine.water.work.cells - before.cells).toBeLessThan(2000);
    expect(t.level(50, 0)).toBe(FLUID_LEVELS); // entre deux sources
  });
});

describe("reprise d'une eau enregistrée", () => {
  /** Nouveau monde avec le même journal, et un moteur neuf. */
  function reload(t: ReturnType<typeof make>, limits?: Partial<WaterLimits>) {
    const world = new World(t.registry, t.generate);
    for (const key of t.world.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      world.restoreChunkEdits(cx, cy, cz, t.world.chunkEdits(key));
    }
    const engine = new FluidEngine(world, limits);
    const run = () => {
      for (let i = 0; i < 100; i++) engine.step();
      return engine.drainChanges();
    };
    return { world, engine, run };
  }
  const flowing = () => {
    const t = make();
    t.set(0, 0, t.source);
    t.settle();
    return t;
  };

  test("avec des obstacles, la nappe rechargée n'est pas réécrite, même après un calcul", () => {
    for (const { walls } of SHAPES) {
      const t = make();
      for (const [x, z] of walls) t.set(x, z, t.stone);
      t.set(0, 0, t.source);
      t.settle();
      expect(reload(t).run(), `${walls}`).toEqual([]);
    }
  });

  test("une nappe conforme n'est pas réécrite", () => {
    const t = flowing();
    expect(reload(t).run()).toEqual([]);
  });

  test("une eau sans source se retire ; une nappe interrompue est complétée", () => {
    const orphan = flowing();
    const saved = reload(orphan);
    saved.world.setBlock(0, 0, 0, AIR); // avant le premier pas : le moteur découvre le tout
    saved.run();
    for (let z = -R; z <= R; z++) for (let x = -R; x <= R; x++) expect(saved.world.getBlock(x, 0, z), `${x},${z}`).toBe(AIR);

    const early = make();
    early.set(0, 0, early.source);
    early.beat();
    early.beat();
    const resumed = reload(early);
    resumed.run();
    expect(resumed.world.getBlock(7, 0, 0)).toBe(early.registry.fluidBlock("base:water", 2));
  });

  test("grande nappe rechargée, petits lots : rien ne bouge, puis coupure et nouvelle source agissent", () => {
    const t = make();
    // Des sources tous les 12 blocs : une nappe d'un seul tenant sur plusieurs tuiles.
    const at = [-24, -12, 0, 12, 24];
    for (const x of at) t.set(x, 0, t.source);
    for (let i = 0; i < 100; i++) t.engine.step();
    const wet = (world: World) => {
      const out: number[] = [];
      for (let z = -12; z <= 12; z++) for (let x = -34; x <= 34; x++) out.push(world.getBlock(x, 0, z));
      return out;
    };
    const saved = reload(t, { batch: 16 });
    const before = wet(saved.world);
    for (let i = 0; i < 200; i++) {
      saved.engine.step();
      expect(saved.engine.drainChanges()).toEqual([]);
    }
    expect(wet(saved.world)).toEqual(before);
    saved.world.setBlock(0, 0, 0, AIR);
    saved.world.setBlock(30, 0, 3, t.source);
    for (let i = 0; i < 600; i++) saved.engine.step();
    expect(saved.engine.water.activeCount).toBe(0);
    expect(saved.world.getBlock(1, 0, 0)).toBe(AIR); // à 11 et 13 cases des sources restantes
    expect(saved.world.getBlock(30, 0, 8)).toBe(t.registry.fluidBlock("base:water", 6));
    for (const x of [-24, -12, 12, 24]) saved.world.setBlock(x, 0, 0, AIR);
    saved.world.setBlock(30, 0, 3, AIR);
    // Le retrait en pente écrit chaque case plusieurs fois : par petits lots, il dure plus longtemps.
    for (let i = 0; i < 1200; i++) saved.engine.step();
    expect(wet(saved.world).every((id) => id === AIR)).toBe(true);
  });

  test("coupure juste après le chargement, avant tout calcul : toute la nappe se vide", () => {
    const t = make();
    for (const x of [-12, 0, 12]) t.set(x, 0, t.source);
    for (let i = 0; i < 100; i++) t.engine.step();
    const saved = reload(t, { batch: 16 });
    for (const x of [-12, 0, 12]) saved.world.setBlock(x, 0, 0, AIR);
    for (let i = 0; i < 600; i++) saved.engine.step();
    for (let z = -12; z <= 12; z++) for (let x = -24; x <= 24; x++) expect(saved.world.getBlock(x, 0, z), `${x},${z}`).toBe(AIR);
  });

  test("beaucoup d'air au journal loin de l'eau : rien n'est calculé", () => {
    const t = make();
    for (let z = 0; z < 48; z++) for (let x = 0; x < 48; x++) {
      t.set(x, z, t.stone);
      t.set(x, z, AIR);
    }
    const saved = reload(t);
    for (let i = 0; i < 30; i++) {
      saved.engine.step();
      expect(saved.engine.water.activeCount).toBe(0);
    }
    expect(saved.engine.water.work.cells).toBe(0);
  });

  test("un bloc posé près d'une eau pas encore connue ne la vide pas", () => {
    const t = flowing();
    const saved = reload(t);
    saved.world.setBlock(2, 0, 2, t.stone);
    saved.run();
    expect(saved.world.getBlock(1, 0, 0)).toBe(t.registry.fluidBlock("base:water", 14));
    expect(saved.world.getBlock(7, 0, 0)).toBe(t.registry.fluidBlock("base:water", 2));
  });
});

describe("rendu d'une case qui se vide", () => {
  function drying() {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {});
    let now = 1000;
    world.ghostClock = () => now;
    world.setBlock(2, 0, 2, registry.fluidBlock("base:water", 14));
    world.setBlock(2, 0, 2, AIR);
    return { registry, world, wait: (ms: number) => (now += ms) };
  }

  test("dessinée à hauteur 0 pendant un battement, puis retirée", () => {
    const t = drying();
    expect(t.world.getBlock(2, 0, 2)).toBe(AIR);
    expect(t.world.shownBlock(2, 0, 2)).toBe(t.registry.drainedBlock("base:water"));
    const fluid = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    // Chaque point finit au sol : sa place plus son déplacement.
    expect(new Set(fluid.tops)).toEqual(new Set([DRAIN_KEY]));
    fluid.positions.forEach((y, i) => i % 3 === 1 && expect(y + fluid.flows[i]!).toBeCloseTo(0));
    expect(new Set(fluid.sheets)).toEqual(new Set([1]));
    t.world.takeDirty();
    t.wait(DRAIN_MS);
    expect(t.world.takeDirty()).toContain("0,0,0");
    expect(meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid).toBeUndefined();
  });

  /** Sommets de surface hors cases qui se vident, sous forme comparable. */
  const kept = (data: MeshData) => {
    const f = data.fluid!;
    const out: string[] = [];
    // Face par face (4 sommets) : celles d'une case qui se vide ont au moins un sommet à clé de vidange.
    for (let q = 0; q < f.tops.length; q += 4) {
      if ([0, 1, 2, 3].some((j) => f.tops[q + j] === DRAIN_KEY)) continue;
      for (let i = q; i < q + 4; i++) out.push(`${f.tops[i]} ${f.positions.slice(i * 3, i * 3 + 3).join(",")}`);
    }
    return out.sort();
  };

  test("à côté d'une case mouillée : rien ne saute quand la case vidée disparaît", () => {
    const registry = createDefaultRegistry();
    const stone = registry.require("base:stone");
    for (const support of [true, false]) {
      const world = new World(registry, () => {});
      let now = 1000;
      world.ghostClock = () => now;
      if (support) for (let x = 1; x <= 4; x++) world.setBlock(x, 0, 2, stone);
      world.setBlock(2, 1, 2, registry.fluidBlock("base:water", 14));
      world.setBlock(3, 1, 2, registry.fluidBlock("base:water", 12));
      world.setBlock(2, 1, 2, AIR);
      const during = meshChunk(world, world.getChunk(0, 0, 0));
      now += DRAIN_MS;
      world.takeDirty();
      const after = meshChunk(world, world.getChunk(0, 0, 0));
      expect(kept(during)).toEqual(kept(after));
      // Sur un sol, c'est le bord de l'eau restante qui la découvre ; suspendue, elle descend sur place.
      expect([...during.fluid!.tops].includes(DRAIN_KEY)).toBe(!support);
    }
  });

  test("au-delà du plafond, les cases disparaissent sans glisser ; la purge se fait sans `takeDirty`", () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {});
    let now = 1000;
    world.ghostClock = () => now;
    const water = registry.fluidBlock("base:water", 8);
    const dry = (x: number) => {
      world.setBlock(x, 0, 0, water);
      world.setBlock(x, 0, 0, AIR);
    };
    for (let x = 0; x <= DRAIN_MAX; x++) dry(x);
    expect(world.ghostCount).toBe(DRAIN_MAX);
    expect(world.drainingCells("0,0,0")).toHaveLength(16);
    now += DRAIN_MS;
    dry(0);
    expect(world.ghostCount).toBe(1);
    expect(world.drainingCells("1,0,0")).toEqual([]);
  });

  test("un fluide de mod n'est pas concerné ; la lave se vide en un de ses battements, quatre fois plus longs", () => {
    const registry = createDefaultRegistry();
    registry.registerFluid({ name: "m:boue", color: 0x806040, alpha: 1, viscosity: 8, hot: false });
    const world = new World(registry, () => {});
    let now = 1000;
    world.ghostClock = () => now;
    world.setBlock(2, 0, 2, registry.fluidBlock("m:boue", 8));
    expect(meshChunk(world, world.getChunk(0, 0, 0)).fluid!.sheets.every((s) => s === 0)).toBe(true);
    world.setBlock(2, 0, 2, AIR);
    expect(world.drainingCells("0,0,0")).toEqual([]);
    world.setBlock(2, 0, 2, registry.fluidBlock("base:lava", 8));
    world.setBlock(2, 0, 2, AIR);
    now += 4 * DRAIN_MS - 1;
    expect(world.drainingCells("0,0,0")).toHaveLength(1);
    now += 1;
    expect(world.drainingCells("0,0,0")).toEqual([]);
  });

  test("client, chunk non chargé : la case se vide de même et les chunks en diagonale sont remaillés", () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {});
    world.applyRemoteBlock(0, 0, 0, registry.fluidBlock("base:water", 14));
    expect(world.takeDirty()).toContain("-1,0,-1");
    world.applyRemoteBlock(0, 0, 0, AIR);
    expect(world.hasChunk(0, 0, 0)).toBe(false);
    expect(world.drainingCells("0,0,0")).toEqual([[0, registry.drainedBlock("base:water")]]);
    expect(world.takeDirty()).toContain("-1,0,-1");
  });
});
