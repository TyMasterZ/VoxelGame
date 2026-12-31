/** Débordement des cuves (le haut est le bloc de paroi le plus haut, à la majorité), trou entre deux cuves et blocs d'eau empilés. */
import { describe, expect, test } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { meshChunk } from "../src/world/mesher";
import { createTerrain } from "../src/world/terrain";
import { parseTestMap } from "../src/world/testMap";
import officialMap from "../src/world/testMap.json";
import { isFed } from "../src/world/water/terrain";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

type Cell = [number, number, number];

function drive(world: World) {
  const engine = new FluidEngine(world, { cuveSpeed: 1 });
  const level = (x: number, y: number, z: number) => {
    const def = world.registry.get(world.getBlock(x, y, z));
    return isFed(def) ? def.fluid!.level : 0;
  };
  const beat = (n = 1) => {
    for (let i = 0; i < n * BEAT_STEPS; i++) engine.step(2048);
  };
  const run = (max = 1500) => {
    for (let i = 0; i < max && engine.water.activeCount > 0; i++) beat();
    expect(engine.water.activeCount, "repos").toBe(0);
  };
  return { world, engine, level, beat, run };
}

/** Sol plein sous y = 0 ; `canal` dit où sont les blocs de canal, fond compris (y = 0). */
function make(canal: (x: number, y: number, z: number) => boolean) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const block = registry.require("base:canal");
  const source = registry.fluidBlock("base:water", "source");
  const world = new World(registry, (chunk) => {
    if (chunk.cy < -1 || chunk.cy > 0) return;
    for (let y = 0; y < CHUNK_SIZE; y++) {
      for (let z = 0; z < CHUNK_SIZE; z++) {
        for (let x = 0; x < CHUNK_SIZE; x++) {
          const [wx, wy, wz] = [chunk.cx * CHUNK_SIZE + x, chunk.cy * CHUNK_SIZE + y, chunk.cz * CHUNK_SIZE + z];
          if (canal(wx, wy, wz)) chunk.set(x, y, z, block);
          else if (wy < 0) chunk.set(x, y, z, stone);
        }
      }
    }
  });
  return { ...drive(world), block, source };
}

/** Cuve d'intérieur x, z 0..side-1 : fond en y = 0, parois de hauteur `height(x, z)` (dernière couche), plus `extra`. */
const tank = (side: number, height: (x: number, z: number) => number, extra: (x: number, y: number, z: number) => boolean = () => false) =>
  (x: number, y: number, z: number): boolean => {
    if (extra(x, y, z)) return true;
    if (x < -1 || x > side || z < -1 || z > side || y < 0) return false;
    if (y === 0) return true;
    return (x === -1 || x === side || z === -1 || z === side) && y <= height(x, z);
  };

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
/** Seizièmes des cases des couches `ys` du carré intérieur. */
const inside = (t: ReturnType<typeof drive>, side: number, ys: number[], x0 = 0, z0 = 0) =>
  ys.reduce((sum, y) => sum + range(z0, z0 + side).reduce((row, z) => row + range(x0, x0 + side).reduce((line, x) => line + t.level(x, y, z), 0), 0), 0);

describe("débordement : cuve aux blocs du haut manquants", () => {
  /** 5 × 5, parois hautes de 3 sauf sur le côté est (x = 5), haut de 2. */
  const open = tank(5, (x, z) => (x === 5 && z >= 0 && z < 5 ? 2 : 3));
  const east = (t: ReturnType<typeof make>) => range(0, 5).map((z) => t.level(5, 3, z));
  /** Contre les faces extérieures des trois autres côtés, au-dessus du sol (la nappe au pied en fait le tour). */
  const others = (t: ReturnType<typeof make>) => range(1, 4).reduce((sum, y) => sum + range(0, 5).reduce((s, n) => s + t.level(-2, y, n) + t.level(n, y, -2) + t.level(n, y, 6), 0), 0);

  test("alimentée : elle se remplit, déborde de ce côté seulement, à l'équilibre ; coupée, elle s'arrête au bas des manques", () => {
    const t = make(open);
    t.world.setBlock(0, 1, 0, t.source);
    let dry = true;
    for (let beat = 0; beat < 200; beat++) {
      t.beat();
      // Rien dans l'ouverture tant que la case de cuve qui la touche est sèche, puis la même hauteur qu'elle.
      range(0, 5).forEach((z) => {
        const [inner, shown] = [t.level(4, 3, z), t.level(5, 3, z)];
        if (dry && inner === 0) expect(shown, `battement ${beat}`).toBe(0);
        if (inner > 0) dry = false;
      });
    }
    t.run();
    expect(dry).toBe(false);
    expect(east(t).every((level) => level > 0)).toBe(true);
    expect(east(t)).toEqual(range(0, 5).map((z) => t.level(4, 3, z)));
    expect(t.level(6, 0, 2)).toBeGreaterThan(0);
    expect(others(t)).toBe(0);
    t.engine.drainChanges();
    t.beat(20);
    expect(t.engine.drainChanges()).toEqual([]);
    t.world.setBlock(0, 1, 0, 0);
    t.run();
    expect(inside(t, 5, [1, 2])).toBe(50 * FLUID_LEVELS);
    expect(inside(t, 5, [3])).toBe(0);
  });

  test("relever le côté manquant agrandit la cuve, sans toucher à son eau ; le retirer la fait déborder de nouveau", () => {
    const t = make(open);
    t.world.setBlock(0, 1, 0, t.source);
    t.run();
    t.world.setBlock(0, 1, 0, 0);
    t.run();
    const held = inside(t, 5, [1, 2, 3]);
    for (let z = 0; z < 5; z++) t.world.setBlock(5, 3, z, t.block);
    t.run();
    expect(inside(t, 5, [1, 2, 3])).toBe(held);
    t.world.setBlock(0, 1, 0, t.source);
    t.run();
    expect(inside(t, 5, [1, 2, 3])).toBe(74 * FLUID_LEVELS); // la source tient la place d'une case
    expect(t.level(6, 0, 2)).toBe(0);
    t.world.setBlock(5, 3, 2, 0);
    t.run();
    expect(t.level(6, 0, 2)).toBeGreaterThan(0);
  });
});

describe("débordement : ce qui ne fait pas monter la cuve", () => {
  for (const [name, canal, x] of [
    ["un pilier isolé sur le bord", tank(5, () => 2, (x, y, z) => x === 5 && z === 2 && y >= 3 && y <= 4), 0],
    ["deux couches d'air sous un plafond", tank(5, () => 2, (x, y, z) => y === 5 && x >= 0 && x < 5 && z >= 0 && z < 5), 0],
    // Petite cuve 1 × 1 qui partage sa paroi ouest avec une cuve plus haute.
    ["la paroi d'une voisine plus haute", tank(5, () => 4, (x, y, z) => x >= 6 && x <= 7 && z >= 1 && z <= 3 && (y === 0 || (y <= 2 && !(x === 6 && z === 2)))), 6],
  ] as const) {
    test(`${name} : elle se remplit à ras, sans déborder`, () => {
      const t = make(canal);
      t.world.setBlock(x, 1, x === 0 ? 0 : 2, t.source);
      t.run();
      const edits = [...t.world.allEdits()].filter(({ y, id }) => y >= 3 && isFed(t.world.registry.get(id)));
      expect(edits).toEqual([]);
      if (x === 0) expect(inside(t, 5, [1, 2])).toBe(49 * FLUID_LEVELS);
      else expect([t.level(6, 2, 2), t.level(8, 0, 2)]).toEqual([FLUID_LEVELS, 0]);
    });
  }

  test("plafond posé sur le bord : cuve fermée", () => {
    const t = make(tank(5, () => 2, (x, y, z) => y === 3 && x >= 0 && x < 5 && z >= 0 && z < 5));
    t.world.setBlock(0, 1, 0, t.source);
    t.run();
    expect(inside(t, 5, [1, 2])).toBe(49 * FLUID_LEVELS);
    expect(t.level(6, 0, 2)).toBe(0);
  });
});

test("voisine ouverte puis fermée par des blocs posés loin : la petite cuve ne garde pas l'ancienne hauteur", () => {
  // Petite cuve 1 × 1 à l'est d'une 5 × 5 (parois hautes de 4) ; sa paroi est monte aussi à 4. La grande n'a pas de paroi ouest.
  const far = (x: number, z: number) => x === -1 && z >= -1 && z <= 5;
  const small = (x: number, y: number, z: number) =>
    (x >= 6 && x <= 7 && z >= 1 && z <= 3 && (y === 0 || (y <= 2 && !(x === 6 && z === 2)))) || (x === 7 && z === 2 && y >= 3 && y <= 4);
  const t = make((x, y, z) => !(far(x, z) && y >= 1) && tank(5, () => 4, small)(x, y, z));
  t.world.setBlock(6, 1, 2, t.source);
  t.run();
  // Grande ouverte : la paroi commune compte comme propre, l'eau monte au-dessus des deux parois basses.
  expect(t.level(6, 3, 2)).toBeGreaterThan(0);
  for (let x = -1; x <= 5; x++) {
    for (let z = -1; z <= 5; z++) if (far(x, z)) for (let y = 1; y <= 4; y++) t.world.setBlock(x, y, z, t.block);
  }
  t.run();
  expect([t.level(6, 2, 2), t.level(6, 3, 2), t.level(6, 4, 2)]).toEqual([FLUID_LEVELS, 0, 0]);
});

test("un bloc deux cases au-dessus d'une cuve 1 × 1 : elle déborde par la couche d'air", () => {
  const t = make(tank(1, () => 3, (x, y, z) => x === 0 && z === 0 && y === 5));
  t.world.setBlock(0, 1, 0, t.source);
  t.run();
  const around = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
  for (const [dx, dz] of around) expect(t.level(2 * dx, 0, 2 * dz), `${dx},${dz}`).toBeGreaterThan(0);
  expect([t.level(0, 2, 0), t.level(0, 3, 0)]).toEqual([FLUID_LEVELS, FLUID_LEVELS]);
});

test.each([["au-dessus de la fuite", 0, 35], ["à côté d'elle", 1, 32]] as const)("carte de test, cuves superposées avec espace, source %s : le filet se voit, la cuve du bas déborde, puis repos", (_, dx, sy) => {
  const registry = createDefaultRegistry();
  const map = parseTestMap(officialMap);
  map.boxes = map.boxes.filter(([block]) => block !== "base:water_source");
  const { generate, topology } = createTerrain({ seed: 1, profile: { kind: "test", faceChunks: 32 }, ores: [], map }, registry);
  const world = new World(registry, generate);
  world.topology = topology;
  const t = drive(world);
  const [x, z] = [-84 + 256, 29 + 256];
  world.setBlock(x, 31, z, 0); // la fuite du plancher
  world.setBlock(x + dx, sy, z, registry.fluidBlock("base:water", "source"));
  let trickle = 0;
  for (let beat = 0; beat < 400; beat++) {
    t.beat();
    trickle = Math.max(trickle, t.level(x, 30, z));
  }
  expect(trickle).toBeGreaterThan(0);
  expect(t.level(x, 29, z)).toBe(FLUID_LEVELS);
  // Au-delà de la paroi est de la cuve du bas, sous la couche d'air.
  expect(range(25, 31).some((y) => t.level(-81 + 256, y, z) > 0)).toBe(true);
  t.run();
  t.engine.drainChanges();
  t.beat(20);
  expect(t.engine.drainChanges()).toEqual([]);
  t.run();
  t.engine.drainChanges();
  t.beat(20);
  expect(t.engine.drainChanges()).toEqual([]);
});

describe("trou entre deux cuves, dans les quatre sens", () => {
  for (const [name, dx, dz, source] of [["source à l'ouest", 1, 0, 0], ["source à l'est", 1, 0, 1], ["source au nord", 0, 1, 0], ["source au sud", 0, 1, 1]] as const) {
    test(`${name} : le trou montre l'eau dès qu'elle l'atteint, à la hauteur de la cuve qui verse`, () => {
      /** Cases le long de l'axe des cuves : n de 0 à 2 et de 4 à 6, le trou en n = 3, à la hauteur 2. */
      const at = (n: number, y: number, m = 1): Cell => (dx ? [n, y, m] : [m, y, n]);
      const t = make((x, y, z) => {
        const [n, m] = dx ? [x, z] : [z, x];
        if (n < -1 || n > 7 || m < -1 || m > 3 || y < 0 || y > 4) return false;
        return y === 0 || n === -1 || n === 7 || m === -1 || m === 3 || (n === 3 && !(m === 1 && y === 2));
      });
      const [from, to] = source ? [4, 2] : [2, 4];
      t.world.setBlock(...at(source ? 6 : 0, 1, 0), t.source);
      for (let beat = 0; beat < 80; beat++) {
        t.beat();
        const [feeder, hole, other] = [t.level(...at(from, 2)), t.level(...at(3, 2)), t.level(...at(to, 2))];
        if (feeder === 0 && other === 0) expect(hole, `battement ${beat}`).toBe(0);
        else expect(Math.abs(hole - feeder), `battement ${beat}`).toBeLessThanOrEqual(1);
      }
    });
  }
});

test("deux blocs d'eau empilés en l'air tombent ensemble ; au sol, le second est absorbé", () => {
  const t = make(() => false);
  const block = t.world.registry.fluidBlock("base:water", FLUID_LEVELS);
  t.world.setBlock(0, 5, 0, block);
  t.world.setBlock(0, 6, 0, block);
  t.beat(2);
  expect(range(0, 8).filter((y) => t.level(0, y, 0) === FLUID_LEVELS)).toEqual([3, 4]);
  t.run(100);
  expect([...t.world.allEdits()].filter(({ id }) => isFed(t.world.registry.get(id)))).toEqual([]);
});

test("deux blocs d'eau empilés : toute la colonne glisse ensemble à chaque case descendue", () => {
  const t = make(() => false);
  let ms = 1000;
  t.world.ghostClock = () => ms;
  const block = t.world.registry.fluidBlock("base:water", FLUID_LEVELS);
  t.world.setBlock(0, 8, 0, block);
  t.world.setBlock(0, 9, 0, block);
  let wet = [8, 9];
  for (let step = 0; step < 3; step++) {
    ms += 5000; // les glissements précédents sont finis
    t.beat();
    const now = range(0, 12).filter((y) => t.level(0, y, 0) === FLUID_LEVELS);
    expect(now).toEqual(wet.map((y) => y - 1));
    expect(now.filter((y) => t.world.falling(0, y, 0))).toEqual(now);
    // La case quittée n'est pas dessinée en plus de celle qui glisse.
    expect(t.world.ghostAt(0, wet[1]!, 0)).toBe(0);
    wet = now;
  }
});

test("cuves tirées au sort avec des bords manquants : source coupée, elles gardent au moins ce qui est sous les manques, sans rien créer, et au repos", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let trial = 0; trial < 12; trial++) {
    const side = 2 + random(4);
    const height = 3 + random(2);
    const missing = new Set<string>();
    for (let n = 0; n < side; n++) for (const key of [`-1,${n}`, `${side},${n}`, `${n},-1`, `${n},${side}`]) if (random(3) === 0) missing.add(key);
    const t = make(tank(side, (x, z) => (missing.has(`${x},${z}`) ? height - 1 : height)));
    t.world.setBlock(0, 1, 0, t.source);
    t.beat(10 + random(200));
    t.world.setBlock(0, 1, 0, 0);
    t.run();
    const layers = range(1, height + 1);
    const held = inside(t, side, layers);
    expect(held, `essai ${trial}`).toBeLessThanOrEqual(side * side * height * FLUID_LEVELS);
    t.beat(30);
    expect(inside(t, side, layers), `essai ${trial}`).toBe(held);
  }
}, 30_000);

describe("au-delà d'une ouverture, l'eau descend", () => {
  const still = (t: ReturnType<typeof drive>) => {
    t.run();
    t.engine.drainChanges();
    t.beat(20);
    expect(t.engine.drainChanges()).toEqual([]);
  };

  /** Sommets de l'eau des chunks autour de l'origine, au-dessus de la couche `y`. */
  const above = (world: World, y: number): [number, number, number][] => {
    const out: [number, number, number][] = [];
    for (const cx of [-1, 0]) {
      for (const cz of [-1, 0]) {
        const fluid = meshChunk(world, world.getChunk(cx, 0, cz)).fluid;
        for (let i = 0; fluid && i < fluid.positions.length; i += 3) {
          const at = fluid.positions[i + 1]!;
          if (at > y + 1e-6) out.push([fluid.positions[i]! + cx * CHUNK_SIZE, at, fluid.positions[i + 2]! + cz * CHUNK_SIZE]);
        }
      }
    }
    return out;
  };

  test("débordement d'un côté : la case dehors est sous celle de l'ouverture, à tout battement", () => {
    const t = make(tank(5, (x, z) => (x === 5 && z >= 1 && z <= 3 ? 2 : 3)));
    t.world.setBlock(0, 1, 0, t.source);
    for (let beat = 0; beat < 80; beat++) {
      t.beat();
      for (const z of [1, 2, 3]) expect(t.level(6, 3, z), `battement ${beat}`).toBeLessThanOrEqual(t.level(5, 3, z));
    }
    still(t);
    for (const z of [1, 2, 3]) {
      expect(t.level(6, 3, z)).toBeGreaterThan(0);
      expect(t.level(6, 3, z)).toBeLessThan(t.level(5, 3, z));
    }
    // La chute au-delà reste pleine.
    expect(t.level(6, 1, 2)).toBe(FLUID_LEVELS);
    // Au bord extérieur et au-delà (x >= 6), aucun sommet plus haut que l'eau dans les ouvertures.
    const lip = above(t.world, 3).filter(([x]) => x >= 6);
    expect(lip.length).toBeGreaterThan(0);
    for (const [, y] of lip) expect(y).toBeLessThanOrEqual(3 + Math.max(...[1, 2, 3].map((z) => t.level(5, 3, z))) / FLUID_LEVELS);
  });

  test("débordement des quatre côtés : rien ne remonte au maillage, coins compris", () => {
    const t = make(tank(1, () => 3, (x, y, z) => x === 0 && z === 0 && y === 5));
    t.world.setBlock(0, 1, 0, t.source);
    t.run();
    still(t);
    const opening = t.level(1, 4, 0);
    expect(opening).toBeGreaterThan(0);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      expect(t.level(2 * dx, 4, 2 * dz), `${dx},${dz}`).toBeGreaterThan(0);
      expect(t.level(2 * dx, 4, 2 * dz)).toBeLessThan(opening);
    }
    const water = above(t.world, 4);
    expect(Math.max(...water.map(([, y]) => y))).toBeLessThanOrEqual(4 + opening / FLUID_LEVELS);
    // Passé le bord (au-delà des cases -1..1), tout est plus bas que dans l'ouverture.
    for (const [x, y, z] of water) if (x > 2 || x < -1 || z > 2 || z < -1) expect(y).toBeLessThan(4 + opening / FLUID_LEVELS);
  });

  test("trou au ras du sol qui se vide : la nappe descend depuis la hauteur du trou, sur toute sa portée", () => {
    // Fond dans le sol (y = -1), trou au ras de celui-ci dans la paroi est.
    const t = make((x, y, z) => x >= -1 && x <= 5 && z >= -1 && z <= 5 && y >= -1 && y <= 2 && (y === -1 || ((x === -1 || x === 5 || z === -1 || z === 5) && !(x === 5 && z === 2 && y === 0))));
    t.world.setBlock(0, 0, 0, t.source);
    t.run();
    t.world.setBlock(5, 0, 2, t.block);
    t.run();
    t.world.setBlock(0, 0, 0, 0);
    t.run();
    t.world.setBlock(5, 0, 2, 0);
    let films = 0;
    let before = 0;
    for (let beat = 0; beat < 200; beat++) {
      t.beat();
      const hole = t.level(5, 0, 2);
      // La nappe suit la cuve à un battement près.
      const most = Math.max(hole, before);
      before = hole;
      if (hole === 0 || hole === FLUID_LEVELS || t.level(6, 0, 2) === 0) continue;
      films++;
      expect(t.level(6, 0, 2), `battement ${beat}`).toBeLessThanOrEqual(most);
      expect(t.level(7, 0, 2), `battement ${beat}`).toBeLessThanOrEqual(t.level(6, 0, 2));
    }
    expect(films).toBeGreaterThan(0);
    still(t);
  });

  for (const [name, canal, x] of [
    ["1 × 1 débordante", tank(1, () => 3, (x, y, z) => x === 0 && z === 0 && y === 5), 0],
    ["versant dans une cuve qui déborde aussi", (x: number, y: number, z: number) => x >= -1 && x <= 7 && z >= -1 && z <= 3 && y >= 0 && (y === 0 || (x === 3 && z >= 0 && z < 3 ? y <= 2 : (x === -1 || x === 7 || z === -1 || z === 3) && y <= (x > 3 ? 2 : 3))), 0],
  ] as const) {
    test(`${name} : repos, plus rien ne s'écrit`, () => {
      const t = make(canal);
      t.world.setBlock(x, 1, 0, t.source);
      t.run();
      still(t);
    });
  }
});
