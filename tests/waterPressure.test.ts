/** Deux paires de cuves de la carte de test reliées par un tuyau (au sol, puis surélevé) : une seule source doit remplir les deux. */
import { describe, expect, test } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { FluidEngine } from "../src/world/fluidEngine";
import { createTerrain } from "../src/world/terrain";
import { parseTestMap } from "../src/world/testMap";
import officialMap from "../src/world/testMap.json";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { isFed } from "../src/world/water/terrain";
import { World } from "../src/world/world";

/** Centre du monde de test : les coordonnées de la carte y sont relatives. */
const CENTER = 256;
type Cell = [number, number, number];
/** Coin intérieur de chaque cuve (3 × 3 cases, couches 25 à 29). */
const TANKS = { floor: [[-136, 73], [-126, 73]], raised: [[-136, 79], [-126, 79]] } as const;
const FULL = 3 * 3 * 5 * FLUID_LEVELS;

function make(from?: World) {
  const registry = createDefaultRegistry();
  const map = parseTestMap(officialMap);
  // Les autres scénarios de la carte ont leurs sources : elles n'entrent pas dans la mesure.
  map.boxes = map.boxes.filter(([block]) => block !== "base:water_source");
  const { generate, topology } = createTerrain({ seed: 1, profile: { kind: "test", faceChunks: 32 }, ores: [], map }, registry);
  const world = new World(registry, generate);
  world.topology = topology;
  if (from) {
    for (const key of from.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as Cell;
      world.restoreChunkEdits(cx, cy, cz, from.chunkEdits(key));
    }
  }
  const engine = new FluidEngine(world);
  const source = registry.fluidBlock("base:water", "source");
  const beat = () => {
    for (let i = 0; i < BEAT_STEPS; i++) engine.step(2048);
  };
  const volume = ([x0, z0]: readonly [number, number]) => {
    let sum = 0;
    for (let y = 25; y <= 29; y++) {
      for (let z = z0; z < z0 + 3; z++) {
        for (let x = x0; x < x0 + 3; x++) {
          const def = registry.get(world.getBlock(x + CENTER, y, z + CENTER));
          sum += isFed(def) ? def.fluid!.level : def.fluid?.source ? FLUID_LEVELS : 0;
        }
      }
    }
    return sum;
  };
  const place = ([x, y, z]: Cell) => world.setBlock(x + CENTER, y, z + CENTER, source);
  /** Eau sur le toit du tuyau surélevé ou sur les parois, ou dehors à cette hauteur. */
  const spilled = () => {
    const out: string[] = [];
    for (let z = 77; z <= 83; z++) {
      for (let x = -138; x <= -122; x++) {
        const inTank = z >= 79 && z <= 81 && ((x >= -136 && x <= -134) || (x >= -126 && x <= -124));
        if (!inTank && isFed(registry.get(world.getBlock(x + CENTER, 28, z + CENTER)))) out.push(`${x},${z}`);
      }
    }
    return out;
  };
  return { world, engine, beat, volume, place, spilled };
}

/** Pose les sources et mène au repos ; renvoie les volumes des deux cuves après chaque battement. */
function fill(t: ReturnType<typeof make>, tanks: (typeof TANKS)["floor" | "raised"], sources: Cell[]) {
  for (const source of sources) t.place(source);
  const history: number[][] = [];
  for (let i = 0; i < 400; i++) {
    t.beat();
    history.push(tanks.map((tank) => t.volume(tank)));
    if (t.engine.water.activeCount === 0) break;
  }
  expect(t.engine.water.activeCount).toBe(0);
  return history;
}

describe("vases communicants : cuves reliées par un tuyau sur la carte de test", () => {
  const cases: [keyof typeof TANKS, string, Cell][] = [
    ["floor", "au fond de la première", [-135, 25, 74]],
    ["floor", "au fond de la seconde", [-125, 25, 74]],
    ["floor", "dans le tuyau", [-130, 25, 74]],
    ["floor", "en haut de la première", [-135, 29, 74]],
    ["raised", "au fond de la première", [-135, 25, 80]],
    ["raised", "dans un coin de la seconde", [-124, 25, 81]],
    ["raised", "dans le tuyau", [-130, 26, 80]],
    ["raised", "dans le trou de la première", [-133, 26, 80]],
    ["raised", "en haut de la première", [-135, 29, 80]],
  ];

  for (const [name, where, source] of cases) {
    test(`tuyau ${name === "floor" ? "au sol" : "surélevé"}, source ${where} : les deux cuves finissent pleines, sans baisser, puis rien ne s'écrit au rechargement`, () => {
      const t = make();
      const history = fill(t, TANKS[name], [source]);
      expect(history.at(-1)).toEqual([FULL, FULL]);
      expect(t.spilled()).toEqual([]);
      for (let i = 1; i < history.length; i++) history[i]!.forEach((volume, n) => expect(volume, `battement ${i}, cuve ${n}`).toBeGreaterThanOrEqual(history[i - 1]![n]!));
      const saved = make(t.world);
      for (let i = 0; i < 100; i++) saved.engine.step(2048);
      expect(saved.engine.drainChanges()).toEqual([]);
      expect(saved.engine.water.activeCount).toBe(0);
    });
  }

  test("quatre sources remplissent la cuve voisine bien plus vite qu'une", () => {
    const sources: Cell[] = [[-136, 25, 79], [-134, 25, 79], [-136, 25, 81], [-134, 25, 81]];
    const beats = (n: number) => fill(make(), TANKS.raised, sources.slice(0, n)).findIndex(([, other]) => other === FULL);
    const [one, four] = [beats(1), beats(4)];
    // Mesuré : 23 et 8 battements ; le front de départ, à la même vitesse dans les deux cas, réduit le rapport.
    expect(one / four).toBeGreaterThan(2.5);
  });
});

describe("grand canal ouvert de la carte de test", () => {
  const [sx, sy, sz] = [-102, 26, -111];

  /** La carte avec la seule source du grand canal, endormie. */
  function open() {
    const registry = createDefaultRegistry();
    const map = parseTestMap(officialMap);
    const { generate, topology } = createTerrain({ seed: 1, profile: { kind: "test", faceChunks: 32 }, ores: [], map }, registry);
    const world = new World(registry, generate);
    world.topology = topology;
    const engine = new FluidEngine(world);
    const block = (x: number, y: number, z: number) => world.getBlock(x + CENTER, y, z + CENTER);
    const wet = () => [...world.allEdits()].filter(({ id }) => isFed(registry.get(id))).length;
    return { registry, world, engine, block, wet };
  }

  test("bloc d'eau posé sur le canal près de la source endormie : aucune eau après la flaque", () => {
    const t = open();
    expect(t.registry.get(t.block(sx, sy, sz)).fluid?.source).toBe(true);
    const canal = t.registry.require("base:canal");
    /** Cases de canal libres à 2 à 6 cases de la source. */
    const cells: [number, number][] = [];
    for (let z = sz - 6; z <= sz + 6; z++) {
      for (let x = sx - 6; x <= sx + 6; x++) {
        const far = Math.abs(x - sx) + Math.abs(z - sz);
        if (far >= 2 && far <= 6 && t.block(x, sy - 1, z) === canal && t.block(x, sy, z) === 0) cells.push([x, z]);
      }
    }
    expect(cells.length).toBeGreaterThan(0);
    const [x, z] = cells[0]!;
    t.world.setBlock(x + CENTER, sy, z + CENTER, t.registry.fluidBlock("base:water", FLUID_LEVELS));
    for (let i = 0; i < 60 * BEAT_STEPS; i++) t.engine.step(2048);
    expect(t.wet()).toBe(0);
    expect(t.engine.water.activeCount).toBe(0);
  });
});
