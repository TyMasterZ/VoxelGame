import { describe, expect, test } from "vitest";
import { parseBlockSpec } from "../src/modding/package";
import { AIR, BlockRegistry, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { Torus } from "../src/world/torus";
import { isFed } from "../src/world/water/terrain";
import { BEAT_STEPS, KEPT_MAX, type WaterLimits } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

/** Terrain généré : « s » pierre, « c » canal, sinon de l'air. */
type Shape = (x: number, y: number, z: number) => "s" | "c" | undefined;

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

function make(shape: Shape, options: { limits?: Partial<WaterLimits>; torus?: Torus; from?: ReturnType<typeof make> } = {}) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const source = registry.fluidBlock("base:water", "source");
  const world = new World(registry, (chunk) => {
    for (let y = 0; y < CHUNK_SIZE; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) {
      const block = shape(chunk.cx * CHUNK_SIZE + x, chunk.cy * CHUNK_SIZE + y, chunk.cz * CHUNK_SIZE + z);
      if (block) chunk.set(x, y, z, block === "c" ? canal : stone);
    }
  });
  if (options.torus) world.topology = options.torus;
  if (options.from) {
    for (const key of options.from.world.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      world.restoreChunkEdits(cx, cy, cz, options.from.world.chunkEdits(key));
    }
  }
  const engine = new FluidEngine(world, options.limits);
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
  /** Jusqu'au repos ; renvoie l'état après chaque battement. */
  const run = (maxBeats = 300) => {
    const history = [snapshot()];
    for (let i = 0; i < maxBeats && engine.water.activeCount > 0; i++) {
      beat();
      history.push(snapshot());
    }
    expect(engine.water.activeCount).toBe(0);
    return history;
  };
  return { registry, world, engine, stone, canal, source, set, level, snapshot, beat, run };
}

type Sim = ReturnType<typeof make>;

function onlyRises(history: Map<string, number>[]): void {
  for (let i = 1; i < history.length; i++) {
    for (const [cell, level] of history[i - 1]!) expect(history[i]!.get(cell) ?? 0, `battement ${i}, case ${cell}`).toBeGreaterThanOrEqual(level);
  }
}

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
/** Niveaux d'un rectangle de la couche y. */
const levels = (t: Sim, w: number, d: number, y: number) => range(0, d).flatMap((z) => range(0, w).map((x) => t.level(x, y, z)));
/** Vérifie qu'un monde rechargé au repos n'écrit rien, puis le renvoie. */
function reloaded(t: Sim, shape: Shape): Sim {
  const saved = make(shape, { from: t });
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
    onlyRises(t.run());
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

  test("la région avance d'une case par battement, au-delà de 7", () => {
    const t = make(flat([0, 19, 0, 0]));
    t.set(0, 0, 0, t.source);
    for (let k = 1; k <= 19; k++) {
      t.beat();
      expect(t.level(k, 0, 0), `battement ${k}`).toBe(FLUID_LEVELS);
      expect(t.level(k + 1, 0, 0)).toBeLessThan(FLUID_LEVELS);
    }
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
    onlyRises(t.run());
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
    onlyRises(t.run());
    for (const x of range(1, 8)) expect(t.level(x, 0, 1)).toBe(FLUID_LEVELS);
    expect(t.level(14, 0, 0)).toBe(2);
    expect(t.level(4, 0, 5)).toBe(3);
    t.set(0, 6, 0, AIR);
    t.run();
    expect([...t.snapshot().values()]).toEqual(range(0, 24).map(() => 2));
  });

  test("source coupée : retrait depuis la source, 2/16 restent sur le canal, puis une source les absorbe", () => {
    const shape = flat([0, 19, 0, 0]);
    const t = make(shape);
    t.set(0, 0, 0, t.source);
    t.run();
    const whole = t.snapshot();
    t.set(0, 0, 0, AIR);
    t.beat(6);
    expect(t.level(3, 0, 0)).toBe(2);
    expect(t.level(15, 0, 0)).toBe(FLUID_LEVELS);
    t.run();
    expect(t.snapshot()).toEqual(new Map(range(0, 20).map((x) => [`${x},0,0`, 2])));
    const saved = reloaded(t, shape);
    saved.set(0, 0, 0, saved.source);
    onlyRises(saved.run());
    expect(saved.snapshot()).toEqual(whole);
  });

  test("coupée pendant l'avancée : seules les cases couvertes gardent 2/16", () => {
    const t = make(flat([0, 19, 0, 0]));
    t.set(0, 0, 0, t.source);
    t.beat(5);
    t.set(0, 0, 0, AIR);
    t.run();
    expect([t.level(1, 0, 0), t.level(5, 0, 0), t.level(12, 0, 0)]).toEqual([2, 2, 0]);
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
    onlyRises(t.run());
    expect(full(t, 5, 4, 4)).toEqual([19, 20, 0, 0]); // la source tient la place d'une case
    expect(t.snapshot().size).toBe(39); // rien dehors
    reloaded(t, uneven);
  });

  test("le fond avance d'une case par battement, puis un bloc par seconde", () => {
    const t = make(basin(8, 1, () => 3));
    t.set(0, 0, 0, t.source);
    for (let k = 1; k <= 7; k++) {
      t.beat();
      expect(levels(t, 8, 1, 0).filter((level) => level === FLUID_LEVELS), `battement ${k}`).toHaveLength(k);
    }
    for (const level of [4, 8, 12, 16]) {
      t.beat();
      expect(levels(t, 8, 1, 1)).toEqual(range(0, 8).map(() => level));
    }
  });

  test("source coupée : tout le volume reste, pendant et après le remplissage, et au rechargement", () => {
    for (const beats of [3, 8, 100]) {
      const t = make(uneven);
      t.set(0, 0, 0, t.source);
      t.beat(beats);
      t.set(0, 0, 0, AIR);
      const before = t.snapshot();
      t.run();
      // Seule la place de la source se remplit, au niveau de ses voisines.
      const freed = Math.max(before.get("1,0,0") ?? 0, before.get("0,0,1") ?? 0);
      expect(t.snapshot(), `${beats}`).toEqual(new Map([...before, ["0,0,0", freed]]));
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
      saved.beat(40);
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

  test("un bloc de terre posé dedans ne le vide pas ; retiré, sa place se remplit", () => {
    const t = make(uneven);
    t.set(0, 0, 0, t.source);
    t.run();
    t.set(0, 0, 0, AIR);
    t.run();
    const whole = t.snapshot();
    t.set(2, 0, 2, t.stone);
    t.set(3, 1, 2, t.stone);
    t.run();
    expect(t.snapshot().size).toBe(whole.size - 2);
    const saved = reloaded(t, uneven);
    saved.set(2, 0, 2, AIR);
    saved.set(3, 1, 2, AIR);
    saved.run();
    expect(saved.snapshot()).toEqual(whole);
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

  test("trop grand : seule la première couche se remplit", () => {
    const t = make(uneven, { limits: { pool: 30 } });
    t.set(0, 0, 0, t.source);
    t.run();
    expect(full(t, 5, 4, 3)).toEqual([19, 0, 0]);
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
    t.beat(3);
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
    t.run(600);
    expect(levels(t, 3, 3, 1)).toEqual(range(0, 9).map(() => 0));
    expect(Math.max(...levels(t, 3, 3, 0))).toBeLessThanOrEqual(2);
  });

  test("canal en hauteur sans bords : reconnu ouvert, les sorties tombent", () => {
    const t = make((x, y, z) => (y === -40 ? "s" : y === -1 && within(x, z, [0, 4, 0, 0]) ? "c" : undefined));
    t.set(0, 0, 0, t.source);
    t.beat(6); // la recherche descend jusqu'au sol, sur quelques pas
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
const internals = (t: Sim) => t.engine.water as unknown as { freed: Set<number>; pools: { jobs: unknown[]; writes: Map<number, unknown> } };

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
    // La recherche part de la couche du dessus, puis ne garde que celle du fond.
    const t = make(basin(5, 4, () => 3), { limits: { pool: 45 } });
    t.set(2, 0, 2, t.canal);
    t.set(2, 1, 2, t.source);
    t.run();
    expect((internals(t).pools as unknown as { pools: Set<unknown> }).pools.size).toBe(1);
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

  test("le recensement d'un grand bassin est étalé avec la recherche", () => {
    const t = make(even(64, 64, 8));
    t.set(0, 0, 0, t.source);
    const { pools } = internals(t).pools as unknown as { pools: Set<unknown> };
    let steps = 0;
    while (pools.size === 0 && steps < 200) {
      t.engine.step();
      steps++;
    }
    // 32 768 cases lues, puis rangées, au budget de 4 096 par pas.
    expect(steps).toBeGreaterThanOrEqual(15);
    expect(pools.size).toBe(1);
  });

  test("le calcul d'une grande région de canal est étalé", () => {
    const t = make(flat([0, 95, 0, 95]));
    t.set(0, 0, 0, t.source);
    expect(mostReads(t, 30)).toBeLessThan(45_000);
  });

  test("un mur ouvert et rebouché en boucle n'entasse pas les recherches", () => {
    const t = make(even(64, 64));
    t.set(0, 0, 0, t.source);
    t.run(600);
    for (let i = 0; i < 30; i++) {
      t.set(-1, 0, 5, AIR);
      t.engine.step();
      t.set(-1, 0, 5, t.canal);
      t.engine.step();
    }
    expect(internals(t).pools.jobs.length).toBeLessThanOrEqual(1);
    t.run(600);
  });

  test("source ou chute coupée pendant le remplissage : aucune colonne ne reste debout", () => {
    for (const [y, steps] of [[8, 45], [2, 12]] as const) {
      const t = make(even(5, 4));
      t.set(2, y, 2, t.source);
      for (let i = 0; i < steps; i++) t.engine.step();
      t.set(2, y, 2, AIR);
      t.run();
      for (const layer of [1, 2]) expect(new Set(levels(t, 5, 4, layer)).size, `${y}, couche ${layer}`).toBe(1);
      expect(levels(t, 5, 4, 2), `${y}`).toEqual(range(0, 20).map(() => 0));
    }
  });

  test("réservoir relu : ses écritures en attente sont abandonnées", () => {
    const t = make(even(64, 64, 1));
    t.set(0, 0, 0, t.source);
    const { writes } = internals(t).pools;
    for (let i = 0; i < 200 && writes.size === 0; i++) t.engine.step(2048, [[500, 1, 0]]);
    expect(writes.size).toBeGreaterThan(0);
    t.set(30, 0, 30, t.stone);
    expect(writes.size).toBe(0);
  });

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
    expect(volume(t)).toBe(32 * 16);
    const beats = pierce(t, 0);
    // 512 seizièmes sur 33 cases : 15 partout, 17 cases à 16.
    const bottom = [...side(t, 0, 0, 4), t.level(4, 0, 2), ...side(t, 0, 5, 9)];
    expect(bottom.filter((level) => level === 16)).toHaveLength(17);
    expect(bottom.filter((level) => level === 15)).toHaveLength(16);
    expect(side(t, 1, 0, 9)).toEqual(range(0, 36).map(() => 0));
    expect(beats).toBeGreaterThanOrEqual(6); // un bloc par seconde
    reloaded(t, shape);
  });

  test("trou en hauteur : la cuve pleine ne descend pas sous le bas du trou", () => {
    const shape = twins();
    const t = filled(shape);
    pierce(t, 1);
    expect(side(t, 0, 0, 4)).toEqual(range(0, 16).map(() => 16));
    expect(side(t, 0, 5, 9)).toEqual(range(0, 16).map(() => 16));
    expect(side(t, 1, 0, 9).every((level) => level === 0)).toBe(true);
    reloaded(t, shape);
  });

  test("cuve voisine plus grande : sous le trou, les niveaux restent différents", () => {
    const t = filled(twins(6));
    pierce(t, 1);
    expect(side(t, 0, 0, 4)).toEqual(range(0, 16).map(() => 16));
    const other = side(t, 0, 5, 11);
    expect(sum(other)).toBe(16 * 16);
    expect(Math.max(...other) - Math.min(...other)).toBeLessThanOrEqual(1);
  });

  test("fond voisin plus bas : il reçoit l'eau jusqu'à son propre niveau", () => {
    const t = filled(twins(4, 2));
    pierce(t, 0);
    expect(side(t, -2, 5, 9)).toEqual(range(0, 16).map(() => 16));
    expect(side(t, -1, 5, 9)).toEqual(range(0, 16).map(() => 16));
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
    const [a, b] = [sum([...side(t, 0, 0, 4), ...side(t, 1, 0, 4)]), sum(side(t, 0, 5, 9))];
    expect(b).toBeGreaterThan(0);
    t.set(4, 0, 2, t.canal);
    t.run();
    expect([sum([...side(t, 0, 0, 4), ...side(t, 1, 0, 4)]), sum(side(t, 0, 5, 9))]).toEqual([a, b]);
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
    for (let i = 0; i < 300; i++) {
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
  t.run(3000);
  t.set(0, 0, 0, AIR);
  t.run(3000);
  return t;
}

const total = (t: Sim, keep: (x: number, y: number, z: number) => boolean = () => true) =>
  [...t.snapshot()].reduce((sum, [cell, level]) => {
    const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
    return keep(x, y, z) ? sum + level : sum;
  }, 0);

const steps = (t: Sim, n: number, viewers?: [number, number, number][]) => {
  for (let i = 0; i < n; i++) t.engine.step(2048, viewers);
};

describe("partage entre cuves : changements en cours de route", () => {
  test("un bloc posé pendant la recherche de la brèche ne crée pas d'eau, et le partage finit", () => {
    for (const [h, lost] of [[2, 0], [3, 16]] as const) {
      const t = poured(pair(24, 24, 24, h));
      const before = total(t);
      t.set(24, 0, 2, AIR);
      steps(t, 2);
      t.set(10, 2, 10, t.stone); // au-dessus de l'eau (h = 2), puis dedans (h = 3)
      t.run(3000);
      expect(total(t), `h = ${h}`).toBe(before - lost);
    }
  });

  test("loin des joueurs, un bloc posé pendant le partage ne garde pas les ajouts sans les retraits", () => {
    const far: [number, number, number][] = [[500, 1, 0]];
    const t = poured(pair(40, 40, 40, 2));
    const before = total(t);
    t.set(40, 0, 2, AIR);
    for (let i = 0; i < 500 && total(t, (x) => x > 40) === 0; i++) steps(t, 1, far);
    t.set(10, 0, 20, t.stone);
    steps(t, 600, far);
    t.run(3000);
    expect(total(t)).toBe(before - 16);
  });

  test("source posée puis retirée pendant un partage : il reprend", () => {
    const t = poured(pair(8, 8, 8, 3));
    t.set(8, 0, 2, AIR);
    steps(t, 15);
    t.set(0, 0, 0, t.source);
    steps(t, 2);
    t.set(0, 0, 0, AIR);
    t.run(3000);
    // Au même niveau, au reste en seizièmes près ; seule la place prise par la source a perdu son eau, puis l'a reprise.
    expect(Math.abs(total(t, (x) => x < 8) - total(t, (x) => x > 8))).toBeLessThanOrEqual(FLUID_LEVELS);
    expect(total(t)).toBeGreaterThanOrEqual(8 * 8 * 3 * FLUID_LEVELS); // la source, le temps d'un battement, a pu en ajouter
  });

  test("mur double : le même résultat quel que soit l'écart entre les deux retraits", () => {
    const results = [0, 1, 2, 3, 8].map((gap) => {
      const t = poured(pair(4, 8, 4, 2, 2));
      t.set(4, 0, 2, AIR);
      steps(t, gap);
      t.set(5, 0, 2, AIR);
      t.run(3000);
      return [total(t, (x) => x < 4), total(t, (x) => x > 5), total(t)];
    });
    for (const result of results) expect(result).toEqual(results[0]);
    expect(results[0]![2]).toBe(512);
    expect(results[0]![1]).toBeGreaterThan(results[0]![0]!);
  });

  test("paroi retirée devant une niche fermée : partage, sans eau créée", () => {
    const t = poured(pair(4, 8, 4, 2, 2));
    t.set(4, 0, 2, AIR);
    t.run(3000);
    expect(total(t)).toBe(512);
  });

  test("fuite rebouchée par un bloc ordinaire : rien ne reste dehors", () => {
    const t = poured(pair(8, 8, 8, 3));
    t.set(-1, 0, 3, AIR);
    steps(t, 8);
    t.set(-1, 0, 3, t.stone);
    t.run(3000);
    expect(total(t, (x) => x < -1)).toBe(0);
  });

  test("seconde brèche vers l'extérieur pendant la recherche de la première : tout se vide, sans eau créée", () => {
    const t = poured(pair(4, 6, 4, 3));
    t.set(4, 0, 2, AIR);
    steps(t, 2);
    t.set(11, 0, 3, AIR);
    t.run(3000);
    expect(total(t)).toBeLessThanOrEqual(5 * 4 * 6 + 64);
    expect(Math.max(...t.snapshot().values())).toBeLessThanOrEqual(2);
  });

  test("source ajoutée au-dessus d'une cuve à moitié pleine : la chute la remplit", () => {
    const shape = basin(5, 4, () => 3);
    const t = make(shape);
    t.set(0, 0, 0, t.source);
    t.beat(9);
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
      let leaked = false;
      const placed = new Set<string>();
      /** Comme en jeu : un bloc se pose dans l'air ou dans l'eau, et l'eau ne se casse pas. */
      const put = (x: number, y: number, z: number, id: number) => {
        const old = t.world.getBlock(x, y, z);
        const fluid = t.registry.get(old).fluid;
        if (old === id || (id === AIR ? fluid && !fluid.source : old !== AIR && !fluid)) return;
        if (id === AIR && old === t.canal && !inside(x, z)) leaked = true;
        if (id === AIR && old !== t.canal && placed.delete(`${x},${y},${z}`)) allowed += FLUID_LEVELS;
        // Un bloc dans une paroi, à la place du canal : sujet à part (la cuve est alors lue comme ouverte).
        if (id === t.stone && y < h && (!inside(x, z) || (x >= wa && x < xb))) return;
        if (id !== AIR && y >= 0 && inside(x, z) && !(x >= wa && x < xb)) placed.add(`${x},${y},${z}`);
        t.set(x, y, z, id);
      };
      const run = (n: number) => {
        for (let i = 0; i < n; i++) {
          t.engine.step(2048, viewers);
          if (!leaked) expect(water(), `essai ${trial}`).toBeLessThanOrEqual(allowed);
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
      t.run(1200);
      const rest = t.snapshot();
      steps(t, 100);
      expect(t.snapshot(), `essai ${trial}`).toEqual(rest);
      const saved = make(shape, { from: t });
      saved.run(1200);
      expect(saved.snapshot(), `essai ${trial}`).toEqual(rest);
    }
  }, 60_000);
});
