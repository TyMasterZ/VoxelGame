import * as THREE from "three";
import { describe, expect, test, vi } from "vitest";
import { ChunkRenderer } from "../src/render/chunkRenderer";
import { SpringBumps } from "../src/render/springBumps";
import { SPRING, SPRING_INDICES, SPRING_VERTICES, springRise, SpringTracker, writeSpring, type SpringRead, type SpringVisit } from "../src/render/springShape";
import { AIR, createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { meshChunk, WATER_TOP } from "../src/world/mesher";
import { springStrength, springSurface } from "../src/world/springs";
import { Torus } from "../src/world/torus";
import { World } from "../src/world/world";

/** Monde : un sol de pierre en y = 0, le reste est de l'air. */
function setup() {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const source = registry.require("base:water_source");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== 0) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, 0, z, stone);
  });
  const springs = (cx = 0, cz = 0) => [...(meshChunk(world, world.getChunk(cx, 0, cz)).springs ?? [])];
  const put = (x: number, y: number, z: number, id = source) => world.setBlock(x, y, z, id);
  return { world, registry, stone, source, springs, put };
}
const index = (x: number, y: number, z: number) => (y * CHUNK_SIZE + z) * CHUNK_SIZE + x;

describe("repérage des sources qui bouillonnent", () => {
  test("une source isolée, ou une paire ; pas l'intérieur d'une nappe", () => {
    const t = setup();
    t.put(3, 1, 3);
    t.put(8, 1, 8);
    t.put(9, 1, 8);
    expect(t.springs()).toEqual([index(3, 1, 3), index(8, 1, 8), index(9, 1, 8)]);
    t.put(10, 1, 8);
    expect(t.springs()).toEqual([index(3, 1, 3), index(8, 1, 8), index(10, 1, 8)]);
  });

  test("une mer ne bouillonne pas", () => {
    const t = setup();
    for (let y = 1; y <= 2; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) t.put(x, y, z);
    for (let k = -1; k <= CHUNK_SIZE; k++) for (const [x, z] of [[-1, k], [CHUNK_SIZE, k], [k, -1], [k, CHUNK_SIZE]] as const) {
      t.put(x, 1, z);
      t.put(x, 2, z);
    }
    expect(t.springs()).toEqual([]);
  });

  test("les voisines sont lues de l'autre côté du raccord entre chunks", () => {
    const t = setup();
    t.put(15, 1, 4);
    t.put(16, 1, 4);
    t.put(17, 1, 4);
    expect(t.springs(0)).toEqual([index(15, 1, 4)]);
    expect(t.springs(1)).toEqual([index(1, 1, 4)]);
    t.put(14, 1, 4);
    expect(t.springs(1)).toEqual([index(1, 1, 4)]);
    expect(t.springs(0)).toEqual([index(14, 1, 4)]);
  });

  test("pas de source suspendue dans le vide, ni au-dessus d'une chute ouverte", () => {
    const t = setup();
    t.put(4, 5, 4);
    expect(t.springs()).toEqual([]);
    t.put(4, 4, 4, t.registry.require("base:water_16"));
    expect(t.springs()).toEqual([]);
    for (const [x, z] of [[3, 4], [5, 4], [4, 3], [4, 5]] as const) t.put(x, 4, z, t.stone);
    expect(t.springs()).toEqual([index(4, 5, 4)]);
  });

  test("source retirée : plus dans la liste", () => {
    const t = setup();
    t.put(3, 1, 3);
    t.put(3, 1, 3, AIR);
    expect(t.springs()).toEqual([]);
  });
});

describe("surface au-dessus d'une source", () => {
  /** Colonne : la source en y = 0, puis les niveaux donnés ; au-delà, du vide. */
  const column = (...above: number[]) => springSurface(0, (y) => (y === 0 ? 16 : (above[y - 1] ?? 0)), WATER_TOP);

  test("sur la surface dessinée, force décroissante de 0 à 4 blocs", () => {
    expect(column()).toEqual({ height: WATER_TOP, depth: 0 });
    expect(column(4)).toEqual({ height: 1.25, depth: 0.25 });
    expect(column(16, 8)).toEqual({ height: 2.5, depth: 1.5 });
    expect([0, 1, 2, 3, 4, 7].map(springStrength)).toEqual([1, 0.75, 0.5, 0.25, 0, 0]);
    expect(column(16, 16, 16, 16)).toBeNull();
    expect(column(16, 16, 16, 16, 16, 16)).toBeNull();
  });

  test("rien sous un bloc ; une surface partielle sous un plafond reste visible", () => {
    expect(column(-1)).toBeNull();
    expect(column(16, -1)).toBeNull();
    expect(column(8, -1)).toEqual({ height: 1.5, depth: 0.5 });
  });
});

describe("suivi et forme", () => {
  const read: SpringRead = () => ({ height: 1, depth: 0 });
  const many = (n: number) => (visit: SpringVisit) => {
    for (let i = n - 1; i >= 0; i--) visit(i * 0.5, 0, 0, i * 0.5, 0);
  };

  test("garde les plus proches, en nombre et à distance limités", () => {
    const tracker = new SpringTracker();
    tracker.refresh(0, 0, 0, 0, many(100), read);
    expect(tracker.active.length).toBe(SPRING.max);
    expect(Math.max(...tracker.active.map((s) => s.wx))).toBe((SPRING.max - 1) * 0.5);
    tracker.refresh(1, 200, 0, 0, many(100), read);
    expect(tracker.active).toEqual([]);
  });

  test("relit à intervalle, garde la naissance, suit la surface sans saut, oublie ce qui n'est plus là", () => {
    const tracker = new SpringTracker();
    tracker.refresh(10, 0, 0, 0, many(1), read);
    expect(tracker.due(10.1, 0, 0, 0)).toBe(false);
    expect(tracker.due(10.1, 100, 0, 0)).toBe(true);
    expect(tracker.due(10.3, 0, 0, 0)).toBe(true);
    tracker.refresh(11, 0, 0, 0, many(1), () => ({ height: 2, depth: 1 }));
    const s = tracker.active[0]!;
    expect(s.birth).toBe(10);
    tracker.step(0.016);
    expect(s.height).toBeGreaterThan(1);
    expect(s.height).toBeLessThan(1.2);
    tracker.refresh(12, 0, 0, 0, many(1), () => null); // couverte : s'efface sur place
    expect(tracker.active[0]!.goalStrength).toBe(0);
    tracker.refresh(13, 0, 0, 0, many(0), read);
    expect(tracker.active).toEqual([]);
  });

  test("part du ras de l'eau, reste dans la case et bouge continûment", () => {
    expect(springRise(0)).toBe(0);
    expect(springRise(SPRING.riseSeconds)).toBe(1);
    const make = () => ({ positions: new Float32Array(SPRING_VERTICES * 3), normals: new Float32Array(SPRING_VERTICES * 3), colors: new Float32Array(SPRING_VERTICES * 4) });
    const out = make();
    const rgb = [0.1, 0.2, 0.7];
    const dome = SPRING_VERTICES - SPRING.bubbles * 6;
    writeSpring(out, 0, 0, 0, 0, 1, 0, 3, 5, rgb);
    for (let i = 0; i < dome; i++) expect(out.positions[i * 3 + 1]).toBe(0);
    let before: Float32Array | null = null;
    let alphas: Float32Array | null = null;
    let top = 0;
    for (let t = 0; t < 8; t += 1 / 60) {
      writeSpring(out, 0, 0, 0, 0, 1, 1, t, 5, rgb);
      for (let i = 0; i < SPRING_VERTICES; i++) {
        const [x, y, z] = [out.positions[i * 3]!, out.positions[i * 3 + 1]!, out.positions[i * 3 + 2]!];
        expect(Math.abs(x)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(z)).toBeLessThanOrEqual(0.5);
        expect(y).toBeLessThanOrEqual(3 / 16 + 1e-6);
        const alpha = out.colors[i * 4 + 3]!;
        if (alphas) expect(Math.abs(alpha - alphas[i]!)).toBeLessThan(0.1);
        // Une bulle ne change de place que lorsqu'elle est invisible.
        if (before && alpha > 0.1) expect(Math.abs(x - before[i * 3]!) + Math.abs(y - before[i * 3 + 1]!)).toBeLessThan(0.03);
      }
      top = Math.max(top, out.positions[1]!);
      before = out.positions.slice();
      alphas = Float32Array.from({ length: SPRING_VERTICES }, (_, i) => out.colors[i * 4 + 3]!);
    }
    expect(top).toBeGreaterThan(0.1);
    expect(Math.max(...SPRING_INDICES)).toBe(SPRING_VERTICES - 1);
  });
});

describe("résurgence dans le rendu", () => {
  const visible = (scene: THREE.Scene) => scene.children.filter((o) => o instanceof THREE.Mesh && o.renderOrder === 2 && o.visible);

  test("dessinée près d'une source, plus rien après son retrait ou le déchargement du chunk", () => {
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const t = setup();
    t.put(3, 1, 3);
    const scene = new THREE.Scene();
    const chunks = new ChunkRenderer(scene, t.world, { viewDistance: 2, meshBudget: 10_000 });
    const bumps = new SpringBumps(scene, t.world, chunks);
    const frame = (x = 4) => {
      now += 300;
      chunks.update(x, 2, 4);
      bumps.update(x, 2, 4);
    };
    frame();
    frame();
    expect(visible(scene)).toHaveLength(1);
    t.put(3, 1, 3, AIR);
    frame();
    expect(chunks.springCount).toBe(0);
    expect(visible(scene)).toHaveLength(0);
    t.put(3, 1, 3);
    frame();
    expect(chunks.springCount).toBe(1);
    frame(2000);
    expect(chunks.springCount).toBe(0);
    expect(visible(scene)).toHaveLength(0);
    bumps.dispose();
    clock.mockRestore();
  });

  test("eau du relief : aucune source ne bouillonne, ni celle qu'on pose contre elle ; une source posée à l'écart, si", () => {
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const registry = createDefaultRegistry();
    const [stone, source] = [registry.require("base:stone"), registry.require("base:water_source")];
    const world = new World(registry, (chunk) => {
      if (chunk.cy !== 0) return;
      for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, 0, z, stone);
      if (chunk.cx === 0 && chunk.cz === 0) chunk.set(3, 1, 3, source); // le bout d'une rivière
    });
    const scene = new THREE.Scene();
    const chunks = new ChunkRenderer(scene, world, { viewDistance: 2, meshBudget: 10_000 });
    const bumps = new SpringBumps(scene, world, chunks);
    const shown = () => {
      for (let i = 0; i < 20; i++) {
        now += 300;
        chunks.update(6, 2, 4);
        bumps.update(6, 2, 4);
      }
      return visible(scene).length;
    };
    expect(shown()).toBe(1); // monde de test
    world.wild = true;
    expect(shown()).toBe(0);
    world.setBlock(4, 1, 3, source);
    expect(shown()).toBe(0);
    world.setBlock(9, 1, 9, source);
    expect(shown()).toBe(1);
    bumps.dispose();
    clock.mockRestore();
  });

  test("tore : la source est placée de l'autre côté du raccord, près du joueur", () => {
    const t = setup();
    t.world.topology = new Torus(8);
    const period = 8 * CHUNK_SIZE;
    t.put(period - 3, 1, 4);
    const chunks = new ChunkRenderer(new THREE.Scene(), t.world, { viewDistance: 2, meshBudget: 10_000 });
    chunks.update(2, 2, 4);
    const seen: number[][] = [];
    chunks.eachSpring((x, y, z, wx, wz) => seen.push([x, y, z, wx, wz]));
    expect(seen).toEqual([[period - 3, 1, 4, -2.5, 4.5]]);
  });
});
