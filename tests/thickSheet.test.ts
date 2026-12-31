/** Nappe d'un fluide épais (viscosité 8, comme la lave), seul puis à côté de l'eau. */
import { describe, expect, test } from "vitest";
import { AIR, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { jetReach, LEAK_LEVEL } from "../src/world/water/pool";
import { sheetProfile } from "../src/world/water/sheet";
import { isFed } from "../src/world/water/terrain";
import { World } from "../src/world/world";

const GEL = "test:gel";
/** Pas d'un battement du fluide épais. */
const BEAT = 20;

/** Terrain généré : « s » pierre, « c » canal, sinon de l'air. */
type Shape = (x: number, y: number, z: number) => "s" | "c" | undefined;

const ground: Shape = (_, y) => (y < 0 ? "s" : undefined);
const within = (x: number, z: number, [x0, x1, z0, z1]: readonly number[]) => x >= x0! && x <= x1! && z >= z0! && z <= z1!;
/** Sol plein sous y = 0, avec du canal dans le rectangle [x0, x1, z0, z1]. */
const flat = (rect: number[]): Shape => (x, y, z) => (y >= 0 ? undefined : y === -1 && within(x, z, rect) ? "c" : "s");
/** Cuves de 3 × 3 cases à parois de canal hautes de `height`, une par abscisse de départ. */
const basins = (height: number, ...starts: number[]): Shape => (x, y, z) => {
  const x0 = starts.find((s) => within(x, z, [s - 1, s + 3, -1, 3]));
  if (y < 0) return y === -1 && x0 !== undefined ? "c" : "s";
  return x0 !== undefined && y < height && !within(x, z, [x0, x0 + 2, 0, 2]) ? "c" : undefined;
};

function make(shape: Shape = ground, from?: { world: World }) {
  const registry = createDefaultRegistry();
  registry.registerFluid({ name: GEL, color: 0x884400, alpha: 1, viscosity: 8, hot: false, sheet: true });
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const source = registry.fluidBlock(GEL, "source");
  const water = registry.fluidBlock("base:water", "source");
  const world = new World(registry, (chunk) => {
    for (let y = 0; y < CHUNK_SIZE; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) {
      const block = shape(chunk.cx * CHUNK_SIZE + x, chunk.cy * CHUNK_SIZE + y, chunk.cz * CHUNK_SIZE + z);
      if (block) chunk.set(x, y, z, block === "c" ? canal : stone);
    }
  });
  if (from) {
    for (const key of from.world.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      world.restoreChunkEdits(cx, cy, cz, from.world.chunkEdits(key));
    }
  }
  const engine = new FluidEngine(world, { cuveSpeed: 1 });
  const gel = engine.sheets.get(GEL)!;
  const set = (x: number, y: number, z: number, id: number) => world.setBlock(x, y, z, id);
  const level = (x: number, y: number, z: number, fluid = GEL) => {
    const def = registry.get(world.getBlock(x, y, z));
    return isFed(def, fluid) ? def.fluid!.level : 0;
  };
  /** Tout le fluide alimenté : « x,y,z » → niveau. */
  const snapshot = (fluid = GEL) => {
    const out = new Map<string, number>();
    for (const { x, y, z, id } of world.allEdits()) {
      const def = registry.get(id);
      if (isFed(def, fluid)) out.set(`${x},${y},${z}`, def.fluid!.level);
    }
    return out;
  };
  const steps = (n: number) => {
    for (let i = 0; i < n; i++) engine.step();
  };
  const active = () => engine.water.activeCount + gel.activeCount;
  /** Jusqu'au repos des deux nappes. */
  const run = (maxBeats = 100, each?: () => void) => {
    for (let i = 0; i < maxBeats && active() > 0; i++) {
      steps(BEAT);
      each?.();
    }
    expect(active(), `repos en ${maxBeats} battements`).toBe(0);
  };
  return { registry, world, engine, gel, stone, source, water, set, level, snapshot, steps, run };
}

describe("nappe d'un fluide épais", () => {
  test("profil : l'eau garde ses valeurs, la viscosité 8 raccourcit et ralentit", () => {
    expect(sheetProfile(1)).toEqual({ slope: 2, reach: 7, side: 4, thick: 1, every: 1 });
    expect(sheetProfile(8)).toEqual({ slope: 3, reach: 5, side: 3, thick: 2, every: 4 });
  });

  test("une case tous les 20 pas, en losange 13-10-7-4-1", () => {
    const t = make();
    t.set(0, 0, 0, t.source);
    // Premier battement au 5e appel de la nappe, soit au 17e pas, puis tous les 20 pas.
    const sizes = [16, 1, 19, 1].map((n) => (t.steps(n), t.snapshot().size));
    expect(sizes).toEqual([0, 4, 4, 12]);
    t.run();
    expect(t.snapshot().size).toBe(60);
    expect([1, 2, 3, 4, 5, 6].map((x) => t.level(x, 0, 0))).toEqual([13, 10, 7, 4, 1, 0]);
    expect(t.level(2, 0, -3)).toBe(1);
  });

  test("un obstacle fait de l'ombre", () => {
    const t = make();
    t.set(2, 0, 0, t.stone);
    t.set(0, 0, 0, t.source);
    t.run();
    expect([1, 3].map((x) => t.level(x, 0, 0))).toEqual([13, 1]);
  });

  test("chute et pied, puis retrait sans damier", () => {
    const t = make((x, y, z) => (y < 0 || (x === 0 && z === 0 && y < 3) ? "s" : undefined));
    t.set(0, 3, 0, t.source);
    t.run();
    expect([3, 2, 1, 0].map((y) => t.level(1, y, 0))).toEqual([13, 16, 16, 16]);
    expect(t.level(6, 0, 0)).toBe(1);
    t.set(0, 3, 0, AIR);
    let last = t.snapshot();
    t.run(100, () => {
      const now = t.snapshot();
      for (const [cell, level] of now) expect(level, cell).toBeLessThanOrEqual(last.get(cell) ?? 0);
      last = now;
    });
    expect(t.snapshot().size).toBe(0);
  });

  test("canal : sorties de 5 cases dans l'axe et de 3 sur les côtés", () => {
    const t = make(flat([0, 7, -1, 1]));
    t.set(0, 0, 0, t.source);
    t.run();
    expect([8, 9, 10, 11, 12, 13].map((x) => t.level(x, 0, 0))).toEqual([13, 11, 8, 5, 3, 0]);
    expect([2, 3, 4, 5].map((z) => t.level(4, 0, z))).toEqual([12, 8, 4, 0]);
  });

  const inside = (t: ReturnType<typeof make>, y: number) => [0, 1, 2].flatMap((z) => [0, 1, 2].map((x) => (t.world.getBlock(x, y, z) === t.source ? FLUID_LEVELS : t.level(x, y, z))));
  /** Cuve remplie par une source posée au fond. */
  const filled = (height: number) => {
    const t = make(basins(height, 0));
    t.set(1, 0, 1, t.source);
    t.run();
    for (let y = 0; y < height; y++) expect(inside(t, y), `couche ${y}`).toEqual(Array.from({ length: 9 }, () => FLUID_LEVELS));
    return t;
  };

  test("cuve remplie puis vidée par une paroi ouverte", () => {
    const t = filled(2);
    t.set(1, 0, 1, AIR);
    t.set(-1, 0, 1, AIR);
    t.run(300);
    expect(t.snapshot().size).toBe(0);
  });

  test("jet : les hauteurs d'eau demandées sont doublées", () => {
    expect([15, 16, 59, 60, 183, 184].map((head) => jetReach(head, "hole", 1, 2))).toEqual([1, 2, 2, 3, 3, 4]);
    expect([59, 60].map((head) => jetReach(head, "stone", 1, 2))).toEqual([1, 2]);
    // Cuve perchée : sous son trou, le vide.
    const base = basins(3, 0);
    const t = make((x, y, z) => (y < 0 ? "s" : y < 3 ? undefined : base(x, y - 4, z) === "c" ? "c" : undefined));
    t.set(1, 4, 1, t.source);
    t.run();
    t.set(-1, 4, 1, AIR);
    t.steps(3 * BEAT);
    // Sous 3 blocs : une langue d'une case puis la chute, à 2 cases de la paroi (l'eau irait à 3, avec une langue de 14 puis 8).
    expect([-2, -3, -4].map((x) => [t.level(x, 4, 1), t.level(x, 3, 1)])).toEqual([[8, 0], [0, FLUID_LEVELS], [0, 0]]);
  });

  test("fuite par un bloc naturel : un filet", () => {
    const t = filled(2);
    t.set(-1, 0, 1, t.stone);
    t.steps(10 * BEAT);
    expect([-2, -3, -4].map((x) => t.level(x, 0, 1))).toEqual([LEAK_LEVEL, 1, 0]);
  });

  test("bloc posé : une flaque qui disparaît", () => {
    const t = make();
    t.set(0, 0, 0, t.registry.fluidBlock(GEL, FLUID_LEVELS));
    t.steps(2 * BEAT);
    expect(t.level(1, 0, 0)).toBeGreaterThan(0);
    t.run();
    expect(t.snapshot().size).toBe(0);
  });
});

describe("eau et fluide épais", () => {
  test("à 6 cases l'un de l'autre : repos complet, puis plus rien ne bouge", () => {
    const t = make();
    t.set(0, 0, 0, t.water);
    t.set(6, 0, 0, t.source);
    t.run();
    t.engine.drainChanges();
    const state = [t.snapshot("base:water"), t.snapshot()];
    t.steps(2000);
    expect(t.engine.drainChanges()).toEqual([]);
    expect([t.snapshot("base:water"), t.snapshot()]).toEqual(state);
  });

  test("l'eau se retire et l'autre fluide avance", () => {
    const t = make();
    t.set(0, 0, 0, t.water);
    t.steps(100);
    t.set(6, 0, 0, t.source);
    t.run();
    expect(t.level(3, 0, 0)).toBe(0);
    t.set(0, 0, 0, AIR);
    t.run(300);
    expect(t.snapshot("base:water").size).toBe(0);
    expect([5, 4, 3, 2, 1].map((x) => t.level(x, 0, 0))).toEqual([13, 10, 7, 4, 1]);
  });

  test("une grande nappe d'eau lointaine ne fait pas travailler l'autre nappe", () => {
    const t = make();
    t.set(60, 0, 0, t.source);
    t.run();
    // Les chunks écrits par la nappe elle-même sont encore à relire une fois.
    t.steps(5 * BEAT);
    const work = { ...t.gel.work };
    for (const x of [0, 8, 16]) for (const z of [0, 8, 16]) t.set(x, 0, z, t.water);
    t.steps(10 * BEAT);
    expect(t.snapshot("base:water").size).toBeGreaterThan(500);
    expect(t.gel.work).toEqual(work);
    expect(t.gel.activeCount).toBe(0);
  });

  test("une cuve de chaque fluide, côte à côte : rien ne se réécrit au rechargement", () => {
    const shape = basins(2, 0, 4);
    const t = make(shape);
    t.set(1, 0, 1, t.source);
    t.set(5, 0, 1, t.water);
    t.run();
    expect([t.level(0, 1, 0), t.level(4, 1, 0, "base:water")]).toEqual([FLUID_LEVELS, FLUID_LEVELS]);
    const saved = make(shape, t);
    saved.steps(20 * BEAT);
    expect(saved.engine.drainChanges()).toEqual([]);
    expect(saved.engine.water.activeCount + saved.gel.activeCount).toBe(0);
  });
});

describe("lave du jeu", () => {
  /** Une case de lave et une d'acide (fluide de mod froid) face à face dans une rigole fermée. */
  function contact(lava: string) {
    const registry = createDefaultRegistry();
    registry.registerFluid({ name: "m:acide", color: 0x33ff44, alpha: 0.6, viscosity: 1, hot: false });
    const stone = registry.require("base:stone");
    const world = new World(registry, () => {});
    for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) for (let x = -1; x <= 2; x++) world.setBlock(x, y, z, stone);
    const engine = new FluidEngine(world);
    world.setBlock(0, 0, 0, registry.require(lava));
    world.setBlock(1, 0, 0, registry.require("m:acide_16"));
    const name = (x: number) => registry.get(world.getBlock(x, 0, 0)).name;
    const until = (steps: number) => {
      for (let i = 0; i < steps; i++) if ((engine.step(), !name(0).startsWith("base:lava"))) return i + 1;
      return undefined;
    };
    return { registry, world, engine, name, until, stone };
  }

  test.each(["base:lava_source", "base:lava_16"])("%s au contact d'un fluide froid de mod : de l'obsidienne, et lui perd un niveau", (lava) => {
    const t = contact(lava);
    expect(t.until(200)).toBe(61);
    expect(t.name(0)).toBe("base:obsidian");
    expect(t.name(1)).toBe("m:acide_15");
  });

  test("contact rompu avant la fin : la source reste", () => {
    const t = contact("base:lava_source");
    expect(t.until(40)).toBeUndefined();
    t.world.setBlock(1, 0, 0, t.stone);
    expect(t.until(200)).toBeUndefined();
    expect(t.name(0)).toBe("base:lava_source");
  });

  test("la nappe d'une source s'arrête sur une croûte de pierre quand un fluide de mod arrive", () => {
    const registry = createDefaultRegistry();
    registry.registerFluid({ name: "m:acide", color: 0x33ff44, alpha: 0.6, viscosity: 1, hot: false });
    const stone = registry.require("base:stone");
    const world = new World(registry, (chunk) => {
      for (let y = 0; y < CHUNK_SIZE; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) if (chunk.cy < 0) chunk.set(x, y, z, stone);
    });
    const engine = new FluidEngine(world);
    world.setBlock(0, 0, 0, registry.fluidBlock("base:lava", "source"));
    for (let i = 0; i < 200; i++) engine.step();
    expect(registry.get(world.getBlock(5, 0, 0)).name).toBe("base:lava_1");
    world.setBlock(8, 0, 0, registry.fluidBlock("m:acide", "source"));
    for (let i = 0; i < 3000; i++) engine.step();
    const names = [0, 1, 2, 3, 4, 5].map((x) => registry.get(world.getBlock(x, 0, 0)).name);
    expect(names[0]).toBe("base:lava_source");
    expect(names).toContain("base:stone");
    // Tout est au repos : la croûte ne grandit plus.
    engine.drainChanges();
    for (let i = 0; i < 400; i++) engine.step();
    expect(engine.drainChanges()).toEqual([]);
  });

  test("lac de lave finie d'une ancienne partie : il se retire, sa source reste", () => {
    const registry = createDefaultRegistry();
    const stone = registry.require("base:stone");
    const world = new World(registry, (chunk) => {
      for (let y = 0; y < CHUNK_SIZE; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) if (chunk.cy < 0) chunk.set(x, y, z, stone);
    });
    for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) world.setBlock(x, 0, z, registry.fluidBlock("base:lava", 9));
    world.setBlock(12, 0, 12, registry.fluidBlock("base:lava", "source"));
    const engine = new FluidEngine(world);
    for (let i = 0; i < 1200; i++) engine.step();
    expect(world.getBlock(2, 0, 2)).toBe(AIR);
    expect(registry.get(world.getBlock(12, 0, 12)).name).toBe("base:lava_source");
    expect(registry.get(world.getBlock(11, 0, 12)).fluid?.level).toBe(13);
  });
});
