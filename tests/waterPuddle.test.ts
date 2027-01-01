/** Bloc d'eau posé (16/16, sans source) : chute, flaque au total de 16, disparition centre d'abord. */
import { describe, expect, test } from "vitest";
import { AIR, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { meshChunk } from "../src/world/mesher";
import { PUDDLE_CELLS, puddleLevels } from "../src/world/water/puddle";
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
  /** L'eau alimentée vue du dessus, sans les cases remplies par une chute, ni celles qui n'ont pas d'appui. */
  const resting = () => [...world.allEdits()].reduce((sum, { x, y, z, id }) => {
    const under = registry.get(world.getBlock(x, y - 1, z));
    return sum + (isFed(registry.get(id)) && level(x, y + 1, z) === 0 && (under.solid || isFed(under)) && !(isFed(under) && !under.fluid!.source && registry.get(id).fluid!.level === FLUID_LEVELS) ? registry.get(id).fluid!.level : 0);
  }, 0);
  return { registry, world, engine, stone, canal, water, source, set, level, beat, rest, layer, volume, resting };
}

const SIDES = ["1,0", "-1,0", "0,1", "0,-1"];
const CORNERS = ["1,1", "-1,1", "1,-1", "-1,-1"];
const at = (cells: string[], level: number) => Object.fromEntries(cells.map((c) => [c, level]));
const FIRST = { "0,0": 8, ...at(SIDES, 2) };
const FULL = { "0,0": 4, ...at(SIDES, 2), ...at(CORNERS, 1) };
const total = (cells: Record<string, number>) => Object.values(cells).reduce((a, b) => a + b, 0);

test("de une à neuf cases, une flaque étalée totalise 16, sa plus haute case au centre", () => {
  for (let n = 1; n <= 9; n++) {
    const levels = puddleLevels(n);
    expect(levels).toHaveLength(n);
    expect(levels.reduce((x, y) => x + y, 0)).toBe(FLUID_LEVELS);
    expect(Math.max(...levels)).toBe(levels[0]);
  }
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

  test.each([
    ["contre un mur", (x: number) => x >= 1],
    ["dans un angle", (x: number, z: number) => x >= 1 || z >= 1],
    ["dans un couloir", (_x: number, z: number) => z !== 0],
    ["autour d'un pilier", (x: number, z: number) => x === 1 && z === 0],
    ["au fond d'un couloir coudé", (x: number, z: number) => !((z === 0 && x >= 0 && x <= 3) || (x === 3 && z >= 0))],
  ] as [string, (x: number, z: number) => boolean][])("%s : neuf cases reliées, 16 en tout, puis plus rien", (_, wall) => {
    const t = make();
    for (let z = -10; z <= 10; z++) for (let x = -10; x <= 10; x++) if (wall(x, z)) t.set(x, 0, z, t.stone);
    t.set(0, 0, 0, t.water);
    let widest: Record<string, number> = {};
    for (let i = 0; i < 20; i++) {
      t.beat();
      const wet = Object.fromEntries([...t.world.allEdits()].flatMap(({ x, y, z, id }) => (isFed(t.registry.get(id)) ? [[`${x},${z}`, (expect(y).toBe(0), t.registry.get(id).fluid!.level)]] : [])));
      expect(total(wet)).toBeLessThanOrEqual(16);
      if (Object.keys(wet).length >= Object.keys(widest).length && total(wet) === 16) widest = wet;
    }
    expect(Object.keys(widest)).toHaveLength(9);
    // D'un seul tenant autour du bloc posé.
    const reached = new Set(["0,0"]);
    for (const c of reached) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const next = `${Number(c.split(",")[0]) + dx},${Number(c.split(",")[1]) + dz}`;
      if (next in widest) reached.add(next);
    }
    expect(reached.size).toBe(9);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test("enfermé : l'eau remplit les cases qu'elle a", () => {
    const t = make();
    for (const [x, z] of [[2, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1]] as const) t.set(x, 0, z, t.stone);
    t.set(0, 0, 0, t.water);
    t.beat(3);
    expect(total(t.layer())).toBe(16);
    expect(Object.keys(t.layer())).toHaveLength(2);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test("escalier : un front de trois cases le descend jusqu'en bas, sèche derrière lui, puis s'étale sur neuf cases", () => {
    const t = make();
    const steps = 6;
    // Le bloc est posé en haut, à y = 0 ; chaque case vers z > 0 descend d'un bloc.
    for (let z = 1; z <= 12; z++) for (let x = -5; x <= 5; x++) for (let y = -1; y > -1 - Math.min(z, steps); y--) t.set(x, y, z, AIR);
    for (let z = 1; z <= 12; z++) for (let x = -5; x <= 5; x++) t.set(x, -1 - Math.min(z, steps), z, t.stone);
    t.rest();
    t.set(0, 0, 0, t.water);
    const wet = () => [...t.world.allEdits()].filter(({ id }) => isFed(t.registry.get(id)));
    let front = 0;
    let gone = false;
    const full = new Set<string>();
    let flat: Record<string, number> = {};
    for (let i = 0; i < 40; i++) {
      t.beat();
      const cells = wet();
      if (cells.length === 0) break;
      const far = Math.max(...cells.map((c) => c.z));
      expect(far, `battement ${i}`).toBeGreaterThanOrEqual(Math.min(front, steps));
      front = Math.max(front, far);
      // Neuf cases, et au plus la marche qui finit de sécher derrière elles.
      expect(new Set(cells.map((c) => `${c.x},${c.z}`)).size, `battement ${i}`).toBeLessThanOrEqual(PUDDLE_CELLS + 3);
      for (const c of cells) if (c.z > 0) expect(Math.abs(c.x)).toBeLessThanOrEqual(1);
      // Une marche mouillée sur toute sa largeur sèche d'un seul tenant.
      const wide = new Map<string, number>();
      for (const c of cells) if (c.z < steps) wide.set(`${c.y},${c.z}`, (wide.get(`${c.y},${c.z}`) ?? 0) + 1);
      for (const row of full) expect(wide.get(row) ?? 3, `battement ${i}, marche ${row}`).toBe(3);
      for (const [row, n] of wide) if (n === 3) full.add(row);
      const top = cells.some((c) => c.y === 0);
      if (!top) gone = true;
      // Une case sèche ne se remouille pas.
      expect(gone && top).toBe(false);
      if (cells.every((c) => c.y === -steps) && cells.length === 9) flat = Object.fromEntries(cells.map((c) => [`${c.x},${c.z - steps - 1}`, t.registry.get(c.id).fluid!.level]));
    }
    expect(flat).toEqual(FULL);
    expect(t.volume()).toBe(0);
    expect(t.engine.water.activeCount).toBe(0);
  });

  test("escalier en angle avec un pilier : la flaque ne grossit pas, elle sèche toujours derrière son front", () => {
    const t = make();
    // Le haut de l'angle est en (0, 0), sol à y = -1 ; le bloc est posé en (-1, 0).
    for (let z = -12; z <= 14; z++) for (let x = -12; x <= 14; x++) {
      const top = Math.max(-6, -1 - Math.max(0, x, z)) + (x === -1 && z === 2 ? 3 : 0);
      for (let y = top; y >= -7; y--) t.set(x, y, z, t.stone);
      for (let y = top + 1; y <= 3; y++) t.set(x, y, z, AIR);
    }
    t.rest();
    t.set(-1, 0, 0, t.water);
    let most = 0;
    for (let i = 0; i < 40; i++) {
      t.beat();
      const cells = [...t.world.allEdits()].filter(({ id }) => isFed(t.registry.get(id)));
      most = Math.max(most, new Set(cells.map((c) => `${c.x},${c.z}`)).size);
    }
    expect(most).toBeGreaterThan(9);
    expect(most).toBeLessThanOrEqual(18);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  /** Palier : le sol sous x >= 1 est retiré sur `depth` blocs ; un autre sol se trouve dessous. */
  const ledge = (t: ReturnType<typeof make>, depth: number, open: (x: number, z: number) => boolean = (x) => x >= 1) => {
    for (let z = -3; z <= 3; z++)
      for (let x = -3; x <= 3; x++) {
        for (let y = -1; y >= -1 - depth; y--) t.set(x, y, z, open(x, z) && y >= -depth ? AIR : t.stone);
      }
  };

  test.each([1, 2, 6])("palier de %i : toute l'eau passe le bord, puis le carré 3 x 3 en bas", (depth) => {
    const t = make();
    ledge(t, depth);
    t.set(0, 0, 0, t.water);
    let flat: Record<string, number> = {};
    for (let i = 0; i < 12 + 2 * depth; i++) {
      t.beat();
      expect(t.resting(), `battement ${i}`).toBeLessThanOrEqual(16);
      if (i === 0) expect([t.level(1, 0, 0), t.level(1, -1, 0)]).toEqual([2, 0]);
      if (t.volume() === 16 && Object.keys(t.layer(-depth)).length === 9) flat = t.layer(-depth);
    }
    expect(flat).toEqual(Object.fromEntries(Object.entries(FULL).map(([c, l]) => [`${Number(c.split(",")[0]) + 2},${c.split(",")[1]}`, l])));
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test.each([
    ["à l'angle d'un palier", (x: number, z: number) => x >= 1 || z >= 1],
    ["sur un pilier", (x: number, z: number) => x !== 0 || z !== 0],
  ] as const)("%s : l'eau descend de chaque côté ouvert, neuf cases en bas", (_, open) => {
    const t = make();
    ledge(t, 3, open);
    t.set(0, 0, 0, t.water);
    let most = 0;
    for (let i = 0; i < 16; i++) {
      t.beat();
      expect(t.resting(), `battement ${i}`).toBeLessThanOrEqual(16);
      if (Object.keys(t.layer()).length === 0) most = Math.max(most, Object.keys(t.layer(-3)).length);
    }
    expect(most).toBe(9);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test.each([1, 2])("deux bords opposés, couloir surélevé de demi-longueur %i : neuf cases et 16 en tout, des deux côtés ensemble", (half) => {
    const t = make();
    for (let x = -half; x <= half; x++) {
      t.set(x, 0, 0, t.stone);
      for (const z of [-1, 1]) for (let y = 0; y <= 2; y++) t.set(x, y, z, t.stone);
    }
    t.set(0, 1, 0, t.water);
    let most = 0;
    for (let i = 0; i < 20; i++) {
      t.beat();
      expect(t.resting(), `battement ${i}`).toBeLessThanOrEqual(16);
      most = Math.max(most, Object.keys(t.layer()).length);
      expect(Object.keys(t.layer()).length, `battement ${i}`).toBeLessThanOrEqual(9);
    }
    expect(most).toBe(9);
    t.rest();
    expect(t.volume()).toBe(0);
  });

  test("deux blocs voisins au bord : leurs eaux se rejoignent, puis tout disparaît", () => {
    const t = make();
    ledge(t, 4);
    t.set(0, 0, 0, t.water);
    t.set(0, 0, 1, t.water);
    t.beat(2);
    expect([t.level(1, -1, 0), t.level(1, -1, 1)].every((l) => l > 0)).toBe(true);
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

  test("sur le dessus d'une paroi de cuve : la part qui passe à l'intérieur s'ajoute à son volume", () => {
    const t = make();
    for (let x = -1; x <= 2; x++) for (let z = -1; z <= 2; z++) {
      const inside = x >= 0 && x <= 1 && z >= 0 && z <= 1;
      t.set(x, inside ? -1 : 0, z, t.canal);
    }
    t.beat(10);
    t.set(-1, 1, 0, t.water);
    for (let i = 0; i < 12; i++) {
      t.beat();
      expect(t.resting(), `battement ${i}`).toBeLessThanOrEqual(16);
    }
    const inside = () => [0, 1].flatMap((x) => [0, 1].map((z) => t.level(x, 0, z) + t.level(x, 1, z))).reduce((a, b) => a + b, 0);
    t.rest();
    // Une part est allée dedans, le reste a coulé dehors.
    expect(inside()).toBeGreaterThan(0);
    expect(inside()).toBeLessThanOrEqual(16);
    expect(t.volume()).toBe(inside());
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
  const tops = new Set([...mesh.fluid!.cells].flatMap((cell, f) => (mesh.fluid!.normals[f * 12 + 1] === 1 ? [`${cell % 16},${Math.floor(cell / 16) % 16}`] : [])));
  for (let x = 3; x <= 5; x++) for (let z = 3; z <= 5; z++) expect(tops.has(`${x},${z}`), `${x},${z}`).toBe(true);
});
