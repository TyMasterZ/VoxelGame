import * as THREE from "three";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ChunkRenderer, type ChunkRendererOptions } from "../src/render/chunkRenderer";
import { morphed, SHEET_MORPH_SECONDS } from "../src/render/fluidFront";
import { DROP } from "../src/render/puddleSheet";
import { AIR, createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { meshChunk, WATER_TOP } from "../src/world/mesher";
import { Torus } from "../src/world/torus";
import { FluidEngine } from "../src/world/fluidEngine";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

vi.mock("../src/world/mesher", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/world/mesher")>();
  return { ...original, meshChunk: vi.fn(original.meshChunk) };
});
const meshed = vi.mocked(meshChunk);

/** Monde : une dalle de pierre en y = 0 dans chaque chunk de la couche 0 (chaque chunk de cette couche a des faces), le reste est de l'air. */
function setup(options: Partial<ChunkRendererOptions> = {}, torus?: Torus) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== 0) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, 0, z, stone);
  });
  if (torus) world.topology = torus;
  const scene = new THREE.Scene();
  const renderer = new ChunkRenderer(scene, world, { viewDistance: 3, meshBudget: 10_000, ...options });
  /** Chunks affichés, d'après la translation de leur maillage (repère du joueur), en coordonnées de chunk. */
  const shown = () =>
    scene.children
      .filter((o): o is THREE.Mesh => o instanceof THREE.Mesh)
      .map((m) => `${m.matrix.elements[12]! / CHUNK_SIZE},${m.matrix.elements[14]! / CHUNK_SIZE}`)
      .sort();
  /** Appelle update jusqu'à ce qu'il n'y ait plus rien à construire. */
  const settle = (x: number, z: number) => {
    for (let i = 0; i < 2000; i++) {
      meshed.mockClear();
      renderer.update(x, 8, z);
      if (meshed.mock.calls.length === 0) return;
    }
    throw new Error("le rendu ne se stabilise pas");
  };
  return { world, scene, renderer, shown, settle, stone };
}

/** Disque de chunks (couche du joueur) à distance ≤ r de (cx, cz). */
const disk = (cx: number, cz: number, r: number) => {
  const out: string[] = [];
  for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) if (Math.hypot(dx, dz) <= r) out.push(`${cx + dx},${cz + dz}`);
  return out.sort();
};

// Accolades nécessaires : une fonction renvoyée par beforeEach serait appelée comme nettoyage (et mockClear renvoie l'espion).
beforeEach(() => {
  meshed.mockClear();
});

describe("rendu des chunks", () => {
  test("construit exactement la sphère de vue", () => {
    const t = setup();
    t.settle(8, 8);
    expect(t.shown()).toEqual(disk(0, 0, 3));
  });

  test("en avançant : construit le nouveau front, décharge ce qui sort de la marge", () => {
    const t = setup();
    t.settle(8, 8);
    expect(t.world.hasChunk(-3, 0, 0)).toBe(true);
    t.settle(2 * CHUNK_SIZE + 8, 8);
    // Tout le disque autour du joueur, plus les anciens chunks restés dans la marge (vue + 1) : ils ne sont déchargés qu'au-delà.
    const margin = new Set(disk(2, 0, 4));
    expect(t.shown()).toEqual([...new Set([...disk(2, 0, 3), ...disk(0, 0, 3).filter((k) => margin.has(k))])].sort());
    expect(t.world.hasChunk(-3, 0, 0)).toBe(false); // à 5 chunks du joueur : au-delà de la marge
  });

  test("rester dans le même chunk ne reconstruit rien", () => {
    const t = setup();
    t.settle(8, 8);
    meshed.mockClear();
    for (let i = 0; i < 10; i++) t.renderer.update(1 + i, 8, 15 - i);
    expect(meshed).not.toHaveBeenCalled();
  });

  test("budget en nombre : au plus meshBudget chunks par image", () => {
    const t = setup({ meshBudget: 2 });
    t.renderer.update(8, 8, 8);
    expect(meshed).toHaveBeenCalledTimes(2);
    meshed.mockClear();
    t.renderer.update(8, 8, 8);
    expect(meshed).toHaveBeenCalledTimes(2);
  });

  test("budget en temps : un chunk qui ne tient pas dans le temps restant attend l'image suivante (au moins un par image)", () => {
    const t = setup({ meshBudgetMs: 0 });
    t.renderer.update(8, 8, 8); // recalcul du champ de vision : il a pris le budget, aucun chunk imposé
    expect(meshed).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) {
      meshed.mockClear();
      t.renderer.update(8, 8, 8);
      expect(meshed).toHaveBeenCalledTimes(1);
    }
    meshed.mockClear();
    t.renderer.update(CHUNK_SIZE + 8, 8, 8); // nouveau chunk : nouveau recalcul, rien de plus dans cette image
    expect(meshed).not.toHaveBeenCalled();
  });

  test("avec du temps restant, l'image du recalcul construit quand même", () => {
    const t = setup({ meshBudgetMs: 1_000 });
    t.renderer.update(8, 8, 8);
    expect(meshed.mock.calls.length).toBeGreaterThan(1);
  });

  test("un chunk modifié est refait, les plus proches d'abord ; une modification hors de vue ne coûte rien", () => {
    const t = setup();
    t.settle(8, 8);
    t.world.setBlock(2 * CHUNK_SIZE + 5, 3, 5, t.stone); // chunk (2, 0, 0)
    t.world.setBlock(CHUNK_SIZE + 5, 3, 5, t.stone); // chunk (1, 0, 0)
    t.world.setBlock(100 * CHUNK_SIZE, 3, 0, t.stone); // très loin
    meshed.mockClear();
    t.renderer.update(8, 8, 8);
    expect(meshed.mock.calls.map(([, chunk]) => `${chunk.cx},${chunk.cy},${chunk.cz}`)).toEqual(["1,0,0", "2,0,0"]);
    expect(t.shown()).toEqual(disk(0, 0, 3));
  });

  test("tore : chaque chunk n'est affiché qu'une fois, à sa copie la plus proche", () => {
    const t = setup({ viewDistance: 2 }, new Torus(4));
    t.settle(8, 8);
    const shown = t.shown();
    expect(shown).toContain("-1,0"); // le chunk 3 vu à l'ouest, collé au joueur
    expect(shown).not.toContain("3,0");
    expect(new Set(shown).size).toBe(shown.length);
    expect(shown.length).toBe(11); // 13 cases du disque, dont 2 paires qui sont le même chunk du tore
  });
});

describe("surface des fluides", () => {
  test("l'eau en nappe glisse régulièrement sur un battement, les autres fluides comme avant", () => {
    const top = { prev: 0, cur: 1, birth: 10, pace: 1 };
    expect(SHEET_MORPH_SECONDS).toBe(0.25);
    expect(morphed({ ...top, sheet: true }, 10.0625)).toBeCloseTo(0.25);
    expect(morphed({ ...top, sheet: true }, 10.25)).toBe(1);
    expect(morphed({ ...top, sheet: false }, 10.03)).toBeCloseTo(0.15625);
    expect(morphed({ ...top, sheet: false }, 10.12)).toBe(1);
  });

  test("une eau qui arrive dans un chunk déjà affiché monte depuis le sol", () => {
    const t = setup();
    t.settle(8, 8);
    t.world.setBlock(2, 1, 2, t.world.registry.fluidBlock("base:water", 8));
    t.settle(8, 8);
    const prev = t.scene.children.flatMap((o) => (o instanceof THREE.Mesh && o.geometry.getAttribute("aPrev") ? Array.from(o.geometry.getAttribute("aPrev").array) : []));
    expect(prev.length).toBeGreaterThan(0);
    expect(Math.min(...(prev as number[]))).toBe(1);
  });

  test("un front qui passe dans le chunk voisin part, à la limite, de la hauteur déjà affichée : pas de fente", () => {
    const t = setup();
    const water = (level: number) => t.world.registry.fluidBlock("base:water", level);
    for (let x = 12; x < CHUNK_SIZE; x++) t.world.setBlock(x, 1, 8, water(2));
    t.settle(8, 8);
    // Le front avance d'une case, dans un chunk qui n'avait pas d'eau.
    t.world.setBlock(CHUNK_SIZE - 1, 1, 8, water(4));
    t.world.setBlock(CHUNK_SIZE, 1, 8, water(2));
    t.settle(8, 8);
    /** Hauteurs de départ des sommets de surface posés sur la limite des deux chunks, par place (z). */
    const starts = new Map<string, Set<string>>();
    t.scene.children.forEach((o) => {
      if (!(o instanceof THREE.Mesh) || !o.geometry.getAttribute("aPrev")) return;
      const at = o.geometry.getAttribute("position").array;
      const top = o.geometry.getAttribute("aTop").array;
      const from = o.geometry.getAttribute("aPrev").array;
      (from as Float32Array).forEach((y, i) => {
        if (top[i] !== 1 || o.matrix.elements[12]! + at[i * 3]! !== CHUNK_SIZE || at[i * 3 + 1]! <= 1) return;
        const z = at[i * 3 + 2]!.toFixed(2);
        starts.set(z, (starts.get(z) ?? new Set()).add(y.toFixed(3)));
      });
    });
    expect(starts.size).toBeGreaterThan(1);
    for (const [z, from] of starts) expect([...from], z).toHaveLength(1);
    const heights = [...starts.values()].flatMap((s) => [...s].map(Number));
    // La surface part de sa hauteur affichée au bord, jamais du fond.
    expect(Math.max(...heights)).toBeLessThanOrEqual(1 + 2 / 16);
    expect(Math.min(...heights)).toBeGreaterThan(1.03);
  });

  test("le front d'une chute descend du plafond ; le haut d'une chute coupée glisse jusqu'au sol", () => {
    const t = setup();
    const water = t.world.registry.fluidBlock("base:water", 16);
    /** Sommets de la surface : [hauteur de départ, hauteur d'arrivée]. */
    const glides = () =>
      t.scene.children.flatMap((o) => {
        if (!(o instanceof THREE.Mesh) || !o.geometry.getAttribute("aPrev")) return [];
        const prev = o.geometry.getAttribute("aPrev").array;
        const at = o.geometry.getAttribute("position").array;
        return Array.from(prev, (from, i) => [from, at[i * 3 + 1]!] as [number, number]);
      });
    t.world.setBlock(2, 6, 2, water);
    t.world.setBlock(2, 5, 2, water);
    t.settle(8, 8);
    // Le front gagne une case : son bas, arrondi, descend d'un bloc depuis là où il était ; celui de la case du dessus finit sa descente avec lui.
    t.world.setBlock(2, 4, 2, water);
    t.settle(8, 8);
    expect(glides().filter(([from, to]) => from !== to)).not.toHaveLength(0);
    for (const [from, to] of glides()) {
      if (from === to) continue;
      if (to === 5) {
        expect(from).toBeCloseTo(5.3);
        continue;
      }
      expect(from - to).toBeCloseTo(1);
      expect(to).toBeGreaterThanOrEqual(4);
      expect(to).toBeLessThan(4.5);
    }
    const before = glides();
    // On coupe le haut : il descend de sa surface affichée jusqu'à celle de la nouvelle case du haut.
    t.world.setBlock(2, 6, 2, AIR);
    t.settle(8, 8);
    const moving = glides().filter(([from, to]) => from !== to && !before.some(([f, d]) => f === from && d === to));
    expect(moving).not.toHaveLength(0);
    for (const [from, to] of moving) {
      expect(from).toBeGreaterThan(6.5);
      expect(from).toBeLessThanOrEqual(6 + WATER_TOP);
      expect(to).toBeGreaterThan(5.5);
      expect(to).toBeLessThanOrEqual(5 + WATER_TOP);
    }
  });

  test("une nappe déjà affichée qui reçoit une chute ne repart pas du plafond", () => {
    const t = setup();
    t.world.setBlock(2, 5, 2, t.world.registry.fluidBlock("base:water", 8));
    t.settle(8, 8);
    t.world.setBlock(2, 6, 2, t.world.registry.fluidBlock("base:water", 16));
    t.world.setBlock(2, 5, 2, t.world.registry.fluidBlock("base:water", 16));
    t.settle(8, 8);
    const bottoms = t.scene.children.flatMap((o) => {
      if (!(o instanceof THREE.Mesh) || !o.geometry.getAttribute("aPrev")) return [];
      const at = o.geometry.getAttribute("position").array;
      return Array.from(o.geometry.getAttribute("aPrev").array as Float32Array).filter((_, i) => at[i * 3 + 1] === 5);
    });
    expect(bottoms).not.toHaveLength(0);
    for (const from of bottoms) expect(from).toBe(5);
  });

  test("un bloc d'eau posé tombe d'un seul volume, sans vide ni morceau resté en haut", () => {
    let ms = performance.now();
    const clock = vi.spyOn(performance, "now").mockImplementation(() => ms);
    const t = setup();
    const engine = new FluidEngine(t.world);
    t.settle(8, 8);
    t.world.setBlock(2, 6, 2, t.world.registry.fluidBlock("base:water", 16));
    t.settle(8, 8);
    const meshes = () => t.scene.children.filter((o): o is THREE.Mesh => o instanceof THREE.Mesh);
    /** Faces d'eau des chunks encore dessinées (les autres sont des triangles nuls). */
    const blocks = () =>
      meshes().reduce((n, o) => {
        if (!o.geometry.getAttribute("aPrev")) return n;
        const index = o.geometry.index!.array;
        for (let q = 0; q < index.length; q += 6) if (index[q] !== index[q + 1]) n++;
        return n;
      }, 0);
    /** Hauteurs des sommets du bloc qui tombe, dessiné à part. */
    const drop = () =>
      meshes().flatMap((o) => {
        if (o.geometry.getAttribute("aPrev") || !o.geometry.getAttribute("aTrait") || !o.visible) return [];
        const at = o.geometry.getAttribute("position").array;
        const index = o.geometry.index!.array;
        return Array.from({ length: o.geometry.drawRange.count }, (_, i) => at[index[i]! * 3 + 1]! + o.position.y);
      });
    let y = 6;
    for (let beat = 0; beat < 4; beat++) {
      // Un battement et la marge : le bloc précédent est arrivé.
      ms += 330;
      for (let i = 0; i < BEAT_STEPS; i++) engine.step();
      y--;
      expect(t.world.getBlock(2, y, 2)).toBe(t.world.registry.fluidBlock("base:water", 16));
      t.settle(8, 8);
      // Au départ, le volume est là où la case quittée l'affichait, d'un seul tenant, et aucune face d'eau des blocs.
      expect(blocks()).toBe(0);
      expect(Math.min(...drop())).toBeCloseTo(y + 1);
      expect(Math.max(...drop()) - (y + 1)).toBeLessThanOrEqual(WATER_TOP + DROP.rise + 1e-6);
      const seen = drop();
      // Un maillage refait sans changement ne repart pas de zéro.
      t.world.setBlock(3, y + 2, 2, t.stone);
      t.settle(8, 8);
      expect(drop()).toEqual(seen);
      t.world.setBlock(3, y + 2, 2, AIR);
      // Arrivé au bout du battement, il est dans sa case.
      ms += 249;
      t.settle(8, 8);
      expect(Math.min(...drop())).toBeGreaterThan(y - 0.01);
      expect(Math.min(...drop())).toBeLessThan(y + 0.35);
    }
    clock.mockRestore();
  });

  test("chaque sommet porte l'allure de son fluide", () => {
    const t = setup();
    t.world.setBlock(2, 1, 2, createDefaultRegistry().require("base:water_8"));
    t.world.setBlock(9, 1, 9, createDefaultRegistry().require("base:lava_8"));
    t.settle(8, 8);
    const traits = t.scene.children.flatMap((o) => (o instanceof THREE.Mesh && o.geometry.getAttribute("aTrait") ? Array.from(o.geometry.getAttribute("aTrait").array) : []));
    expect(new Set(traits)).toEqual(new Set([1, -0.25]));
  });

  test("lave opaque : ses faces passent dans une matière qui cache ce qui est derrière, sans toucher à l'eau", () => {
    const registry = createDefaultRegistry();
    /** Matières du maillage des fluides, avec les opacités des faces que chacune dessine. */
    const drawn = (...blocks: [number, string][]) => {
      const t = setup();
      for (const [x, name] of blocks) t.world.setBlock(x, 1, 5, registry.require(name));
      t.settle(8, 8);
      const mesh = t.scene.children.find((o): o is THREE.Mesh => o instanceof THREE.Mesh && !!o.geometry.getAttribute("aSlide"))!;
      const index = mesh.geometry.index!.array;
      const color = mesh.geometry.getAttribute("color").array;
      const alphas = (from: number, count: number) => [...new Set(Array.from(index.slice(from, from + count), (i) => (color[i * 4 + 3]! === 1 ? "opaque" : "clair")))];
      const materials = [mesh.material].flat() as THREE.Material[];
      const groups = Array.isArray(mesh.material) ? mesh.geometry.groups : [{ start: 0, count: index.length, materialIndex: 0 }];
      expect(groups.reduce((n, g) => n + g.count, 0)).toBe(index.length);
      return groups.map((g) => ({ alphas: alphas(g.start, g.count), transparent: materials[g.materialIndex!]!.transparent, depth: materials[g.materialIndex!]!.depthWrite }));
    };
    const clear = { alphas: ["clair"], transparent: true, depth: false };
    const opaque = { alphas: ["opaque"], transparent: false, depth: true };
    expect(drawn([2, "base:water_8"])).toEqual([clear]);
    expect(drawn([2, "base:lava_8"])).toEqual([opaque]);
    // Lave maillée avant l'eau, puis après : le rangement ne dépend pas de l'ordre.
    expect(drawn([2, "base:lava_8"], [9, "base:water_8"])).toEqual([clear, opaque]);
    expect(drawn([2, "base:water_8"], [9, "base:lava_8"], [12, "base:water_4"])).toEqual([clear, opaque]);
  });
});
