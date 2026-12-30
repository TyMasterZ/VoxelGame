import { describe, expect, test, vi } from "vitest";
import { parseBlockSpec } from "../src/modding/package";
import { decode, keyOf } from "../src/world/cellKey";
import { AIR, BlockRegistry, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { meshChunk } from "../src/world/mesher";
import { Torus } from "../src/world/torus";
import { isFed } from "../src/world/water/terrain";
import { CUVE_SPEED, distances, FILL_RATE, LEAK_LEVEL } from "../src/world/water/pool";
import { BEAT_STEPS, KEPT_MAX, type WaterLimits } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

vi.setConfig({ testTimeout: 120_000 });

/** Terrain généré : « s » pierre, « c » canal, sinon de l'air. */
/** « w » : une source venue du terrain généré. */
type Shape = (x: number, y: number, z: number) => "s" | "c" | "w" | undefined;

const within = (x: number, z: number, [x0, x1, z0, z1]: readonly number[]) => x >= x0! && x <= x1! && z >= z0! && z <= z1!;
/** Sol plein sous y = 0, avec du canal dans les rectangles [x0, x1, z0, z1]. */
const flat = (...rects: number[][]): Shape => (x, y, z) => (y >= 0 ? undefined : y === -1 && rects.some((r) => within(x, z, r)) ? "c" : "s");
/** Bassin posé sur un sol à y = -1 : fond en canal de (0, 0) à (w − 1, d − 1), bords en canal hauts de `height`. */
const basin = (w: number, d: number, height: (x: number, z: number) => number): Shape => (x, y, z) => {
  const around = within(x, z, [-1, w, -1, d]);
  if (y === -1) return around ? "c" : "s";
  if (y < 0) return "s";
  const wall = around && !within(x, z, [0, w - 1, 0, d - 1]);
  return wall && y >= 0 && y < height(x, z) ? "c" : undefined;
};

/** `count` cuves en ligne le long de x (`rows` rangées), d'intérieur `side` et de `height` couches, à parois communes ; `doors` : un trou au fond au milieu de chaque paroi commune. */
const grid = (count: number, rows: number, side: number, height: number, doors = false): Shape => (x, y, z) => {
  const around = within(x, z, [-1, count * (side + 1) - 1, -1, rows * (side + 1) - 1]);
  if (y === -1) return around ? "c" : "s";
  if (y < 0) return "s";
  const wall = around && ((x + 1) % (side + 1) === 0 || (z + 1) % (side + 1) === 0);
  const inner = x >= 0 && z >= 0 && x < count * (side + 1) - 1 && z < rows * (side + 1) - 1;
  const middle = (v: number) => v % (side + 1) === side >> 1;
  if (doors && y === 0 && wall && inner && (middle(x) || middle(z))) return undefined;
  return wall && y < height ? "c" : undefined;
};

function make(shape: Shape, options: { limits?: Partial<WaterLimits>; torus?: Torus; from?: ReturnType<typeof make> } = {}) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const source = registry.fluidBlock("base:water", "source");
  const world = new World(registry, (chunk) => {
    for (let y = 0; y < CHUNK_SIZE; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) {
      const block = shape(chunk.cx * CHUNK_SIZE + x, chunk.cy * CHUNK_SIZE + y, chunk.cz * CHUNK_SIZE + z);
      if (block) chunk.set(x, y, z, block === "c" ? canal : block === "w" ? source : stone);
    }
  });
  if (options.torus) world.topology = options.torus;
  if (options.from) {
    for (const key of options.from.world.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      world.restoreChunkEdits(cx, cy, cz, options.from.world.chunkEdits(key));
    }
  }
  // Les règles se vérifient à un bilan par battement ; la vitesse des cuves a ses propres tests.
  const engine = new FluidEngine(world, { cuveSpeed: 1, ...options.limits });
  const set = (x: number, y: number, z: number, id: number) => world.setBlock(x, y, z, id);
  const level = (x: number, y: number, z: number) => {
    const def = registry.get(world.getBlock(x, y, z));
    return isFed(def) ? def.fluid!.level : 0;
  };
  /** Toute l'eau alimentée : « x,y,z » → niveau. */
  const snapshot = () => {
    const out = new Map<string, number>();
    for (const { x, y, z, id } of world.allEdits()) {
      const def = registry.get(id);
      if (isFed(def)) out.set(`${x},${y},${z}`, def.fluid!.level);
    }
    return out;
  };
  const beat = (n = 1, viewers?: [number, number, number][]) => {
    for (let i = 0; i < n * BEAT_STEPS; i++) engine.step(2048, viewers);
  };
  /**
   * Jusqu'au repos, atteint en `maxBeats` battements au plus. Un scénario plus long donne sa borne, d'un quart environ au-dessus de la durée
   * mesurée ; `each` est appelé après chaque battement.
   */
  const run = (maxBeats = 500, each?: () => void) => {
    for (let i = 0; i < maxBeats && engine.water.activeCount > 0; i++) {
      beat();
      each?.();
    }
    expect(engine.water.activeCount, `repos en ${maxBeats} battements`).toBe(0);
  };
  /** Comme `run`, en renvoyant l'état après chaque battement. */
  const record = (maxBeats?: number) => {
    const history = [snapshot()];
    run(maxBeats, () => history.push(snapshot()));
    return history;
  };
  return { registry, world, engine, stone, canal, source, set, level, snapshot, beat, run, record };
}

type Sim = ReturnType<typeof make>;

const total = (t: Sim, keep: (x: number, y: number, z: number) => boolean = () => true) =>
  [...t.snapshot()].reduce((sum, [cell, level]) => {
    const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
    return keep(x, y, z) ? sum + level : sum;
  }, 0);

function onlyRises(history: Map<string, number>[]): void {
  for (let i = 1; i < history.length; i++) {
    for (const [cell, level] of history[i - 1]!) expect(history[i]!.get(cell) ?? 0, `battement ${i}, case ${cell}`).toBeGreaterThanOrEqual(level);
  }
}

/**
 * Baisses cumulées de chaque valeur (cuves) au fil des relevés. La tolérance par battement laisse passer un aller-retour sans fin : ces bornes,
 * prises sur la mesure, l'empêchent de grossir.
 */
function sinking() {
  let last: number[] = [];
  const falls: number[] = [];
  return {
    add: (values: number[]) => {
      values.forEach((value, i) => (falls[i] = (falls[i] ?? 0) + Math.max(0, (last[i] ?? 0) - value)));
      last = values;
    },
    /** La plus forte baisse cumulée d'une cuve, et celle de tout le réseau. */
    worst: () => Math.max(0, ...falls),
    total: () => falls.reduce((a, b) => a + b, 0),
  };
}

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
/** Niveaux d'un rectangle de la couche y. */
const levels = (t: Sim, w: number, d: number, y: number) => range(0, d).flatMap((z) => range(0, w).map((x) => t.level(x, y, z)));
/**
 * Le bilan que chaque cuve applique (apports moins pertes, en seizièmes de hauteur), relevé sur les appels qui le suivent ; `beat` fait un
 * battement et oublie le précédent.
 */
function balances(t: Sim) {
  const pools = (t.engine.water as unknown as { pools: any }).pools;
  const nets = new Map<number, number>();
  for (const [name, sign] of [["rise", 1], ["drain", -1]] as const) {
    const apply = pools[name].bind(pools);
    pools[name] = (state: { cuve: { id: number } }, amount: number) => {
      nets.set(state.cuve.id, sign * amount);
      return apply(state, amount);
    };
  }
  return {
    nets,
    beat: (n = 1) => {
      t.beat(n - 1);
      nets.clear();
      t.beat();
    },
  };
}
/** Vérifie qu'un monde rechargé au repos n'écrit rien, puis le renvoie. */
function reloaded(t: Sim, shape: Shape, limits?: Partial<WaterLimits>): Sim {
  const saved = make(shape, { from: t, limits });
  for (let i = 0; i < 100; i++) saved.engine.step();
  expect(saved.engine.drainChanges()).toEqual([]);
  expect(saved.engine.water.activeCount).toBe(0);
  return saved;
}

describe("canal plat", () => {
  /** Canal de 8 × 3 : x de 0 à 7, z de -1 à 1, source au milieu du bord ouest. */
  const shape = flat([0, 7, -1, 1]);

  test("canal de 8 × 3 : la forme exacte, sans baisse pendant l'avancée", () => {
    const t = make(shape);
    t.set(0, 0, 0, t.source);
    onlyRises(t.record());
    // Première et dernière case mouillée de chaque rangée, de z = -8 à 0 ; le sud est symétrique.
    const rows = [[0, 0], [-1, 1], [-2, 2], [-3, 9], [-4, 10], [-4, 11], [-5, 12], [-6, 13], [-7, 14]];
    for (let z = -9; z <= 9; z++) {
      const row = rows[8 - Math.abs(z)];
      const wet = range(-12, 20).filter((x) => t.level(x, 0, z) > 0 || t.world.getBlock(x, 0, z) === t.source);
      expect(wet, `z = ${z}`).toEqual(row ? range(row[0]!, row[1]! + 1) : []);
    }
    expect(range(1, 8).map((x) => t.level(x, 0, 1))).toEqual(range(1, 8).map(() => FLUID_LEVELS));
    expect(range(2, 6).map((z) => t.level(4, 0, z))).toEqual([13, 10, 6, 3]);
    expect(range(8, 15).map((x) => t.level(x, 0, 0))).toEqual([14, 12, 10, 8, 6, 4, 2]);
    reloaded(t, shape);
  });

  test("la région avance d'une case par battement, en front penché de 2/16 par case, au-delà de 7", () => {
    const t = make(flat([0, 19, 0, 0]));
    t.set(0, 0, 0, t.source);
    for (let k = 1; k <= 19; k++) {
      t.beat();
      const front = range(1, k + 2).map((x) => t.level(x, 0, 0));
      expect(front, `battement ${k}`).toEqual(range(1, k + 2).map((x) => Math.max(0, Math.min(FLUID_LEVELS, 2 * (k - x + 1)))));
    }
    t.run();
    expect(range(1, 20).map((x) => t.level(x, 0, 0))).toEqual(range(1, 20).map(() => FLUID_LEVELS));
  });

  test("source décentrée : les axes partent de la source", () => {
    const t = make(flat([0, 6, 0, 6]));
    t.set(1, 0, 2, t.source);
    t.run();
    for (const z of range(0, 7)) for (const x of range(0, 7)) expect(t.level(x, 0, z) === FLUID_LEVELS || (x === 1 && z === 2), `${x},${z}`).toBe(true);
    // Axes : 7 cases au-delà du canal dans la colonne et la rangée de la source, 4 ailleurs.
    expect([t.level(13, 0, 2), t.level(14, 0, 2)]).toEqual([2, 0]);
    expect([t.level(1, 0, -7), t.level(1, 0, -8)]).toEqual([2, 0]);
    expect([t.level(5, 0, -4), t.level(5, 0, -5)]).toEqual([3, 0]);
  });

  test("un obstacle posé sur le canal ne change rien aux sorties", () => {
    const shape = flat([0, 6, 0, 6]);
    const [free, t] = [make(shape), make(shape)];
    // Deux blocs dans le canal, dont un sur son bord, et un sur l'axe.
    for (const [x, z] of [[6, 2], [4, 3], [3, 0]] as const) t.set(x, 0, z, t.stone);
    for (const w of [free, t]) {
      w.set(0, 0, 3, w.source);
      w.run();
    }
    for (const z of range(-10, 17)) for (const x of range(-10, 17)) if (!within(x, z, [0, 6, 0, 6])) expect(t.level(x, 0, z), `${x},${z}`).toBe(free.level(x, 0, z));
  });

  test("canal en L : couvert d'un seul tenant", () => {
    const t = make(flat([0, 11, 0, 1], [10, 11, 0, 11]));
    t.set(0, 0, 0, t.source);
    onlyRises(t.record());
    for (const z of range(2, 12)) expect([t.level(10, 0, z), t.level(11, 0, z)]).toEqual([FLUID_LEVELS, FLUID_LEVELS]);
    expect(t.level(8, 0, 6)).toBe(10); // côté intérieur
  });

  test("source posée sur du naturel près d'un canal : sol ordinaire", () => {
    const [t, plain] = [make(flat([2, 9, -1, 1])), make(flat())];
    for (const w of [t, plain]) {
      w.set(0, 0, 0, w.source);
      w.run();
    }
    expect(t.snapshot()).toEqual(plain.snapshot());
  });

  test("une chute qui arrive sur un canal se comporte comme une source", () => {
    const t = make(shape);
    t.set(0, 6, 0, t.source);
    onlyRises(t.record());
    for (const x of range(1, 8)) expect(t.level(x, 0, 1)).toBe(FLUID_LEVELS);
    expect(t.level(14, 0, 0)).toBe(2);
    expect(t.level(4, 0, 5)).toBe(3);
    t.set(0, 6, 0, AIR);
    t.run();
    expect(t.snapshot()).toEqual(new Map());
  });

  test("source coupée : retrait depuis la source, rien ne reste sur le canal ouvert, puis une source le remplit de même", () => {
    const shape = flat([0, 19, 0, 0]);
    const t = make(shape);
    t.set(0, 0, 0, t.source);
    t.run();
    const whole = t.snapshot();
    t.set(0, 0, 0, AIR);
    t.beat(6);
    // Le bord qui recule a la pente du front : 2/16 par case, une case par battement.
    expect(range(0, 8).map((x) => t.level(x, 0, 0))).toEqual([0, 6, 8, 10, 12, 14, 16, 16]); // la case de la source est vidée avec le bloc
    expect(t.level(15, 0, 0)).toBe(FLUID_LEVELS);
    t.beat(6);
    expect(range(0, 14).map((x) => t.level(x, 0, 0))).toEqual([0, 0, 0, 0, 0, 2, 4, 6, 8, 10, 12, 14, 16, 16]);
    t.run();
    expect(t.snapshot()).toEqual(new Map());
    const saved = reloaded(t, shape);
    saved.set(0, 0, 0, saved.source);
    onlyRises(saved.record());
    expect(saved.snapshot()).toEqual(whole);
  });

  test("coupée pendant l'avancée : rien ne reste", () => {
    const t = make(flat([0, 19, 0, 0]));
    t.set(0, 0, 0, t.source);
    t.beat(5);
    t.set(0, 0, 0, AIR);
    t.run();
    expect(t.snapshot()).toEqual(new Map());
  });

  test("modifications en route : même résultat qu'à froid", () => {
    const shape = flat([0, 11, 0, 2]);
    const [t, cold] = [make(shape), make(shape)];
    t.set(0, 0, 1, t.source);
    t.beat(4);
    t.set(5, 0, 1, t.stone);
    t.set(14, 0, 1, t.stone);
    t.beat(3);
    t.set(11, -1, 2, t.stone); // un bloc de canal retiré du sol
    t.set(5, 0, 1, AIR);
    t.run();
    cold.set(14, 0, 1, cold.stone);
    cold.set(11, -1, 2, cold.stone);
    cold.set(0, 0, 1, cold.source);
    cold.run();
    expect(t.snapshot()).toEqual(cold.snapshot());
  });

  test("tore et bords de chunk : la région et ses sorties les traversent", () => {
    for (const [ox, torus] of [[12, undefined], [28, new Torus(2)]] as const) {
      const t = make((x, y, z) => (y >= 0 ? undefined : y === -1 && z >= 4 && z <= 5 && ((x - ox + 64) % 32) < 8 ? "c" : "s"), { torus });
      t.set(ox, 0, 4, t.source);
      t.run();
      for (const x of range(1, 8)) expect(t.level(ox + x, 0, 5), `${ox} + ${x}`).toBe(FLUID_LEVELS);
      expect(t.level(ox + 14, 0, 4)).toBe(2);
      expect(t.level(ox - 7, 0, 4)).toBe(2);
    }
  });
});

describe("réservoir", () => {
  /** Bassin de 5 × 4, bords de 3 blocs sauf un, haut de 2. */
  const uneven = basin(5, 4, (x, z) => (x === 5 && z === 1 ? 2 : 3));
  const full = (t: Sim, w: number, d: number, heights: number) => {
    for (const y of range(0, heights)) for (const level of levels(t, w, d, y)) expect(level === FLUID_LEVELS || level === 0, `couche ${y}`).toBe(true);
    return range(0, heights).map((y) => levels(t, w, d, y).filter((level) => level > 0).length);
  };

  test("bords inégaux : l'eau monte jusqu'au plus bas, sans déborder", () => {
    const t = make(uneven);
    t.set(0, 0, 0, t.source);
    onlyRises(t.record());
    expect(full(t, 5, 4, 4)).toEqual([19, 20, 0, 0]); // la source tient la place d'une case
    expect(t.snapshot().size).toBe(39); // rien dehors
    reloaded(t, uneven);
  });

  test("depuis la source, un front continu : 6/16 d'un bloc par battement, sans rien créer ni baisser, l'excédent passant à la couche du dessus", () => {
    const t = make(basin(11, 11, () => 3));
    t.set(5, 0, 5, t.source);
    const water = () => total(t) - FLUID_LEVELS;
    t.beat(20);
    const early = water();
    expect(early).toBeGreaterThan(0);
    t.beat(20);
    // Les seizièmes reçus : ni plus, ni beaucoup moins.
    expect(water() - early).toBe(20 * FILL_RATE);
    const ray = range(6, 11).map((x) => t.level(x, 0, 5));
    ray.slice(1).forEach((level, i) => expect(level).toBeLessThanOrEqual(ray[i]!));
    expect(ray[0]).toBeGreaterThan(0);
    onlyRises(t.record(1200));
    for (const y of range(0, 3)) expect(new Set(levels(t, 11, 11, y)), `couche ${y}`).toEqual(y === 0 ? new Set([0, 16]) : new Set([16]));
  });

  test("source coupée : tout le volume reste et la surface s'aplanit, y compris au rechargement", () => {
    for (const beats of [3, 8, 100]) {
      const t = make(uneven);
      t.set(0, 0, 0, t.source);
      t.beat(beats);
      const before = total(t);
      t.set(0, 0, 0, AIR);
      t.run();
      expect(total(t), `${beats}`).toBe(before);
      for (const y of range(0, 3)) {
        const layer = levels(t, 5, 4, y);
        expect(Math.max(...layer) - Math.min(...layer), `${beats}, couche ${y}`).toBeLessThanOrEqual(1);
      }
      const after = t.snapshot();
      expect(reloaded(t, uneven).snapshot()).toEqual(after);
      // Une source revenue termine le remplissage.
      t.set(4, 0, 3, t.source);
      t.run();
      expect(full(t, 5, 4, 3)).toEqual([19, 20, 0]);
    }
  });

  test("rechargement en plein remplissage : il se termine", () => {
    for (const beats of [2, 6, 9]) {
      const t = make(uneven);
      t.set(0, 0, 0, t.source);
      t.beat(beats);
      const saved = make(uneven, { from: t });
      // Quelques battements le temps de retrouver la cuve, puis jusqu'au repos.
      saved.beat(5);
      saved.run();
      expect(full(saved, 5, 4, 3), `${beats}`).toEqual([19, 20, 0]);
    }
  });

  test("percé : il se vide jusqu'au bas du trou, avec un écoulement dehors qui disparaît", () => {
    for (const reload of [false, true]) {
      let t = make(uneven);
      t.set(0, 0, 0, t.source);
      t.run();
      t.set(0, 0, 0, AIR);
      t.run();
      if (reload) t = reloaded(t, uneven);
      t.set(-1, 1, 2, AIR); // trou dans la deuxième couche
      t.beat(3); // la recherche de la brèche prend un pas de plus
      expect(t.level(-2, 1, 2)).toBeGreaterThan(0);
      t.run();
      expect(levels(t, 5, 4, 1)).toEqual(range(0, 20).map(() => 0));
      expect(levels(t, 5, 4, 0)).toEqual(range(0, 20).map(() => FLUID_LEVELS));
      for (const [cell, level] of t.snapshot()) {
        const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
        // Dehors, rien ne reste ; le dessus de l'ancien mur et le trou sont des cases de canal.
        if (!within(x, z, [-1, 5, -1, 4])) expect(level, cell).toBe(0);
        else if (!within(x, z, [0, 4, 0, 3])) expect([y, level], cell).toEqual([1, 2]);
      }
    }
  });

  test("un bloc de terre posé dedans ne le vide pas ; retiré, le reste s'aplanit, sans eau créée", () => {
    const t = make(uneven);
    t.set(0, 0, 0, t.source);
    t.run();
    t.set(0, 0, 0, AIR);
    t.run();
    const whole = total(t);
    t.set(2, 0, 2, t.stone);
    t.set(3, 1, 2, t.stone);
    t.run();
    const left = total(t);
    expect(left).toBeGreaterThanOrEqual(whole - 2 * FLUID_LEVELS);
    const saved = reloaded(t, uneven);
    saved.set(2, 0, 2, AIR);
    saved.set(3, 1, 2, AIR);
    saved.beat(); // le premier pas lit les chunks du journal
    saved.run();
    expect(total(saved)).toBe(left);
    expect(levels(saved, 5, 4, 0)).toEqual(range(0, 20).map(() => FLUID_LEVELS));
  });

  test("une chute qui arrive dedans le remplit comme une source ; coupée, il garde son eau", () => {
    const t = make(uneven);
    t.set(2, 8, 2, t.source);
    t.run();
    expect(full(t, 5, 4, 2)).toEqual([20, 20]);
    expect(t.level(6, 0, 2)).toBe(0);
    t.set(2, 8, 2, AIR);
    t.run();
    expect(t.snapshot().size).toBe(40);
  });

  test("plus de 14 cases de côté : pas une cuve, un canal plat", () => {
    const t = make(basin(15, 4, () => 3));
    t.set(0, 0, 0, t.source);
    t.run();
    expect(full(t, 15, 4, 2)).toEqual([59, 0]);
  });

  test("un creux sous le niveau du fond fait partie du réservoir", () => {
    const shape = basin(5, 4, () => 2);
    const holed: Shape = (x, y, z) => (x === 4 && z === 3 && y === -1 ? undefined : x >= 3 && z >= 2 && y === -2 && within(x, z, [3, 5, 2, 4]) ? "c" : y === -1 && within(x, z, [3, 5, 2, 4]) ? "c" : shape(x, y, z));
    const t = make(holed);
    t.set(0, 0, 0, t.source);
    t.run();
    expect(t.level(4, -1, 3)).toBe(FLUID_LEVELS);
    expect(levels(t, 5, 4, 1)).toEqual(range(0, 20).map(() => FLUID_LEVELS));
    expect(t.level(6, 0, 3)).toBe(0);
  });

  test("un trou creusé dans la terre n'est pas un réservoir", () => {
    const t = make((x, y, z) => (y < 0 && y >= -5 && !(y >= -3 && within(x, z, [0, 4, 0, 4])) ? "s" : undefined));
    t.set(0, -3, 0, t.source);
    t.run();
    expect(levels(t, 5, 5, -2)).toEqual(range(0, 25).map(() => 0));
    expect(t.level(1, -3, 0)).toBe(14);
  });

  test("loin des joueurs : rempli directement", () => {
    const t = make(uneven);
    t.set(0, 0, 0, t.source);
    t.beat(4, [[500, 1, 0]]);
    expect(full(t, 5, 4, 3)).toEqual([19, 20, 0]);
  });

  test("bords relevés ou abaissés en route : même résultat qu'à froid", () => {
    const [t, cold] = [make(uneven), make(uneven)];
    t.set(0, 0, 0, t.source);
    t.run();
    t.set(5, 2, 1, t.canal); // le bord le plus bas est relevé : une couche de plus
    t.run();
    cold.set(5, 2, 1, cold.canal);
    cold.set(0, 0, 0, cold.source);
    cold.run();
    expect(t.snapshot()).toEqual(cold.snapshot());
    expect(full(t, 5, 4, 4)).toEqual([19, 20, 20, 0]);
  });

  test("bords posés en jeu autour d'un canal alimenté : même résultat qu'à froid", () => {
    const shape = flat([0, 4, 0, 3]);
    const [t, cold] = [make(shape), make(basin(5, 4, () => 1))];
    t.set(0, 0, 0, t.source);
    t.run();
    for (let y = 0; y < 1; y++) for (let z = -1; z <= 4; z++) for (let x = -1; x <= 5; x++) if (!within(x, z, [0, 4, 0, 3])) t.set(x, y, z, t.canal);
    t.run();
    cold.set(0, 0, 0, cold.source);
    cold.run();
    for (const z of range(-9, 12)) for (const x of range(-9, 13)) expect(t.level(x, 0, z), `${x},${z}`).toBe(cold.level(x, 0, z));
  });

  test("trou rebouché pendant la vidange : le reste de l'eau demeure", () => {
    const t = make(uneven);
    t.set(0, 0, 0, t.source);
    t.run();
    t.set(0, 0, 0, AIR);
    t.run();
    t.set(-1, 1, 2, AIR);
    t.beat(2);
    t.set(-1, 1, 2, t.canal);
    t.run();
    const left = levels(t, 5, 4, 1);
    expect(left.every((level) => level > 0 && level < FLUID_LEVELS), `${left}`).toBe(true);
    expect([...t.snapshot().keys()].every((cell) => within(Number(cell.split(",")[0]), Number(cell.split(",")[2]), [0, 4, 0, 3]))).toBe(true);
    reloaded(t, uneven);
  });

  test("fond percé : tout le réservoir se vide par le trou", () => {
    // Bassin posé sur une dalle, le vide en dessous jusqu'à un second sol.
    const shape = basin(3, 3, () => 2);
    const t = make((x, y, z) => (y === -4 ? "s" : y < -1 ? undefined : shape(x, y, z)));
    t.set(0, 0, 0, t.source);
    t.run();
    t.set(0, 0, 0, AIR);
    t.run();
    t.set(1, -1, 1, AIR);
    t.run();
    expect(levels(t, 3, 3, 1)).toEqual(range(0, 9).map(() => 0));
    expect(Math.max(...levels(t, 3, 3, 0))).toBeLessThanOrEqual(2);
  });

  test("canal en hauteur sans bords : reconnu ouvert, les sorties tombent", () => {
    const t = make((x, y, z) => (y === -40 ? "s" : y === -1 && within(x, z, [0, 4, 0, 0]) ? "c" : undefined));
    t.set(0, 0, 0, t.source);
    t.beat(16); // le front penché avance, et la recherche descend jusqu'au sol en quelques pas
    expect(t.level(4, 0, 0)).toBe(FLUID_LEVELS);
    expect(t.level(2, 0, 1)).toBe(13);
    expect(t.level(2, -2, 1)).toBe(FLUID_LEVELS);
  });

  test("sur le tore, à cheval sur le bord", () => {
    const shape = basin(5, 4, () => 2);
    const t = make((x, y, z) => shape(x > 16 ? x - 32 : x, y, z > 16 ? z - 32 : z), { torus: new Torus(2) });
    t.set(0, 0, 0, t.source);
    t.run();
    expect(levels(t, 5, 4, 1)).toEqual(range(0, 20).map(() => FLUID_LEVELS));
    expect(t.level(31 - 3, 0, 0)).toBe(0);
  });
});

describe("brèche dans la paroi d'un canal surélevé d'un bloc", () => {
  test("la pente est au-dessus de la chute, comme au bout, et non dans le canal", () => {
    // Sol jusqu'à y = 4, lit en canal à y = 5, parois à y = 6 au-dessus du vide : l'eau tombée s'étale aussi sous les parois.
    const t = make((x, y, z) => {
      if (y >= 0 && y <= 4) return "s";
      if (y === 5 && within(x, z, [0, 12, 7, 9])) return "c";
      return y === 6 && within(x, z, [-1, 12, 6, 10]) && (x === -1 || z === 6 || z === 10) ? "c" : undefined;
    });
    t.set(0, 6, 8, t.source);
    t.run();
    t.set(6, 6, 6, AIR);
    t.run();
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const at = (x: number, z: number) => Math.max(...range(0, f.positions.length / 3)
      .filter((i) => f.normals[i * 3 + 1]! > 0.3 && f.positions[i * 3] === x && f.positions[i * 3 + 2] === z && f.positions[i * 3 + 1]! >= 6)
      .map((i) => f.positions[i * 3 + 1]!)) - 6;
    for (const x of [6, 7]) {
      expect(at(x, 7), "au bord").toBeGreaterThan(0.8);
      expect(at(x, 6), "au-dessus de la chute").toBe(0);
    }
  });
});

describe("bloc retiré d'une cuve alimentée au bilan nul", () => {
  // Bassin à un seul trou dehors, un bloc au-dessus du fond : la source donne 6/16 et le trou en prend autant.
  const walls = basin(5, 5, () => 3);
  const shape: Shape = (x, y, z) => (x === 5 && y === 1 && z === 2 ? undefined : walls(x, y, z));

  test("la case se remplit avec l'eau de la cuve", () => {
    const t = make(shape);
    t.set(2, 0, 2, t.stone);
    t.set(0, 0, 0, t.source);
    t.run();
    // La source l'emporte sur le trou : la cuve monte.
    expect(t.level(2, 1, 2)).toBeGreaterThan(0);
    t.set(2, 0, 2, AIR);
    t.run();
    expect(t.level(2, 0, 2)).toBe(FLUID_LEVELS);
  });
});

describe("cuve alimentée et pas pleine à plusieurs blocs naturels", () => {
  test("elle ne perd au plus que la moitié de sa source, et monte au-dessus de ses pierres", () => {
    // 7 × 5 cuves à pierres dans les parois communes ; la source a trois parois à pierre, qui à 2/16 chacune prenaient tout ce qu'elle donne.
    const walls = grid(7, 5, 3, 5);
    const stone = (x: number, z: number) => (x % 4 === 3 && z % 4 === 1 && x < 27) || (z % 4 === 3 && x % 4 === 1 && z < 19);
    const t = make((x, y, z) => (y >= 1 && y <= 2 && x >= 0 && z >= 0 && stone(x, z) ? "s" : walls(x, y, z)));
    t.set(25, 0, 9, t.source);
    t.run(5300);
    expect(t.level(26, 2, 9)).toBeGreaterThan(0);
  }, 30_000);
});

describe("propriété canal d'un mod", () => {
  test("acceptée sur un bloc solide, refusée sinon", () => {
    expect(parseBlockSpec({ name: "rigole", top: "#aa5533", canal: true }, "test").canal).toBe(true);
    expect(parseBlockSpec({ name: "pierre", top: "#aa5533" }, "test")).not.toHaveProperty("canal");
    expect(() => parseBlockSpec({ name: "rigole", top: "#aa5533", canal: 1 }, "test")).toThrow("booléen");
    expect(() => parseBlockSpec({ name: "rigole", top: "#aa5533", canal: true, solid: false }, "test")).toThrow("solide");
  });

  test("conservée par le registre rejoué dans le Worker", () => {
    const registry = BlockRegistry.fromOps(createDefaultRegistry().exportOps());
    expect(registry.get(registry.require("base:canal")).canal).toBe(true);
  });
});

/** Accès aux files internes, pour vérifier qu'elles restent bornées. */
const internals = (t: Sim) => t.engine.water as unknown as { freed: Set<number>; pools: { cuves: unknown[]; queue: Set<number>; writes: Map<number, number> } };

/** Plus grand nombre de blocs lus en un pas, jusqu'au repos. */
function mostReads(t: Sim, max = 3000): number {
  const getBlock = t.world.getBlock.bind(t.world);
  let reads = 0;
  t.world.getBlock = (x, y, z) => (reads++, getBlock(x, y, z));
  let most = 0;
  for (let i = 0; i < max && t.engine.water.activeCount > 0; i++) {
    reads = 0;
    t.engine.step();
    most = Math.max(most, reads);
  }
  t.world.getBlock = getBlock;
  return most;
}

describe("canal et réservoirs : cas signalés en relecture", () => {
  const even = (w: number, d: number, height = 3) => basin(w, d, () => height);

  test("des blocs changés sans cesse au loin ne figent ni l'eau ni les recherches", () => {
    const big = even(40, 40);
    const t = make((x, y, z) => big(x, y, z) ?? undefined);
    t.set(0, 0, 0, t.source);
    t.set(60, 0, 60, t.stone);
    for (let i = 0; i < 400; i++) {
      t.set(100, 0, 100, i % 2 ? AIR : t.stone);
      t.engine.step();
    }
    expect(t.level(30, 0, 30)).toBe(FLUID_LEVELS);
  });

  test("trop grand avec une source sur un socle : la recherche ne repart pas sans fin", () => {
    const t = make(basin(15, 4, () => 3));
    t.set(2, 0, 2, t.canal);
    t.set(2, 1, 2, t.source);
    t.run();
    expect(internals(t).pools.cuves).toHaveLength(0);
  });

  test("l'état final ne dépend pas de l'ordre entre la source et l'obstacle", () => {
    const shape = flat([0, 3, 0, 1]);
    const [before, after] = [make(shape), make(shape)];
    before.set(2, 0, 2, before.stone);
    before.set(2, 0, 0, before.source);
    before.run();
    after.set(2, 0, 0, after.source);
    after.run();
    after.set(2, 0, 2, after.stone);
    after.run();
    expect(after.snapshot()).toEqual(before.snapshot());
  });

  test("une source placée sous le bord et au-dessus du fond remplit le réservoir", () => {
    const t = make(even(5, 4));
    t.set(0, 2, 0, t.source);
    t.run();
    expect([0, 1, 2].map((y) => levels(t, 5, 4, y).filter((level) => level === FLUID_LEVELS).length)).toEqual([20, 20, 19]);
  });

  test("la recherche de nombreuses cuves reliées est étalée", () => {
    const t = make(grid(5, 1, 14, 15, true));
    t.set(0, 0, 0, t.source);
    let most = 0;
    for (let i = 0; i < 20; i++) {
      const before = internals(t).pools.cuves.length;
      t.engine.step();
      most = Math.max(most, internals(t).pools.cuves.length - before);
    }
    expect(internals(t).pools.cuves).toHaveLength(5);
    expect(most).toBeLessThanOrEqual(2);
  });

  test("le calcul d'une grande région de canal est étalé", () => {
    const t = make(flat([0, 95, 0, 95]));
    t.set(0, 0, 0, t.source);
    expect(mostReads(t, 30)).toBeLessThan(45_000);
  });

  test("un mur ouvert et rebouché en boucle n'entasse pas les recherches", () => {
    const t = make(even(14, 14));
    t.set(0, 0, 0, t.source);
    t.run(2000);
    for (let i = 0; i < 30; i++) {
      t.set(-1, 0, 5, AIR);
      t.engine.step();
      t.set(-1, 0, 5, t.canal);
      t.engine.step();
    }
    expect(internals(t).pools.queue.size).toBeLessThanOrEqual(2 * 14 * 14);
    expect(internals(t).pools.cuves.length).toBeLessThanOrEqual(1);
    t.run();
  });

  test("source ou chute coupée pendant le remplissage : aucune colonne ne reste debout", () => {
    for (const [y, steps] of [[8, 45], [2, 12]] as const) {
      const t = make(even(5, 4));
      t.set(2, y, 2, t.source);
      for (let i = 0; i < steps; i++) t.engine.step();
      t.set(2, y, 2, AIR);
      t.run();
      for (const layer of [1, 2]) {
        const all = levels(t, 5, 4, layer);
        expect(Math.max(...all) - Math.min(...all), `${y}, couche ${layer}`).toBeLessThanOrEqual(1);
      }
      expect(levels(t, 5, 4, 2), `${y}`).toEqual(range(0, 20).map(() => 0));
    }
  });

  test("des blocs posés pendant le remplissage de grandes cuves ne sont jamais écrasés", () => {
    const t = make(grid(3, 1, 14, 3, true));
    t.set(0, 0, 0, t.source);
    const placed: [number, number, number][] = [];
    for (let i = 0; i < 30; i++) {
      t.beat(2);
      placed.push([2 + (i % 10), i % 3, 2 + Math.floor(i / 10)]);
      t.set(...placed[i]!, t.stone);
      t.engine.step();
    }
    t.run(5700);
    for (const cell of placed) expect(t.world.getBlock(...cell)).toBe(t.stone);
  }, 180_000);

  test("les cases libérées gardées en mémoire sont bornées", () => {
    const t = make(flat());
    for (let i = 0; i <= KEPT_MAX; i++) {
      t.set(i % 80, 0, Math.floor(i / 80), t.stone);
      t.set(i % 80, 0, Math.floor(i / 80), AIR);
    }
    expect(internals(t).freed.size).toBe(KEPT_MAX);
  });
});

describe("mur commun percé entre deux réservoirs", () => {
  /** Deux bassins sur un fond à y = -1 (le second peut avoir un autre fond) : A de x = 0 à 3, mur en x = 4, B de x = 5 à 4 + `wide`. */
  const twins = (wide = 4, deeper = 0, height = 2): Shape => (x, y, z) => {
    if (!within(x, z, [-1, 5 + wide, -1, 4])) return y < -1 - deeper ? "s" : undefined;
    const inB = x > 4 && x < 5 + wide && z >= 0 && z <= 3;
    const floor = inB ? -1 - deeper : -1;
    // Parois de B sous le sol de A : en canal aussi.
    if (deeper > 0 && !inB && y < -1 && y >= -1 - deeper && within(x, z, [4, 5 + wide, -1, 4])) return "c";
    if (y < floor) return "s";
    if (y === floor) return "c";
    if (inB) return undefined;
    const wall = x === -1 || x === 4 || x === 5 + wide || z === -1 || z === 4;
    return wall && y < height ? "c" : undefined;
  };
  /** Remplit A avec une source, puis la retire. */
  const filled = (shape: Shape): Sim => {
    const t = make(shape);
    t.set(0, 0, 0, t.source);
    t.run();
    t.set(0, 0, 0, AIR);
    t.run();
    return t;
  };
  const volume = (t: Sim) => [...t.snapshot().values()].reduce((sum, level) => sum + level, 0);
  /** Perce le mur en (4, y, 2) et mène au repos en vérifiant le volume à chaque pas ; renvoie le nombre de battements. */
  const pierce = (t: Sim, y: number): number => {
    const total = volume(t);
    t.set(4, y, 2, AIR);
    let steps = 0;
    while (t.engine.water.activeCount > 0 && steps < 1500) {
      t.engine.step();
      steps++;
      expect(volume(t), `pas ${steps}`).toBe(total);
    }
    expect(t.engine.water.activeCount).toBe(0);
    return steps / BEAT_STEPS;
  };
  const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
  const side = (t: Sim, y: number, from: number, to: number) => range(0, 4).flatMap((z) => range(from, to).map((x) => t.level(x, y, z)));

  test("trou au fond : les deux cuves finissent au même niveau, le reste par seizièmes", () => {
    const shape = twins();
    const t = filled(shape);
    expect(volume(t)).toBe(31 * 16);
    const beats = pierce(t, 0);
    // 496 seizièmes sur 33 cases : 15 partout, une case à 16.
    const bottom = [...side(t, 0, 0, 4), t.level(4, 0, 2), ...side(t, 0, 5, 9)];
    expect(sum(bottom)).toBe(496);
    expect(Math.max(...bottom) - Math.min(...bottom)).toBeLessThanOrEqual(1);
    expect(side(t, 1, 0, 9)).toEqual(range(0, 36).map(() => 0));
    expect(beats).toBeGreaterThanOrEqual(3); // 6/16 par battement
    reloaded(t, shape);
  });

  test("trou en hauteur : la cuve pleine ne descend pas sous le bas du trou", () => {
    const shape = twins();
    const t = filled(shape);
    pierce(t, 1);
    expect(side(t, 0, 0, 4)).toEqual(range(0, 16).map(() => 16));
    expect(side(t, 0, 5, 9)).toEqual(range(0, 16).map(() => 15));
    expect(side(t, 1, 0, 9).every((level) => level === 0)).toBe(true);
    reloaded(t, shape);
  });

  test("cuve voisine plus grande : sous le trou, les niveaux restent différents", () => {
    const t = filled(twins(6));
    pierce(t, 1);
    expect(side(t, 0, 0, 4)).toEqual(range(0, 16).map(() => 16));
    const other = side(t, 0, 5, 11);
    expect(sum(other)).toBe(15 * 16);
    expect(Math.max(...other) - Math.min(...other)).toBeLessThanOrEqual(1);
  });

  test("fond voisin plus bas : il reçoit l'eau jusqu'à son propre niveau", () => {
    const t = filled(twins(4, 2));
    pierce(t, 0);
    expect(side(t, -2, 5, 9)).toEqual(range(0, 16).map(() => 16));
    expect(side(t, -1, 5, 9)).toEqual(range(0, 16).map(() => 15));
    expect(side(t, 0, 0, 9).every((level) => level === 0)).toBe(true);
  });

  test("même résultat d'un trou à l'autre, et loin des joueurs : état final direct", () => {
    const [near, far] = [filled(twins()), filled(twins())];
    pierce(near, 0);
    far.set(4, 0, 2, AIR);
    for (let i = 0; i < 60; i++) far.engine.step(2048, [[500, 1, 0]]);
    expect(far.snapshot()).toEqual(near.snapshot());
  });

  test("rebouché pendant le partage : il s'arrête et chaque cuve garde son eau", () => {
    const shape = twins();
    const t = filled(shape);
    t.set(4, 0, 2, AIR);
    t.beat(4);
    const of = (from: number, to: number) => sum([...side(t, 0, from, to), ...side(t, 1, from, to)]);
    const [a, b] = [of(0, 4), of(5, 9)];
    expect(b).toBeGreaterThan(0);
    t.set(4, 0, 2, t.canal);
    t.run();
    expect([of(0, 4), of(5, 9)]).toEqual([a, b]);
    reloaded(t, shape);
  });

  test("avec une source, les deux cuves se remplissent jusqu'au bord", () => {
    const t = make(twins());
    t.set(0, 0, 0, t.source);
    t.run();
    t.set(4, 0, 2, AIR);
    t.run();
    expect(side(t, 0, 5, 9)).toEqual(range(0, 16).map(() => 16));
    expect(side(t, 1, 5, 9)).toEqual(range(0, 16).map(() => 16));
  });

  test("voisine aux bords plus bas : le surplus déborde, sans alimenter les cuves", () => {
    // A : bords de 3 ; B : bords de 1.
    const uneven: Shape = (x, y, z) => (x > 4 && y >= 1 ? undefined : twins(4, 0, 3)(x, y, z));
    const t = filled(uneven);
    let most = volume(t);
    t.set(4, 0, 2, AIR);
    for (let i = 0; i < 6000 && t.engine.water.activeCount > 0; i++) {
      t.engine.step();
      expect(volume(t), `pas ${i}`).toBeLessThanOrEqual(most);
      most = volume(t);
    }
    expect(t.engine.water.activeCount).toBe(0);
    expect([...side(t, 0, 0, 4), ...side(t, 0, 5, 9)]).toEqual(range(0, 32).map(() => 16));
    reloaded(t, uneven);
  });

  test("trois cuves ouvertes l'une après l'autre", () => {
    const three: Shape = (x, y, z) => {
      if (y < -1) return "s";
      const around = within(x, z, [-1, 14, -1, 4]);
      if (y === -1) return around ? "c" : "s";
      return around && (x === -1 || x === 4 || x === 9 || x === 14 || z === -1 || z === 4) && y < 2 ? "c" : undefined;
    };
    const t = filled(three);
    pierce(t, 0);
    const total = volume(t);
    t.set(9, 0, 1, AIR);
    t.run();
    expect(volume(t)).toBe(total);
    const bottom = [...side(t, 0, 0, 4), ...side(t, 0, 5, 9), ...side(t, 0, 10, 14), t.level(4, 0, 2), t.level(9, 0, 1)];
    expect(Math.max(...bottom) - Math.min(...bottom)).toBeLessThanOrEqual(1);
    reloaded(t, three);
  });
});

/** Deux cuves côte à côte au-dessus du vide : A de x = 0 à `wa` − 1, un mur épais de `thick`, B de `wb` cases ; bords hauts de `h`. */
const pair = (wa: number, wb: number, d: number, h: number, thick = 1): Shape => (x, y, z) => {
  const x2 = wa + thick + wb;
  if (y < -1) return "s";
  if (!within(x, z, [-1, x2, -1, d])) return undefined;
  if (y === -1) return "c";
  return (x === -1 || (x >= wa && x < wa + thick) || x === x2 || z === -1 || z === d) && y < h ? "c" : undefined;
};

/** A rempli par une source, puis celle-ci retirée. */
function poured(shape: Shape): Sim {
  const t = make(shape);
  t.set(0, 0, 0, t.source);
  t.run(1800);
  t.set(0, 0, 0, AIR);
  t.run();
  return t;
}

const steps = (t: Sim, n: number, viewers?: [number, number, number][]) => {
  for (let i = 0; i < n; i++) t.engine.step(2048, viewers);
};

describe("partage entre cuves : changements en cours de route", () => {
  test("un bloc posé pendant la recherche de la brèche ne crée pas d'eau, et le partage finit", () => {
    for (const [h, lost] of [[2, 0], [3, 16]] as const) {
      const t = poured(pair(13, 13, 14, h));
      const before = total(t);
      t.set(13, 0, 2, AIR);
      steps(t, 2);
      t.set(10, 2, 10, t.stone); // au-dessus de l'eau (h = 2), puis dedans (h = 3)
      t.run(1800);
      // Seule l'eau de la case occupée par le bloc disparaît.
      expect(total(t), `h = ${h}`).toBeLessThanOrEqual(before);
      expect(total(t), `h = ${h}`).toBeGreaterThanOrEqual(before - lost);
    }
  });

  test("loin des joueurs, un bloc posé pendant le partage ne garde pas les ajouts sans les retraits", () => {
    const far: [number, number, number][] = [[500, 1, 0]];
    const t = poured(pair(14, 14, 14, 2));
    const before = total(t);
    t.set(14, 0, 2, AIR);
    for (let i = 0; i < 500 && total(t, (x) => x > 14) === 0; i++) steps(t, 1, far);
    t.set(10, 0, 10, t.stone);
    steps(t, 600, far);
    t.run();
    expect(total(t)).toBe(before - 16);
  });

  test("source posée puis retirée pendant un partage : il reprend", () => {
    const t = poured(pair(8, 8, 8, 3));
    t.set(8, 0, 2, AIR);
    steps(t, 15);
    t.set(0, 0, 0, t.source);
    steps(t, 2);
    t.set(0, 0, 0, AIR);
    t.run(650);
    // Au même niveau, au reste en seizièmes près ; seule la place prise par la source, les deux fois, a pu perdre son eau.
    expect(Math.abs(total(t, (x) => x < 8) - total(t, (x) => x > 8))).toBeLessThanOrEqual(FLUID_LEVELS);
    expect(total(t)).toBeGreaterThanOrEqual((8 * 8 * 3 - 2) * FLUID_LEVELS);
  });

  test("mur double : le même résultat quel que soit l'écart entre les deux retraits", () => {
    const results = [0, 1, 2, 3, 8].map((gap) => {
      const t = poured(pair(4, 8, 4, 2, 2));
      t.set(4, 0, 2, AIR);
      steps(t, gap);
      t.set(5, 0, 2, AIR);
      t.run();
      return [total(t, (x) => x < 4), total(t, (x) => x > 5), total(t)];
    });
    for (const result of results) expect(result).toEqual(results[0]);
    expect(results[0]![2]).toBe(496);
    expect(results[0]![1]).toBeGreaterThan(results[0]![0]!);
  });

  test("paroi retirée devant une niche fermée : partage, sans eau créée", () => {
    const t = poured(pair(4, 8, 4, 2, 2));
    t.set(4, 0, 2, AIR);
    t.run();
    expect(total(t)).toBe(496);
  });

  test("fuite rebouchée par un bloc ordinaire : rien ne reste dehors", () => {
    const t = poured(pair(8, 8, 8, 3));
    t.set(-1, 0, 3, AIR);
    steps(t, 8);
    t.set(-1, 0, 3, t.stone);
    t.run(3800);
    expect(total(t, (x) => x < -1)).toBe(0);
  });

  test("seconde brèche vers l'extérieur pendant la recherche de la première : tout se vide, sans eau créée", () => {
    const t = poured(pair(4, 6, 4, 3));
    t.set(4, 0, 2, AIR);
    steps(t, 2);
    t.set(11, 0, 3, AIR);
    t.run();
    expect(total(t)).toBeLessThanOrEqual(5 * 4 * 6 + 64);
    expect(Math.max(...t.snapshot().values())).toBeLessThanOrEqual(2);
  });

  test("source ajoutée au-dessus d'une cuve à moitié pleine : la chute la remplit", () => {
    const shape = basin(5, 4, () => 3);
    const t = make(shape);
    t.set(0, 0, 0, t.source);
    // 90 battements : un peu plus d'une couche et demie, à 6/16 d'un bloc chacun.
    t.beat(90);
    t.set(0, 0, 0, AIR);
    t.run();
    expect(levels(t, 5, 4, 1).every((level) => level > 0)).toBe(true);
    t.set(2, 4, 2, t.source);
    t.run();
    expect(levels(t, 5, 4, 2)).toEqual(range(0, 20).map(() => FLUID_LEVELS));
  });

  test("changements tirés au sort (graine fixe) : pas d'eau créée, rien de figé, état stable et conservé au rechargement", () => {
    let seed = 1;
    const rnd = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    for (let trial = 1; trial <= 60; trial++) {
      seed = trial * 7919;
      rnd(5);
      rnd(5);
      const [wa, wb, d, h, thick] = [2 + rnd(3), 2 + rnd(5), 2 + rnd(3), 1 + rnd(3), 1 + rnd(2)];
      const far = rnd(4) === 0;
      const viewers: [number, number, number][] | undefined = far ? [[500, 1, 0]] : undefined;
      const [x2, xb] = [wa + thick + wb, wa + thick];
      const shape = pair(wa, wb, d, h, thick);
      const t = poured(shape);
      const inside = (x: number, z: number) => x >= 0 && x < x2 && z >= 0 && z < d;
      const water = () => total(t, (x, y, z) => y >= 0 && inside(x, z));
      let allowed = water();
      const placed = new Set<string>();
      /** Comme en jeu : un bloc se pose dans l'air ou dans l'eau, et l'eau ne se casse pas. */
      const put = (x: number, y: number, z: number, id: number) => {
        const old = t.world.getBlock(x, y, z);
        const fluid = t.registry.get(old).fluid;
        if (old === id || (id === AIR ? fluid && !fluid.source : old !== AIR && !fluid)) return;
        if (id === AIR && old !== t.canal && placed.delete(`${x},${y},${z}`)) allowed += FLUID_LEVELS;
        if (id !== AIR && y >= 0 && inside(x, z) && !(x >= wa && x < xb)) placed.add(`${x},${y},${z}`);
        t.set(x, y, z, id);
      };
      const run = (n: number) => {
        for (let i = 0; i < n; i++) {
          t.engine.step(2048, viewers);
          // Une paroi extérieure ouverte ne fait que perdre : le contrôle vaut aussi.
          expect(water(), `essai ${trial}`).toBeLessThanOrEqual(allowed);
        }
      };
      put(wa + rnd(thick), rnd(h), rnd(d), AIR);
      if (thick === 2) {
        run(rnd(10));
        put(xb - 1, 0, rnd(d), AIR);
      }
      for (let op = 0, n = 1 + rnd(9); op < n; op++) {
        run(rnd(3) === 0 ? rnd(4) : rnd(2) ? rnd(25) : rnd(200));
        const k = rnd(12);
        const [x, y, z] = [rnd(x2 + 2) - 1, rnd(h + 1), rnd(d + 2) - 1];
        if (k < 2) put(x, y, z, t.stone);
        else if (k < 3) put(x, y, z, t.canal);
        else if (k < 5) put(wa + rnd(thick), rnd(h), rnd(d), AIR);
        else if (k < 6) put(wa + rnd(thick), rnd(h), rnd(d), rnd(2) ? t.canal : t.stone);
        else if (k < 10 && placed.size > 0) {
          const [a, b, c] = [...placed][rnd(placed.size)]!.split(",").map(Number) as [number, number, number];
          put(a, b, c, AIR);
        } else put(x, y, z, AIR);
      }
      t.run();
      const rest = t.snapshot();
      steps(t, 100);
      expect(t.snapshot(), `essai ${trial}`).toEqual(rest);
      const saved = make(shape, { from: t });
      // Quelques battements le temps de retrouver la cuve, puis jusqu'au repos.
      saved.beat(5);
      saved.run();
      expect(saved.snapshot(), `essai ${trial}`).toEqual(rest);
    }
  }, 60_000);
});

describe("cuves : bilan des vitesses", () => {
  /** Cuve de 3 × 3 et 5 couches, bords ouverts par `holes` : colonnes de paroi percées à la couche `y`. */
  const small = basin(3, 3, () => 5);
  const DOORS = [[-1, 1], [3, 1]] as const;
  /** Remplie puis la source retirée ou gardée, `doors` ouvertures à la couche 1. */
  function opened(doors: number, keep: boolean, block: "air" | "stone" = "air"): Sim {
    const t = make(small);
    t.set(1, 0, 1, t.source);
    t.run();
    if (!keep) {
      t.set(1, 0, 1, AIR);
      t.run();
    }
    for (const [x, z] of DOORS.slice(0, doors)) t.set(x, 1, z, block === "air" ? AIR : t.stone);
    return t;
  }
  /** Plus haute case d'eau de la cuve, en seizièmes depuis le fond. */
  const surface = (t: Sim) => Math.max(0, ...range(0, 5).flatMap((y) => levels(t, 3, 3, y).map((level) => (level ? 16 * y + level : 0))));

  /** Seizièmes d'eau dans la cuve. */
  const water = (t: Sim) => range(0, 5).flatMap((y) => levels(t, 3, 3, y)).reduce((a, b) => a + b, 0);

  test("cuve plus pleine : un trou retire 3/16 par battement jusqu'à son bas, deux trous 6/16", () => {
    for (const [doors, rate] of [[1, 3], [2, 6]] as const) {
      const t = opened(doors, false);
      t.beat(2);
      const before = water(t);
      t.beat();
      expect(before - water(t), `${doors} trou(s)`).toBe(rate);
      t.run();
      expect(surface(t)).toBe(16);
      expect(t.level(-2, 1, 1)).toBe(0);
    }
  });

  test("avec une source : un trou tient la cuve pleine ; deux la font redescendre, puis elle tient sans aller-retour", () => {
    // Deux trous : un bilan de -6/16 d'un bloc une fois, puis 6 entrent et 6 sortent.
    for (const [doors, missing] of [[1, 0], [2, 6]] as const) {
      const full = water(opened(0, true));
      const t = opened(doors, true);
      t.beat(60);
      expect(water(t), `${doors} trou(s)`).toBe(full - missing);
      for (let beat = 0; beat < 30; beat++) {
        t.beat();
        expect(water(t), `${doors} trou(s), battement ${beat}`).toBe(full - missing);
      }
      expect(t.level(-2, 1, 1)).toBeGreaterThan(0);
    }
  });

  test("bloc naturel vers l'extérieur : 1/16 par battement sous le plein, et un filet de 4/16 sur 2 cases", () => {
    const high = opened(1, false, "stone");
    high.beat(2);
    const held = () => range(0, 5).flatMap((y) => levels(high, 3, 3, y)).reduce((a, b) => a + b, 0);
    const before = held();
    high.beat();
    // Un seizième d'un seul bloc.
    expect(before - held()).toBe(1);
    high.run(700);
    expect(surface(high)).toBe(16);
    // Au niveau du sol, le filet se voit : 8/16 au pied du bloc, sur 4 cases.
    const low = opened(0, false);
    low.set(-1, 0, 1, low.stone);
    low.beat(6);
    expect(range(2, 7).map((d) => low.level(-d, 0, 1))).toEqual([4, 2, 0, 0, 0]);
    // Fuite au fond : la cuve se vide entièrement.
    low.run(900);
    expect(surface(low)).toBe(0);
    expect(low.level(-2, 0, 1)).toBe(0);
  });

  test("un bloc naturel posé au milieu de la cuve n'est pas une ouverture", () => {
    const t = make(small);
    t.set(1, 0, 1, t.stone);
    t.set(0, 0, 0, t.source);
    t.run();
    expect(surface(t)).toBe(80);
  });

  test("bloc naturel vers une autre cuve : -2 à l'amont, le même volume à l'aval, jusqu'à l'égalité", () => {
    const shape = pair(3, 3, 3, 5);
    const t = make(shape);
    for (const y of range(0, 5)) for (const z of range(0, 3)) for (const x of range(0, 3)) t.set(x, y, z, t.stone);
    for (const y of range(0, 2)) for (const z of range(0, 3)) for (const x of range(0, 3)) t.set(x, y, z, AIR);
    const inA = (x: number) => x < 3;
    const inB = (x: number) => x > 3;
    t.set(1, 4, 1, AIR);
    t.set(1, 0, 1, t.source);
    t.run();
    t.set(1, 0, 1, AIR);
    t.run();
    const [a, b] = [total(t, inA), total(t, inB)];
    expect(b).toBe(0);
    t.set(3, 0, 1, t.stone);
    t.beat(3);
    expect(total(t, inB)).toBeGreaterThan(0);
    expect(a - total(t, inA)).toBe(total(t, inB));
    t.run();
    expect(total(t, inA) + total(t, inB)).toBe(a);
    expect(Math.abs(total(t, inA) - total(t, inB))).toBeLessThanOrEqual(FLUID_LEVELS);
    reloaded(t, shape);
  });
});

describe("cuves reliées avec une source", () => {
  /** Battements auxquels chaque cuve reçoit sa première eau et devient pleine, le long d'une chaîne. */
  function chain(count: number, side: number, height: number) {
    const t = make(grid(count, 1, side, height, true));
    t.set(side >> 1, 0, side >> 1, t.source);
    const of = (i: number) => {
      let sum = 0;
      for (const y of range(0, height)) for (const z of range(0, side)) for (const x of range(0, side)) sum += t.level(i * (side + 1) + x, y, z);
      return sum;
    };
    const cells = side * side * height * FLUID_LEVELS - FLUID_LEVELS; // la source et les trous de paroi à part
    const first: number[] = [];
    const full: number[] = [];
    for (let beat = 1; beat <= 8000 && full.filter((v) => v !== undefined).length < count; beat++) {
      t.beat();
      for (let i = 0; i < count; i++) {
        const water = of(i);
        if (water > 0) first[i] ??= beat;
        if (water >= (i === 0 ? cells : cells + FLUID_LEVELS)) full[i] ??= beat;
      }
    }
    return { t, first, full };
  }

  test("7 petites cuves : mouillées et pleines dans l'ordre", () => {
    const { t, first, full } = chain(7, 3, 5);
    for (let i = 1; i < 7; i++) {
      expect(first[i]!, `cuve ${i + 1}`).toBeGreaterThanOrEqual(first[i - 1]!);
      expect(full[i]!, `cuve ${i + 1}`).toBeGreaterThanOrEqual(full[i - 1]!);
    }
    // La deuxième démarre avant que la première soit pleine, à la moitié de sa vitesse.
    expect(first[1]!).toBeLessThan(full[0]!);
    t.run();
  });

  test("la cuve aval monte de 3/16 tant que l'amont se remplit, puis de 6/16", () => {
    const t = make(grid(2, 1, 3, 5, true));
    t.set(1, 0, 1, t.source);
    const water = () => range(0, 5).reduce((sum, y) => sum + range(0, 3).reduce((row, z) => row + range(4, 7).reduce((line, x) => line + t.level(x, y, z), 0), 0), 0);
    const rises: number[] = [];
    for (let beat = 0; beat < 600 && water() < 45 * FLUID_LEVELS; beat++) {
      const before = water();
      t.beat();
      if (water() > before) rises.push(water() - before);
    }
    expect(water()).toBe(45 * FLUID_LEVELS);
    expect(rises).toContain(3);
    expect(rises).toContain(6);
    expect(Math.max(...rises.slice(1, -1))).toBeLessThanOrEqual(6);
  });

  test("grille à plusieurs chemins : tout se remplit, sans écriture au repos ensuite", () => {
    const shape = grid(3, 3, 3, 3, true);
    const t = make(shape);
    t.set(1, 0, 1, t.source);
    t.run(850);
    for (const z of range(0, 11)) for (const x of range(0, 11)) if (x % 4 !== 3 && z % 4 !== 3) for (const y of range(0, 3)) expect(t.level(x, y, z) || (x === 1 && z === 1 && y === 0 ? 16 : 0), `${x},${y},${z}`).toBe(16);
    reloaded(t, shape);
  });

  test("bloc naturel à chaque porte d'une grille : les cuves finissent toutes pleines", () => {
    const t = make(grid(3, 3, 3, 3, true));
    for (let z = 0; z < 11; z++) for (let x = 0; x < 11; x++) if ((x % 4 === 3 && z % 4 === 1) || (z % 4 === 3 && x % 4 === 1)) t.set(x, 0, z, t.stone);
    t.set(1, 0, 1, t.source);
    t.run(1150);
    for (const [x, z] of [[9, 9], [5, 5], [1, 9]] as const) expect(t.level(x, 2, z), `${x},${z}`).toBe(FLUID_LEVELS);
  });
});

describe("trou de plus d'une case de large", () => {
  /** Deux cuves de 5 × 5, un trou de 2 cases de large au fond de la paroi commune. */
  const wide: Shape = (x, y, z) => (y === 0 && x === 5 && (z === 1 || z === 2) ? undefined : grid(2, 1, 5, 4)(x, y, z));
  const fill = (holes: "reunis" | "separes", beats: number) => {
    const t = make(wide, { limits: { holes } });
    t.set(0, 0, 0, t.source);
    t.beat(beats);
    return t;
  };

  test("A, réunies : une seule cuve ; B, séparées : chaque colonne apporte 3/16 à l'aval tant que l'amont n'est pas plein", () => {
    const [joined, apart] = [fill("reunis", 60), fill("separes", 60)];
    const cuves = (t: Sim) => internals(t).pools.cuves.length;
    expect([cuves(joined), cuves(apart)]).toEqual([1, 2]);
    expect(total(apart, (x) => x > 5)).not.toBe(total(joined, (x) => x > 5));
    const before = total(apart, (x) => x > 5);
    apart.beat();
    expect(total(apart, (x) => x > 5) - before).toBe(3);
    for (const t of [joined, apart]) {
      t.run();
      expect(t.level(10, 3, 4)).toBe(FLUID_LEVELS);
    }
  });

  test("vers l'extérieur : un trou large compte une fois en A, deux fois en B", () => {
    const shape = basin(5, 5, () => 3);
    for (const [holes, rate] of [["reunis", 3], ["separes", 6]] as const) {
      const t = make(shape, { limits: { holes } });
      t.set(0, 0, 0, t.source);
      t.run();
      t.set(0, 0, 0, AIR);
      t.run();
      t.set(-1, 1, 1, AIR);
      t.set(-1, 1, 2, AIR);
      t.beat(2);
      const before = total(t, (x) => x >= 0 && x < 5);
      t.beat();
      const lost = before - total(t, (x) => x >= 0 && x < 5);
      // Un battement : exactement le débit, en seizièmes d'un bloc.
      expect(lost, holes).toBe(rate);
    }
  });

  test("réunies au-delà de 14 cases : un canal plat", () => {
    const shape: Shape = (x, y, z) => (y === 0 && x === 9 && (z === 1 || z === 2) ? undefined : grid(2, 1, 9, 3)(x, y, z));
    const t = make(shape);
    t.set(0, 0, 0, t.source);
    t.run();
    expect(t.level(18, 0, 8)).toBe(FLUID_LEVELS);
    expect(t.level(18, 1, 8)).toBe(0);
  });
});

describe("cuves : changements tirés au sort", () => {
  test("graine fixe, sans source : le volume ne change pas quand des portes s'ouvrent et se ferment, et l'état final est stable", () => {
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const shape = grid(3, 2, 3, 3);
    const t = make(shape);
    for (const [x, z] of [[1, 1], [9, 5]] as const) {
      t.set(x, 0, z, t.source);
      t.run();
      t.set(x, 0, z, AIR);
      t.run();
    }
    const before = total(t);
    const doors = [[3, 1], [7, 1], [3, 5], [7, 5], [1, 3], [5, 3], [9, 3]] as const;
    for (let i = 0; i < 40; i++) {
      const [x, z] = doors[rnd(doors.length)]!;
      const y = rnd(3);
      t.set(x, y, z, t.world.getBlock(x, y, z) === t.canal ? AIR : t.canal);
      for (let n = rnd(30); n > 0; n--) t.engine.step();
    }
    t.run();
    // Un bloc de canal posé sur de l'eau la détruit : jamais d'eau créée.
    expect(total(t)).toBeLessThanOrEqual(before);
    expect(total(t)).toBeGreaterThan(before / 2);
    const rest = t.snapshot();
    steps(t, 100);
    expect(t.snapshot()).toEqual(rest);
    reloaded(t, shape);
  });
});

describe("canal plat de plus de cases qu'une source n'en couvre", () => {
  const limits = { canal: 12 };
  /** Canal d'une case de large, de x = 0 à 59. */
  const line = flat([0, 59, 0, 0]);
  const at = (t: Sim, from: number, to: number) => range(from, to).map((x) => t.level(x, 0, 0));
  const poured = (shape: Shape, ...sources: [number, number][]) => {
    const t = make(shape, { limits });
    for (const [x, z] of sources) t.set(x, 0, z, t.source);
    t.run();
    return t;
  };

  test("couvre les plus proches de la source, puis finit en pente sur 7 cases", () => {
    const t = poured(line, [0, 0]);
    // La source et 11 cases à 16/16, puis 14, 12… 2 ; dehors, la pente continue au lieu de repartir à 16/16.
    expect(at(t, 1, 12)).toEqual(range(0, 11).map(() => FLUID_LEVELS));
    expect(at(t, 12, 20)).toEqual([14, 12, 10, 8, 6, 4, 2, 0]);
    expect(t.level(30, 0, 0)).toBe(0);
    expect(t.level(15, 0, 1)).toBe(6);
    reloaded(t, line, limits);
  });

  test("même résultat quel que soit l'ordre de pose et la case demandée en premier ; deux sources éloignées", () => {
    const first = poured(line, [2, 0], [40, 0]);
    const second = poured(line, [40, 0], [2, 0]);
    const third = make(line, { limits });
    third.set(55, 0, 0, third.stone);
    third.set(55, 0, 0, AIR);
    third.set(40, 0, 0, third.source);
    third.run();
    third.set(2, 0, 0, third.source);
    third.run();
    for (const t of [second, third]) expect(t.snapshot()).toEqual(first.snapshot());
    // La source en 2 couvre 0 à 11, celle en 40 couvre 35 à 46 ; la pente suit chacune, rien entre les deux.
    expect([first.level(13, 0, 0), first.level(21, 0, 0), first.level(29, 0, 0), first.level(40, 0, 0) || FLUID_LEVELS, first.level(51, 0, 0)]).toEqual([12, 0, 4, FLUID_LEVELS, 6]);
    // Deux parties qui se rejoignent : la plus haute valeur gagne.
    expect(range(11, 19).map((x) => poured(line, [2, 0], [24, 0]).level(x, 0, 0))).toEqual([FLUID_LEVELS, 14, 12, 10, 8, 10, 12, 14]);
    reloaded(first, line, limits);
  });

  test("obstacle posé puis retiré : seul ce qui change est réécrit, et le même état revient", () => {
    const t = poured(line, [0, 0]);
    const whole = t.snapshot();
    t.engine.drainChanges();
    t.set(6, 0, 0, t.stone);
    t.run();
    expect(at(t, 1, 6)).toEqual(range(0, 5).map(() => FLUID_LEVELS));
    expect(at(t, 7, 20)).toEqual(range(0, 13).map(() => 0));
    t.engine.drainChanges();
    t.set(6, 0, 0, AIR);
    t.run();
    expect(t.snapshot()).toEqual(whole);
    expect(t.engine.drainChanges().every((c) => c.x >= 6)).toBe(true);
  });

  test("bord du canal dans la pente : elle continue dehors, sans repartir à 16/16 ; source coupée : rien ne reste", () => {
    const shape = flat([0, 14, 0, 0]);
    const t = poured(shape, [0, 0]);
    expect(at(t, 12, 20)).toEqual([14, 12, 10, 8, 6, 4, 2, 0]);
    expect(t.level(13, 0, 1)).toBe(10);
    expect(t.level(16, 0, 1)).toBe(4);
    t.set(0, 0, 0, AIR);
    t.run();
    expect(t.snapshot()).toEqual(new Map());
    reloaded(t, shape, limits);
  });
});

/** Eau d'un pavé de 8 couches. */
const sum = (t: Sim, x0: number, x1: number, z0: number, z1: number, height = 8) =>
  range(0, height).reduce((total, y) => total + range(z0, z1).reduce((row, z) => row + range(x0, x1).reduce((cells, x) => cells + t.level(x, y, z), 0), 0), 0);

describe("cuves : eau sortie, ouvertures et calcul", () => {
  /** Cuve de 8 × 8 et 4 couches remplie, puis sa source retirée. */
  const tank = grid(1, 1, 8, 4);
  const filled = (shape: Shape = tank) => poured(shape);
  const water = (t: Sim) => sum(t, 0, 8, 0, 8);
  /** Volume après chaque battement ; il ne doit jamais augmenter. */
  const falls = (t: Sim, beats: number) => {
    const history = [water(t)];
    for (let i = 0; i < beats; i++) {
      t.beat();
      history.push(water(t));
      expect(history.at(-1)!, `battement ${i}`).toBeLessThanOrEqual(history.at(-2)!);
    }
    return history;
  };

  test("l'eau sortie d'une cuve n'y revient pas par une ouverture : deux trous sur un sol de plain-pied", () => {
    for (const ys of [[0, 1], [0, 2]]) {
      const t = filled();
      for (const y of ys) t.set(-1, y, 3, AIR);
      falls(t, 80);
      t.run(1600);
      expect(water(t), ys.join()).toBeLessThanOrEqual(64 * 2);
    }
  });

  test("ni par une boucle entre deux cuves", () => {
    const shape = grid(2, 1, 4, 4, true);
    const t = make(shape);
    t.set(0, 0, 0, t.source);
    t.run();
    t.set(0, 0, 0, AIR);
    t.run();
    for (const x of [1, 6]) {
      t.set(x, 0, -1, AIR);
      t.set(x, 2, -1, AIR);
    }
    let before = sum(t, 0, 9, 0, 4);
    for (let i = 0; i < 200; i++) {
      t.beat();
      const now = sum(t, 0, 9, 0, 4);
      expect(now).toBeLessThanOrEqual(before);
      before = now;
    }
    t.run();
    expect(sum(t, 0, 9, 0, 4)).toBeLessThanOrEqual(33 * 2);
  });

  test("une ouverture ne vide pas sous son bas, même quand la surface penche", () => {
    const shape: Shape = (x, y, z) => {
      if (!within(x, z, [-1, 9, -1, 4])) return y < -1 ? "s" : undefined;
      if (y === -1) return "c";
      if (y < -1) return "s";
      return (x === -1 || x === 4 || x === 9 || z === -1 || z === 4) && y < 4 ? "c" : undefined;
    };
    for (const ys of [[3], [2, 3], [1, 2, 3]]) {
      const t = poured(shape);
      for (const y of ys) t.set(9, y, 2, AIR);
      t.run();
      const before = sum(t, 0, 4, 0, 4);
      t.set(4, 0, 2, AIR);
      t.run();
      // Rien ne sort par l'échancrure de la seconde cuve.
      expect(sum(t, 0, 10, 0, 4), ys.join()).toBe(before);
      expect(sum(t, 10, 20, 0, 8), ys.join()).toBe(0);
    }
  });

  test("deux trous d'une même colonne séparés par du canal comptent deux fois, un trou haut une fois", () => {
    for (const [ys, rate] of [[[0, 2], 6], [[0, 1], 3]] as const) {
      const t = filled(grid(1, 1, 3, 4));
      for (const y of ys) t.set(-1, y, 1, AIR);
      t.beat(2);
      const volume = () => range(0, 4).flatMap((y) => levels(t, 3, 3, y)).reduce((a, b) => a + b, 0);
      const before = volume();
      t.beat();
      expect(before - volume(), ys.join()).toBe(rate);
    }
  });

  test("entre cuves à source, l'eau passe de la plus haute à la plus basse", () => {
    const t = make(grid(2, 1, 6, 3));
    t.set(8, 0, 1, t.source);
    t.run();
    t.set(0, 0, 1, t.source);
    t.run();
    t.set(-1, 0, 2, AIR);
    t.set(2, 0, -1, AIR);
    t.set(6, 0, 2, AIR);
    t.beat(400);
    const held = sum(t, 0, 6, 0, 6);
    t.beat(20);
    expect(sum(t, 0, 6, 0, 6)).toBe(held);
    // Deux trous dehors (-12) et les apports de la source et de la voisine (+12) : A ne descend pas jusqu'au trou.
    expect(held).toBeGreaterThan(36 * 16);
  });

  test("une source du terrain généré s'éveille quand une cuve reliée change, même loin d'elle et au-dessus d'elle", () => {
    const base = grid(3, 1, 3, 3);
    /** Source du terrain dans la première cuve, et trous en hauteur déjà là dans les parois `walls`. */
    const shape = (...walls: number[]): Shape => (x, y, z) =>
      x === 1 && y === 0 && z === 1 ? "w" : walls.includes(x) && y === 1 && z === 1 ? undefined : base(x, y, z);
    // Vanne retirée contre la cuve de la source, puis bloc posé dans la cuve la plus éloignée, déjà reliée.
    for (const [walls, x, y, air] of [[[7], 3, 1, true], [[3, 7], 9, 2, false]] as const) {
      const t = make(shape(...walls));
      t.beat(5);
      expect(t.level(0, 0, 0)).toBe(0);
      t.set(x, y, 1, air ? AIR : t.stone);
      t.run();
      expect(t.level(0, 2, 0), `x=${x}`).toBe(FLUID_LEVELS);
      expect(t.level(10, 0, 0), `x=${x}`).toBe(FLUID_LEVELS);
    }
  });

  test("la fuite par un bloc naturel va à 2 cases, au sol comme au pied d'une chute", () => {
    const low = make(grid(1, 1, 3, 3));
    low.set(1, 0, 1, low.source);
    low.run();
    low.set(-1, 0, 1, low.stone);
    low.beat(6);
    expect(range(2, 6).map((d) => low.level(-d, 0, 1))).toEqual([4, 2, 0, 0]);
    const high = make(grid(1, 1, 3, 3));
    high.set(1, 0, 1, high.source);
    high.run();
    high.set(-1, 1, 1, high.stone);
    high.beat(6);
    // Contre le bloc, la chute reste un filet : 4/16 à son pied contre la paroi, puis 2/16.
    expect(high.level(-2, 1, 1)).toBe(4);
    expect(range(2, 6).map((d) => high.level(-d, 0, 1))).toEqual([4, 2, 0, 0]);
    // Un trou ouvert qui tombe au même endroit l'emporte.
    high.set(-1, 2, 1, AIR);
    // La source ne tient pas les deux pertes : le trou coule le temps que la surface passe sous lui.
    let most = 0;
    for (let i = 0; i < 12; i++) {
      high.beat();
      most = Math.max(most, high.level(-4, 0, 1));
    }
    expect(most).toBeGreaterThan(2);
  });

  test("la recherche d'une grande cuve s'étale sur plusieurs pas", () => {
    const t = make(grid(1, 1, 14, 15));
    t.set(0, 0, 0, t.source);
    t.engine.step();
    expect(internals(t).pools.cuves).toHaveLength(0);
    let steps = 1;
    while (internals(t).pools.cuves.length === 0 && steps < 40) {
      t.engine.step();
      steps++;
    }
    expect(internals(t).pools.cuves).toHaveLength(1);
    expect(steps).toBeGreaterThanOrEqual(3);
  });

  test("une eau lointaine avance pendant que des cuves changent sans cesse", () => {
    const tanks = grid(5, 1, 14, 15, true);
    const shape: Shape = (x, y, z) => (y === -1 && within(x, z, [-12, 90, 50, 70]) ? "s" : tanks(x, y, z));
    const reached = (changing: boolean) => {
      const t = make(shape);
      t.set(0, 0, 0, t.source);
      for (let i = 0; i < 40; i++) t.engine.step();
      t.set(10, 0, 60, t.source);
      for (let i = 0; i < 100; i++) {
        if (changing) t.set(5, 3, 5, i % 2 ? AIR : t.stone);
        t.engine.step();
        if (t.level(17, 0, 60) > 0) return i;
      }
      return 100;
    };
    expect(reached(true)).toBeLessThanOrEqual(reached(false) + 2);
  });

  test("un bloc changé loin des cuves ne termine pas leur battement d'un coup", () => {
    const t = make(grid(7, 1, 14, 15, true));
    const pools = internals(t).pools as unknown as { work?: unknown };
    t.set(0, 0, 0, t.source);
    let steps = 0;
    while (internals(t).pools.cuves.length < 7 && steps++ < 2000) t.engine.step();
    // Sans mesure gardée, chaque cuve coûte toutes ses cases : le battement tient sur plusieurs pas.
    for (const cuve of internals(t).pools.cuves as unknown as { measure?: unknown }[]) cuve.measure = undefined;
    while (!pools.work && steps++ < 4000) {
      for (const cuve of internals(t).pools.cuves as unknown as { measure?: unknown }[]) cuve.measure = undefined;
      t.engine.step();
    }
    expect(pools.work).toBeDefined();
    t.set(200, 0, 200, t.stone);
    expect(pools.work).toBeDefined();
  });

  test("un bloc de canal au milieu d'une colonne ne fait perdre aucune autre eau", () => {
    const t = make(grid(1, 1, 3, 4));
    t.set(0, 0, 0, t.source);
    t.run();
    t.set(0, 0, 0, AIR);
    t.run();
    const before = sum(t, 0, 3, 0, 3);
    const around = [[0, 1], [2, 1], [1, 0], [1, 2]] as const;
    const covered = around.reduce((most, [x, z]) => most + t.level(x, 1, z), 0);
    for (const [x, z] of around) t.set(x, 1, z, t.canal);
    t.run();
    expect(sum(t, 0, 3, 0, 3)).toBe(before - covered);
  });

  test("canal géant : beaucoup de sources se partagent une seule propagation", () => {
    const shape = flat([0, 3999, 0, 0]);
    const t = make(shape, { limits: { canal: 2000 } });
    const canals = (t.engine.water as unknown as { canals: { pending: number } }).canals;
    for (let x = 0; x < 4000; x += 20) t.set(x, 0, 0, t.source);
    let steps = 0;
    do {
      t.engine.step();
      steps++;
    } while (canals.pending > 0 && steps < 4000);
    // Une propagation par source en demanderait plus de cent.
    expect(steps).toBeLessThan(60);
  });
});

describe("cuves : trous dehors tirés au sort", () => {
  test("graine fixe, sans source, sol de plain-pied et en contrebas : jamais d'eau créée, arrêt, et même état final dans tous les ordres", () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const inner = grid(2, 1, 4, 4, true);
    const low: Shape = (x, y, z) => (within(x, z, [-1, 9, -1, 4]) ? (y >= -1 ? inner(x, y, z) : undefined) : y === -5 ? "s" : undefined);
    const holes = [[-1, 0, 1], [-1, 1, 2], [-1, 3, 1], [9, 0, 2], [9, 2, 1], [2, 1, -1], [6, 0, 4], [6, 2, 4]] as const;
    for (const shape of [inner, low]) {
      for (let trial = 0; trial < 3; trial++) {
        const picked = holes.filter(() => rnd(2) === 0);
        const ends = [picked, [...picked].reverse()].map((order) => {
          const t = make(shape);
          t.set(0, 0, 0, t.source);
          t.run();
          t.set(0, 0, 0, AIR);
          t.run();
          let before = sum(t, 0, 9, 0, 4);
          for (const [x, y, z] of order) t.set(x, y, z, AIR);
          for (let i = 0; i < 8000 && t.engine.water.activeCount > 0; i++) {
            t.beat();
            const now = sum(t, 0, 9, 0, 4);
            expect(now).toBeLessThanOrEqual(before);
            before = now;
          }
          expect(t.engine.water.activeCount).toBe(0);
          return t.snapshot();
        });
        expect(ends[1], `essai ${trial}`).toEqual(ends[0]);
      }
    }
  });
});

describe("cuves : bilan d'une cuve entre ses voisines", () => {
  /** Cuves en ligne de 3 cases de profondeur et 5 couches, de largeurs `widths` ; `doors` : [paroi, z] des trous au sol. */
  const row = (widths: number[], doors: [number, number][]): Shape => {
    const walls = widths.reduce<number[]>((all, width) => [...all, all.at(-1)! + width + 1], [-1]);
    return (x, y, z) => {
      const around = within(x, z, [-1, walls.at(-1)!, -1, 3]);
      if (y === -1) return around ? "c" : "s";
      if (y < 0) return "s";
      const wall = around && (walls.includes(x) || z === -1 || z === 3);
      if (y === 0 && doors.some(([w, dz]) => x === walls[w] && z === dz)) return undefined;
      return wall && y < 5 ? "c" : undefined;
    };
  };
  const cuves = (t: Sim) => (t.engine.water as unknown as { pools: { cuves: { id: number; volume: number }[] } }).pools.cuves;
  /** Cuves de l'ouest à l'est. */
  const ordered = (t: Sim) => [...cuves(t)].sort((a, b) => decode(a.id)[0] - decode(b.id)[0]);
  /** Sources dans les cuves extrêmes, posées dans l'ordre donné ; bilan de la cuve du milieu au 4e battement, en seizièmes de hauteur. */
  const middle = (shape: Shape, sources: [number, number][]) => {
    const t = make(shape);
    for (const [x, z] of sources) t.set(x, 0, z, t.source);
    const balance = balances(t);
    // En moyenne sur 30 battements : les seizièmes passent entiers, pas à chaque battement.
    const held = () => ordered(t)[1]!.volume;
    balance.beat(10);
    const before = held();
    t.beat(30);
    return { t, net: (held() - before) / 30 };
  };

  /** Vide les couches de la cuve d'intérieur 3 × 3 qui commence en `x0`. */
  const drainAll = (t: Sim, x0: number) => {
    for (const y of range(0, 5)) for (const z of range(0, 3)) for (const x of range(x0, x0 + 3)) t.set(x, y, z, AIR);
  };
  const volumes = (t: Sim) => ordered(t).map((c) => c.volume);

  test("deux voisines pleines à un trou : la cuve gagne 6 + 6, et celle qui n'a pas de source retire ce qu'elle donne", () => {
    const t = make(row([3, 3, 3], [[1, 1], [2, 1]]));
    t.set(0, 0, 0, t.source);
    t.run();
    drainAll(t, 4);
    const balance = balances(t);
    balance.beat();
    const [, mid, east] = ordered(t);
    expect([balance.nets.get(mid!.id), balance.nets.get(east!.id)]).toEqual([12, -6]);
    // Plus pleine, la voisine sans source ne donne plus que 3.
    balance.beat();
    expect([balance.nets.get(mid!.id), balance.nets.get(east!.id)]).toEqual([9, -3]);
  });

  /** Cuve seule de 3 × 3, percée de trois trous au fond. */
  const pierced = (t: Sim) => {
    for (const [x, z] of [[-1, 1], [3, 1], [1, -1]] as const) t.set(x, 0, z, AIR);
  };
  for (const [name, y] of [["une source", 0], ["une chute", 7]] as const) {
    test(`avec ${name}, sans minimum : trois trous au fond prennent tout l'apport`, () => {
      const t = make(row([3], []));
      pierced(t);
      t.set(0, y, 0, t.source);
      t.beat(60);
      // La chute, elle, reste debout : une colonne de cinq cases.
      expect(volumes(t)[0]!).toBeLessThanOrEqual(2 * 9 + (y ? 5 * FLUID_LEVELS : 0));
    });
  }

  test("deux amonts apportent leur somme : ce que chacun perd, quelle que soit sa taille", () => {
    const doors: [number, number][] = [[1, 1], [2, 1]];
    // L'amont de l'est est large de 3 puis de 5 : ses 3/16 y font 3 puis 5/16 dans la cuve du milieu.
    for (const [widths, both] of [[[3, 3, 3], 6], [[3, 3, 5], 6]] as const) {
      // Jamais plus que ce que les deux perdent, et moins quand les surfaces se rapprochent.
      const two = middle(row([...widths], doors), [[0, 0], [8, 0]]).net!;
      expect(two, widths.join()).toBeGreaterThan(3);
      expect(two, widths.join()).toBeLessThanOrEqual(both);
      const { net } = middle(row([...widths], doors), [[0, 0]]);
      // Seul, il en donne 3, que la cuve du milieu garde ou fait suivre.
      expect(net, widths.join()).toBeGreaterThan(0);
      expect(net, widths.join()).toBeLessThanOrEqual(3);
    }
  });

  test("les trous d'un même mur et ceux d'un autre s'additionnent, la cuve du milieu les reçoit tous", () => {
    // Les amonts montent d'abord, portes fermées : ils sont plus hauts quand elles s'ouvrent.
    const t = make(row([3, 3, 3], []));
    for (const [x, z] of [[0, 0], [8, 0]] as const) t.set(x, 0, z, t.source);
    t.beat(30);
    for (const [x, z] of [[3, 0], [3, 2], [7, 1]] as const) t.set(x, 0, z, AIR);
    const balance = balances(t);
    balance.beat(4);
    // À l'ouest deux trous, tout l'apport de la source (6) ; à l'est un trou, 3.
    expect(balance.nets.get(ordered(t)[1]!.id)).toBeCloseTo(9, 5);
  });

  test("pleine entre deux voisines à source : elle ne perd dehors (trou et bloc naturel) que ce que la sienne apporte, quel que soit l'ordre", () => {
    // Cuve du milieu : sa source, un trou et un bloc naturel dehors ; un trou vers chacune de ses voisines, qui ont leur source.
    for (const widths of [[3, 3, 3], [5, 3, 4]]) {
      const shape = row(widths, [[1, 1], [2, 1]]);
      const east = widths[0]! + widths[1]! + 2;
      const x = widths[0]! + 1;
      const full = widths[1]! * 3 * 5 * FLUID_LEVELS;
      const runs = [[[0, 0], [east, 0]], [[east, 0], [0, 0]]].map((sources) => {
        const t = make(shape);
        for (const [sx, sz] of sources as [number, number][]) t.set(sx, 0, sz, t.source);
        t.run();
        t.set(x, 0, 0, t.source);
        t.set(x + 1, 0, -1, AIR);
        t.set(x + 1, 0, 3, t.stone);
        // Le bilan de la cuve du milieu, relevé à chacune de ses lectures : un bilan nul n'appelle ni montée ni vidange.
        const pools = (t.engine.water as unknown as { pools: any }).pools;
        const read = pools.read.bind(pools);
        const seen = new Set<string>();
        let states: any[] = [];
        pools.read = (...args: unknown[]) => {
          const state = read(...args);
          if (state.cuve === ordered(t)[1]) states.push(state);
          return state;
        };
        for (let beat = 0; beat < 40; beat++) {
          t.beat();
          // Les pertes sont calculées après la lecture : les états se relisent une fois le battement fini.
          for (const state of states) seen.add(`${state.inflow} + ${state.linked} - ${state.out}`);
          states = [];
          expect(ordered(t)[1]!.volume, `${widths.join()}, battement ${beat}`).toBe(full);
        }
        // La source donne, les voisines rien, le trou et le bloc naturel prennent autant.
        expect([...seen], widths.join()).toEqual([`${FILL_RATE} + 0 - ${FILL_RATE}`]);
        expect(t.level(x + 1, 0, -2), "trou").toBeGreaterThan(0);
        expect(t.level(x + 1, 0, 4), "bloc naturel").toBe(LEAK_LEVEL);
        // Plus rien n'est écrit dans la cuve.
        t.engine.drainChanges();
        t.beat(10);
        expect(t.engine.drainChanges().filter((c) => c.x >= x && c.x < x + widths[1]! && c.z >= 0 && c.z < 3)).toEqual([]);
        return t.snapshot();
      });
      expect(runs[1]).toEqual(runs[0]);
    }
  });
});

describe("toutes les cuves d'une grille reliées par un trou dans chaque mur commun", () => {
  const [across, down] = [7, 5];
  const walls = grid(across, down, 3, 5);
  const shape: Shape = (x, y, z) => {
    const inner = x >= 0 && z >= 0 && x < across * 4 - 1 && z < down * 4 - 1;
    return inner && y === 1 && ((x % 4 === 3 && z % 4 === 1) || (z % 4 === 3 && x % 4 === 1)) ? undefined : walls(x, y, z);
  };
  const cuves = range(0, down).flatMap((j) => range(0, across).map((i) => ({ i, j, rank: across - 1 - i + Math.abs(j - 2) })));
  /** Seizièmes de l'intérieur d'une cuve, sans ses trous. */
  const inside = (t: Sim, { i, j }: { i: number; j: number }) =>
    range(0, 5).reduce((sum, y) => sum + range(0, 3).reduce((row, z) => row + range(0, 3).reduce((cells, x) => cells + t.level(i * 4 + x, y, j * 4 + z), 0), 0), 0);
  const FULL = 45 * FLUID_LEVELS;

  test("les cuves démarrent de proche en proche, avant que leur amont soit plein, finissent pleines et plates ; puis le réseau se vide", () => {
    const t = make(shape);
    const source = { i: 6, j: 2 };
    t.set(source.i * 4 + 1, 0, source.j * 4 + 1, t.source);
    const first: number[] = [];
    const full: number[] = [];
    let previous = cuves.map(() => 0);
    const sunk = sinking();
    for (let beat = 1; beat <= 8000 && full.filter((v) => v !== undefined).length < cuves.length; beat++) {
      t.beat();
      const volumes = cuves.map((c) => inside(t, c) + (c.rank === 0 ? FLUID_LEVELS : 0));
      volumes.forEach((volume, i) => {
        if (volume > 0) first[i] ??= beat;
        if (volume >= FULL) full[i] ??= beat;
        // Une cuve rend au plus 3/16 de couche à une voisine pour rester à son niveau.
        expect(volume).toBeGreaterThanOrEqual(previous[i]! - 3 * 9);
        expect(volume).toBeLessThanOrEqual(FULL);
      });
      previous = volumes;
      sunk.add(volumes);
    }
    // Mesuré : 5573 et 32220 seizièmes. Les cuves oscillent de quelques seizièmes pendant tout le remplissage.
    expect(sunk.worst()).toBeLessThanOrEqual(5800);
    expect(sunk.total()).toBeLessThanOrEqual(33000);
    expect(full.filter((v) => v !== undefined)).toHaveLength(cuves.length);
    const neighbors = (i: number) => cuves.flatMap((c, n) => (Math.abs(c.i - cuves[i]!.i) + Math.abs(c.j - cuves[i]!.j) === 1 ? [n] : []));
    cuves.forEach((c, i) => {
      if (c.rank === 0) return;
      // Chaque cuve démarre après sa voisine amont la plus rapide, sans attendre qu'une cuve soit pleine, même loin de la source.
      const upstream = neighbors(i).filter((n) => cuves[n]!.rank === c.rank - 1);
      expect(first[i]!, `${c.i},${c.j}`).toBeGreaterThan(Math.min(...upstream.map((n) => first[n]!)));
      expect(first[i]!, `${c.i},${c.j}`).toBeLessThan(Math.max(...upstream.map((n) => full[n]!)));
    });
    t.run();
    for (const [cell, level] of t.snapshot()) {
      const [x, y] = cell.split(",").map(Number) as [number, number, number];
      expect(y, cell).toBeLessThan(5);
      expect(level, `${cell} ${x}`).toBeLessThanOrEqual(FLUID_LEVELS);
    }
    for (const cuve of cuves) expect(inside(t, cuve) + (cuve.rank === 0 ? FLUID_LEVELS : 0)).toBe(FULL);
    reloaded(t, shape);

    t.set(source.i * 4 + 1, 0, source.j * 4 + 1, AIR);
    t.run();
    t.set(-1, 1, 1, AIR);
    let before = total(t, (x) => x >= 0);
    for (let beat = 0; beat < 8000 && t.engine.water.activeCount > 0; beat++) {
      t.beat();
      const now = total(t, (x) => x >= 0);
      expect(now, `vidange, battement ${beat}`).toBeLessThanOrEqual(before);
      before = now;
    }
    t.run();
    // Au niveau du bas des trous, à un seizième par case près (restes du partage).
    for (const cuve of cuves) {
      expect(inside(t, cuve), `${cuve.i},${cuve.j}`).toBeGreaterThanOrEqual(9 * FLUID_LEVELS);
      expect(inside(t, cuve), `${cuve.i},${cuve.j}`).toBeLessThanOrEqual(9 * (FLUID_LEVELS + 1));
    }
    expect(total(t, (x) => x < -1)).toBe(0);
    reloaded(t, shape);
  }, 400_000);
});

describe("longue chaîne de cuves dont la deuxième est percée", () => {
  // Huit cuves en ligne, et un trou vers l'extérieur à mi-hauteur de la deuxième : elle ne peut jamais être pleine.
  const walls = grid(8, 1, 3, 5, true);
  const shape: Shape = (x, y, z) => (x === 5 && y === 3 && z === -1 ? undefined : walls(x, y, z));

  test("les cuves au-delà de la cinquième se remplissent dès que l'eau les atteint, sans jamais baisser", () => {
    const t = make(shape);
    t.set(1, 0, 1, t.source);
    const volume = (i: number) => range(0, 5).reduce((sum, y) => sum + range(0, 3).reduce((all, z) => all + range(0, 3).reduce((line, x) => line + t.level(i * 4 + x, y, z), 0), 0), 0);
    let previous = range(1, 8).map(() => 0);
    const sunk = sinking();
    for (let beat = 1; beat <= 2000; beat++) {
      t.beat();
      const now = range(1, 8).map(volume);
      // Au plus 2/16 de couche rendus à la voisine.
      now.forEach((v, i) => expect(v, `battement ${beat}, cuve ${i + 1}`).toBeGreaterThanOrEqual(previous[i]! - 2 * 9));
      previous = now;
      sunk.add(now);
    }
    // Mesuré sur 2000 battements : 822 et 1892 seizièmes, en allers-retours entre voisines.
    expect(sunk.worst()).toBeLessThanOrEqual(860);
    expect(sunk.total()).toBeLessThanOrEqual(2000);
    // Toutes montent jusqu'au bas du trou, les trois couches du dessous pleines, la sixième et les suivantes comprises.
    for (const i of range(1, 8)) expect(volume(i), `cuve ${i}`).toBeGreaterThanOrEqual(27 * FLUID_LEVELS);
  });
});

describe("vitesse des cuves", () => {
  // Quatre cuves en ligne : la surcouche de vitesse n'étire que le temps.
  const shape = grid(4, 1, 3, 5, true);

  test("à la vitesse 1/2, chaque état dure deux battements, sans rien changer d'autre", () => {
    const [full, slow] = [make(shape), make(shape, { limits: { cuveSpeed: 0.5 } })];
    for (const t of [full, slow]) t.set(1, 0, 1, t.source);
    const [a, b] = [full.record(1200), slow.record(1200)];
    // Par défaut, un bilan à chaque battement.
    expect(CUVE_SPEED).toBe(1);
    const distinct = (history: Map<string, number>[]) => history.map((state) => JSON.stringify([...state].sort())).filter((state, i, all) => state !== all[i - 1]);
    expect(distinct(b)).toEqual(distinct(a));
    expect(b.length).toBeGreaterThanOrEqual(2 * a.length - 3);
  });

  test("une autre vitesse (0,3) : les fractions se gardent, le réseau finit plein de la même façon", () => {
    const [full, slow] = [make(shape), make(shape, { limits: { cuveSpeed: 0.3 } })];
    for (const t of [full, slow]) {
      t.set(1, 0, 1, t.source);
      t.run(2000);
    }
    expect(slow.snapshot()).toEqual(full.snapshot());
  });
});

describe("grille de cuves de contenances différentes", () => {
  const [across, down] = [7, 5];
  const walls = grid(across, down, 3, 5);
  /** Blocs posés dans les cuves (i,j), « xyz » dans la cuve : c = canal, s = bloc naturel. */
  const inner: Record<string, string> = {
    "2,0": "100c 110c 120c 130c 140c",
    "2,1": "200c 210c",
    "2,3": "101c 111c 121c",
    "3,1": "101c 111c 121c 131c 140c 041c 141c 241c 142c",
    "3,2": "140c 041c 241c 142c",
    "3,4": "000s 100s 200s 001s 101s 201s 002s 102s 202s 010s 110s 210s 011s 111s 211s 012s 112s 212s",
    "4,0": "100c 001c 201c 102c",
    "4,1": "230c 231c 232c",
    "4,4": "101s 111s 121s 131s 141s",
    "5,2": "000c 202c 010c 212c 020c 222c",
    "5,4": "040s 240s 042s 242s",
    "6,2": "201s",
    "6,4": "000s 100s 200s 001s 101s 201s 002s 102s 202s",
  };
  const blocks = new Map<string, "s" | "c">();
  for (const [cuve, list] of Object.entries(inner)) {
    const [i, j] = cuve.split(",").map(Number) as [number, number];
    for (const at of list.split(" ")) blocks.set(`${i * 4 + Number(at[0])},${at[1]},${j * 4 + Number(at[2])}`, at[3] as "s" | "c");
  }
  const source = [6 * 4 + 1, 0, 2 * 4 + 1] as const;
  const cuves = range(0, down).flatMap((j) => range(0, across).map((i) => ({ i, j })));
  const cellsOf = ({ i, j }: { i: number; j: number }) => range(0, 5).flatMap((y) => range(0, 3).flatMap((z) => range(0, 3).map((x) => [i * 4 + x, y, j * 4 + z] as const)));
  const free = (cuve: { i: number; j: number }) => cellsOf(cuve).filter((c) => !blocks.has(c.join()));
  /** Seizièmes d'une cuve, la source comptée pleine. */
  const volume = (t: Sim, cuve: { i: number; j: number }) => free(cuve).reduce((sum, c) => sum + (c.join() === source.join() && t.world.getBlock(...c) === t.source ? FLUID_LEVELS : t.level(...c)), 0);
  const doorWalls = range(0, down).flatMap((j) => range(0, across).flatMap((i) => [...(i < across - 1 ? [[i * 4 + 3, j * 4 + 1] as const] : []), ...(j < down - 1 ? [[i * 4 + 1, j * 4 + 3] as const] : [])]));
  /** `stone` : parois dont la vanne reste en pierre ; les autres ont leur bloc du bas retiré et celui du haut en canal. */
  const shape = (stone: (n: number) => boolean): Shape => (x, y, z) => {
    const block = blocks.get(`${x},${y},${z}`);
    if (block) return block;
    const door = doorWalls.findIndex(([dx, dz]) => dx === x && dz === z);
    if (door >= 0 && (y === 1 || y === 2)) return stone(door) ? "s" : y === 1 ? undefined : "c";
    return walls(x, y, z);
  };

  test("toutes les vannes en pierre : le réseau finit au repos", () => {
    const layout = shape(() => true);
    const t = make(layout);
    t.set(...source, t.source);
    t.run(5000);
    reloaded(t, layout);
  }, 400_000);

  for (const [name, stone] of [["un trou par mur commun", () => false], ["quelques vannes laissées en pierre", (n: number) => n % 7 === 3]] as const) {
    test(`${name} : chaque cuve s'emplit à sa contenance exacte, puis le réseau se vide`, () => {
      const layout = shape(stone);
      const t = make(layout);
      t.set(...source, t.source);
      for (let beat = 0; beat < 8000 && t.engine.water.activeCount > 0; beat++) {
        t.beat();
        for (const cuve of cuves) expect(volume(t, cuve), `${cuve.i},${cuve.j}`).toBeLessThanOrEqual(free(cuve).length * FLUID_LEVELS);
      }
      expect(t.engine.water.activeCount).toBe(0);
      expect((t.engine.water as unknown as { pools: { cuves: unknown[] } }).pools.cuves).toHaveLength(across * down);
      for (const cuve of cuves) expect(volume(t, cuve), `${cuve.i},${cuve.j}`).toBe(free(cuve).length * FLUID_LEVELS);
      expect(total(t, (_, y) => y > 4)).toBe(0);
      reloaded(t, layout);

      t.set(...source, AIR);
      t.run();
      t.set(-1, 1, 1, AIR);
      // Cuves et passages : tout ce qui est à l'intérieur de la paroi percée.
      const all = () => total(t, (x) => x >= 0);
      let before = all();
      for (let beat = 0; beat < 8000 && t.engine.water.activeCount > 0; beat++) {
        t.beat();
        expect(all(), `vidange, battement ${beat}`).toBeLessThanOrEqual(before);
        before = all();
      }
      t.run();
      expect(t.engine.water.activeCount).toBe(0);
      expect(total(t, (x) => x < -1)).toBe(0);
      reloaded(t, layout);
    }, 400_000);
  }
});

describe("cuves : blocs naturels posés à l'intérieur", () => {
  /**
   * Des cuves 3 × 3 × 5 ; celle de `at` a ses deux couches du bas en pierre (27 cases libres). `open` : cases de paroi retirées ; `rock` : cases
   * de paroi en pierre ; le reste est en canal.
   */
  const built = (across: number, down: number, at: number[], open: string[], rock: string[] = [], inner: "s" | "c" = "s"): Shape => {
    const walls = grid(across, down, 3, 5);
    return (x, y, z) => {
      if (open.includes(`${x},${y},${z}`)) return undefined;
      if (rock.includes(`${x},${y},${z}`)) return "s";
      const [i, j] = [Math.floor(x / 4), Math.floor(z / 4)];
      if (i === at[0] && j === at[1] && within(x % 4, z % 4, [0, 2, 0, 2]) && x >= 0 && z >= 0 && (y === 0 || y === 1)) return y === 1 ? inner : "s";
      return walls(x, y, z);
    };
  };
  const cuveAt = (t: Sim, x: number, z: number) =>
    (t.engine.water as unknown as { pools: { cuves: { id: number; cells: Set<number>; volume: number }[] } }).pools.cuves.find((c) => c.cells.has(keyOf(x, 2, z)))!;
  const filled = (t: Sim, x0: number, z0: number, y0 = 2) => range(y0, 5).reduce((sum, y) => sum + range(0, 3).reduce((s, x) => s + range(0, 3).reduce((n, z) => n + t.level(x0 + x, y, z0 + z), 0), 0), 0);
  /** Les bilans de la cuve au fil du remplissage, sources en place. */
  const nets = (shape: Shape, sources: [number, number, number][], x: number, z: number) => {
    const t = make(shape);
    for (const source of sources) t.set(...source, t.source);
    const seen = new Set<number>();
    const balance = balances(t);
    for (let beat = 0; beat < 8000 && t.engine.water.activeCount > 0; beat++) {
      balance.beat();
      const net = balance.nets.get(cuveAt(t, x, z)?.id ?? -1);
      if (net) seen.add(net);
    }
    t.run();
    return { t, seen: [...seen] };
  };

  test("un trou ouvert devant la pierre : une fuite, 1/16 puis 2/16, et les 27 cases libres se remplissent", () => {
    const shape = built(2, 1, [1, 0], ["3,1,1"]);
    const { t, seen } = nets(shape, [[1, 0, 1]], 5, 1);
    expect(seen).toContain(1);
    expect(Math.max(...seen)).toBe(2);
    expect(filled(t, 4, 0)).toBe(27 * FLUID_LEVELS);
    reloaded(t, shape);
  });

  test("vanne laissée en pierre devant la pierre : une seule fuite, au même débit", () => {
    const { t, seen } = nets(built(2, 1, [1, 0], [], ["3,1,1"]), [[1, 0, 1]], 5, 1);
    expect(seen).toEqual(nets(built(2, 1, [1, 0], ["3,1,1"]), [[1, 0, 1]], 5, 1).seen);
    expect(filled(t, 4, 0)).toBe(27 * FLUID_LEVELS);
  });

  test("vanne ouverte au-dessus de la pierre : un trou ouvert, la pierre devant ne fuit pas en plus", () => {
    const { seen } = nets(built(2, 1, [1, 0], ["3,2,1"], ["3,1,1"]), [[1, 0, 1]], 5, 1);
    expect(seen).toEqual(nets(built(2, 1, [1, 0], ["3,2,1"]), [[1, 0, 1]], 5, 1).seen);
    expect(seen).not.toContain(8);
    // Trou seul : 3/16 tant que l'amont n'est pas plein, puis 6/16.
    expect(seen).toContain(3);
    expect(Math.max(...seen)).toBe(6);
  });

  test("trois trous vers la pierre : trois fuites qui s'additionnent", () => {
    const doors = ["3,1,1", "7,1,1", "5,1,3"];
    const sources: [number, number, number][] = [[1, 0, 1], [9, 0, 1], [5, 0, 5]];
    const filling = nets(built(3, 2, [1, 0], doors), sources, 5, 1);
    expect(filling.seen).toContain(6);
    expect(filled(filling.t, 4, 0)).toBe(27 * FLUID_LEVELS);

    // Les trois voisines d'abord pleines : 2/16 chacune.
    const t = make(built(3, 2, [1, 0], []));
    for (const source of sources) t.set(...source, t.source);
    t.run();
    for (const door of doors) t.set(...(door.split(",").map(Number) as [number, number, number]), AIR);
    const seen: number[] = [];
    const balance = balances(t);
    for (let beat = 0; beat < 8000 && t.engine.water.activeCount > 0; beat++) {
      balance.beat();
      seen.push(balance.nets.get(cuveAt(t, 5, 1).id) ?? 0);
    }
    expect(Math.max(...seen)).toBe(6);
    expect(filled(t, 4, 0)).toBe(27 * FLUID_LEVELS);
  });

  test("cuve à pierre en amont : elle se vide à travers la pierre vers la voisine, puis vers l'extérieur sans descendre sous la pierre", () => {
    const t = make(built(2, 1, [1, 0], ["3,1,1"]));
    t.set(5, 2, 1, t.source);
    t.run();
    expect(total(t, (x) => x < 3)).toBe(45 * FLUID_LEVELS);
    t.set(5, 2, 1, AIR);
    t.run();
    // Entre les parois : dehors, la nappe des fuites n'est pas de l'eau de cuve.
    const inside = () => total(t, (x, _, z) => x >= 0 && x < 7 && z >= 0 && z < 3);
    const before = inside();
    t.set(7, 1, 1, AIR);
    let left = before;
    for (let beat = 0; beat < 8000 && t.engine.water.activeCount > 0; beat++) {
      t.beat();
      expect(inside(), `battement ${beat}`).toBeLessThanOrEqual(left);
      left = inside();
    }
    t.run();
    expect(filled(t, 4, 0)).toBeLessThan(27 * 2);
    expect(left).toBeLessThan(before);
  });

  test("un bloc de canal entre la pierre et les cases libres arrête la fuite", () => {
    const t = make(built(2, 1, [1, 0], ["3,0,1"], [], "c"));
    t.set(1, 0, 1, t.source);
    t.run();
    expect(filled(t, 4, 0)).toBe(0);
    // La case de la source ne compte pas.
    expect(filled(t, 0, 0, 0)).toBe(44 * FLUID_LEVELS);
  });
});

describe("cuves : réseaux à blocs naturels, au repos", () => {
  /** Une grille dont chaque mur commun a, sur toute la hauteur, des blocs naturels ; `open` : la case du bas retirée. */
  const veins = (across: number, rows: number, side: number, h: number, open: (alongX: boolean) => boolean = () => false): Shape => {
    const walls = grid(across, rows, side, h);
    const mid = side >> 1;
    return (x, y, z) => {
      const inside = x >= 0 && z >= 0 && x < across * (side + 1) - 1 && z < rows * (side + 1) - 1;
      const dx = x % (side + 1) === side && z % (side + 1) === mid;
      const dz = z % (side + 1) === side && x % (side + 1) === mid;
      if (inside && (dx || dz) && y >= 0 && y < h) return y === 0 && open(dx) ? undefined : "s";
      return walls(x, y, z);
    };
  };
  const cuves = (t: Sim) => (t.engine.water as unknown as { pools: { cuves: { id: number; volume: number; columns: unknown[] }[] } }).pools.cuves;

  for (const [name, shape, most, all] of [
    ["en ligne", veins(5, 1, 4, 4), 0.5, 0.5],
    ["en grille", veins(3, 3, 3, 5), 7, 20],
    ["de grandes cuves", veins(4, 1, 8, 3), 0, 0],
    ["avec des trous ouverts dans un axe", veins(4, 3, 4, 4, (alongX) => alongX), 22, 73],
  ] as const) {
    // `most` et `all` : baisses cumulées, en seizièmes de couche, d'une cuve et de toutes ; bornes prises sur la mesure.
    test(`${name} : aucune cuve ne baisse de plus de 1/16 de couche en un battement, puis repos`, () => {
      const t = make(shape);
      t.set(1, 0, 1, t.source);
      const last = new Map<number, number>();
      let worst = 0;
      const sunk = sinking();
      const order: number[] = [];
      const depths: number[] = [];
      for (let beat = 0; beat < 40000 && t.engine.water.activeCount > 0; beat++) {
        t.beat();
        for (const cuve of cuves(t)) {
          // En seizièmes de couche : ce que la cuve rend à une voisine pour rester à son niveau.
          worst = Math.max(worst, ((last.get(cuve.id) ?? 0) - cuve.volume) / (cuve as unknown as { water: Map<number, number> }).water.size);
          last.set(cuve.id, cuve.volume);
          if (!order.includes(cuve.id)) order.push(cuve.id);
          depths[order.indexOf(cuve.id)] = cuve.volume / (cuve as unknown as { water: Map<number, number> }).water.size;
        }
        sunk.add([...depths]);
      }
      expect(worst).toBeLessThanOrEqual(1);
      expect(sunk.worst()).toBeLessThanOrEqual(most);
      expect(sunk.total()).toBeLessThanOrEqual(all);
      expect(t.engine.water.activeCount).toBe(0);
      reloaded(t, shape);
    });
  }

  /** Volume des cases d'un rectangle. */
  const held = (t: Sim, x0: number, x1: number) => total(t, (x, y) => y >= 0 && x >= x0 && x <= x1);

  test("une cuve pleine et alimentée partage ce qu'elle reçoit entre ses fuites : source simple, double, et trou dehors", () => {
    // Trois cuves en ligne, la source au milieu, un bloc naturel dans chaque mur commun et dans les parois du bout des voisines.
    const walls = grid(3, 1, 5, 3);
    const shape: Shape = (x, y, z) => ((x === 5 || x === 11) && z === 2 && y === 0 ? "s" : walls(x, y, z));
    for (const [sources, hole, rate] of [[1, false, 2], [2, false, 2], [2, true, 2]] as const) {
      const t = make(shape);
      for (let n = 0; n < sources; n++) t.set(8, 0, 1 + n, t.source);
      t.run(950);
      // Voisines vidées de force : la cuve du milieu, pleine, les alimente à nouveau.
      for (const x0 of [0, 12]) for (let y = 0; y < 3; y++) for (let z = 0; z < 5; z++) for (let x = x0; x < x0 + 5; x++) t.set(x, y, z, AIR);
      if (hole) t.set(8, 0, -1, AIR);
      t.beat(3);
      const before = held(t, 0, 4);
      t.beat(4);
      // 25 cases par cuve : quatre battements au même débit dans chaque voisine.
      expect((held(t, 0, 4) - before) / 4, `${sources} sources, trou ${hole}`).toBeCloseTo(rate, 0);
      expect(held(t, 6, 10), `${sources} sources, trou ${hole}`).toBeGreaterThanOrEqual(25 * 3 * FLUID_LEVELS - 25 - 3 * FLUID_LEVELS);
    }
  });

  test("des cuves de même rang : le résultat ne dépend pas de leur place", () => {
    // Trois sources d'un côté, une cuve par source de l'autre, toutes reliées par des trous ; une source de plus à un bout, puis à l'autre.
    const shape = grid(3, 2, 3, 4, true);
    const after = (mirrored: boolean) => {
      const t = make(shape);
      const at = (x: number) => (mirrored ? 10 - x : x);
      for (const x of [1, 5, 9, 0, 2, 4]) t.set(at(x), 0, x % 2 === 0 ? 0 : 1, t.source);
      const history: number[][] = [];
      for (let beat = 0; beat < 20; beat++) {
        t.beat();
        const row = range(0, 3).map((i) => total(t, (x, y, z) => y >= 0 && x >= 4 * i && x <= 4 * i + 2 && z >= 4));
        history.push(mirrored ? row.reverse() : row);
      }
      return history;
    };
    // Passages exclus de la somme. Celui d'un trou compte pourtant dans l'une des deux cuves, toujours du même côté : la cuve du milieu et la
    // somme des deux bouts sont exactes, chaque bout s'écarte de 4/16 au plus.
    const [mirrored, plain] = [after(true), after(false)];
    mirrored.forEach(([left, middle, right], beat) => {
      const [west, center, east] = plain[beat]!;
      expect(middle, `battement ${beat}`).toBe(center);
      expect(left! + right!, `battement ${beat}`).toBe(west! + east!);
      expect(Math.abs(left! - west!), `battement ${beat}`).toBeLessThanOrEqual(4);
    });
  });

  test("une cuve qui se partage des deux côtés penche des deux côtés", () => {
    // Trois cuves 5 × 5 en ligne, celle du milieu remplie d'avance ; ses deux murs s'ouvrent ensemble.
    const walls = grid(3, 1, 5, 3);
    const filled: Shape = (x, y, z) => (x >= 6 && x <= 10 && z >= 0 && z < 5 && y >= 0 && y < 2 ? "w" : walls(x, y, z));
    const t = make(filled);
    for (const x of [5, 11]) t.set(x, 0, 2, AIR);
    for (let z = 0; z < 5; z++) for (let y = 0; y < 2; y++) for (let x = 6; x <= 10; x++) t.set(x, y, z, t.registry.fluidBlock("base:water", FLUID_LEVELS));
    t.engine.step();
    t.engine.step();
    // La pente que le partage donne à la cuve du milieu : la même des deux côtés, quelle que soit la liaison traitée en dernier.
    type Cuve = { columns: { keys: number[] }[] };
    const pools = (t.engine.water as unknown as { pools: any }).pools;
    const states = new Map((pools.cuves as Cuve[]).map((cuve) => [cuve, pools.read(cuve)]));
    const { offsets } = pools.share(pools.links(states), [...states.values()]);
    const middle = [...states].find(([cuve]) => decode(cuve.columns[0]!.keys[0]!)[0] === 6)!;
    const slope = new Map<string, number>(middle[0].columns.map((col, n) => [`${decode(col.keys[0]!)[0]},${decode(col.keys[0]!)[2]}`, offsets.get(middle[1])[n]]));
    for (let z = 0; z < 5; z++) for (let x = 6; x <= 10; x++) expect(slope.get(`${x},${z}`), `${x},${z}`).toBe(slope.get(`${16 - x},${z}`));
    // Une pente positive abaisse : les deux bords, d'où l'eau part, sont sous le milieu.
    expect(slope.get("6,2")).toBeGreaterThan(slope.get("8,2")!);
  });
});

describe("cuves : recherche ratée", () => {
  test("parti du dessus d'une paroi, l'intérieur des cuves n'est pas marqué sans cuve", () => {
    const t = make(grid(3, 1, 6, 4, true));
    t.set(20, 4, 1, t.stone);
    t.beat(20);
    const { missed } = (t.engine.water as unknown as { pools: { missed: Set<number> } }).pools;
    expect(missed.size).toBeGreaterThan(0);
    expect([...missed].map(decode).filter(([x, y, z]) => y < 4 && x >= 0 && x < 20 && (x + 1) % 7 !== 0 && z >= 0 && z < 6)).toEqual([]);
  });
});

describe("cuves : au-delà de la limite gardée en mémoire", () => {
  test("une cuve isolée au repos s'oublie pour laisser place à la suivante", () => {
    // Trois bassins 3 × 3 séparés.
    const basins = [0, 8, 16];
    const t = make((x, y, z) => {
      const at = basins.find((b) => within(x, z, [b - 1, b + 3, -1, 3]));
      if (y === -1) return at === undefined ? "s" : "c";
      if (y < 0) return "s";
      return at !== undefined && y < 2 && !within(x, z, [at, at + 2, 0, 2]) ? "c" : undefined;
    }, { limits: { cuves: 2 } });
    for (const x of basins) {
      t.set(x + 1, 0, 1, t.source);
      t.run();
      t.set(x + 1, 0, 1, AIR);
      t.run();
      t.beat(3);
    }
    const { cuves } = (t.engine.water as unknown as { pools: { cuves: { id: number }[] } }).pools;
    expect(cuves.map((c) => decode(c.id)[0]).sort((a, b) => a - b)).toEqual([8, 16]);
  });
});

describe("fuite par un bloc naturel en hauteur", () => {
  for (const n of [1, 2, 5]) {
    test(`à ${n} du sol : un filet de 4/16, puis 2 cases au pied, et tout sèche quand la paroi se referme`, () => {
      // Cuve 3 × 3 sur un fond à y = n - 1, au-dessus d'un sol dehors sous y = 0 ; un bloc naturel dans la paroi à y = n.
      const shape: Shape = (x, y, z) => {
        const around = within(x, z, [-1, 3, -1, 3]);
        if (y === n - 1) return around ? "c" : y < 0 ? "s" : undefined;
        if (y < n - 1) return y < 0 || around ? "s" : undefined;
        if (x === 3 && z === 1 && y === n) return "s";
        return around && !within(x, z, [0, 2, 0, 2]) && y < n + 3 ? "c" : undefined;
      };
      const t = make(shape);
      t.set(0, n, 0, t.source);
      t.run();
      for (let y = 1; y <= n; y++) expect(t.level(4, y, 1), `colonne ${y}`).toBe(4);
      expect(range(0, 4).map((i) => t.level(4 + i, 0, 1))).toEqual([4, 2, 0, 0]);
      expect(range(0, 4).map((i) => t.level(4, 0, 2 + i))).toEqual([2, 0, 0, 0]);
      reloaded(t, shape);
      t.set(3, n, 1, t.canal);
      t.run();
      expect(total(t, (x) => x > 3)).toBe(0);
    });
  }
});

describe("cuves : la source n'attend pas la découverte du réseau", () => {
  /** Cuves reliées au fond, source venue du terrain dans la première, herbe contre elle : la casser fait découvrir tout le réseau. */
  const network = (count: number, rows: number, height: number, side = 14): Shape => {
    const walls = grid(count, rows, side, height, true);
    return (x, y, z) => (x === 6 && y === 0 && z === 6 ? "w" : x === 7 && y === 0 && z === 6 ? "s" : walls(x, y, z));
  };
  const inSource = (c: { x: number; y: number; z: number }) => c.x >= 0 && c.x < 14 && c.z >= 0 && c.z < 14;
  /** Pas avant le premier changement dans la cuve de la source, et vrai si la recherche durait encore. */
  const firstMove = (t: Sim) => {
    for (let step = 1; step <= 200; step++) {
      t.engine.step();
      if (t.engine.drainChanges().some(inSource)) return { step, searching: (t.engine.water as unknown as { pools: { detecting: boolean } }).pools.detecting };
    }
    return undefined;
  };

  for (const [name, valve] of [["l'herbe cassée", false], ["puis une vanne pendant la découverte", true]] as const) {
    test(`${name} : la cuve de la source bouge en moins d'une demi-seconde`, () => {
      const t = make(network(8, 2, 5));
      for (let step = 0; step < 20; step++) t.engine.step();
      t.set(7, 0, 6, AIR);
      if (valve) {
        for (let step = 0; step < 3; step++) t.engine.step();
        t.engine.drainChanges();
        // Une case de la paroi commune avec la cuve voisine.
        t.set(14, 0, 2, AIR);
      }
      const first = firstMove(t)!;
      // 20 pas par seconde.
      expect(first.step).toBeLessThan(10);
      expect(first.searching).toBe(true);
    });
  }

  test("le résultat au repos est le même que si la source attendait tout le réseau", () => {
    // Assez de cuves pour que la recherche dure ; les trois rangées du fond sont déjà pleines, seules les deux premières cuves se remplissent.
    const base = network(4, 2, 2);
    const shape: Shape = (x, y, z) => base(x, y, z) ?? (x >= 15 && x < 59 && z >= 0 && z < 29 && y >= 0 && y < 2 ? "w" : undefined);
    const run = (wait: boolean) => {
      const t = make(shape);
      if (wait) (t.engine.water as unknown as { pools: { surrounded: () => boolean } }).pools.surrounded = () => false;
      for (let step = 0; step < 20; step++) t.engine.step();
      t.set(7, 0, 6, AIR);
      // Les deux exécutions diffèrent bien : sans attente, la cuve de la source bouge pendant que la recherche dure encore.
      expect(firstMove(t)!.searching).toBe(!wait);
      t.run(5000);
      // Les deux cuves de 14 × 14 à remplir le sont bien, sur 2 couches.
      expect(total(t)).toBeGreaterThan(2 * 14 * 14 * 2 * FLUID_LEVELS - FLUID_LEVELS);
      return t.snapshot();
    };
    expect(run(false)).toEqual(run(true));
  }, 200_000);
});

describe("canal ouvert sans source : rien n'y reste", () => {
  test("un reste de 2/16 rechargé se retire", () => {
    const shape = flat([0, 9, 0, 2]);
    const t = make(shape);
    const residue = t.registry.fluidBlock("base:water", 2);
    for (let x = 0; x <= 9; x++) for (let z = 0; z <= 2; z++) t.set(x, 0, z, residue);
    const saved = make(shape, { from: t });
    saved.beat(); // le premier pas lit les chunks du journal
    saved.run();
    expect(saved.snapshot()).toEqual(new Map());
  });

  test("canal en hauteur : source coupée, il se vide", () => {
    // Un canal d'une case de haut, le vide dessous et un sol plus bas.
    const shape: Shape = (x, y, z) => (y === -1 && x >= 0 && x <= 12 && z === 0 ? "c" : y <= -4 ? "s" : undefined);
    const t = make(shape);
    t.set(0, 0, 0, t.source);
    t.run();
    expect(t.level(8, 0, 0)).toBeGreaterThan(0);
    t.set(0, 0, 0, AIR);
    t.run();
    expect(total(t, (_x, y) => y >= 0)).toBe(0);
  });
});

describe("au-dessus d'une cuve : comme sur un bloc naturel", () => {
  // Cuve de 6 × 6, parois de 3 ; le dessus des parois est à y = 3.
  const walls = basin(6, 6, () => 3);
  const stony: Shape = (x, y, z) => (walls(x, y, z) === "c" && y >= 0 ? "s" : walls(x, y, z));
  const onTop = (t: Sim) => new Map([...t.snapshot()].filter(([cell]) => cell.split(",")[1] === "3"));
  const inside = (t: Sim, layer: number) => total(t, (x, y, z) => y === layer && x >= 0 && x < 6 && z >= 0 && z < 6);

  test("sur le dessus d'une paroi : une nappe en pente, pas un canal plat, et ce qui tombe dedans la remplit sans déborder", () => {
    const t = make(walls);
    const natural = make(stony);
    for (const sim of [t, natural]) {
      sim.set(-1, 3, 2, sim.source);
      sim.run();
    }
    expect(onTop(t)).toEqual(onTop(natural));
    expect(t.level(-1, 3, 3)).toBe(14);
    expect(t.level(-1, 3, 5)).toBe(10);
    // Au-dessus de l'intérieur, les seules cases de la couche du bord sont celles de la nappe qui tombe.
    for (let layer = 0; layer < 3; layer++) expect(inside(t, layer)).toBe(36 * FLUID_LEVELS);
  });

  test("source posée au-dessus de l'intérieur, au niveau du bord ou plus haut : elle ne fait que tomber, et remplit la cuve", () => {
    for (const y of [3, 5]) {
      const t = make(walls);
      t.set(2, y, 2, t.source);
      t.run();
      expect(t.level(3, y, 2), `à ${y}`).toBe(0);
      expect(t.level(2, y - 1, 2), `à ${y}`).toBe(FLUID_LEVELS);
      for (let layer = 0; layer < 3; layer++) expect(inside(t, layer), `à ${y}`).toBeGreaterThanOrEqual(36 * FLUID_LEVELS - FLUID_LEVELS);
    }
  });

  test("source sur le dessus retirée : la nappe se retire, la cuve garde son eau", () => {
    const t = make(walls);
    t.set(-1, 3, 2, t.source);
    t.run();
    const held = inside(t, 0) + inside(t, 1) + inside(t, 2);
    t.set(-1, 3, 2, AIR);
    t.run();
    expect(onTop(t)).toEqual(new Map());
    expect(inside(t, 0) + inside(t, 1) + inside(t, 2)).toBe(held);
  });
});

describe("source posée en hauteur dans une cuve : une chute la remplit", () => {
  for (const [name, x, z] of [["au milieu", 2, 2], ["contre une paroi", 0, 2], ["dans un coin", 0, 0]] as const) {
    for (const y of [3, 5]) {
      test(`cuve vide, source ${name} à la hauteur ${y}`, () => {
        const t = make(basin(5, 5, () => 6));
        t.set(x, y, z, t.source);
        // La chute descend sous la source, d'une case par battement, avant que le fond ne se remplisse à côté.
        let below = y;
        for (let i = 0; i < 40 && below > y - 2; i++) {
          t.beat();
          below = y - range(0, y).filter((h) => t.level(x, h, z) > 0).length;
        }
        expect(t.level(x, y - 1, z)).toBe(FLUID_LEVELS);
        expect(total(t, (cx, _, cz) => cx !== x || cz !== z)).toBe(0);
        t.run();
        // Pleine jusqu'à la source comprise et au plus jusqu'au bord : rien au-dessus ni dehors.
        for (const h of range(0, y)) expect(levels(t, 5, 5, h)).toEqual(range(0, 25).map(() => FLUID_LEVELS));
        expect(total(t, (cx, cy, cz) => cy >= 6 || !within(cx, cz, [0, 4, 0, 4]))).toBe(0);
        const full = total(t);
        t.set(x, y, z, AIR);
        t.run();
        expect(total(t)).toBeGreaterThanOrEqual(full);
      });
    }
  }

  test("cuve partiellement remplie : la chute rejoint la surface", () => {
    const t = make(basin(5, 5, () => 6));
    t.set(2, 0, 2, t.source);
    t.run();
    t.set(2, 0, 2, AIR);
    t.run();
    const surface = levels(t, 5, 5, 0);
    expect(Math.min(...surface)).toBeGreaterThan(0);
    t.set(2, 4, 2, t.source);
    t.beat(3);
    expect(t.level(2, 3, 2)).toBe(FLUID_LEVELS);
    expect(t.level(2, 2, 2)).toBe(FLUID_LEVELS);
    t.run();
    for (const h of range(0, 4)) expect(levels(t, 5, 5, h)).toEqual(range(0, 25).map(() => FLUID_LEVELS));
  });
});

describe("cuves : toute voisine pleine alimente, même plus loin des sources", () => {
  const nine = grid(3, 3, 3, 5, true);
  /** Grille de 3 × 3 cuves dont les neuf portes du bas sont en pierre : l'eau ne passe que par des blocs naturels. */
  const veined: Shape = (x, y, z) => (y === 0 && within(x, z, [0, 10, 0, 10]) && ((x % 4 === 3 && z % 4 === 1) || (z % 4 === 3 && x % 4 === 1)) ? "s" : grid(3, 3, 3, 5)(x, y, z));
  /** Cases de l'intérieur de la cuve (i, j). */
  const inside = (i: number, j: number) => range(0, 5).flatMap((y) => range(0, 3).flatMap((z) => range(0, 3).map((x) => [i * 4 + x, y, j * 4 + z] as const)));
  const volume = (t: Sim, i: number, j: number) => inside(i, j).reduce((sum, c) => sum + t.level(...c), 0);
  /** Réseau rempli par la source de la cuve du milieu du bord est, puis la cuve (i, j) vidée de force. */
  function emptied(shape: Shape, i: number, j: number): Sim {
    const t = make(shape);
    t.set(9, 0, 5, t.source);
    t.run(1400);
    for (const cell of inside(i, j)) t.set(...cell, AIR);
    return t;
  }
  /** Bilan de la cuve (i, j) une fois les cuves relues. */
  const net = (t: Sim, i: number, j: number) => {
    const balance = balances(t);
    // Les blocs retirés font relire les cuves : quelques battements le temps de les retrouver.
    balance.beat(3);
    const pools = (t.engine.water as unknown as { pools: { byCell: Map<number, { id: number }> } }).pools;
    return balance.nets.get(pools.byCell.get(keyOf(i * 4 + 1, 1, j * 4 + 1))!.id);
  };

  test("une cuve entourée de voisines pleines reçoit leur somme, au-delà de ce que la source apporte", () => {
    // Elles la prennent sur ce qu'elles contiennent.
    const got = net(emptied(nine, 1, 1), 1, 1)!;
    expect(got).toBeGreaterThanOrEqual(2 * FILL_RATE);
    expect(got).toBeLessThanOrEqual(4 * FILL_RATE);
  });

  test("l'eau d'une voisine qui ne la tient que de la cuve ne lui revient pas en plus", () => {
    // En ligne, la source à l'ouest : la cuve du bout est derrière celle du milieu.
    const t = make(grid(3, 1, 3, 5, true));
    t.set(1, 0, 1, t.source);
    t.run();
    for (const cell of inside(1, 0)) t.set(...cell, AIR);
    expect(net(t, 1, 0)!).toBeGreaterThanOrEqual(FILL_RATE);
    // Cul-de-sac derrière la cuve de la source : elle ne monte pas plus vite que sa source.
    const dead = make(grid(2, 1, 3, 5, true));
    dead.set(1, 0, 1, dead.source);
    dead.run();
    for (const cell of inside(0, 0)) if (cell[0] !== 1 || cell[1] !== 0 || cell[2] !== 1) dead.set(...cell, AIR);
    expect(net(dead, 0, 0)!).toBeGreaterThanOrEqual(FILL_RATE);
  });

  test("par des blocs naturels aussi les apports s'additionnent, sans eau créée", () => {
    const t = emptied(veined, 1, 1);
    const all = () => total(t, (x, y, z) => y >= 0 && within(x, z, [0, 10, 0, 10]));
    const before = all();
    t.beat(8);
    // Plus de 4/16 d'un bloc par battement.
    expect(volume(t, 1, 1)).toBeGreaterThan(8 * 4);
    // Les blocs naturels ne font que déplacer l'eau : la source n'a rien à ajouter à des voisines pleines.
    expect(all()).toBeLessThanOrEqual(before + 8 * FILL_RATE);
  });

  // `falls` : baisse cumulée pendant le remplissage, prise sur la mesure (55 et 0 seizièmes).
  for (const [name, shape, falls] of [["trous ouverts", nine, 58], ["blocs naturels", veined, 0]] as const) {
    test(`${name} : la cuve se remplit sans baisser, puis repos ; source coupée, rien ne bouge en plus`, () => {
      const t = emptied(shape, 1, 1);
      let last = 0;
      const sunk = sinking();
      for (let beat = 0; beat < 8000 && t.engine.water.activeCount > 0; beat++) {
        t.beat();
        // Pleine, elle donne à plein : au plus deux ouvertures de 6/16 d'un bloc rendues en un battement.
        expect(volume(t, 1, 1)).toBeGreaterThanOrEqual(last - 2 * FILL_RATE);
        last = volume(t, 1, 1);
        sunk.add([last]);
      }
      expect(sunk.worst()).toBeLessThanOrEqual(falls);
      expect(t.engine.water.activeCount).toBe(0);
      expect(last).toBe(45 * FLUID_LEVELS);
      const rest = t.snapshot();
      steps(t, 100);
      expect(t.snapshot()).toEqual(rest);
      t.set(9, 0, 5, AIR);
      let before = total(t);
      for (let beat = 0; beat < 8000 && t.engine.water.activeCount > 0; beat++) {
        t.beat();
        expect(total(t)).toBeLessThanOrEqual(before);
        before = total(t);
      }
      expect(t.engine.water.activeCount).toBe(0);
      reloaded(t, shape);
    });
  }

  /** Réseaux de 3 × 3 cuves, tirés au sort, où une cuve pleine alimentée par des blocs naturels perd dehors : « x,y,z » des blocs naturels et des trous. */
  for (const [source, stones, holes] of [
    [[9, 5], "1,1,3 9,1,3 3,0,5 1,0,7 5,0,7 3,1,9 7,1,9 -1,2,9", "3,1,1 7,1,1 5,1,3 7,0,5 9,1,7"],
    [[1, 5], "3,0,1 1,0,3 9,0,3 5,0,7 9,0,7 -1,2,1", "7,0,1 5,1,3 3,1,5 7,1,5 1,0,7 3,1,9"],
  ] as const) {
    test(`source en ${source.join()} : une cuve pleine qui perd dehors reçoit encore de quoi ne pas clignoter`, () => {
      const walls = grid(3, 3, 3, 3);
      const has = (list: string, x: number, y: number, z: number) => list.split(" ").includes(`${x},${y},${z}`);
      const shape: Shape = (x, y, z) => (has(stones, x, y, z) ? "s" : has(holes, x, y, z) ? undefined : walls(x, y, z));
      const t = make(shape);
      t.set(source[0], 0, source[1], t.source);
      t.run(900);
      const rest = t.snapshot();
      steps(t, 100);
      expect(t.snapshot()).toEqual(rest);
    });
  }
});

describe("deux cuves l'une au-dessus de l'autre", () => {
  /** Deux cuves de 5 × 5 à plancher commun : en bas les couches 0 à 2, plancher en y = 3, en haut 4 à 6. `middle` : la case du milieu du plancher. */
  const stack = (middle: "c" | "s" | "a" = "c"): Shape => (x, y, z) => {
    const around = within(x, z, [-1, 5, -1, 5]);
    if (y < -1) return "s";
    if (y === -1) return around ? "c" : "s";
    if (!around || y > 6) return undefined;
    if (y === 3) return x === 2 && z === 2 && middle !== "c" ? (middle === "s" ? "s" : undefined) : "c";
    return within(x, z, [0, 4, 0, 4]) ? undefined : "c";
  };
  const layers = (t: Sim, from: number, to: number) => range(from, to).flatMap((y) => levels(t, 5, 5, y));
  const outside = (t: Sim) => total(t, (x, y, z) => !within(x, z, [0, 4, 0, 4]) || y > 6);
  const cuves = (t: Sim) => (t.engine.water as unknown as { pools: { cuves: unknown[] } }).pools.cuves;

  test("plancher étanche : chaque cuve a son eau, et la garde sans source", () => {
    const t = make(stack());
    t.set(0, 4, 0, t.source);
    onlyRises(t.record());
    expect(layers(t, 0, 3).every((level) => level === 0)).toBe(true);
    expect(total(t)).toBe(75 * FLUID_LEVELS - FLUID_LEVELS);
    t.set(0, 0, 0, t.source);
    onlyRises(t.record());
    expect(cuves(t)).toHaveLength(2);
    expect(total(t)).toBe(2 * (75 * FLUID_LEVELS - FLUID_LEVELS));
    expect(outside(t)).toBe(0);
    reloaded(t, stack());
  });

  test("source au-dessus du bord de la cuve du haut : elle la remplit sans déborder", () => {
    const t = make(stack());
    t.set(2, 7, 2, t.source);
    onlyRises(t.record());
    expect(layers(t, 4, 7)).toEqual(range(0, 75).map(() => FLUID_LEVELS));
    expect(layers(t, 0, 3).every((level) => level === 0)).toBe(true);
    expect(outside(t)).toBe(0);
  });

  for (const [name, middle] of [["plancher percé", "a"], ["pierre au plancher", "s"]] as const) {
    for (const [where, y] of [["en haut", 4], ["en bas", 0]] as const) {
      test(`${name}, source ${where} : les deux cuves se remplissent, sans clignoter ni déborder`, () => {
        const shape = stack(middle);
        const t = make(shape);
        t.set(0, y, 0, t.source);
        onlyRises(t.record(1000));
        expect(cuves(t)).toHaveLength(2);
        // La source compte pour une case de sa cuve.
        expect(layers(t, 0, 3).reduce((a, b) => a + b, 0) + layers(t, 4, 7).reduce((a, b) => a + b, 0)).toBe(149 * FLUID_LEVELS);
        expect(outside(t)).toBe(0);
        reloaded(t, shape);
      });
    }
  }

  /** Cuve du haut en l'air (fond en y = 5, 5 × 5), percée au milieu ; en bas une cuve de `side` cases sur les couches 0 à 2. */
  const apart = (side: number, floor: "c" | "s" | "a" = "a"): Shape => (x, y, z) => {
    if (y < -1) return "s";
    const low = within(x, z, [-1, side, -1, side]);
    if (y === -1) return low ? "c" : "s";
    if (y < 3) return low && !within(x, z, [0, side - 1, 0, side - 1]) ? "c" : undefined;
    if (y < 5 || y > 8 || !within(x, z, [-1, 5, -1, 5])) return undefined;
    if (y === 5) return x === 2 && z === 2 && floor !== "c" ? (floor === "s" ? "s" : undefined) : "c";
    return within(x, z, [0, 4, 0, 4]) ? undefined : "c";
  };
  const below = (t: Sim, side: number) => range(0, 3).reduce((sum, y) => sum + levels(t, side, side, y).reduce((a, b) => a + b, 0), 0);

  for (const side of [3, 5, 9]) {
    test(`séparées par du vide, bas de ${side} cases : la source du haut le remplit sans déborder, puis repos`, () => {
      const t = make(apart(side));
      t.set(0, 6, 0, t.source);
      t.run(820);
      expect(below(t, side)).toBe(side * side * 3 * FLUID_LEVELS);
      expect(total(t, (x, y, z) => y < 3 && !within(x, z, [0, side - 1, 0, side - 1]))).toBe(0);
    });
  }

  for (const [name, floor] of [["un trou", "a"], ["une pierre", "s"]] as const) {
    for (const side of [3, 5, 9]) {
      test(`séparées, ${name} ouvre la cuve pleine du haut : le bas de ${side} cases ne reçoit pas plus qu'elle ne perd`, () => {
        const t = make(apart(side, "c"));
        t.set(0, 6, 0, t.source);
        t.run();
        t.set(0, 6, 0, AIR);
        t.run();
        const held = total(t);
        t.set(2, 5, 2, floor === "s" ? t.stone : AIR);
        t.run(750);
        expect(total(t, (_, y) => y > 5)).toBe(0);
        // À la dernière fraction de seizième près de chaque cuve.
        expect(below(t, side)).toBeLessThanOrEqual(held + FLUID_LEVELS / 4);
        expect(below(t, side)).toBeGreaterThanOrEqual(Math.min(held, side * side * 3 * FLUID_LEVELS) - 6 * 25);
      });
    }
  }

  /**
   * Intérieurs de 3 × 3 : en bas cinq couches, plancher du haut en y = 6, percé ou avec une pierre au milieu. En y = 5, un seul bloc sur la paroi
   * (cases vides ouvertes sur l'extérieur) ou un anneau complet, qui donne un plancher commun à la cuve du bas, haute alors de six couches.
   */
  const linked = (ring: boolean, middle: "s" | "a"): Shape => (x, y, z) => {
    if (y < -1) return "s";
    const around = within(x, z, [-1, 3, -1, 3]);
    if (y === -1) return around ? "c" : "s";
    if (!around || y > 11) return undefined;
    if (y === 5) return (ring ? !within(x, z, [0, 2, 0, 2]) : x === 1 && z === -1) ? "c" : undefined;
    if (y === 6) return x === 1 && z === 1 ? (middle === "s" ? "s" : undefined) : "c";
    return within(x, z, [0, 2, 0, 2]) ? undefined : "c";
  };
  const water = (t: Sim, from: number, to: number) => range(from, to).reduce((sum, y) => sum + levels(t, 3, 3, y).reduce((a, b) => a + b, 0), 0);

  /**
   * Source en haut (y = 8) ou en bas (y = 0) : gain de chaque cuve à chaque bilan, « haut/bas », en seizièmes de couche, les répétitions
   * réunies. Sans source dans sa couche la plus basse, la cuve du haut compte 9 cases, sinon 8 : d'où 4 × 8/9 à volume égal.
   */
  function gains(t: Sim): string[] {
    const balance = balances(t);
    const pools = (t.engine.water as unknown as { pools: { byCell: Map<number, { id: number }> } }).pools;
    const out: string[] = [];
    for (let i = 0; i < 300; i++) {
      balance.beat();
      if (balance.nets.size === 0) continue;
      const [up, low] = [8, 1].map((y) => balance.nets.get(pools.byCell.get(keyOf(0, y, 0))?.id ?? -1) ?? 0);
      const step = `${Math.round(up!)}/${Math.round(low!)}`;
      if (out.at(-1) !== step) out.push(step);
    }
    return out;
  }
  const rest = (t: Sim, layers = 5) => {
    t.run();
    // La cuve du bas a cinq couches sous une couche ouverte, six sous un plancher commun.
    return { up: water(t, 7, 12), low: water(t, 0, layers) };
  };
  const cell = FLUID_LEVELS;

  test("couche ouverte, source en haut, pierre : haut +4 et bas +2, et la chute continue", () => {
    const shape = linked(false, "s");
    const t = make(shape);
    t.set(0, 8, 0, t.source);
    const steps = gains(t).join(" ");
    expect(steps).toContain("4/2");
    expect(rest(t)).toEqual({ up: 44 * cell, low: 45 * cell });
    // Le filet sous la pierre jusqu'à l'eau, et le trop-plein de la cuve du bas par les cases vides.
    // La pierre laisse encore passer l'eau : la chute va d'elle à la surface, en colonne pleine pour se voir.
    expect([t.level(1, 5, 1), t.level(3, 5, 1), t.level(-1, 5, 1)]).toEqual([FLUID_LEVELS, LEAK_LEVEL, LEAK_LEVEL]);
    for (let beat = 0; beat < 20; beat++) {
      t.beat();
      expect(t.level(1, 5, 1), `battement ${beat}`).toBe(FLUID_LEVELS);
    }
    t.set(0, 8, 0, AIR);
    t.run();
    expect(water(t, 7, 12)).toBe(0);
    // Plus rien ne tombe : ni filet, ni trop-plein, ni eau dehors.
    expect(total(t, (x, y, z) => !within(x, z, [0, 2, 0, 2]) || y >= 5)).toBe(0);
  });

  test("couche ouverte, source en haut, trou : le haut ne monte pas, tout descend et sort quand le bas est plein", () => {
    const t = make(linked(false, "a"));
    t.set(0, 8, 0, t.source);
    const steps = gains(t);
    expect(steps.every((step) => step.startsWith("0/"))).toBe(true);
    expect(steps).toContain("0/6");
    // Le haut ne garde que la couche du premier battement.
    expect(rest(t)).toEqual({ up: cell, low: 45 * cell });
    expect([t.level(1, 6, 1), t.level(1, 5, 1), t.level(3, 5, 1)]).toEqual([cell, cell, LEAK_LEVEL]);
    t.set(0, 8, 0, AIR);
    t.run();
    expect(total(t, (x, y, z) => !within(x, z, [0, 2, 0, 2]) || y >= 5)).toBe(0);
  });

  test("couche ouverte, source en bas : le bas monte jusqu'aux ouvertures, l'excédent sort, le haut reste vide", () => {
    const t = make(linked(false, "s"));
    t.set(0, 0, 0, t.source);
    expect(gains(t)).toEqual(["0/6"]);
    expect(rest(t)).toEqual({ up: 0, low: 44 * cell });
    expect(t.level(3, 5, 1)).toBe(LEAK_LEVEL);
    t.set(0, 0, 0, AIR);
    t.run();
    expect(total(t, (x, y, z) => !within(x, z, [0, 2, 0, 2]) || y >= 5)).toBe(0);
  });

  for (const [name, middle, expected] of [["pierre", "s", ["4/2"]], ["trou", "a", ["0/6 ", "6/0"]]] as const) {
    test(`plancher commun, source en haut, ${name} : ${expected.join(" puis ").replaceAll(" ", "")} (haut/bas), et les deux se remplissent`, () => {
      const shape = linked(true, middle);
      const t = make(shape);
      t.set(0, 8, 0, t.source);
      const steps = gains(t).join(" ");
      for (const step of expected) expect(steps).toContain(step);
      expect(rest(t, 6)).toEqual({ up: 44 * cell, low: 54 * cell });
      reloaded(t, shape);
    });
  }

  for (const [name, middle] of [["pierre", "s"], ["trou", "a"]] as const) {
    test(`plancher commun, source en bas, ${name} : sans fuite, le haut se remplit`, () => {
      const t = make(linked(true, middle));
      t.set(0, 0, 0, t.source);
      gains(t);
      expect(rest(t, 6)).toEqual({ up: 45 * cell, low: 53 * cell });
    });
  }

  for (const ring of [false, true]) {
    test(`le filet sous la pierre commence et cesse ${ring ? "une fois, plancher commun" : "sans clignoter, couche ouverte"}`, () => {
      const t = make(linked(ring, "s"));
      t.set(0, 8, 0, t.source);
      let shown = "";
      for (let beat = 0; beat < 900; beat++) {
        t.beat();
        shown += t.level(1, 1, 1) === LEAK_LEVEL || (!ring && t.level(1, 5, 1) > 0) ? "1" : "0";
      }
      // Sous la couche ouverte il coule tant que la source tient ; sous un plancher commun, jusqu'à ce que le bas soit plein.
      expect(shown).toMatch(ring ? /^0*1+0+$/ : /^0*1+$/);
    });
  }

  test("cuve seule à fond percé : source coupée, ni film ni filet ne restent", () => {
    const t = make((x, y, z) => (y < -4 ? "s" : y < 5 ? undefined : apart(3)(x, y, z)));
    t.set(0, 6, 0, t.source);
    t.run();
    t.set(0, 6, 0, AIR);
    t.run();
    expect(total(t)).toBe(0);
  });
});

describe("cuve pleine : d'abord les voisines qui en manquent", () => {
  test("la voisine vide prend 2/16, et le reste seulement passe par la voisine pleine", () => {
    // Quatre cuves en ligne, un bloc naturel dans chaque mur commun, la source dans la deuxième.
    const walls = grid(4, 1, 3, 5);
    const t = make((x, y, z) => (y === 0 && z === 1 && (x === 3 || x === 7 || x === 11) ? "s" : walls(x, y, z)));
    t.set(5, 0, 1, t.source);
    t.run(1000);
    // La première et la dernière sont vidées : la troisième, pleine, ne fait plus que suivre vers la dernière.
    for (const x0 of [0, 12]) for (let y = 0; y < 5; y++) for (let z = 0; z < 3; z++) for (let x = x0; x < x0 + 3; x++) t.set(x, y, z, AIR);
    const balance = balances(t);
    balance.beat(3);
    const pools = (t.engine.water as unknown as { pools: { byCell: Map<number, { id: number }> } }).pools;
    expect(balance.nets.get(pools.byCell.get(keyOf(1, 1, 1))!.id)).toBe(2);
  });
});

describe("fuite en hauteur d'une cuve seule", () => {
  for (const [name, block] of [["un trou", "air"], ["un bloc naturel", "stone"]] as const) {
    test(`${name} : l'eau qui l'atteint tombe dehors jusqu'au sol`, () => {
      const t = make(grid(1, 1, 3, 5));
      t.set(-1, 3, 1, block === "air" ? AIR : t.stone);
      t.set(1, 0, 1, t.source);
      t.beat(300);
      // La chute, à côté de la paroi extérieure, de la fuite jusqu'au sol.
      for (const y of range(0, 4)) expect(Math.max(t.level(-2, y, 1), t.level(-3, y, 1)), `hauteur ${y}`).toBeGreaterThan(0);
    });
  }
});

describe("cuves : un taux est un volume, en seizièmes d'un seul bloc", () => {
  for (const side of [3, 9]) {
    test(`cuve de ${side} × ${side} : 6/16 d'un bloc par battement, quelle que soit sa taille`, () => {
      const t = make(grid(1, 1, side, 3));
      t.set(0, 0, 0, t.source);
      t.beat(10);
      const before = total(t);
      t.beat(20);
      expect(total(t) - before).toBe(20 * FILL_RATE);
    });
  }

  for (const [name, x, y] of [["un trou de paroi au ras du sol", -1, 0], ["un trou du plancher", 1, -1]] as const) {
    test(`${name} : la cuve se vide entièrement`, () => {
      const t = make(grid(1, 1, 3, 3));
      t.set(1, 0, 1, t.source);
      t.run();
      t.set(1, 0, 1, AIR);
      t.run();
      const held = () => total(t, (cx, cy, cz) => cy >= 0 && within(cx, cz, [0, 2, 0, 2]));
      expect(held()).toBeGreaterThan(0);
      t.set(x, y, 1, AIR);
      t.run();
      expect(held()).toBe(0);
    });
  }
});

describe("forme des fronts dans une cuve", () => {
  /** Colonnes d'une cuve carrée de `side` cases, rangées par x puis z. */
  const square = (side: number) => {
    const at = (x: number, z: number) => (x < 0 || z < 0 || x >= side || z >= side ? -1 : x * side + z);
    return {
      columns: range(0, side).flatMap((x) => range(0, side).map((z) => ({ keys: [keyOf(x, 0, z)], ys: [0], floor: 0, near: [at(x + 1, z), at(x, z + 1), at(x - 1, z), at(x, z - 1)] }))),
    };
  };

  test("depuis un coin, la distance est à vol d'oiseau, à la demi-case près : un arc et non une diagonale", () => {
    const d = distances(square(9), [0]);
    expect([d[8], d[8 * 9]]).toEqual([8, 8]);
    expect(d[4 * 9 + 4]).toBe(5.5);
    expect(d[8 * 9 + 8]).toBe(11.5);
  });

  test("un obstacle se contourne, et une colonne hors d'atteinte reste à 0", () => {
    const cuve = square(3);
    // La colonne du milieu et celle du bord est n'ont plus de voisines.
    for (const col of cuve.columns) col.near = col.near.map((n) => (n === 4 ? -1 : n));
    expect(distances(cuve, [0])[4]).toBe(0);
    expect(distances(cuve, [0])[8]).toBeGreaterThan(0);
  });
});

describe("chute d'une source en hauteur : l'eau est prise sur le débit, jamais en plus", () => {
  const shape = basin(9, 9, () => 8);

  for (const beats of [3, 6, 9, 14]) {
    test(`source retirée après ${beats} battements : la cuve ne gagne pas plus que son débit, à chaque cycle`, () => {
      const t = make(shape);
      let before = 0;
      for (let cycle = 0; cycle < 4; cycle++) {
        t.set(4, 6, 4, t.source);
        t.beat(beats);
        t.set(4, 6, 4, AIR);
        t.run();
        expect(total(t) - before, `cycle ${cycle}`).toBeLessThanOrEqual(6 * beats);
        before = total(t);
      }
    });
  }

  test("retrait avant tout remboursement : la cuve reste comme avant", () => {
    const t = make(shape);
    t.set(4, 6, 4, t.source);
    t.beat(4);
    expect(total(t)).toBeGreaterThan(0);
    t.set(4, 6, 4, AIR);
    t.run();
    expect(total(t)).toBe(0);
  });

  test("bloc modifié pendant le remboursement : la dette reste due", () => {
    const beats = 45;
    const t = make(shape);
    t.set(4, 6, 4, t.source);
    for (let i = 0; i < beats; i++) {
      t.beat();
      // Un bloc posé puis retiré contre la paroi, dehors : la cuve est relue.
      if (i >= 3 && i < 12) t.set(-2, 2, 4, i % 2 ? t.stone : AIR);
      expect(total(t), `battement ${i}`).toBeLessThanOrEqual(Math.max(96, 6 * (i + 1)));
    }
    // La dette se rembourse, puis la cuve monte.
    expect(total(t)).toBeGreaterThan(96);
    expect(total(t)).toBeLessThanOrEqual(6 * beats);
    t.set(4, 6, 4, AIR);
    t.run();
    expect(total(t)).toBeLessThanOrEqual(6 * beats);
  });
});

describe("eau tombée d'une cuve du dessus : la relecture des cuves ne la perd pas", () => {
  /** Cuve du haut (5 × 5, fond en y = 5) percée au milieu, au-dessus d'une cuve de 5 × 5. */
  const shape: Shape = (x, y, z) => {
    if (y < -1) return "s";
    const around = within(x, z, [-1, 5, -1, 5]);
    if (y === -1) return around ? "c" : "s";
    if (!around || y > 8 || y === 3 || y === 4) return undefined;
    if (y === 5) return x === 2 && z === 2 ? undefined : "c";
    return within(x, z, [0, 4, 0, 4]) ? undefined : "c";
  };

  test("un bloc changé à côté pendant que l'eau tombe : ce qui est en l'air arrive quand même", () => {
    const t = make(shape);
    const pools = (t.engine.water as unknown as { pools: { cuves: { pour?: { volume: number } }[]; pours: Map<number, { volume: number }> } }).pools;
    const falling = () => [...pools.cuves.map((c) => c.pour), ...pools.pours.values()].reduce((sum, pour) => sum + (pour?.volume ?? 0), 0);
    t.set(0, 6, 0, t.source);
    for (let i = 0; i < 400 && falling() === 0; i++) t.engine.step();
    const held = falling();
    expect(held).toBeGreaterThan(0);
    t.set(-2, 1, 2, t.stone);
    expect(falling()).toBe(held);
  });
});

describe("chute d'un trou de paroi au taux faible", () => {
  /** Cuve du haut (5 × 5, fond en y = 5) à paroi percée, au-dessus du côté d'une cuve plus large. */
  const shape: Shape = (x, y, z) => {
    if (y < -1) return "s";
    const low = within(x, z, [-5, 5, -1, 5]);
    if (y === -1) return low ? "c" : "s";
    if (y < 3) return low && !within(x, z, [-4, 4, 0, 4]) ? "c" : undefined;
    const inner = within(x, z, [0, 4, 0, 4]);
    if (y === 5) return inner ? "c" : undefined;
    if (y < 6 || y > 8 || inner || !within(x, z, [-1, 5, -1, 5])) return undefined;
    return x === -1 && y === 6 && z === 2 ? undefined : "c";
  };

  test("elle se dessine pleine, pas en filet", () => {
    const t = make(shape);
    const pools = (t.engine.water as unknown as { pools: { drips: Map<number, number> } }).pools;
    t.set(2, 6, 2, t.source);
    let shown = 0;
    for (let i = 0; i < 40 && shown === 0; i++) {
      t.beat();
      shown = pools.drips.get(keyOf(-1, 4, 2)) ?? 0;
    }
    expect(shown).toBe(FLUID_LEVELS);
  });
});
