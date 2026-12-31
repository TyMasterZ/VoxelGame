/** Rencontre de l'eau et de la lave : obsidienne, pierre taillée ou pierre, comme dans Minecraft. */
import { describe, expect, test } from "vitest";
import { AIR, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { Torus } from "../src/world/torus";
import { World } from "../src/world/world";

/** Sol de pierre sous y = 0. */
function make(torus?: Torus) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy >= 0) return;
    for (let y = 0; y < CHUNK_SIZE; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, y, z, stone);
  });
  if (torus) world.topology = torus;
  const engine = new FluidEngine(world, { cuveSpeed: 1 });
  const set = (x: number, y: number, z: number, name: string) => world.setBlock(x, y, z, name === "air" ? AIR : registry.require(name));
  const name = (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).name;
  const steps = (n: number) => {
    for (let i = 0; i < n; i++) engine.step();
  };
  /** Case close de pierre sur ses quatre côtés, sauf vers les cases données. */
  const wall = (cells: readonly (readonly [number, number])[], height = 1) => {
    for (const [x, z] of cells)
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const)
        if (!cells.some(([cx, cz]) => cx === x + dx && cz === z + dz)) for (let y = 0; y < height; y++) set(x + dx, y, z + dz, "base:stone");
  };
  /** Pas à attendre pour que la case (x, 0, 0) porte ce bloc (début du nom). */
  const until = (x: number, start: string) => {
    for (let i = 0; i < 200; i++) {
      if (name(x, 0, 0).startsWith(start)) return i;
      steps(1);
    }
    throw new Error(`pas de ${start}`);
  };
  /** Compte les blocs par nom dans une boîte. */
  const count = (r: number, y0: number, y1: number) => {
    const out: Record<string, number> = {};
    for (let y = y0; y <= y1; y++) for (let z = -r; z <= r; z++) for (let x = -r; x <= r; x++) out[name(x, y, z)] = (out[name(x, y, z)] ?? 0) + 1;
    return out;
  };
  /** Aucune lave ne touche d'eau par une face, à 12 cases du centre. */
  const apart = () => {
    const fluid = (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).fluid?.fluid;
    for (let y = 0; y <= 8; y++) for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++)
      if (fluid(x, y, z) === "base:lava") for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]] as const) expect(fluid(x + dx, y + dy, z + dz), `${x},${y},${z}`).not.toBe("base:water");
  };
  return { registry, world, engine, set, name, steps, until, wall, count, apart };
}

describe("eau contre lave", () => {
  test.each([
    ["à côté", [1, 0, 0]],
    ["au-dessus", [0, 1, 0]],
  ] as const)("source d'eau %s d'une source de lave : de l'obsidienne tout de suite, l'eau reste", (_, [x, y, z]) => {
    const t = make();
    t.wall([[0, 0], [1, 0]], 2);
    if (y === 1) t.set(1, 0, 0, "base:stone");
    t.set(0, 0, 0, "base:lava_source");
    t.steps(30);
    t.set(x, y, z, "base:water_source");
    t.steps(1);
    expect(t.name(0, 0, 0)).toBe("base:obsidian");
    expect(t.name(x, y, z)).toBe("base:water_source");
  });

  test("bloc de lave entier posé contre l'eau, et bloc d'eau posé contre une source de lave : de l'obsidienne", () => {
    for (const [first, second] of [["base:water_source", "base:lava_16"], ["base:lava_source", "base:water_16"]] as const) {
      const t = make();
      t.wall([[0, 0], [1, 0]]);
      t.set(0, 0, 0, first);
      t.steps(30);
      t.set(1, 0, 0, second);
      t.steps(1);
      expect([t.name(0, 0, 0), t.name(1, 0, 0)]).toContain("base:obsidian");
    }
  });

  test("eau qui coule vers une source de lave : obsidienne une fois l'eau arrivée à l'écran", () => {
    const t = make();
    // Une rigole assez longue pour que la lave, plus lente, soit encore chez elle : un bloc la retient.
    t.wall([0, 1, 2, 3].map((x) => [x, 0] as const));
    t.set(0, 0, 0, "base:lava_source");
    t.set(1, 0, 0, "base:stone");
    t.set(3, 0, 0, "base:water_source");
    t.steps(60);
    t.set(1, 0, 0, "air");
    const wet = t.until(1, "base:water");
    expect(t.name(0, 0, 0)).toBe("base:lava_source");
    expect(t.until(0, "base:obsidian")).toBe(5);
    expect(wet).toBeGreaterThan(0);
  });

  test("lave qui coule contre de l'eau : de la pierre taillée, la source de lave reste", () => {
    const t = make();
    t.wall([0, 1, 2, 3].map((x) => [x, 0] as const));
    t.set(0, 0, 0, "base:lava_source");
    t.steps(30);
    expect(t.name(1, 0, 0)).toBe("base:lava_13");
    t.set(3, 0, 0, "base:water_source");
    t.steps(400);
    expect([0, 1, 2, 3].map((x) => t.name(x, 0, 0))).toContain("base:cobblestone");
    expect(t.name(0, 0, 0)).toBe("base:lava_source");
    expect(t.name(3, 0, 0)).toBe("base:water_source");
  });

  test("la lave qui coule réagit un de ses battements après son bloc", () => {
    const t = make();
    t.wall([0, 1, 2].map((x) => [x, 0] as const));
    t.set(1, 0, 0, "base:stone");
    t.set(0, 0, 0, "base:lava_source");
    t.set(2, 0, 0, "base:water_source");
    t.steps(40);
    t.set(1, 0, 0, "base:lava_13");
    // Posée à la main, elle réagit tout de suite.
    t.steps(1);
    expect(t.name(1, 0, 0)).toBe("base:cobblestone");
    // Coulée par le moteur au-dessus d'une eau : la pierre attend 20 pas.
    const u = make();
    u.wall([[0, 0], [1, 0]], 2);
    u.set(0, 0, 0, "base:stone");
    u.set(1, 0, 0, "base:stone");
    u.set(0, 1, 0, "base:lava_source");
    u.set(1, 1, 0, "base:stone");
    u.steps(40);
    u.set(1, 0, 0, "base:water_source");
    u.set(1, 1, 0, "air");
    let flowed = -1;
    for (let i = 0; i < 200 && u.name(1, 0, 0) !== "base:stone"; i++) {
      u.steps(1);
      if (flowed < 0 && u.name(1, 1, 0).startsWith("base:lava")) flowed = i;
      if (u.name(1, 0, 0) === "base:stone") expect(i - flowed).toBe(20);
    }
    expect(flowed).toBeGreaterThanOrEqual(0);
    expect(u.name(1, 0, 0)).toBe("base:stone");
  });

  test.each([["base:lava_source", "base:water_16"], ["base:lava_16", "base:water_16"], ["base:water_source", "base:lava_16"]])("dans %s, un bloc %s posé : de l'obsidienne", (first, second) => {
    const t = make();
    t.wall([[0, 0]]);
    t.set(0, 0, 0, first);
    if (first.endsWith("source")) t.steps(30);
    t.set(0, 0, 0, second);
    t.steps(1);
    expect(t.name(0, 0, 0)).toBe("base:obsidian");
  });

  test("eau à côté et dessous : la lave seule se solidifie", () => {
    const t = make();
    t.wall([[0, 0], [1, 0]], 2);
    t.set(1, 0, 0, "base:stone");
    t.set(0, 0, 0, "base:water_source");
    t.set(1, 1, 0, "base:water_source");
    t.set(0, 1, 0, "base:lava_source");
    t.steps(1);
    expect(t.name(0, 1, 0)).toBe("base:obsidian");
    expect(t.name(0, 0, 0)).toBe("base:water_source");
  });

  test("chute de lave contre de l'eau : de la pierre taillée, pas de l'obsidienne", () => {
    const t = make();
    t.wall([[0, 0], [1, 0]], 5);
    for (let y = 0; y < 3; y++) t.set(1, y, 0, "base:stone");
    t.set(0, 5, 0, "base:lava_source");
    t.steps(300);
    expect(t.name(0, 3, 0)).toBe("base:lava_16");
    t.set(1, 3, 0, "base:water_source");
    t.steps(1);
    expect(t.name(0, 3, 0)).toBe("base:cobblestone");
    expect(t.name(0, 5, 0)).toBe("base:lava_source");
  });

  test("cuve d'eau en canal où tombe un bloc de lave : la pierre prend la place d'une case, l'eau reste et se repose", () => {
    const t = make();
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
      t.set(x, 0, z, "base:canal");
      if (Math.max(Math.abs(x), Math.abs(z)) === 2) for (let y = 1; y <= 5; y++) t.set(x, y, z, "base:canal");
    }
    for (const y of [1, 2]) for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) t.set(x, y, z, "base:water_16");
    t.steps(200);
    t.set(0, 5, 0, "base:lava_16");
    t.steps(1500);
    const count = t.count(2, 0, 6);
    expect((count["base:stone"] ?? 0) + (count["base:cobblestone"] ?? 0) + (count["base:obsidian"] ?? 0)).toBeGreaterThan(0);
    expect(Object.keys(count).some((n) => n.startsWith("base:water"))).toBe(true);
    t.engine.drainChanges();
    t.steps(400);
    expect(t.engine.drainChanges()).toEqual([]);
  });

  test("partie enregistrée avant la réaction : elle a lieu au chargement", () => {
    const t = make();
    t.wall([[0, 0], [1, 0]]);
    t.set(0, 0, 0, "base:lava_source");
    t.set(1, 0, 0, "base:water_source");
    const loaded = make();
    for (const key of t.world.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      loaded.world.restoreChunkEdits(cx, cy, cz, t.world.chunkEdits(key));
    }
    loaded.steps(1);
    expect(loaded.name(0, 0, 0)).toBe("base:lava_source");
    loaded.steps(20);
    expect(loaded.name(0, 0, 0)).toBe("base:obsidian");
  });

  test.each(["base:water_source", "base:water_16"])("lave au-dessus de %s : l'eau devient de la pierre, la lave reste", (water) => {
    const t = make();
    t.wall([[0, 0]], 2);
    t.set(0, 0, 0, water);
    t.set(0, 1, 0, "base:lava_source");
    t.steps(1);
    expect(t.name(0, 0, 0)).toBe("base:stone");
    expect(t.name(0, 1, 0)).toBe("base:lava_source");
  });

  test("lave qui tombe dans un lac : de la pierre à la surface, la lave ne traverse pas", () => {
    const t = make();
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) for (const y of [0, 1]) t.set(x, y, z, "base:water_source");
    t.steps(40);
    t.set(0, 6, 0, "base:lava_16");
    t.steps(600);
    expect(t.name(0, 1, 0)).toBe("base:stone");
    expect(t.name(0, 0, 0)).toBe("base:water_source");
    // La lave versée a fini par disparaître.
    expect(Object.keys(t.count(8, 0, 7)).filter((n) => n.startsWith("base:lava"))).toEqual([]);
  });

  test("pas de réaction en diagonale", () => {
    const t = make();
    t.wall([[0, 0], [1, 1]]);
    t.set(0, 0, 0, "base:lava_source");
    t.set(1, 0, 1, "base:water_source");
    t.steps(200);
    expect([t.name(0, 0, 0), t.name(1, 0, 1)]).toEqual(["base:lava_source", "base:water_source"]);
  });

  test("deux sources sur le plat : les nappes se séparent, puis plus rien ne change", () => {
    const t = make();
    t.set(-4, 0, 0, "base:water_source");
    t.set(4, 0, 0, "base:lava_source");
    t.steps(3000);
    expect(t.name(-4, 0, 0)).toBe("base:water_source");
    const count = t.count(14, 0, 0);
    expect(count["base:cobblestone"]).toBeGreaterThan(0);
    t.engine.drainChanges();
    t.steps(1000);
    expect(t.engine.drainChanges()).toEqual([]);
    t.apart();
  });

  test("les blocs créés sont envoyés aux clients et sauvegardés", () => {
    const t = make();
    t.wall([[0, 0], [1, 0]]);
    t.set(0, 0, 0, "base:lava_source");
    t.steps(30);
    t.engine.drainChanges();
    t.set(1, 0, 0, "base:water_source");
    t.steps(1);
    const obsidian = t.registry.require("base:obsidian");
    expect(t.engine.drainChanges()).toContainEqual({ x: 0, y: 0, z: 0, id: obsidian });
    expect([...t.world.allEdits()]).toContainEqual(expect.objectContaining({ x: 0, y: 0, z: 0, id: obsidian }));
  });

  test("à la couture du tore", () => {
    const t = make(new Torus(2)); // 32 × 32
    t.set(31, 0, 5, "base:lava_source");
    t.set(0, 0, 5, "base:water_source");
    t.steps(1);
    expect(t.name(31, 0, 5)).toBe("base:obsidian");
  });

  test("chutes voisines d'eau et de lave : tout finit au repos", () => {
    const t = make();
    for (let y = 0; y < 6; y++) for (let x = -5; x <= 5; x++) t.set(x, y, 0, "base:stone");
    t.set(3, 6, 0, "base:lava_source");
    t.steps(100);
    t.set(-3, 6, 0, "base:water_source");
    t.steps(4000);
    t.engine.drainChanges();
    t.steps(600);
    expect(t.engine.drainChanges()).toEqual([]);
    const count = t.count(12, 0, 7);
    expect(count[`base:water_${FLUID_LEVELS}`]).toBeGreaterThan(0);
    expect(count["base:cobblestone"]).toBeGreaterThan(0);
    t.apart();
  });
});
