import { describe, expect, test } from "vitest";
import { AIR, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { Bounded } from "../src/world/bounded";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { DRAIN_KEY, meshChunk, type MeshData } from "../src/world/mesher";
import type { Topology } from "../src/world/topology";
import { Torus } from "../src/world/torus";
import { sheetLevel } from "../src/world/water/sheet";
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
  test("le niveau affiché est le meilleur des 8 directions", () => {
    expect(sheetLevel(0)).toBe(0);
    expect(sheetLevel(((6 << 28) | (12 << 4) | 4) >>> 0)).toBe(12);
  });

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

  test("obstacle : l'eau passe à côté sans revenir vers la source, zone sèche derrière", () => {
    const t = make();
    for (let z = -1; z <= 1; z++) t.set(2, z, t.stone);
    t.set(0, 0, t.source);
    t.settle();
    for (let x = 3; x <= 7; x++) for (let z = -1; z <= 1; z++) expect(t.level(x, z), `${x},${z}`).toBe(0);
    expect(t.level(3, -2)).toBe(6); // contourné par le nord, à distance de Manhattan 5
    expect(t.level(1, 0)).toBe(14);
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
      expect(t.snapshot()).toEqual(new Map([...diamond([0, 0])].filter(([, l]) => l < FLUID_LEVELS - 2 * k)));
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
    expect(t.level(2, 0)).toBe(0); // tout droit derrière le bloc
    expect(t.level(2, 1)).toBe(10);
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

  test("petit monde généré : rien n'est écrit tant qu'on ne touche à rien", () => {
    const registry = createDefaultRegistry();
    const { generate, topology } = createTerrain({ seed: 3, profile: { kind: "bounded", faceChunks: 64, relief: 2 }, ores: [] }, registry);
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
    for (let i = 0; i < 100; i++) t.engine.step();
    t.set(R, 0, AIR);
    let most = 0;
    for (let i = 0; i < 100; i++) {
      t.engine.step();
      most = Math.max(most, t.engine.water.activeCount);
    }
    expect(most).toBeLessThan(30);
    expect(t.engine.water.activeCount).toBe(0);
    expect(t.level(R, 0)).toBe(14);
  });

  test("au bord du vide l'eau s'arrête ; une source suspendue ne s'étale pas", () => {
    const t = make();
    for (let z = -R; z <= R; z++) t.set(3, z, AIR, -1);
    t.set(0, 0, t.source);
    t.set(0, 10, t.source, 5);
    t.settle();
    expect(t.level(3, 0)).toBe(10); // la case au-dessus du vide est mouillée
    expect(t.level(4, 0)).toBe(0);
    expect(t.level(3, 0, -1)).toBe(0); // les chutes viendront ensuite
    expect(t.level(1, 10, 5)).toBe(0);
  });

  test("un bloc d'eau posé sans source se retire", () => {
    const t = make();
    t.set(0, 0, t.registry.fluidBlock("base:water", FLUID_LEVELS));
    t.settle();
    expect(t.world.getBlock(0, 0, 0)).toBe(AIR);
    expect(t.engine.drainChanges()).toEqual([{ x: 0, y: 0, z: 0, id: AIR }]);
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
    for (const c of t.engine.drainChanges()) expect(c.x >= 0 && c.z >= 0).toBe(true);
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

describe("réveil d'une eau enregistrée", () => {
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

  test("grande nappe rechargée, une tuile réveillée par pas : rien ne bouge, puis coupure et nouvelle source agissent", () => {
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
    const saved = reload(t, { wakes: 1, batch: 16 });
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
    for (let i = 0; i < 600; i++) saved.engine.step();
    expect(wet(saved.world).every((id) => id === AIR)).toBe(true);
  });

  test("coupure juste après le chargement, avant tout réveil : toute la nappe se vide", () => {
    const t = make();
    for (const x of [-12, 0, 12]) t.set(x, 0, t.source);
    for (let i = 0; i < 100; i++) t.engine.step();
    const saved = reload(t, { wakes: 1 });
    for (const x of [-12, 0, 12]) saved.world.setBlock(x, 0, 0, AIR);
    for (let i = 0; i < 600; i++) saved.engine.step();
    for (let z = -12; z <= 12; z++) for (let x = -24; x <= 24; x++) expect(saved.world.getBlock(x, 0, z), `${x},${z}`).toBe(AIR);
  });

  test("beaucoup d'air au journal loin de l'eau : rien n'est réveillé", () => {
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
    expect(Math.max(...fluid.positions.filter((_, i) => i % 3 === 1))).toBe(0);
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
      if ([0, 1, 2, 3].some((j) => f.tops[q + j]! >= DRAIN_KEY)) continue;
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
      // La case qui se vide finit à plat au sol de sa case.
      const f = during.fluid!;
      const gone = [...f.tops].map((k, i) => (k >= DRAIN_KEY ? f.positions[i * 3 + 1] : undefined)).filter((y) => y !== undefined);
      expect(gone.length).toBeGreaterThan(0);
      expect(new Set(gone)).toEqual(new Set([1]));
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

  test("la lave n'est pas concernée", () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {});
    world.setBlock(2, 0, 2, registry.fluidBlock("base:lava", 8));
    expect(meshChunk(world, world.getChunk(0, 0, 0)).fluid!.sheets.every((s) => s === 0)).toBe(true);
    world.setBlock(2, 0, 2, AIR);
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
