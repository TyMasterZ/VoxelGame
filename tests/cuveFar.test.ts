import { describe, expect, test } from "vitest";
import { createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { decode } from "../src/world/cellKey";
import { FluidEngine } from "../src/world/fluidEngine";
import { FLUID_RANGE, type Viewer } from "../src/world/fluids";
import { FILL_RATE } from "../src/world/water/pool";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

/** Côté intérieur d'une cuve, hauteur de ses parois, et écart entre deux cuves. */
const SIDE = 5;
const DEPTH = 12;
const PITCH = SIDE + 3;

/** `n` × `n` cuves séparées, une source dans un coin de chacune, sur un sol de pierre ; renvoie leur volume (seizièmes) après des battements. */
function tanks(n: number) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const source = registry.fluidBlock("base:water", "source");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const engine = new FluidEngine(world);
  const origins: [number, number][] = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) origins.push([i * PITCH, j * PITCH]);
  for (const [ox, oz] of origins) {
    for (let z = -1; z <= SIDE; z++) {
      for (let x = -1; x <= SIDE; x++) {
        world.setBlock(ox + x, 0, oz + z, canal);
        if (x === -1 || x === SIDE || z === -1 || z === SIDE) for (let y = 1; y <= DEPTH; y++) world.setBlock(ox + x, y, oz + z, canal);
      }
    }
    world.setBlock(ox, 1, oz, source);
  }
  return (beats: number, viewer: Viewer) => {
    for (let i = 0; i < beats * BEAT_STEPS; i++) engine.step(2048, [viewer]);
    let volume = 0;
    for (const [ox, oz] of origins) {
      for (let y = 1; y <= DEPTH; y++) {
        for (let z = 0; z < SIDE; z++) {
          for (let x = 0; x < SIDE; x++) {
            const fluid = registry.get(world.getBlock(ox + x, y, oz + z)).fluid;
            if (fluid && !fluid.source) volume += fluid.level;
          }
        }
      }
    }
    return volume;
  };
}

/**
 * Seizièmes écrits dans les trous entre deux cuves pour montrer l'eau de l'autre côté : un affichage, qui n'est le volume d'aucune cuve.
 */
function shown(engine: FluidEngine, keep: (x: number, y: number, z: number) => boolean = () => true): number {
  const { pools } = engine.water as unknown as { pools: { gauges: Set<number>; drips: Map<number, number>; byCell: Map<number, { water: Map<number, number> }> } };
  let sum = 0;
  for (const key of pools.gauges) {
    const own = pools.byCell.get(key)?.water.get(key);
    if (own !== undefined && keep(...decode(key))) sum += Math.max(0, pools.drips.get(key)! - own);
  }
  return sum;
}

describe("cuves loin des joueurs", () => {
  const near: Viewer = [2, 1, 2];
  const far: Viewer = [1000, 1, 1000];
  /** Volume ajouté pendant `beats` battements, près puis loin, après une découverte près des joueurs ; et le nombre de ceux qui ont ajouté. */
  const added = (n: number, viewer: Viewer, beats = 16) => {
    const run = tanks(n);
    let last = run(12, near);
    const start = last;
    let changed = 0;
    for (let i = 0; i < beats; i++) {
      const now = run(1, viewer);
      if (now !== last) changed++;
      last = now;
    }
    return { volume: last - start, changed };
  };

  test("un réseau lointain : un bilan sur quatre, même volume en moyenne", () => {
    const [watched, unseen] = [added(1, near), added(1, far)];
    expect(watched.changed).toBe(16);
    expect(unseen.changed).toBeLessThanOrEqual(5);
    expect(Math.abs(unseen.volume - watched.volume)).toBeLessThanOrEqual(4 * FILL_RATE);
  });

  test("un réseau lointain finit au même volume", () => {
    const final = (viewer: Viewer) => {
      const run = tanks(1);
      run(12, near);
      return run(250, viewer);
    };
    expect(final(far)).toBe(final(near));
  });

  test("cent réseaux lointains : de même, sans bilans enchaînés", () => {
    const [watched, unseen] = [added(10, near, 8), added(10, far, 8)];
    expect(Math.abs(unseen.volume - watched.volume)).toBeLessThanOrEqual(100 * 4 * FILL_RATE);
    expect(unseen.volume).toBeLessThanOrEqual(100 * 12 * FILL_RATE);
  }, 30_000);
});

/** Deux cuves à paroi commune (x = `SIDE`), la première ou la seconde (`east`) pleine aux trois quarts. */
function pair(east = false) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const water = registry.fluidBlock("base:water", 16);
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const engine = new FluidEngine(world);
  const end = 2 * SIDE + 1;
  for (let z = -1; z <= SIDE; z++) {
    for (let x = -1; x <= end; x++) {
      world.setBlock(x, 0, z, canal);
      if (x === -1 || x === SIDE || x === end || z === -1 || z === SIDE) for (let y = 1; y <= DEPTH; y++) world.setBlock(x, y, z, canal);
      else for (let y = 1; x < SIDE !== east && y < DEPTH; y++) world.setBlock(x, y, z, water);
    }
  }
  const step = (viewer: Viewer) => engine.step(2048, [viewer]);
  /** Volume (seizièmes) des cases à l'est de `from`, ouvertures comprises. */
  const volume = (from = 0) => {
    let sum = 0 - shown(engine, (x) => x >= from);
    for (let y = 1; y <= DEPTH; y++) {
      for (let z = 0; z < SIDE; z++) {
        for (let x = from; x < end; x++) sum += registry.get(world.getBlock(x, y, z)).fluid?.level ?? 0;
      }
    }
    return sum;
  };
  /** Des cuves vides à chercher, à l'écart : la recherche dure plusieurs battements. */
  const search = (n: number) => {
    for (let i = 0; i < n * n; i++) {
      const [ox, oz] = [(i % n) * PITCH, (Math.floor(i / n) + 4) * PITCH];
      for (let z = -1; z <= SIDE; z++) {
        for (let x = -1; x <= SIDE; x++) {
          world.setBlock(ox + x, 0, oz + z, canal);
          if (x === -1 || x === SIDE || z === -1 || z === SIDE) for (let y = 1; y <= DEPTH; y++) world.setBlock(ox + x, y, oz + z, canal);
        }
      }
    }
  };
  const source = () => world.setBlock(0, 1, 0, registry.fluidBlock("base:water", "source"));
  return { step, volume, search, source, open: () => world.setBlock(SIDE, 1, 2, 0) };
}

describe("cuves reliées à cheval sur la limite de vue", () => {
  /** La première cuve est à portée, la seconde non. */
  const between: Viewer = [2 - FLUID_RANGE, 1, 2];

  test("ce que la cuve proche donne est ce que la lointaine reçoit", () => {
    const { step, volume, open } = pair();
    for (let i = 0; i < 12 * BEAT_STEPS; i++) step([2, 1, 2]);
    const start = volume();
    open();
    const totals = new Set<number>();
    for (let i = 0; i < 40 * BEAT_STEPS; i++) {
      step(between);
      totals.add(volume());
    }
    expect(volume(SIDE + 1)).toBeGreaterThan(0);
    expect([...totals]).toEqual([start]);
  }, 30_000);
});

describe("cuves reliées pendant une recherche", () => {
  test("la cuve à source ne reçoit de sa voisine que ce que celle-ci perd", () => {
    const { step, volume, search, source, open } = pair(true);
    source();
    const viewer: Viewer = [2, 1, 2];
    for (let i = 0; i < 12 * BEAT_STEPS; i++) step(viewer);
    search(12);
    open();
    const start = volume();
    let most = 0;
    for (let beat = 1; beat <= 12; beat++) {
      for (let i = 0; i < BEAT_STEPS; i++) step(viewer);
      most = Math.max(most, volume() - start - FILL_RATE * beat);
    }
    expect(most).toBeLessThanOrEqual(0);
  }, 30_000);
});

/** Une petite cuve pleine au-dessus du bout est d'une longue cuve vide, séparées par du vide : aucune ouverture ne les relie. */
function stacked() {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const water = registry.fluidBlock("base:water", 16);
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const engine = new FluidEngine(world);
  const basin = (x0: number, x1: number, base: number, height: number, fill: boolean) => {
    for (let z = -1; z <= SIDE; z++) {
      for (let x = x0 - 1; x <= x1 + 1; x++) {
        world.setBlock(x, base, z, canal);
        const wall = x < x0 || x > x1 || z === -1 || z === SIDE;
        for (let y = base + 1; y <= base + height; y++) if (wall || fill) world.setBlock(x, y, z, wall ? canal : water);
      }
    }
  };
  basin(0, 9, 0, 2, false);
  basin(7, 9, 5, 2, true);
  const step = (viewer: Viewer) => engine.step(2048, [viewer]);
  /** Volume (seizièmes) des deux cuves, hors de la chute entre elles. */
  const volume = (layers: number[] = [1, 2, 6, 7]) => {
    let sum = 0;
    for (const y of layers) {
      for (let z = 0; z < SIDE; z++) {
        for (let x = 0; x <= 9; x++) sum += registry.get(world.getBlock(x, y, z)).fluid?.level ?? 0;
      }
    }
    return sum;
  };
  return { step, volume, open: () => world.setBlock(8, 5, 2, 0) };
}

describe("chute d'une cuve lointaine dans une cuve proche", () => {
  test("rien ne se perd entre les deux", () => {
    const { step, volume, open } = stacked();
    const viewer: Viewer = [2, 1, 2];
    for (let i = 0; i < 12 * BEAT_STEPS; i++) step(viewer);
    const start = volume();
    open();
    for (let i = 0; i < 40 * BEAT_STEPS; i++) step([1 - FLUID_RANGE, 1, 2]);
    expect(volume([1, 2])).toBeGreaterThan(0);
    for (let i = 0; i < 200 * BEAT_STEPS; i++) step(viewer);
    expect(volume()).toBe(start);
  }, 30_000);
});
