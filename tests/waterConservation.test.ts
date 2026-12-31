/** Ce qui est donné est reçu : une cuve plus basse ne reçoit jamais plus que ce que celle du haut a perdu. */
import { describe, expect, test } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { isFed } from "../src/world/water/terrain";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

type Range = [number, number];
/** Intérieur d'une cuve : ses cases, son fond de canal en y0 - 1 et ses parois jusqu'en y1. */
interface Tank {
  x: Range;
  z: Range;
  y: Range;
}

function make(tanks: Tank[], filled: number[], ground: [Range, Range, number][] = [], from?: World) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const each = (x: Range, z: Range, y: Range, visit: (x: number, y: number, z: number) => void) => {
    for (let cy = y[0]; cy <= y[1]; cy++) for (let cz = z[0]; cz <= z[1]; cz++) for (let cx = x[0]; cx <= x[1]; cx++) visit(cx, cy, cz);
  };
  for (const [x, z, y] of ground) each(x, z, [y, y], (...c) => world.setBlock(...c, stone));
  for (const t of tanks) {
    each(t.x, t.z, [t.y[0] - 1, t.y[0] - 1], (...c) => world.setBlock(...c, canal));
    each([t.x[0] - 1, t.x[1] + 1], [t.z[0] - 1, t.z[1] + 1], t.y, (x, y, z) => {
      if (x < t.x[0] || x > t.x[1] || z < t.z[0] || z > t.z[1]) world.setBlock(x, y, z, canal);
    });
  }
  for (const i of filled) each(tanks[i]!.x, tanks[i]!.z, tanks[i]!.y, (...c) => world.setBlock(...c, registry.fluidBlock("base:water", FLUID_LEVELS)));
  // Monde rechargé : les modifications de `from` reprennent la place des blocs.
  for (const key of from?.editedChunkKeys() ?? []) {
    const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
    world.restoreChunkEdits(cx, cy, cz, from!.chunkEdits(key));
  }
  const engine = new FluidEngine(world);
  const volume = (i: number) => {
    let sum = 0;
    each(tanks[i]!.x, tanks[i]!.z, tanks[i]!.y, (...c) => {
      const def = registry.get(world.getBlock(...c));
      if (isFed(def)) sum += def.fluid!.level;
    });
    return sum;
  };
  const run = () => {
    let idle = 0;
    for (let i = 0; i < 2000 * BEAT_STEPS && idle < 5 * BEAT_STEPS; i++) {
      engine.step(2048);
      idle = engine.water.activeCount === 0 ? idle + 1 : 0;
    }
    expect(engine.water.activeCount).toBe(0);
  };
  return { world, volume, run, engine };
}

/** Cuve haute en x 1..3 (fond en y 6) et cuve basse large sous sa paroi est, en x 4..9. */
const HIGH: Tank = { x: [1, 3], z: [1, 3], y: [6, 9] };
const LOW: Tank = { x: [4, 9], z: [1, 3], y: [1, 3] };

function water(t: ReturnType<typeof make>, cell: [number, number, number]): number {
  const def = t.world.registry.get(t.world.getBlock(...cell));
  return isFed(def) ? def.fluid!.level : 0;
}

/** Perce puis mène au repos ; renvoie ce que la cuve haute a perdu et ce que les autres ont gagné. */
function pierce(t: ReturnType<typeof make>, holes: [number, number, number][], below: number[]) {
  const before = t.volume(0);
  for (const hole of holes) t.world.setBlock(...hole, 0);
  t.run();
  const received = below.map((i) => t.volume(i));
  return { lost: before - t.volume(0), received };
}

describe("eau sortie d'une cuve : jamais plus reçue que sortie", () => {
  const cases: [string, [number, number, number][]][] = [
    ["un filet", [[4, 9, 2]]],
    ["un jet au fond", [[4, 6, 2]]],
    ["deux trous superposés", [[4, 6, 2], [4, 8, 2]]],
  ];
  for (const [name, holes] of cases) {
    test(name, () => {
      const { lost, received: [low] } = pierce(make([HIGH, LOW], [0]), holes, [1]);
      expect(low).toBeGreaterThan(0);
      expect(low).toBeLessThanOrEqual(lost);
    });
  }

  test("un trou large", () => {
    const high: Tank = { x: [1, 3], z: [1, 5], y: [6, 9] };
    const low: Tank = { x: [4, 9], z: [1, 5], y: [1, 3] };
    const { lost, received: [got] } = pierce(make([high, low], [0]), [[4, 6, 2], [4, 6, 3]], [1]);
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThanOrEqual(lost);
  });

  test("un trou de plancher", () => {
    const low: Tank = { x: [1, 3], z: [1, 3], y: [1, 3] };
    const { lost, received: [got] } = pierce(make([HIGH, low], [0]), [[2, 5, 2]], [1]);
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThanOrEqual(lost);
  });

  test("une cascade de trois cuves", () => {
    const top: Tank = { x: [1, 3], z: [1, 3], y: [11, 14] };
    const middle: Tank = { x: [4, 9], z: [1, 3], y: [6, 8] };
    const bottom: Tank = { x: [10, 15], z: [1, 3], y: [1, 3] };
    const t = make([top, middle, bottom], [0]);
    const first = pierce(t, [[4, 11, 2]], [1, 2]);
    expect(first.received[0]! + first.received[1]!).toBeLessThanOrEqual(first.lost);
    const before = [t.volume(0), t.volume(1), t.volume(2)];
    t.world.setBlock(10, 6, 2, 0);
    t.run();
    expect(t.volume(2)).toBeGreaterThan(before[2]!);
    expect(t.volume(0) + t.volume(1) + t.volume(2)).toBeLessThanOrEqual(before[0]! + before[1]! + before[2]!);
  });
});

describe("eau passée par le sol : elle remplit la cuve où elle retombe", () => {
  // Un palier de pierre sous le trou ; la nappe en tombe sur le bord de la cuve basse, puis dedans.
  const ledge: [Range, Range, number][] = [[[4, 5], [1, 3], 5]];
  const low: Tank = { x: [7, 10], z: [1, 3], y: [1, 3] };
  const full = (t: Tank) => (t.x[1] - t.x[0] + 1) * (t.z[1] - t.z[0] + 1) * (t.y[1] - t.y[0] + 1) * FLUID_LEVELS;
  const beats = (t: ReturnType<typeof make>, n: number) => {
    for (let i = 0; i < n * BEAT_STEPS; i++) t.engine.step(2048);
  };

  test("la cuve basse reçoit, jamais plus que ce qui est sorti", () => {
    const { lost, received: [got] } = pierce(make([HIGH, low], [0], ledge), [[4, 6, 2]], [1]);
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThanOrEqual(lost);
  });

  test("deux jets d'une cuve alimentée dans la même cuve percée : repos", () => {
    const t = make([HIGH, { x: [0, 9], z: [0, 9], y: [1, 3] }], [0]);
    t.world.setBlock(2, 6, 2, t.world.registry.fluidBlock("base:water", "source"));
    for (const hole of [[4, 6, 2], [2, 6, 4], [10, 1, 2]] as [number, number, number][]) t.world.setBlock(...hole, 0);
    t.run();
    expect(t.volume(1)).toBeGreaterThan(0);
  });

  test("alimentée par une source, elle finit pleine, puis repos sans écriture, même rechargée", () => {
    const t = make([HIGH, low], [0], ledge);
    t.world.setBlock(2, 6, 2, t.world.registry.fluidBlock("base:water", "source"));
    t.run();
    t.world.setBlock(4, 6, 2, 0);
    t.run();
    expect(t.volume(1)).toBe(full(low));
    t.engine.drainChanges();
    beats(t, 40);
    expect(t.engine.drainChanges()).toEqual([]);
    const saved = make([HIGH, low], [], [], t.world);
    beats(saved, 100);
    expect(saved.engine.drainChanges()).toEqual([]);
    expect(saved.engine.water.activeCount).toBe(0);
  });

  test("deux cuves atteintes par la même nappe se partagent ce qui sort", () => {
    const side: Tank = { x: [4, 5], z: [5, 7], y: [1, 3] };
    const { lost, received: [first, second] } = pierce(make([HIGH, low, side], [0], ledge), [[4, 6, 2]], [1, 2]);
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(0);
    expect(first! + second!).toBeLessThanOrEqual(lost);
  });

  test("un escalier de deux paliers", () => {
    const far: Tank = { x: [9, 12], z: [1, 3], y: [1, 2] };
    const { lost, received: [got] } = pierce(make([HIGH, far], [0], [...ledge, [[6, 7], [1, 3], 3]]), [[4, 6, 2]], [1]);
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThanOrEqual(lost);
  });

  test("une cascade de trois cuves par le sol", () => {
    const top: Tank = { x: [1, 3], z: [1, 3], y: [11, 14] };
    const middle: Tank = { x: [7, 9], z: [1, 3], y: [6, 8] };
    const bottom: Tank = { x: [13, 16], z: [1, 3], y: [1, 3] };
    const t = make([top, middle, bottom], [0], [[[4, 5], [1, 3], 10], [[10, 11], [1, 3], 5]]);
    const total = () => t.volume(0) + t.volume(1) + t.volume(2);
    const before = total();
    const first = pierce(t, [[4, 11, 2]], [1]);
    expect(first.received[0]).toBeGreaterThan(0);
    expect(total()).toBeLessThanOrEqual(before);
    const held = total();
    t.world.setBlock(10, 6, 2, 0);
    t.run();
    expect(t.volume(2)).toBeGreaterThan(0);
    expect(total()).toBeLessThanOrEqual(held);
  });

  test("mêlée à une vraie source, la cuve ajoute au plus ce qu'elle a perdu", () => {
    // La source est sur le second palier : sa nappe n'atteint pas le trou, qui ne la prend pas pour une arrivée.
    const far: Tank = { x: [9, 14], z: [1, 9], y: [1, 2] };
    const after = (hole: boolean) => {
      const t = make([HIGH, far], [0], [...ledge, [[6, 7], [1, 3], 3]]);
      const before = t.volume(0);
      t.world.setBlock(7, 4, 1, t.world.registry.fluidBlock("base:water", "source"));
      if (hole) t.world.setBlock(4, 6, 2, 0);
      beats(t, 10);
      return { got: t.volume(1), lost: before - t.volume(0) };
    };
    const alone = after(false);
    const mixed = after(true);
    expect(alone.got).toBeLessThan(full(far));
    expect(mixed.got).toBeGreaterThan(alone.got);
    expect(mixed.got).toBeLessThanOrEqual(alone.got + mixed.lost);
  });

  test("trou rebouché : la cuve basse cesse de se remplir", () => {
    const t = make([HIGH, low], [0], ledge);
    const before = t.volume(0);
    t.world.setBlock(4, 6, 2, 0);
    for (let i = 0; i < 200 && t.volume(1) === 0; i++) beats(t, 1);
    expect(t.volume(1)).toBeGreaterThan(0);
    t.world.setBlock(4, 6, 2, t.world.registry.require("base:canal"));
    const lost = before - t.volume(0);
    t.run();
    const got = t.volume(1);
    expect(got).toBeLessThanOrEqual(lost);
    beats(t, 40);
    expect(t.volume(1)).toBe(got);
  });
});

describe("repos sans source", () => {
  test("une cuve basse pleine n'entretient pas un va-et-vient entre les deux hautes qu'elle relie", () => {
    const low: Tank = { x: [1, 3], z: [1, 3], y: [1, 2] };
    const first: Tank = { x: [5, 7], z: [1, 3], y: [1, 5] };
    const second: Tank = { x: [9, 11], z: [1, 3], y: [1, 5] };
    for (const [a, b, height] of [[437, 438, 1], [437, 438, 2], [437, 438, 3], [437, 437, 3]] as const) {
      const t = make([low, first, second], [0]);
      const level = t.world.registry;
      for (const [x0, volume] of [[5, a], [9, b]] as const) {
        // Couche par couche de 9 cases, le reste d'une couche réparti au seizième.
        for (let i = 0; i < Math.ceil(volume / 144) * 9; i++) {
          const layer = Math.min(144, volume - 144 * Math.floor(i / 9));
          const amount = Math.floor(layer / 9) + (i % 9 < layer % 9 ? 1 : 0);
          if (amount > 0) t.world.setBlock(x0 + (i % 3), 1 + Math.floor(i / 9), 1 + Math.floor((i % 9) / 3), level.fluidBlock("base:water", amount));
        }
      }
      t.run();
      const total = () => t.volume(0) + t.volume(1) + t.volume(2);
      const before = total();
      t.world.setBlock(4, 1, 2, 0);
      t.world.setBlock(8, height, 2, 0);
      t.run();
      // Les cases des trous gardent leur part.
      expect(total() + water(t, [4, 1, 2]) + water(t, [8, height, 2])).toBe(before);
    }
  });
});

describe("cuve qui attend un canal", () => {
  test("elle ne bouge pas tant qu'il n'est pas calculé, sans retenir les autres réseaux ni attendre sans fin", () => {
    // Une cuve percée vers le dehors, et deux cuves à paroi commune, loin d'elle.
    const leaking: Tank = { x: [1, 3], z: [1, 3], y: [1, 3] };
    const left: Tank = { x: [20, 22], z: [1, 3], y: [1, 4] };
    const right: Tank = { x: [24, 26], z: [1, 3], y: [1, 4] };
    const t = make([leaking, left, right], [0, 1]);
    const canals = (t.engine.water as unknown as { canals: { level: () => number | undefined } }).canals;
    canals.level = () => undefined;
    const beats = (n: number) => {
      for (let i = 0; i < n * BEAT_STEPS; i++) t.engine.step(2048);
    };
    const before = t.volume(0);
    t.world.setBlock(0, 1, 2, 0);
    t.world.setBlock(23, 1, 2, 0);
    beats(8);
    expect(t.volume(0)).toBe(before);
    expect(t.volume(2)).toBeGreaterThan(0);
    beats(60);
    expect(t.volume(0)).toBeLessThan(before);
  });
});

describe("calcul étalé sur les pas", () => {
  /** Perce en `hole` et change un bloc loin de l'eau à des pas quelconques ; renvoie l'eau avant et après, case du trou comprise. */
  function disturb(tanks: Tank[], hole: [number, number, number]) {
    const t = make(tanks, [0]);
    const before = t.volume(0);
    t.world.setBlock(...hole, 0);
    // Des blocs posés loin de l'eau mais dans la boîte des cuves les font relire.
    for (let i = 0; i < 60; i++) {
      for (let n = 0; n < 3; n++) t.engine.step(2048);
      t.world.setBlock(10, 8, 3, i % 2 === 0 ? t.world.registry.require("base:stone") : 0);
    }
    t.run();
    return { before, after: t.volume(0) + t.volume(1) + water(t, hole), received: t.volume(1) };
  }

  test("un bloc changé en plein bilan ne crée ni ne perd d'eau entre deux cuves sans sortie, et l'aperçu des écoulements repart", () => {
    const left: Tank = { x: [1, 3], z: [1, 3], y: [1, 4] };
    const right: Tank = { x: [5, 7], z: [1, 3], y: [1, 4] };
    const { before, after, received } = disturb([left, right], [4, 1, 2]);
    expect(after).toBe(before);
    expect(received).toBeGreaterThan(0);
  });

  test("un bloc changé en plein bilan ne crée pas d'eau quand elle passe dehors", () => {
    // Le filet du trou coule en partie sur la paroi : cette eau-là est perdue.
    const { before, after, received } = disturb([HIGH, LOW], [4, 9, 2]);
    expect(after).toBeLessThanOrEqual(before);
    expect(received).toBeGreaterThan(0);
  });
});
