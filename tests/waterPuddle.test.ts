/** Bloc d'eau posé (16/16, sans source) : chute, flaque au total de 16, disparition centre d'abord. */
import { describe, expect, test } from "vitest";
import { AIR, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { meshChunk } from "../src/world/mesher";
import { puddleShape, spread } from "../src/world/water/puddle";
import { isFed } from "../src/world/water/terrain";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

type Preset = [x: number, y: number, z: number, block: "canal" | "source"];

/** Un sol de pierre à y = -1, le reste est de l'air. `preset` : blocs du relief (leur eau dort). */
function make(from?: World, preset: Preset[] = []) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const water = registry.fluidBlock("base:water", FLUID_LEVELS);
  const source = registry.fluidBlock("base:water", "source");
  const world = new World(registry, (chunk) => {
    if (chunk.cy === -1) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
    for (const [x, y, z, block] of preset) {
      const [lx, ly, lz] = [x - chunk.cx * CHUNK_SIZE, y - chunk.cy * CHUNK_SIZE, z - chunk.cz * CHUNK_SIZE];
      if ([lx, ly, lz].every((v) => v >= 0 && v < CHUNK_SIZE)) chunk.set(lx, ly, lz, block === "canal" ? canal : source);
    }
  });
  for (const key of from?.editedChunkKeys() ?? []) {
    const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
    world.restoreChunkEdits(cx, cy, cz, from!.savedEdits(key));
  }
  const engine = new FluidEngine(world, { cuveSpeed: 1 });
  const set = (x: number, y: number, z: number, id: number) => world.setBlock(x, y, z, id);
  const level = (x: number, y: number, z: number) => {
    const def = registry.get(world.getBlock(x, y, z));
    return isFed(def) ? def.fluid!.level : 0;
  };
  const beat = (n = 1) => {
    for (let i = 0; i < n * BEAT_STEPS; i++) engine.step();
  };
  const rest = (max = 200) => {
    for (let i = 0; i < max && engine.water.activeCount > 0; i++) beat();
    expect(engine.water.activeCount).toBe(0);
  };
  /** Eau alimentée de la couche y autour de l'origine : « x,z » → niveau. */
  const layer = (y = 0) => {
    const out: Record<string, number> = {};
    for (let z = -6; z <= 6; z++) for (let x = -6; x <= 6; x++) if (level(x, y, z) > 0) out[`${x},${z}`] = level(x, y, z);
    return out;
  };
  /** Toute l'eau alimentée. */
  const volume = () => [...world.allEdits()].reduce((sum, { id }) => sum + (isFed(registry.get(id)) ? registry.get(id).fluid!.level : 0), 0);
  return { registry, world, engine, stone, canal, water, source, set, level, beat, rest, layer, volume };
}

const SIDES = ["1,0", "-1,0", "0,1", "0,-1"];
const CORNERS = ["1,1", "-1,1", "1,-1", "-1,-1"];
const at = (cells: string[], level: number) => Object.fromEntries(cells.map((c) => [c, level]));
const FIRST = { "0,0": 8, ...at(SIDES, 2) };
const FULL = { "0,0": 4, ...at(SIDES, 2), ...at(CORNERS, 1) };
const total = (cells: Record<string, number>) => Object.values(cells).reduce((a, b) => a + b, 0);

describe("forme", () => {
  test("chaque âge jusqu'à la disparition totalise 16", () => {
    for (let age = 0; age <= 5; age++) expect(total(Object.fromEntries(spread(0, 0, puddleShape(age)!, () => true).map(([x, z, l]) => [`${x},${z}`, l])))).toBe(FLUID_LEVELS);
    expect(puddleShape(8)).toBeUndefined();
  });

  test("un coin n'est atteint que par un côté ouvert", () => {
    const cells = spread(0, 0, puddleShape(2)!, (x, z) => !(x === 1 && z === 0) && !(x === 0 && z === 1)).map(([x, z]) => `${x},${z}`);
    expect(cells).not.toContain("1,1");
    expect(cells).toContain("-1,1");
    expect(cells).toContain("1,-1");
  });
});

describe("flaque", () => {
  test("niveaux à chaque battement, puis disparition du centre, des côtés et des coins, et plus aucun travail", () => {
    const t = make();
    t.set(0, 0, 0, t.water);
    const seen = [t.layer()];
    for (let i = 0; i < 9; i++) {
      t.beat();
      seen.push(t.layer());
    }
    expect(seen).toEqual([{ "0,0": 16 }, FIRST, FULL, FULL, FULL, FULL, { ...at(SIDES, 2), ...at(CORNERS, 1) }, at(CORNERS, 1), {}, {}]);
    expect(t.engine.water.activeCount).toBe(0);
    const work = { ...t.engine.water.work };
    t.beat(20);
    expect(t.engine.water.work).toEqual(work);
  });

  test("un mur tronque sans report ; la case au-dessus du vide tombe avec son niveau", () => {
    const t = make();
    t.set(1, 0, 0, t.stone);
    t.set(0, -1, 1, AIR);
    t.set(0, -2, 1, t.stone);
    t.set(0, 0, 0, t.water);
    t.beat(2);
    // Le coin (1, 1) est atteint par le côté au-dessus du vide.
    expect(t.layer()).toEqual({ "0,0": 4, "-1,0": 2, "0,-1": 2, "1,-1": 1, "-1,1": 1, "-1,-1": 1, "1,1": 1 });
    expect(t.world.getBlock(1, 0, 0)).toBe(t.stone);
    expect(t.level(0, -1, 1)).toBe(2);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  /** Palier : le sol sous x >= 1 est retiré sur `depth` blocs ; un autre sol se trouve dessous. */
  const ledge = (t: ReturnType<typeof make>, depth: number, open: (x: number, z: number) => boolean = (x) => x >= 1) => {
    for (let z = -3; z <= 3; z++)
      for (let x = -3; x <= 3; x++) {
        if (!open(x, z)) continue;
        t.set(x, -1, z, AIR);
        t.set(x, -1 - depth, z, t.stone);
      }
  };

  test.each([1, 2, 6])("palier de %i : un bloc par battement, puis le carré 3 x 3 en deux niveaux, au plus 16 en tout", (depth) => {
    const t = make();
    ledge(t, depth);
    t.set(0, 0, 0, t.water);
    let most = 0;
    for (let i = 0; i < 4 + depth; i++) {
      t.beat();
      most = Math.max(most, t.volume());
      if (i === 0) expect([t.level(1, 0, 0), t.level(1, -1, 0)]).toEqual([2, 0]);
      if (i === 1) expect([t.level(1, 0, 0), t.level(1, -1, 0), t.level(1, 0, 1)]).toEqual([0, 2, 1]);
    }
    expect(most).toBe(16);
    expect([-1, 0, 1].map((z) => t.level(1, -depth, z))).toEqual([1, 2, 1]);
    expect(Object.keys(t.layer()).filter((c) => c.startsWith("1,"))).toEqual([]);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test.each([
    ["à l'angle d'un palier", (x: number, z: number) => x >= 1 || z >= 1, 5],
    ["sur un pilier", (x: number, z: number) => x !== 0 || z !== 0, 8],
  ] as const)("%s : les parts au-dessus du vide tombent", (_, open, parts) => {
    const t = make();
    ledge(t, 3, open);
    t.set(0, 0, 0, t.water);
    t.beat(5);
    expect(Object.keys(t.layer(-3))).toHaveLength(parts);
    expect(Object.keys(t.layer())).toHaveLength(9 - parts);
    expect(t.volume()).toBeLessThanOrEqual(16);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test("deux blocs voisins au bord : une case commune garde la part la plus haute", () => {
    const t = make();
    ledge(t, 4);
    t.set(0, 0, 0, t.water);
    t.set(0, 0, 1, t.water);
    t.beat(2);
    // Le coin de chaque flaque tombe dans la case du côté de l'autre.
    expect([t.level(1, -1, 0), t.level(1, -1, 1)]).toEqual([2, 2]);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test("rechargement pendant la chute des parts : le reste se retire, rien n'est créé", () => {
    const t = make();
    ledge(t, 6);
    t.set(0, 0, 0, t.water);
    t.beat(3);
    const saved = make(t.world);
    const before = saved.volume();
    for (let i = 0; i < 100 * BEAT_STEPS; i++) {
      saved.engine.step(2048, [[0, 0, 0]]);
      expect(saved.volume()).toBeLessThanOrEqual(before);
    }
    expect(saved.volume()).toBe(0);
  });

  test("posé dans le vide : un bloc par battement, puis la flaque", () => {
    const t = make();
    t.set(0, 3, 0, t.water);
    for (const y of [2, 1, 0]) {
      t.beat();
      expect([0, 1, 2, 3].map((h) => t.level(0, h, 0))).toEqual([0, 1, 2, 3].map((h) => (h === y ? 16 : 0)));
      expect(t.volume()).toBe(16);
    }
    t.beat();
    expect(t.layer()).toEqual(FIRST);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test("sur canal ouvert comme sur sol naturel", () => {
    const t = make();
    for (let z = -1; z <= 1; z++) for (let x = -1; x <= 1; x++) t.set(x, -1, z, t.canal);
    t.set(0, 0, 0, t.water);
    t.beat(2);
    expect(t.layer()).toEqual(FULL);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test("sur le dessus d'une paroi de cuve : les parts au-dessus de l'intérieur vont à son volume", () => {
    const t = make();
    for (let x = -1; x <= 2; x++) for (let z = -1; z <= 2; z++) {
      const inside = x >= 0 && x <= 1 && z >= 0 && z <= 1;
      t.set(x, inside ? -1 : 0, z, t.canal);
    }
    t.beat(10);
    t.set(-1, 1, 0, t.water);
    t.beat(8);
    const inside = () => [0, 1].flatMap((x) => [0, 1].map((z) => t.level(x, 0, z) + t.level(x, 1, z))).reduce((a, b) => a + b, 0);
    // Le côté (2) et le coin (1) qui dominent l'intérieur.
    expect(inside()).toBe(3);
    t.rest();
    expect(inside()).toBe(3);
  });

  test("plusieurs blocs : le plus haut niveau par case, puis tout disparaît", () => {
    const t = make();
    t.set(0, 0, 0, t.water);
    t.set(1, 0, 0, t.water);
    t.beat();
    expect([t.level(0, 0, 0), t.level(1, 0, 0), t.level(-1, 0, 0), t.level(2, 0, 0)]).toEqual([8, 8, 2, 2]);
    t.beat();
    expect(Math.max(...Object.values(t.layer()))).toBe(4);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test("centre cassé, remplacé par un solide, ou solide posé sur un côté : pas de reste", () => {
    for (const block of ["air", "stone"] as const) {
      const t = make();
      t.set(0, 0, 0, t.water);
      t.beat(2);
      t.set(0, 0, 0, block === "air" ? AIR : t.stone);
      t.set(1, 0, 0, t.stone);
      t.beat();
      expect(t.layer()).toEqual({});
      t.rest();
      expect(t.world.getBlock(1, 0, 0)).toBe(t.stone);
    }
  });

  test("près d'une source : la nappe reste intacte", () => {
    const t = make();
    t.set(0, 0, 0, t.source);
    t.rest();
    const before = t.layer();
    for (const x of [2, 9]) t.set(x, 0, 0, t.water);
    t.rest();
    expect(t.layer()).toEqual(before);
    expect(t.level(9, 0, 0)).toBe(0);
  });

  test("l'eau d'une source qui passe dessus remplace la flaque", () => {
    const alone = make();
    alone.set(0, 0, 0, alone.source);
    alone.rest();
    const t = make();
    t.set(3, 0, 0, t.water);
    t.set(0, 0, 0, t.source);
    t.rest();
    expect(t.layer()).toEqual(alone.layer());
  });

  test("tombé sur une source : absorbé", () => {
    const t = make();
    t.set(0, 0, 0, t.source);
    t.rest();
    const before = t.layer();
    t.set(0, 3, 0, t.water);
    t.rest();
    expect(t.layer()).toEqual(before);
    expect([1, 2, 3].map((y) => t.level(0, y, 0))).toEqual([0, 0, 0]);
  });

  test("posé sur une source : elle reste", () => {
    const t = make();
    t.set(0, 0, 0, t.source);
    t.rest();
    const before = t.layer();
    t.engine.drainChanges();
    t.set(0, 0, 0, t.water);
    t.rest();
    expect(t.world.getBlock(0, 0, 0)).toBe(t.source);
    expect(t.layer()).toEqual(before);
    expect(t.engine.drainChanges()).toContainEqual({ x: 0, y: 0, z: 0, id: t.source });
  });

  test("rechargement pendant la flaque : le reste se retire", () => {
    const t = make();
    t.set(0, 0, 0, t.water);
    t.beat(2);
    const saved = make(t.world);
    for (let i = 0; i < 100 * BEAT_STEPS; i++) saved.engine.step(2048, [[0, 0, 0]]);
    expect(saved.volume()).toBe(0);
  });
});

describe("la flaque n'alimente rien", () => {
  /** Canal droit de x = -6 à 12, la source à son bout. */
  const ROW: Preset[] = Array.from({ length: 19 }, (_, i): Preset => [i - 6, -1, 0, "canal"]);

  test.each([1, 3, 6])("canal à source endormie, flaque à %i case(s) : aucune eau, la source dort", (distance) => {
    const t = make(undefined, [...ROW, [-6, 0, 0, "source"]]);
    t.beat(5);
    expect(t.volume()).toBe(0);
    t.set(-6 + distance, 0, 0, t.water);
    let most = 0;
    for (let i = 0; i < 40; i++) {
      t.beat();
      most = Math.max(most, t.volume());
    }
    expect(most).toBeLessThanOrEqual(16);
    expect(t.volume()).toBe(0);
    expect(t.engine.water.activeCount).toBe(0);
  });

  test.each([[4, false], [7, false], [4, true], [7, true]])("source active, flaque en x = %i (canal : %s) : la source avance comme sans flaque", (x, onCanal) => {
    const run = (puddle: boolean) => {
      const t = make(undefined, onCanal ? ROW.map(([ax, y, z, b]): Preset => [ax - 6, y, z, b]) : []);
      t.set(-6, 0, 0, t.source);
      t.beat(3);
      if (puddle) t.set(x - (onCanal ? 6 : 0) - 3, 0, 0, t.water);
      const seen: Record<string, number>[] = [];
      for (let i = 0; i < 25; i++) {
        t.beat();
        const cells: Record<string, number> = {};
        for (let z = -8; z <= 8; z++) for (let ax = -14; ax <= 14; ax++) if (t.level(ax, 0, z) > 0) cells[`${ax},${z}`] = t.level(ax, 0, z);
        seen.push(cells);
      }
      return seen;
    };
    const [witness, seen] = [run(false), run(true)];
    const center = x - (onCanal ? 6 : 0) - 3;
    /** Hors des cases de la flaque. */
    const outside = (cells: Record<string, number>) =>
      Object.fromEntries(Object.entries(cells).filter(([key]) => {
        const [ax, z] = key.split(",").map(Number) as [number, number];
        return Math.abs(ax - center) > 1 || Math.abs(z) > 1;
      }));
    for (let i = 0; i < seen.length; i++) expect([i, outside(seen[i]!)]).toEqual([i, outside(witness[i]!)]);
    expect(seen.at(-1)).toEqual(witness.at(-1));
  });
});

describe("cuve", () => {
  /** Cuve de 3 × 3 sur 3 de haut : fond de canal à y = -1, parois de y = 0 à 2. */
  function tank(filled = 0) {
    const t = make();
    for (let x = -1; x <= 3; x++) for (let z = -1; z <= 3; z++) {
      const inside = x >= 0 && x <= 2 && z >= 0 && z <= 2;
      if (inside) t.set(x, -1, z, t.canal);
      else for (let y = 0; y <= 2; y++) t.set(x, y, z, t.canal);
    }
    t.rest();
    for (let n = 0; n < filled; n++) {
      t.set(n % 3, 0, Math.floor(n / 3), t.water);
      t.rest();
    }
    const inside = () => {
      let sum = 0;
      for (let y = 0; y <= 3; y++) for (let x = 0; x <= 2; x++) for (let z = 0; z <= 2; z++) sum += t.level(x, y, z);
      return sum;
    };
    return { ...t, inside };
  }

  test("posé dans la cuve : 16 de plus, sans flaque", () => {
    const t = tank();
    t.set(1, 0, 1, t.water);
    t.rest();
    expect(t.inside()).toBe(16);
    expect(t.volume()).toBe(16);
  });

  test.each([1, 2, 4, 6])("parois posées autour d'une flaque de %i battements : aucune eau créée", (beats) => {
    const t = make();
    for (let x = 0; x <= 2; x++) for (let z = 0; z <= 2; z++) t.set(x, -1, z, t.canal);
    t.rest();
    t.set(1, 0, 1, t.water);
    t.beat(beats);
    for (let x = -1; x <= 3; x++) for (let z = -1; z <= 3; z++) if (x < 0 || x > 2 || z < 0 || z > 2) t.set(x, 0, z, t.canal);
    t.rest();
    expect(t.volume()).toBeLessThanOrEqual(16);
  });

  test("posé sur l'eau de la cuve : 16 de plus", () => {
    const t = tank(4);
    expect(t.level(1, 0, 1)).toBeGreaterThan(0);
    t.set(1, 0, 1, t.water);
    t.rest();
    expect(t.inside()).toBe(80);
  });

  test.each([0, 1, 4])("tombé de haut dans une cuve qui a %i blocs : 16 de plus, ni plus ni moins", (filled) => {
    const t = tank(filled);
    expect(t.inside()).toBe(16 * filled);
    t.set(1, 6, 1, t.water);
    t.rest();
    expect(t.inside()).toBe(16 * (filled + 1));
    expect(t.volume()).toBe(16 * (filled + 1));
  });
});

test("maillage d'une flaque : une surface par case, sans erreur", () => {
  const t = make();
  t.set(4, 0, 4, t.water);
  t.beat(2);
  const mesh = meshChunk(t.world, t.world.getChunk(0, 0, 0));
  const tops = new Set<string>();
  const positions = mesh.fluid!.positions;
  for (let i = 0; i < positions.length; i += 12) {
    const face = [0, 1, 2, 3].map((v) => [positions[i + v * 3]!, positions[i + v * 3 + 1]!, positions[i + v * 3 + 2]!] as const);
    const xs = face.map((p) => p[0]);
    const zs = face.map((p) => p[2]);
    if (Math.max(...xs) - Math.min(...xs) > 0.5 && Math.max(...zs) - Math.min(...zs) > 0.5) tops.add(`${Math.floor(Math.min(...xs))},${Math.floor(Math.min(...zs))}`);
  }
  for (let x = 3; x <= 5; x++) for (let z = 3; z <= 5; z++) expect(tops.has(`${x},${z}`), `${x},${z}`).toBe(true);
});
