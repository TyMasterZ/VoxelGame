import * as THREE from "three";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ChunkRenderer } from "../src/render/chunkRenderer";
import { glideFor, morphed, slid } from "../src/render/fluidFront";
import { AIR, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { World } from "../src/world/world";

/** Un sommet tel qu'il est dessiné au départ (`a…`) et à la fin (`b…`) du mouvement, en coordonnées du monde. */
interface Vertex {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
}

/** Sol de pierre à y = 0 ; l'eau est à y = 1. L'horloge de l'écran et celle des cases qui se vident avancent ensemble. */
function setup() {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== 0) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, 0, z, stone);
  });
  let ms = 10_000;
  vi.spyOn(performance, "now").mockImplementation(() => ms);
  world.ghostClock = () => ms;
  const scene = new THREE.Scene();
  const renderer = new ChunkRenderer(scene, world, { viewDistance: 2, meshBudget: 10_000 });
  const frame = () => {
    for (let i = 0; i < 3; i++) renderer.update(8, 8, 8);
  };
  const water = (x: number, z: number, level: number) => world.setBlock(x, 1, z, level ? registry.fluidBlock("base:water", level) : AIR);
  /** Faces de la surface des fluides, quatre sommets chacune. */
  const faces = (): { normal: number[]; vertices: Vertex[] }[] =>
    scene.children.flatMap((o) => {
      if (!(o instanceof THREE.Mesh) || !o.geometry.getAttribute("aSlide")) return [];
      const g = o.geometry as THREE.BufferGeometry;
      const at = g.getAttribute("position").array;
      const normal = g.getAttribute("normal").array;
      const prev = g.getAttribute("aPrev").array;
      const top = g.getAttribute("aTop").array;
      const slide = g.getAttribute("aSlide").array;
      const [ox, oz] = [o.matrix.elements[12]!, o.matrix.elements[14]!];
      return Array.from({ length: at.length / 12 }, (_, f) => ({
        normal: Array.from(normal.slice(f * 12, f * 12 + 3)),
        vertices: Array.from({ length: 4 }, (_, v) => {
          const i = f * 4 + v;
          const moving = top[i]! > 0;
          const [x, y, z] = [at[i * 3]! + ox, at[i * 3 + 1]!, at[i * 3 + 2]! + oz];
          return {
            ax: x + (moving ? slide[i * 2]! : 0),
            ay: moving ? prev[i]! : y,
            az: z + (moving ? slide[i * 2 + 1]! : 0),
            bx: x,
            by: y,
            bz: z,
          };
        }),
      }));
    });
  const wait = (value: number) => (ms += value);
  /** Durée du glissement de chaque sommet en mouvement des dessus. */
  const glides = (): number[] =>
    scene.children.flatMap((o) => {
      if (!(o instanceof THREE.Mesh) || !o.geometry.getAttribute("aSheet")) return [];
      const g = o.geometry as THREE.BufferGeometry;
      const [sheet, moving, normal] = [g.getAttribute("aSheet").array, g.getAttribute("aTop").array, g.getAttribute("normal").array];
      return Array.from(sheet).filter((_, i) => moving[i]! > 0 && normal[i * 3 + 1] === 1);
    });
  return { world, frame, water, faces, wait, glides };
}

const top = (t: ReturnType<typeof setup>) => t.faces().filter((f) => f.normal[1] === 1).flatMap((f) => f.vertices);
/** Surface vue du dessus : au départ du mouvement, ou à son arrivée. */
const area = (t: ReturnType<typeof setup>, when: "départ" | "arrivée") =>
  t.faces().filter((f) => f.normal[1] === 1).reduce((sum, { vertices }) => {
    const p = vertices.map((v) => (when === "départ" ? [v.ax, v.az] : [v.bx, v.bz]) as [number, number]);
    return sum + p.reduce((s, [x, z], i) => s + x * p[(i + 1) % 4]![1] - p[(i + 1) % 4]![0] * z, 0) / -2;
  }, 0);
/** Un même point d'arrivée n'a qu'un départ : aucune face ne s'écarte de sa voisine pendant le mouvement. */
function expectJoined(t: ReturnType<typeof setup>) {
  const starts = new Map<string, Set<string>>();
  const near = (...values: number[]) => values.map((v) => v.toFixed(2)).join();
  for (const v of top(t)) {
    const end = near(v.bx, v.by, v.bz);
    starts.set(end, (starts.get(end) ?? new Set()).add(near(v.ax, v.ay, v.az)));
  }
  for (const [end, from] of starts) expect([...from], end).toHaveLength(1);
}
/** Nappe d'une source de portée `reach` posée en (cx, cz), vidée jusqu'à la distance `hole`. */
function diamond(t: ReturnType<typeof setup>, cx: number, cz: number, reach: number, hole = -1) {
  for (let dx = -reach; dx <= reach; dx++)
    for (let dz = Math.abs(dx) - reach; dz <= reach - Math.abs(dx); dz++) {
      const far = Math.abs(dx) + Math.abs(dz);
      t.water(cx + dx, cz + dz, far <= hole ? 0 : Math.max(2, FLUID_LEVELS - 4 - 2 * far));
    }
  t.frame();
}
const span = (values: number[]) => [Math.min(...values), Math.max(...values)];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("front continu d'une nappe", () => {
  test.each([[8, 8], [CHUNK_SIZE, 8], [CHUNK_SIZE, CHUNK_SIZE]])("source en (%i, %i) : la nappe avance du bord affiché, sans saut ni fente", (x, z) => {
    const t = setup();
    diamond(t, x, z, 1);
    for (let reach = 2; reach <= 6; reach++) {
      t.wait(1000);
      const shown = area(t, "arrivée");
      diamond(t, x, z, reach);
      expectJoined(t);
      expect(Math.abs(area(t, "départ") / shown - 1), `portée ${reach}`).toBeLessThan(0.12);
      expect(area(t, "arrivée")).toBeGreaterThan(shown);
    }
  });

  test.each([[8, 8], [CHUNK_SIZE, 8]])("source retirée en (%i, %i) : le trou s'ouvre d'un point et s'agrandit, sans saut ni fente", (x, z) => {
    const t = setup();
    diamond(t, x, z, 5);
    for (let hole = 0; hole <= 4; hole++) {
      t.wait(1000);
      const shown = area(t, "arrivée");
      diamond(t, x, z, 5, hole);
      expectJoined(t);
      expect(Math.abs(area(t, "départ") - shown) / shown, `trou ${hole}`).toBeLessThan(0.12);
      expect(area(t, "arrivée")).toBeLessThan(shown);
    }
  });

  test("la dernière bande s'amincit sur place jusqu'à disparaître", () => {
    const t = setup();
    diamond(t, 8, 8, 5, 4);
    t.wait(1000);
    const shown = area(t, "arrivée");
    diamond(t, 8, 8, 5, 5);
    expect(area(t, "départ") / shown).toBeCloseTo(1, 1);
    expect(Math.abs(area(t, "arrivée"))).toBeLessThan(0.05 * shown);
    // Un nouveau calcul en cours de route ne la déplie pas.
    const before = top(t);
    t.wait(125);
    t.water(1, 1, 4);
    t.frame();
    expect(top(t)).toEqual(expect.arrayContaining(before));
  });

  test("un nouveau calcul en cours de mouvement repart de ce qui est affiché", () => {
    const t = setup();
    t.water(2, 2, 8);
    t.frame();
    t.wait(1000);
    t.water(3, 2, 8);
    t.frame();
    t.wait(125); // à mi-chemin : le front est à x = 3,5
    t.water(4, 2, 4);
    t.frame();
    // Aucun point ne part d'au-delà de là où le bord se voit.
    expect(Math.max(...top(t).map((v) => v.ax))).toBeCloseTo(3.5, 1);
    expect(Math.max(...top(t).map((v) => v.bx))).toBeCloseTo(5);
  });

  test("au retrait d'une rigole, le bord arrière glisse vers l'eau qui reste", () => {
    const t = setup();
    for (let x = 2; x <= 5; x++) t.water(x, 2, 8);
    t.frame();
    t.wait(1000);
    t.water(2, 2, 0);
    t.frame();
    expect(Math.abs(Math.min(...top(t).map((v) => v.ax)) - 2)).toBeLessThan(0.15);
    expect(Math.abs(Math.min(...top(t).map((v) => v.bx)) - 3)).toBeLessThan(0.15);
    expectJoined(t);
  });

  test("au-dessus de l'eau, la case qui se vide descend sur place", () => {
    const t = setup();
    for (let x = 2; x <= 4; x++) t.water(x, 2, FLUID_LEVELS);
    const water = t.world.registry.fluidBlock("base:water", 4);
    for (let x = 2; x <= 4; x++) t.world.setBlock(x, 2, 2, water);
    t.frame();
    t.wait(1000);
    t.world.setBlock(2, 2, 2, AIR);
    t.frame();
    for (const v of top(t).filter((v) => v.ay > 2)) expect([v.bx, v.bz]).toEqual([v.ax, v.az]);
  });

  test("sans eau à côté, la case se referme sur son centre et descend au sol", () => {
    const t = setup();
    t.water(2, 2, 8);
    t.frame();
    t.wait(1000);
    t.water(2, 2, 0);
    t.frame();
    for (const v of top(t)) {
      expect([v.bx, v.bz]).toEqual([2.5, 2.5]);
      expect(v.by).toBeCloseTo(1);
    }
  });

  test("une surface qui change tous les deux battements glisse sans arrêt jusqu'au changement suivant, sans saut", () => {
    const t = setup();
    // Entre des parois, la surface de la case est à son niveau.
    const stone = t.world.registry.require("base:stone");
    for (let x = 1; x <= 3; x++) for (let z = 1; z <= 3; z++) if (x !== 2 || z !== 2) t.world.setBlock(x, 1, z, stone);
    t.water(2, 2, 4);
    t.frame();
    t.wait(1000);
    for (const level of [6, 8, 10]) {
      t.water(2, 2, level);
      t.frame();
      // Au repos avant le premier changement : un battement. Ensuite il dure jusqu'au suivant, et part de la hauteur atteinte.
      expect(span(t.glides())).toEqual(level === 6 ? [0.25, 0.25] : [0.5, 0.5]);
      expect(span(top(t).map((v) => v.ay))).toEqual([1 + (level - 2) / FLUID_LEVELS, 1 + (level - 2) / FLUID_LEVELS]);
      expect(span(top(t).map((v) => v.by))).toEqual([1 + level / FLUID_LEVELS, 1 + level / FLUID_LEVELS]);
      t.wait(500);
    }
  });

  test("la durée du glissement : un battement au repos ou à chaque battement, l'écart observé sinon", () => {
    expect(glideFor(0, 50)).toBe(0.25);
    expect(glideFor(10, 10.25)).toBe(0.25);
    expect(glideFor(10, 10.5)).toBe(0.5);
    expect(glideFor(10, 10.75)).toBe(0.75);
    expect(glideFor(10, 12)).toBe(0.25);
    // Fluide épais : en temps du fluide, une seconde est un battement de la lave.
    expect(glideFor(10, 11, 0.25)).toBe(0.25);
    expect(glideFor(10, 12, 0.25)).toBe(0.5);
    expect(morphed({ prev: 0, cur: 1, birth: 10, pace: 1, sheet: true, seconds: 0.5 }, 10.25)).toBeCloseTo(0.5);
  });

  test("eau et lave voisines : le bord de l'une ne part jamais du bord de l'autre", () => {
    const run = (withWater: boolean) => {
      const t = setup();
      const lava = (x: number, level: number) => t.world.setBlock(x, 1, 8, t.world.registry.fluidBlock("base:lava", level));
      if (withWater) for (const [x, level] of [[6, 14], [5, 12], [4, 10]] as const) t.water(x, 8, level);
      lava(8, 13);
      t.frame();
      t.wait(1000);
      lava(7, 10);
      t.frame();
      // Bord de la case de lave du côté de l'eau : là où il va, et d'où il part.
      return top(t).filter((v) => v.bx > 7 && v.bx < 8).map((v) => [v.bx, v.bz, v.ax, v.az].map((n) => Math.round(n * 1000) / 1000)).sort();
    };
    const alone = run(false);
    expect(alone.length).toBeGreaterThan(0);
    expect(alone.every(([, , ax]) => ax! > 7.4)).toBe(true);
    const beside = run(true);
    expect(beside.length).toBeGreaterThan(0);
    for (const v of beside) expect(v[2]).toBeGreaterThan(7.4);
  });

  test("le glissement suit la même allure que la hauteur", () => {
    const state = { prev: 0, cur: 1, birth: 10, pace: 1, sheet: true, from: [-1, 0] as const };
    expect(slid(state, 10)).toEqual([-1, 0]);
    expect(slid(state, 10.125)[0]).toBeCloseTo(-0.5);
    expect(slid(state, 10.25)[0]).toBeCloseTo(0);
  });
});
