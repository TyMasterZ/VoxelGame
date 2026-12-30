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
            ax: x + (moving ? slide[i * 4]! : 0),
            ay: moving ? prev[i]! : y,
            az: z + (moving ? slide[i * 4 + 1]! : 0),
            bx: x + (moving ? slide[i * 4 + 2]! : 0),
            by: y,
            bz: z + (moving ? slide[i * 4 + 3]! : 0),
          };
        }),
      }));
    });
  /** Dessus des cases, à l'arrivée entre `x0` et `x0 + 1`. */
  const topAt = (x0: number) => faces().filter((f) => f.normal[1] === 1 && Math.floor(Math.min(...f.vertices.map((v) => v.ax))) === x0);
  const wait = (value: number) => (ms += value);
  /** Durée du glissement de chaque sommet en mouvement des dessus. */
  const glides = (): number[] =>
    scene.children.flatMap((o) => {
      if (!(o instanceof THREE.Mesh) || !o.geometry.getAttribute("aSheet")) return [];
      const g = o.geometry as THREE.BufferGeometry;
      const [sheet, moving, normal] = [g.getAttribute("aSheet").array, g.getAttribute("aTop").array, g.getAttribute("normal").array];
      return Array.from(sheet).filter((_, i) => moving[i]! > 0 && normal[i * 3 + 1] === 1);
    });
  return { world, frame, water, faces, topAt, wait, glides };
}

const top = (t: ReturnType<typeof setup>) => t.faces().filter((f) => f.normal[1] === 1).flatMap((f) => f.vertices);
const span = (values: number[]) => [Math.min(...values), Math.max(...values)];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("front continu d'une nappe", () => {
  test("une case nouvellement mouillée part du bord déjà mouillé, sans surface en plus au départ", () => {
    const t = setup();
    t.water(2, 2, FLUID_LEVELS / 2);
    t.frame();
    t.wait(1000);
    t.water(3, 2, FLUID_LEVELS / 4);
    t.frame();
    // La nouvelle case : au départ, tous ses sommets sont sur le bord commun (x = 3) ; à l'arrivée, elle va jusqu'à x = 4.
    const added = t.faces().filter((f) => f.vertices.some((v) => v.bx === 4));
    expect(added.length).toBeGreaterThan(1); // dessus et parois
    for (const f of added) for (const v of f.vertices) expect(v.ax).toBe(3);
    // Au départ, le bord commun a exactement les hauteurs déjà affichées.
    const edge = added.filter((f) => f.normal[1] === 1).flatMap((f) => f.vertices);
    for (const v of edge) expect(v.ay).toBeCloseTo(1 + 2 / FLUID_LEVELS);
  });

  test("dans un angle rentrant, la case part du coin opposé et se coupe le long de cette diagonale : rien n'apparaît d'un bloc", () => {
    const t = setup();
    for (const [x, z] of [[2, 2], [3, 2], [2, 3]] as const) t.water(x, z, 8);
    t.frame();
    t.wait(1000);
    t.water(3, 3, 4);
    t.frame();
    const [face] = t.faces().filter((f) => f.normal[1] === 1 && f.vertices.some((v) => v.bx === 4 && v.bz === 4));
    const corner = face!.vertices.find((v) => v.bx === 4 && v.bz === 4)!;
    expect([corner.ax, corner.az]).toEqual([3, 3]);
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
    // Les coins du bout partent de là où le bord se voit, et non de la case d'après.
    const starts = span(top(t).filter((v) => v.bx === 5).map((v) => v.ax));
    expect(starts[0]).toBeCloseTo(3.5);
    expect(starts[1]).toBeCloseTo(3.5);
  });

  test("le front passe la limite de deux chunks sans fente", () => {
    const t = setup();
    const x = CHUNK_SIZE - 1;
    t.water(x - 1, 8, 8);
    t.frame();
    t.wait(1000);
    t.water(x, 8, 8);
    t.water(x + 1, 8, 4);
    t.frame();
    // Sur la limite, les deux chunks dessinent le même départ et la même arrivée.
    const at = top(t).filter((v) => v.bx === CHUNK_SIZE);
    const starts = new Set(at.map((v) => `${v.bz},${v.ax},${v.ay},${v.az}`));
    expect(starts.size).toBe(2);
    expect(at.length).toBeGreaterThanOrEqual(4);
  });

  test("au retrait, le bord arrière glisse vers l'eau qui reste et s'y confond", () => {
    const t = setup();
    for (let x = 2; x <= 5; x++) t.water(x, 2, 8);
    t.frame();
    t.wait(1000);
    t.water(2, 2, 0);
    t.frame();
    const gone = () => t.faces().filter((f) => f.normal[1] === 1 && f.vertices.every((v) => v.ax <= 3))[0]!.vertices;
    expect(span(gone().map((v) => v.ax))).toEqual([2, 3]); // au départ, la case entière
    expect(span(gone().map((v) => v.bx))).toEqual([3, 3]); // à l'arrivée, repliée sur le bord de l'eau
    for (const v of gone()) expect(v.by).toBeGreaterThan(1);
    const before = gone();
    // La case suivante se vide avant que la première ne soit retirée : la première ne se déplie pas.
    t.wait(240);
    t.water(3, 2, 0);
    t.frame();
    const first = t.faces().filter((f) => f.normal[1] === 1 && f.vertices.every((v) => v.ax <= 3))[0]!.vertices;
    expect(first).toEqual(before);
  });

  test("au retrait, les cases qui se vident ensemble restent jointes, même à la limite de deux chunks", () => {
    const t = setup();
    const x = CHUNK_SIZE - 1;
    for (const [dx, z] of [[0, 2], [0, 3], [1, 2], [1, 3], [2, 2]]) t.water(x + dx!, z!, 8);
    t.frame();
    t.wait(1000);
    for (const [dx, z] of [[0, 2], [0, 3], [1, 3]]) t.water(x + dx!, z!, 0);
    t.frame();
    // Un même point de départ n'a qu'une arrivée : aucune face ne s'écarte de sa voisine.
    const ends = new Map<string, Set<string>>();
    // Les seules cases qui se vident : toutes sauf les deux restées mouillées.
    const drying = t.faces().filter((f) => f.normal[1] === 1 && !(Math.min(...f.vertices.map((v) => v.az)) === 2 && Math.min(...f.vertices.map((v) => v.ax)) >= x + 1));
    expect(drying).toHaveLength(3);
    for (const v of drying.flatMap((f) => f.vertices)) {
      const start = `${v.ax},${v.ay.toFixed(3)},${v.az}`;
      ends.set(start, (ends.get(start) ?? new Set()).add(`${v.bx},${v.by.toFixed(3)},${v.bz}`));
    }
    for (const [start, to] of ends) expect([...to], start).toHaveLength(1);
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

  test("sans eau à côté, la case descend sur place", () => {
    const t = setup();
    t.water(2, 2, 8);
    t.frame();
    t.wait(1000);
    t.water(2, 2, 0);
    t.frame();
    for (const v of top(t)) {
      expect(v.bx).toBe(v.ax);
      expect(v.by).toBe(1);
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
    expect(morphed({ prev: 0, cur: 1, birth: 10, pace: 1, sheet: true, seconds: 0.5 }, 10.25)).toBeCloseTo(0.5);
  });

  test("le glissement suit la même allure que la hauteur", () => {
    const state = { prev: 0, cur: 1, birth: 10, pace: 1, sheet: true, from: [-1, 0] as const };
    expect(slid(state, 10)).toEqual([-1, 0]);
    expect(slid(state, 10.125)[0]).toBeCloseTo(-0.5);
    expect(slid(state, 10.25)[0]).toBeCloseTo(0);
  });
});
