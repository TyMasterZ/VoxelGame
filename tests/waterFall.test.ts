import { describe, expect, test } from "vitest";
import { AIR, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { EDGE_HEIGHT, RIM_HEIGHT, SLOPE_START } from "../src/world/fluidSurface";
import { HANG_KEY, FOLLOW_KEY, meshChunk } from "../src/world/mesher";
import { Torus } from "../src/world/torus";
import { isFed } from "../src/world/water/terrain";
import { BEAT_STEPS, type WaterLimits } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

type Solid = (x: number, y: number, z: number) => boolean;
/** Sol plat à y = -1. */
const ground: Solid = (_x, y) => y === -1;
/** Falaise : un plateau de `height` blocs pour x ≤ 0, puis le sol. */
const cliff = (height: number): Solid => (x, y) => y === -1 || (x <= 0 && y >= 0 && y < height);
/** Escalier descendant vers l'est : 10 marches d'un bloc de haut et d'une case de profondeur, la source en haut (y = 0). */
const stairs: Solid = (x, y) => y === -1 - Math.min(10, Math.max(0, x));

function make(solid: Solid = ground, options: { limits?: Partial<WaterLimits>; torus?: Torus; from?: ReturnType<typeof make> } = {}) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const source = registry.fluidBlock("base:water", "source");
  const world = new World(registry, (chunk) => {
    for (let y = 0; y < CHUNK_SIZE; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) {
      if (solid(chunk.cx * CHUNK_SIZE + x, chunk.cy * CHUNK_SIZE + y, chunk.cz * CHUNK_SIZE + z)) chunk.set(x, y, z, stone);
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
  const beat = (n = 1) => {
    for (let i = 0; i < n * BEAT_STEPS; i++) engine.step();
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
  return { registry, world, engine, stone, source, set, level, snapshot, beat, run };
}

/** Pendant un écoulement qui ne fait qu'avancer : aucune case ne baisse ni ne disparaît. */
function onlyRises(history: Map<string, number>[]): void {
  for (let i = 1; i < history.length; i++) {
    for (const [cell, level] of history[i - 1]!) expect(history[i]!.get(cell) ?? 0, `battement ${i}, case ${cell}`).toBeGreaterThanOrEqual(level);
  }
}

/** Hauteurs des cases de la colonne (x, z) qui contiennent de l'eau. */
const column = (t: ReturnType<typeof make>, x: number, z: number, top: number) => Array.from({ length: top }, (_, y) => y).filter((y) => t.level(x, y, z) > 0);
const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);

describe("chutes", () => {
  test("20 blocs en 5 s : un bloc par battement, puis la nappe du pied", () => {
    const t = make();
    t.set(0, 20, 0, t.source);
    for (let k = 1; k <= 20; k++) {
      t.beat();
      expect(column(t, 0, 0, 20), `battement ${k}`).toEqual(range(20 - k, 20));
    }
    expect(20 * BEAT_STEPS * 0.05).toBe(5);
    expect(t.level(1, 0, 0)).toBe(0);
    onlyRises(t.run());
    for (const y of range(0, 20)) expect(t.level(0, y, 0)).toBe(FLUID_LEVELS);
    expect(t.level(1, 0, 0)).toBe(14);
    expect(t.level(0, 0, 7)).toBe(2);
    expect(t.level(1, 5, 0)).toBe(0);
  });

  test("chute de 60 blocs : peu de cases calculées, rien au repos", () => {
    const t = make();
    t.set(0, 60, 0, t.source);
    onlyRises(t.run());
    expect(t.level(7, 0, 0)).toBe(2);
    expect(t.engine.water.work.cells).toBeLessThan(2500);
    const before = { ...t.engine.water.work };
    t.beat(20);
    expect(t.engine.water.work).toEqual(before);
  });

  test("coupée, elle s'efface de haut en bas et son pied alimente jusqu'à la dernière case", () => {
    const t = make();
    t.set(0, 10, 0, t.source);
    t.run();
    t.set(0, 10, 0, AIR);
    for (let k = 1; k <= 10; k++) {
      t.beat();
      expect(column(t, 0, 0, 10), `battement ${k}`).toEqual(range(0, 10 - k));
      // Tant que le pied est sous de l'eau, sa nappe est entière.
      if (k <= 9) expect(t.level(1, 0, 0), `battement ${k}`).toBe(14);
    }
    expect(t.level(7, 0, 0)).toBe(2);
    t.run();
    expect(t.snapshot().size).toBe(0);
  });

  test("bord en pente : la case au-dessus du vide garde son niveau et fait sa chute", () => {
    const t = make(cliff(5));
    t.set(-2, 5, 0, t.source);
    onlyRises(t.run());
    expect([t.level(-1, 5, 0), t.level(0, 5, 0), t.level(1, 5, 0), t.level(2, 5, 0)]).toEqual([14, 12, 10, 0]);
    expect(column(t, 1, 0, 5)).toEqual(range(0, 5));
    expect(t.level(2, 0, 0)).toBe(14); // la nappe du pied
    expect(t.level(8, 0, 0)).toBe(2);
    t.set(-2, 5, 0, AIR);
    t.run();
    expect(t.snapshot().size).toBe(0);
  });

  test("escalier ouvert de 10 marches : la nappe repart à chaque marche", () => {
    const t = make(stairs);
    t.set(0, 0, 0, t.source);
    onlyRises(t.run(400));
    const wet = [...t.snapshot().keys()].map((k) => k.split(",").map(Number) as [number, number, number]);
    const across = wet.filter(([x, y]) => x === 10 && y === -10).map(([, , z]) => z);
    expect(Math.max(...across)).toBe(-Math.min(...across));
    expect(t.level(10, -10, 0)).toBeGreaterThan(0);
    // Demi-largeur des pieds à chaque marche : une case de plus par marche.
    const half = (x: number) => Math.max(...wet.filter(([wx, wy]) => wx === x && wy === -x).filter(([, , z]) => t.level(x, -x + 1, z) > 0).map(([, , z]) => z));
    expect(range(1, 11).map(half)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    // Au bas de l'escalier, plus de marche devant : la nappe s'étale en entier.
    expect(Math.max(...across)).toBe(15 + 7);
    const reloaded = make(stairs, { from: t });
    for (let i = 0; i < 600; i++) reloaded.engine.step();
    expect(reloaded.engine.drainChanges()).toEqual([]);
    t.set(0, 0, 0, AIR);
    t.run(600);
    expect(t.snapshot().size).toBe(0);
  });

  test("palier : la chute s'y étale en entier, sans chercher le vide, même tout proche", () => {
    for (const depth of [2, 3, 4, 6]) {
      // Falaise de 6 blocs, palier de `depth` cases, puis le vide.
      const t = make((x, y) => y === -8 || (y < 0 && y > -8 && x <= depth) || (x <= 0 && y >= 0 && y < 6));
      t.set(0, 6, 0, t.source);
      t.run();
      expect(t.level(1, 0, 0)).toBe(FLUID_LEVELS); // le pied
      for (let x = 1; x <= depth; x++) for (let z = -8; z <= 8; z++) {
        const foot = t.level(x, 1, z) > 0;
        // Plusieurs pieds (le haut de la falaise est mouillé sur 6 cases de côté) : au moins la nappe entière du pied central.
        const steps = x - 1 + Math.abs(z);
        if (!foot && steps <= 7) expect(t.level(x, 0, z), `${depth} : ${x},${z}`).toBeGreaterThanOrEqual(16 - 2 * steps);
      }
    }
  });

  test("marches de 2 ou 3 blocs de haut : l'eau s'étale en entier sur chacune", () => {
    const half = (height: number) => {
      const t = make((x, y) => y <= -1 - height * Math.min(4, Math.max(0, x)) && y >= -1 - height * 4);
      t.set(0, 0, 0, t.source);
      t.run(400);
      // Demi-largeur des pieds de chaque marche.
      return range(1, 4).map((x) => Math.max(...range(0, 40).filter((z) => t.level(x, -height * x, z) === FLUID_LEVELS && t.level(x, -height * x + 1, z) > 0)));
    };
    expect(half(1)).toEqual([6, 7, 8]);
    expect(half(2)).toEqual([6, 12, 18]);
    expect(half(3)).toEqual([6, 12, 18]);
  });

  test("hauteur d'une marche changée en jeu : même résultat qu'à froid", () => {
    // Sous le bord de la première marche, le sol est creusé puis rebouché.
    const solid: Solid = (x, y) => y <= -1 - Math.min(3, Math.max(0, x)) && y >= -8;
    const [t, cold, whole] = [make(solid), make(solid), make(solid)];
    whole.set(0, 0, 0, whole.source);
    whole.run(400);
    t.set(0, 0, 0, t.source);
    t.run(400);
    for (const w of [t, cold]) for (let z = -9; z <= 9; z++) w.set(2, -3, z, AIR);
    t.run(400);
    cold.set(0, 0, 0, cold.source);
    cold.run(400);
    expect(t.snapshot()).toEqual(cold.snapshot());
    expect(t.snapshot()).not.toEqual(whole.snapshot());
    for (let z = -9; z <= 9; z++) t.set(2, -3, z, t.stone);
    t.run(400);
    expect(t.snapshot()).toEqual(whole.snapshot());
  });

  test("escalier modifié en route : même résultat qu'à froid", () => {
    // Un bloc posé puis retiré, et une seconde source plus bas.
    const t = make(stairs);
    const cold = make(stairs);
    t.set(0, 0, 0, t.source);
    t.beat(9);
    t.set(2, -2, 0, t.stone);
    t.beat(6);
    t.set(4, -4, 0, t.source);
    t.run(400);
    t.set(2, -2, 0, AIR);
    t.run(400);
    cold.set(4, -4, 0, cold.source);
    cold.set(0, 0, 0, cold.source);
    cold.run(400);
    expect(t.snapshot()).toEqual(cold.snapshot());
    t.set(4, -4, 0, AIR);
    t.run(400);
    const one = make(stairs);
    one.set(0, 0, 0, one.source);
    one.run(400);
    expect(t.snapshot()).toEqual(one.snapshot());
  });

  test("rechargement pendant la vidange d'un escalier : l'eau n'avance nulle part", () => {
    const t = make(stairs);
    t.set(0, 0, 0, t.source);
    t.run(400);
    t.set(0, 0, 0, AIR);
    for (const beats of [4, 4, 4]) {
      t.beat(beats);
      const saved = make(stairs, { from: t });
      let before = saved.snapshot();
      for (let i = 0; i < 100; i++) {
        saved.beat();
        const now = saved.snapshot();
        for (const [cell, level] of now) expect(before.get(cell) ?? 0, cell).toBeGreaterThanOrEqual(level);
        before = now;
      }
      expect(before.size).toBe(0);
    }
  });

  test("une source posée dans une chute, même loin du pied, étale son pied en entier", () => {
    const tall: Solid = (x, y) => y <= -1 - 4 * Math.min(4, Math.max(0, x)) && y >= -30;
    for (const above of [1, 2]) {
      const [t, cold] = [make(tall), make(tall)];
      t.set(0, 0, 0, t.source);
      t.run(400);
      const before = t.level(4, -16, 4);
      t.set(4, -16 + above, 0, t.source);
      t.run(400);
      cold.set(4, -16 + above, 0, cold.source);
      cold.set(0, 0, 0, cold.source);
      cold.run(400);
      expect(t.snapshot()).toEqual(cold.snapshot());
      expect(t.level(4, -16, 4)).toBeGreaterThanOrEqual(before);
    }
  });

  test("escalier entre murs : la largeur des murs", () => {
    const t = make((x, y, z) => stairs(x, y, z) || (Math.abs(z) === 2 && y >= -11 && y <= 2) || (x === -1 && y === 0));
    t.set(0, 0, 0, t.source);
    onlyRises(t.run());
    expect([...t.snapshot().keys()].every((k) => Math.abs(Number(k.split(",")[2])) <= 1)).toBe(true);
    for (const z of [-1, 0, 1]) expect(t.level(10, -10, z)).toBeGreaterThan(0);
    expect(t.level(17, -10, 0)).toBeGreaterThan(0);
  });

  test("arrivée dans un lac : absorbée, sans étalement", () => {
    const t = make();
    for (let z = -8; z <= 8; z++) for (let x = -8; x <= 8; x++) t.set(x, 0, z, t.source);
    t.set(0, 6, 0, t.source);
    t.run();
    expect(column(t, 0, 0, 6)).toEqual(range(1, 6));
    expect(t.level(1, 1, 0)).toBe(0);
    expect(t.world.getBlock(0, 0, 0)).toBe(t.source);
  });

  test("deux chutes voisines : en couper une ne fait ni baisser ni clignoter l'autre", () => {
    const t = make();
    t.set(0, 8, 0, t.source);
    t.set(1, 8, 0, t.source);
    t.run();
    t.set(0, 8, 0, AIR);
    for (let k = 0; k < 40; k++) {
      t.beat();
      expect(column(t, 1, 0, 8)).toEqual(range(0, 8));
      expect(t.level(2, 0, 0)).toBe(14);
    }
    t.run();
    expect(column(t, 0, 0, 8).filter((y) => y > 0)).toEqual([]);
    expect(t.level(0, 0, 0)).toBe(14); // la nappe de l'autre pied
  });

  test("un bloc posé dans la chute la coupe et forme un pied ; retiré, elle reprend", () => {
    const t = make();
    t.set(0, 10, 0, t.source);
    t.run();
    const whole = t.snapshot();
    t.set(0, 5, 0, t.stone);
    t.run();
    expect(column(t, 0, 0, 10)).toEqual([0, 6, 7, 8, 9]); // au sol, la nappe des chutes voisines
    expect(t.level(1, 6, 0)).toBe(14); // le pied, sur le bloc en (0, 5, 0)
    expect(column(t, 1, 0, 6)).toEqual(range(0, 6)); // qui déborde à son tour
    t.set(0, 5, 0, AIR);
    t.run();
    expect(t.snapshot()).toEqual(whole);
  });

  test("pied enfermé modifié de l'extérieur : même résultat qu'à froid", () => {
    const pool = (t: ReturnType<typeof make>, size: number) => {
      for (let z = -size; z <= size; z++) for (let x = -size; x <= size; x++) t.set(x, 4, z, t.source);
    };
    for (const size of [2, 3]) {
      // Un bloc dans la chute, un appui cassé, un pied remplacé, une source retirée au-dessus de tout.
      const edits: [number, "stone" | "air"][] = [[1, "stone"], [-1, "air"], [0, "stone"], [4, "air"]];
      for (const [y, block] of edits) {
        const solid: Solid = (_x, sy) => sy === -1 || sy === -2;
        const [t, cold] = [make(solid), make(solid)];
        const id = block === "stone" ? t.stone : AIR;
        pool(t, size);
        t.run();
        t.set(0, y, 0, id);
        t.run();
        pool(cold, size);
        cold.set(0, y, 0, id);
        cold.run();
        expect(t.snapshot(), `${size}, y = ${y}`).toEqual(cold.snapshot());
      }
    }
  });

  test("source retirée juste au-dessus d'un pied enfermé : même résultat qu'à froid", () => {
    const [t, cold] = [make(), make()];
    for (const w of [t, cold]) for (let z = -3; z <= 3; z++) for (let x = -3; x <= 3; x++) w.set(x, 1, z, w.source);
    t.run();
    t.set(0, 1, 0, AIR);
    t.run();
    cold.set(0, 1, 0, AIR);
    cold.run();
    expect(t.snapshot()).toEqual(cold.snapshot());
  });

  test("un bloc posé loin de l'eau ne réveille que ses voisines", () => {
    const t = make();
    t.set(0, 0, 0, t.stone);
    expect(t.engine.water.activeCount).toBeLessThanOrEqual(12);
  });

  test("bords de chunk et tore : la chute les traverse, la nappe aussi", () => {
    for (const [x, z, torus] of [[15, 16, undefined], [0, 0, new Torus(2)], [31, 31, new Torus(2)]] as const) {
      const t = make(ground, { torus });
      t.set(x, 20, z, t.source);
      t.run();
      for (const y of range(0, 20)) expect(t.level(x, y, z), `${x},${y},${z}`).toBe(FLUID_LEVELS);
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) expect(t.level(x + dx * 3, 0, z + dz * 3)).toBe(10);
    }
  });

  test("terrain modifié en plein battement : même résultat qu'à froid", () => {
    for (const phase of [1, 2, 3, 4]) {
      const t = make();
      t.set(0, 10, 0, t.source);
      t.beat(4);
      for (let i = 0; i < phase; i++) t.engine.step();
      t.set(0, 4, 0, t.stone);
      for (let i = phase; i < BEAT_STEPS; i++) t.engine.step(); // fin du battement
      t.run();
      const cold = make();
      cold.set(0, 4, 0, cold.stone);
      cold.set(0, 10, 0, cold.source);
      cold.run();
      expect(t.snapshot()).toEqual(cold.snapshot());
    }
  });

  test("rechargement en pleine chute : elle se termine ; au repos : aucune écriture", () => {
    const whole = make(cliff(8));
    whole.set(-2, 8, 0, whole.source);
    whole.run();
    for (const beats of [3, 6, 12, 14]) {
      const t = make(cliff(8));
      t.set(-2, 8, 0, t.source);
      t.beat(beats);
      const saved = make(cliff(8), { from: t });
      for (let i = 0; i < 600; i++) saved.engine.step();
      expect(saved.snapshot(), `${beats}`).toEqual(whole.snapshot());
    }
    const saved = make(cliff(8), { from: whole });
    for (let i = 0; i < 200; i++) saved.engine.step();
    expect(saved.engine.drainChanges()).toEqual([]);
    expect(saved.engine.water.activeCount).toBe(0);
    saved.set(-2, 8, 0, AIR);
    saved.run();
    expect(saved.snapshot().size).toBe(0);
  });

  test("rechargement d'une chute dont la source vient de disparaître : tout se vide", () => {
    const t = make(cliff(8));
    t.set(-2, 8, 0, t.source);
    t.run();
    const saved = make(cliff(8), { from: t });
    saved.set(-2, 8, 0, AIR);
    for (let i = 0; i < 1500; i++) saved.engine.step();
    expect(saved.snapshot().size).toBe(0);
  });

  test("des blocs d'eau posés ne s'entretiennent pas, même empilés", () => {
    const t = make();
    const water = t.registry.fluidBlock("base:water", FLUID_LEVELS);
    for (const y of range(0, 4)) t.set(0, y, 0, water);
    t.run();
    expect(t.snapshot().size).toBe(0);
  });

  test("hors de portée verticale rien n'avance ; la chute reprend à l'approche", () => {
    const t = make();
    t.set(0, 200, 0, t.source);
    for (let i = 0; i < 2000; i++) t.engine.step(2048, [[0, 200, 0]]);
    const reached = Math.min(...column(t, 0, 0, 200));
    expect(reached).toBeGreaterThan(0);
    for (let i = 0; i < 2000; i++) t.engine.step(2048, [[0, 60, 0]]);
    expect(t.level(0, 0, 0)).toBe(FLUID_LEVELS);
    expect(t.level(1, 0, 0)).toBe(14);
  });

  test("falaise de 60 cases : toutes les cases du bord tombent, à coût borné", () => {
    const t = make(cliff(6));
    for (let z = 0; z < 60; z++) t.set(0, 6, z, t.source);
    onlyRises(t.run(400));
    for (let z = 0; z < 60; z++) expect(column(t, 1, z, 6), `${z}`).toEqual(range(0, 6));
    expect(t.level(8, 0, 30)).toBe(2);
    expect(t.engine.water.work.cells).toBeLessThan(40_000);
    const before = { ...t.engine.water.work };
    t.beat(20);
    expect(t.engine.water.work).toEqual(before);
    for (let z = 0; z < 60; z++) t.set(0, 6, z, AIR);
    t.run(600);
    expect(t.snapshot().size).toBe(0);
  });
});

describe("maillage d'une chute", () => {
  test("eau basse seule entre deux vides (trou d'une cuve vidée) : elle garde sa hauteur au lieu de se confondre avec le sol", () => {
    // Un seul bloc en (5, 4, 5) ; l'eau posée dessus n'a que du vide autour d'elle.
    const t = make((x, y, z) => x === 5 && y === 4 && z === 5);
    t.set(5, 5, 5, t.world.registry.fluidBlock("base:water", 2));
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const heights: number[] = [];
    for (let i = 0; i < f.positions.length; i += 3) if (f.normals[i + 1] === 1) heights.push(f.positions[i + 1]!);
    // Au milieu, son niveau ; au bord, l'épaisseur du contour, jamais le sol.
    expect(Math.max(...heights)).toBeCloseTo(5.125);
    expect(Math.min(...heights)).toBeCloseTo(5 + RIM_HEIGHT);
  });

  test("bord d'une nappe dans l'air : la surface y descend en biseau, sans paroi", () => {
    // Marches vers l'est ; le côté de la cascade est à l'air libre sur chaque marche.
    const t = make((x, y) => y <= 9 - Math.min(6, Math.max(0, x - 1)) && y >= 0);
    t.set(1, 10, 8, t.source);
    for (const z of [7, 9]) t.set(1, 10, z, t.stone);
    t.run();
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const heights: number[] = [];
    for (let i = 0; i < f.positions.length / 3; i++) {
      const [x, y, z] = [f.positions[i * 3]!, f.positions[i * 3 + 1]!, f.positions[i * 3 + 2]!];
      if (f.normals[i * 3 + 1] !== 1 || x < 3 || x > 6 || !Number.isInteger(x) || !Number.isInteger(z)) continue; // les coins des cases
      const cell = (dx: number, dz: number) => t.level(x + dx, Math.ceil(y - 1e-3) - 1, z + dz);
      const around = [cell(-1, -1), cell(0, -1), cell(-1, 0), cell(0, 0)];
      if (around.some((l) => l > 0) && !around.includes(FLUID_LEVELS) && around.includes(0)) heights.push(y - Math.floor(y));
    }
    expect(heights).not.toHaveLength(0);
    for (const h of heights) expect(h).toBeLessThanOrEqual(2 / FLUID_LEVELS + 1e-6);
  });

  test("couloir qui débouche sur le vide : la pente commence sur la case avant le bord, et finit au-dessus de la chute", () => {
    // Couloir d'une ou deux cases de large, source à 1, 3 ou 5 cases du bord (x = 8).
    for (const width of [1, 2]) for (const far of [1, 3, 5]) {
      const t = make((x, y, z) => y === 0 || (y > 0 && y <= 6 && x < 8 && (y < 6 || z < 8 || z >= 8 + width)));
      t.set(8 - far, 6, 8, t.source);
      t.run();
      const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
      const at = (x: number, z: number) => {
        // Les angles libres de la chute sont arrondis.
        const near = (a: number, b: number) => Math.abs(a - b) < (x > 8 ? 0.31 : 1e-6);
        const ys = range(0, f.positions.length / 3).filter((i) => f.normals[i * 3 + 1] === 1 && near(f.positions[i * 3]!, x) && near(f.positions[i * 3 + 2]!, z) && f.positions[i * 3 + 1]! >= 6);
        return Math.max(...ys.map((i) => f.positions[i * 3 + 1]!)) - 6;
      };
      for (const z of [8, 9]) {
        const name = `largeur ${width}, source à ${far}, z = ${z}`;
        expect(at(8, z), name).toBeGreaterThan(SLOPE_START * EDGE_HEIGHT); // au bord
        expect(at(8, z), name).toBeLessThan(at(7, z));
        expect(at(9, z), name).toBe(0); // au-dessus de la chute
      }
    }
  });

  test("bord d'une cascade : au pied de chaque chute, la surface monte jusqu'à l'eau du dessus, sans trou", () => {
    const t = make((x, y) => y <= 9 - Math.min(6, Math.max(0, x - 1)) && y >= 0);
    t.set(1, 10, 8, t.source);
    for (const z of [7, 9]) t.set(1, 10, z, t.stone);
    t.run();
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const heights = new Map<string, number>();
    let checked = 0;
    for (let i = 0; i < f.positions.length / 3; i++) {
      const [x, z] = [f.positions[i * 3]!, f.positions[i * 3 + 2]!];
      // Couche de la face : le sommet de surface le plus bas de ses 4 sommets la donne.
      const base = i - (i % 4);
      if (f.normals[i * 3 + 1] !== 1 || x < 3 || x > 6 || z < 1 || z > 15 || !Number.isInteger(x) || !Number.isInteger(z)) continue;
      const layer = Math.floor(f.cells[base / 4]! / (CHUNK_SIZE * CHUNK_SIZE));
      const fallen = [[-1, -1], [0, -1], [-1, 0], [0, 0]].some(([dx, dz]) => t.level(x + dx!, layer, z + dz!) === FLUID_LEVELS && t.level(x + dx!, layer + 1, z + dz!) > 0);
      if (!fallen) continue;
      checked++;
      // L'épaisseur de la pente suit la quantité d'eau, mais toutes les faces qui touchent ce coin y ont la même hauteur.
      const name = `${x},${layer},${z}`;
      const y = f.positions[i * 3 + 1]!;
      expect(y, name).toBeGreaterThan(layer);
      expect(y, name).toBeLessThanOrEqual(layer + 1);
      expect(heights.get(name) ?? y, name).toBe(y);
      heights.set(name, y);
    }
    expect(checked).toBeGreaterThan(0);
  });

  test("les deux côtés d'une cascade ont la même forme : chaque dessus est coupé par sa diagonale la plus haute", () => {
    const t = make((x, y) => y <= 9 - Math.min(6, Math.max(0, x - 1)) && y >= 0);
    t.set(1, 10, 8, t.source);
    t.run();
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    let turned = 0;
    for (let i = 0; i < f.indices.length; i += 6) {
      const [a, b, c, d, e, g] = f.indices.subarray(i, i + 6) as unknown as [number, number, number, number, number, number];
      const base = Math.min(a, b, c, d, e, g);
      expect([...new Set([a, b, c, d, e, g])].sort((p, q) => p - q)).toEqual([base, base + 1, base + 2, base + 3]);
      // Les dessus d'une case entière ; au bord, l'éventail part du centre.
      if (f.normals[base * 3 + 1] !== 1 || !range(0, 4).every((k) => Number.isInteger(f.positions[(base + k) * 3]!) && Number.isInteger(f.positions[(base + k) * 3 + 2]!))) continue;
      const y = (k: number) => f.positions[(base + k) * 3 + 1]!;
      const other = [a, b, c].includes(base + 1) && [d, e, g].includes(base + 1);
      if (other) turned++;
      expect(other ? y(1) + y(3) : y(0) + y(2)).toBeGreaterThanOrEqual((other ? y(0) + y(2) : y(1) + y(3)) - 1e-3);
    }
    expect(turned).toBeGreaterThan(0);
  });

  test("un fluide de mod épais garde son dessin : au bord du vide, à côté d'une source, sa surface ne plonge pas", () => {
    const t = make((x, y) => y === 5 && x <= 4);
    t.registry.registerFluid({ name: "m:boue", color: 0x806040, alpha: 1, viscosity: 8, hot: false });
    t.set(4, 6, 4, t.registry.fluidBlock("m:boue", "source"));
    t.set(5, 6, 4, t.registry.require("m:boue_12"));
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const edge = range(0, f.positions.length / 3).filter((i) => f.positions[i * 3] === 6 && f.normals[i * 3 + 1] === 1).map((i) => f.positions[i * 3 + 1]!);
    expect(edge).not.toHaveLength(0);
    for (const y of edge) expect(y).toBeGreaterThan(6.5);
  });

  test("escalier : la surface descend d'une seule pente, d'un bloc par case", () => {
    const t = make((x, y) => y === 9 - Math.min(6, Math.max(0, x - 1)));
    t.set(1, 10, 8, t.source);
    t.run();
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    // Dessus des cases de la rangée z = 8 : la pente part du bord de la source (x = 2), puis perd un bloc par marche.
    const heights = new Map<number, number>();
    for (let i = 0; i < f.positions.length / 3; i++) {
      const [x, y, z] = [f.positions[i * 3]!, f.positions[i * 3 + 1]!, f.positions[i * 3 + 2]!];
      if (z === 8 && f.normals[i * 3 + 1] === 1 && x >= 2 && x <= 7) heights.set(x, Math.max(heights.get(x) ?? -Infinity, y));
    }
    expect(heights.get(2)).toBeLessThan(11);
    expect(heights.get(2)).toBeGreaterThan(10.5);
    expect(range(3, 8).map((x) => heights.get(x))).toEqual([10, 9, 8, 7, 6]);
  });

  const faces = (t: ReturnType<typeof make>) => meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;

  test("de la pente à la nappe, la paroi est continue et le bas des chutes peut descendre", () => {
    const t = make((x, y) => y === -1 || (x <= 2 && y >= 0 && y < 5));
    t.set(1, 5, 4, t.source);
    t.run();
    // À deux cases de la source, la chute n'est pas pleine : elle a son propre maillage.
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).streams!;
    // Face est de la colonne de chute (x = 3 → plan x = 4), case z = 4 : une bande par bloc, sans trou de 0 à 5.
    const spans: [number, number][] = [];
    for (let q = 0; q < f.tops.length; q += 4) {
      const xs = [0, 1, 2, 3].map((j) => f.positions[(q + j) * 3]!);
      const ys = [0, 1, 2, 3].map((j) => f.positions[(q + j) * 3 + 1]!);
      const zs = [0, 1, 2, 3].map((j) => f.positions[(q + j) * 3 + 2]!);
      if (xs.every((x) => x === 4) && Math.min(...zs) === 4 && Math.max(...zs) === 5) spans.push([Math.min(...ys), Math.max(...ys)]);
    }
    // La nappe du pied s'étale au-delà : la bande du bas n'a plus de paroi, celles du dessus se suivent.
    spans.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) expect(spans[i]![0]).toBeCloseTo(spans[i - 1]![1]);
    expect(spans[spans.length - 1]![1]).toBeGreaterThanOrEqual(5);
    expect(spans[0]![0]).toBeLessThanOrEqual(1);
    expect([...f.tops].some((k) => k >= HANG_KEY && k < FOLLOW_KEY)).toBe(true);
  });
});

test("canal pas encore calculé en haut d'une chute : le profil n'est pas pris pour celui d'un canal, et sera relu", () => {
  const t = make(cliff(1));
  t.set(-3, 1, 0, t.source);
  t.run();
  const water = t.engine.water as unknown as { canals: { level(): number | undefined }; readFlow(x: number, y: number, z: number, before?: number): number; unread: Set<number> };
  const known = water.readFlow(1, 0, 0);
  water.canals.level = () => undefined; // région en cours de calcul
  expect(water.readFlow(1, 0, 0, known)).toBe(known);
  expect(water.readFlow(1, 0, 0)).toBe(-1); // origine inconnue, et non 0 comme sous un canal
  expect(water.unread.size).toBe(1);
});
