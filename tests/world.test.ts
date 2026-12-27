import { describe, expect, test } from "vitest";
import { AIR, BlockRegistry, createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE, Chunk, FLAT_HEIGHT, WORLD_MAX_Y, WORLD_MIN_Y } from "../src/world/chunk";
import { meshChunk } from "../src/world/mesher";
import { fbm2 } from "../src/world/noise";
import { Bounded } from "../src/world/bounded";
import { Torus } from "../src/world/torus";
import { World } from "../src/world/world";
import { createGenerator, terrainHeight } from "../src/world/worldgen";

const emptyWorld = () => new World(createDefaultRegistry(), () => {});

describe("registre de blocs", () => {
  test("attribue des ids stables et refuse les doublons", () => {
    const r = createDefaultRegistry();
    const stone = r.require("base:stone");
    expect(r.idOf("base:stone")).toBe(stone);
    expect(() => r.register({ ...r.get(stone) })).toThrow();
    expect(r.idOf("mod:inconnu")).toBeUndefined();
  });
});

describe("génération", () => {
  test("bruit déterministe et borné", () => {
    for (let i = 0; i < 200; i++) {
      const v = fbm2(42, i * 0.37, i * -0.91);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      expect(fbm2(42, i * 0.37, i * -0.91)).toBe(v);
    }
  });

  test("même seed → mêmes chunks, seed différente → terrain différent", () => {
    const r = createDefaultRegistry();
    const gen = (seed: number, cx: number, cz: number) => {
      const c = new Chunk(cx, 1, cz);
      createGenerator(seed, r)(c);
      return Array.from({ length: 4096 }, (_, i) => c.getIndex(i));
    };
    expect(gen(7, 3, -2)).toEqual(gen(7, 3, -2));
    expect(gen(7, 3, -2)).not.toEqual(gen(8, 3, -2));
  });

  test("surface cohérente avec terrainHeight", () => {
    const r = createDefaultRegistry();
    const w = new World(r, createGenerator(99, r));
    for (const [x, z] of [[0, 0], [-17, 5], [40, -33]] as const) {
      const h = terrainHeight(99, x, z);
      expect(w.getBlock(x, h, z)).not.toBe(AIR);
      expect(w.getBlock(x, h + 1, z)).toBe(AIR);
      expect(h).toBeLessThan(FLAT_HEIGHT);
    }
  });
});

describe("monde", () => {
  test("coordonnées négatives et hors hauteur", () => {
    const w = emptyWorld();
    const stone = w.registry.require("base:stone");
    expect(w.setBlock(-1, 5, -1, stone)).toBe(true);
    expect(w.getBlock(-1, 5, -1)).toBe(stone);
    expect(w.getChunk(-1, 0, -1).get(CHUNK_SIZE - 1, 5, CHUNK_SIZE - 1)).toBe(stone);
    expect(w.setBlock(0, WORLD_MIN_Y - 1, 0, stone)).toBe(false);
    expect(w.setBlock(0, WORLD_MAX_Y, 0, stone)).toBe(false);
    expect(w.getBlock(0, 999, 0)).toBe(AIR);
  });

  test("les modifications survivent au déchargement du chunk", () => {
    const r = createDefaultRegistry();
    const w = new World(r, createGenerator(5, r));
    const wood = r.require("base:wood");
    w.setBlock(3, 50, 4, wood);
    w.unloadChunk(0, 3, 0);
    expect(w.hasChunk(0, 3, 0)).toBe(false);
    expect(w.getBlock(3, 50, 4)).toBe(wood);
    expect([...w.allEdits()]).toEqual([{ x: 3, y: 50, z: 4, id: wood }]);
  });

  test("très loin de l'origine (au-delà des clés numériques), les chunks restent distincts", () => {
    const r = createDefaultRegistry();
    const w = new World(r, createGenerator(5, r));
    const wood = r.require("base:wood");
    const stone = r.require("base:stone");
    const far = 2 ** 24 + 3; // chunk 2^20 : hors de la portée des clés numériques
    w.setBlock(far, 80, -far, wood);
    w.setBlock(3, 80, -3, stone);
    expect(w.getBlock(far, 80, -far)).toBe(wood);
    expect(w.getBlock(3, 80, -3)).toBe(stone);
    const cx = Math.floor(far / CHUNK_SIZE);
    const cz = Math.floor(-far / CHUNK_SIZE);
    expect(w.hasChunk(cx, 5, cz)).toBe(true);
    w.unloadChunk(cx, 5, cz);
    expect(w.hasChunk(cx, 5, cz)).toBe(false);
    expect(w.getBlock(far, 80, -far)).toBe(wood); // régénéré, journal appliqué
  });

  test("lectures alternées entre deux chunks : le cache du dernier chunk ne mélange rien", () => {
    const w = emptyWorld();
    const stone = w.registry.require("base:stone");
    const wood = w.registry.require("base:wood");
    w.setBlock(15, 2, 0, stone);
    w.setBlock(16, 2, 0, wood);
    for (let i = 0; i < 3; i++) {
      expect(w.getBlock(15, 2, 0)).toBe(stone);
      expect(w.getBlock(16, 2, 0)).toBe(wood);
      expect(w.getBlock(-1, 2, 0)).toBe(AIR);
    }
    w.unloadChunk(1, 0, 0);
    expect(w.hasChunk(1, 0, 0)).toBe(false);
    expect(w.getBlock(16, 2, 0)).toBe(wood);
  });

  test("canonInto donne la même cellule que canon (plat, tore, borné)", () => {
    const w = emptyWorld();
    const out = { x: 0, z: 0 };
    const check = () => {
      for (const [x, z] of [[3, 4], [-1, -1], [130, -7], [64, 64], [127, 0]] as const) {
        const c = w.canon(x, z);
        expect(w.canonInto(x, z, out)).toBe(c !== null);
        if (c) expect(out).toEqual(c);
      }
    };
    check();
    w.topology = new Torus(8);
    check();
    w.topology = new Bounded(8);
    check();
  });

  test("un bloc de bordure marque aussi le chunk voisin", () => {
    const w = emptyWorld();
    const stone = w.registry.require("base:stone");
    w.setBlock(0, 3, 5, stone);
    expect(new Set(w.takeDirty())).toEqual(new Set(["0,0,0", "-1,0,0"]));
    expect(w.takeDirty()).toEqual([]);
    w.setBlock(8, 3, 8, stone);
    expect(w.takeDirty()).toEqual(["0,0,0"]);
  });
});

describe("mesher", () => {
  test("bloc isolé = 6 faces, deux adjacents = 10", () => {
    const w = emptyWorld();
    const stone = w.registry.require("base:stone");
    w.setBlock(5, 5, 5, stone);
    const one = meshChunk(w, w.getChunk(0, 0, 0));
    expect(one.faceCount).toBe(6);
    expect(one.positions.length).toBe(6 * 4 * 3);
    expect(one.indices.length).toBe(6 * 6);

    w.setBlock(6, 5, 5, stone);
    expect(meshChunk(w, w.getChunk(0, 0, 0)).faceCount).toBe(10);
  });

  test("face de bordure cachée par le chunk voisin", () => {
    const w = emptyWorld();
    const stone = w.registry.require("base:stone");
    w.setBlock(15, 5, 5, stone);
    w.setBlock(16, 5, 5, stone);
    expect(meshChunk(w, w.getChunk(0, 0, 0)).faceCount).toBe(5);
    expect(meshChunk(w, w.getChunk(1, 0, 0)).faceCount).toBe(5);
  });

  test("le maillage ne lit (et ne génère) que les chunks voisins par face qu'il touche", () => {
    const w = emptyWorld();
    const stone = w.registry.require("base:stone");
    w.setBlock(15, 15, 15, stone); // coin du chunk : touche les voisins +x, +y, +z
    expect(meshChunk(w, w.getChunk(0, 0, 0)).faceCount).toBe(6);
    expect([w.hasChunk(1, 0, 0), w.hasChunk(0, 1, 0), w.hasChunk(0, 0, 1)]).toEqual([true, true, true]);
    // Ni les côtés vides (−x, −y, −z), ni les diagonales.
    for (const [cx, cy, cz] of [[-1, 0, 0], [0, -1, 0], [0, 0, -1], [1, 1, 0], [1, 0, 1], [0, 1, 1], [1, 1, 1]] as const) expect(w.hasChunk(cx, cy, cz), `${cx},${cy},${cz}`).toBe(false);
    // Un chunk vide ne lit aucun voisin.
    meshChunk(w, w.getChunk(5, 0, 5));
    expect(w.hasChunk(6, 0, 5)).toBe(false);
  });

  test("deux maillages de suite ne se mélangent pas (tableau de lecture réutilisé)", () => {
    const w = emptyWorld();
    const stone = w.registry.require("base:stone");
    w.setBlock(15, 5, 5, stone);
    const first = meshChunk(w, w.getChunk(0, 0, 0));
    expect(meshChunk(w, w.getChunk(1, 0, 0)).faceCount).toBe(0); // le chunk voisin est vide, même juste après celui qui a un bloc au bord
    w.setBlock(16, 5, 5, stone);
    expect(meshChunk(w, w.getChunk(1, 0, 0)).faceCount).toBe(5);
    expect(meshChunk(w, w.getChunk(0, 0, 0)).faceCount).toBe(first.faceCount - 1);
  });

  test("le dessous du monde n'est jamais maillé", () => {
    const w = emptyWorld();
    w.setBlock(2, WORLD_MIN_Y, 2, w.registry.require("base:stone"));
    expect(meshChunk(w, w.getChunk(0, WORLD_MIN_Y / CHUNK_SIZE, 0)).faceCount).toBe(5);
  });

  test("normales unitaires et orientées vers l'extérieur", () => {
    const w = emptyWorld();
    w.setBlock(5, 5, 5, w.registry.require("base:stone"));
    const m = meshChunk(w, w.getChunk(0, 0, 0));
    for (let f = 0; f < m.faceCount; f++) {
      const p = (i: number) => m.indices[f * 6 + i]! * 3;
      const v = (o: number) => [m.positions[o]!, m.positions[o + 1]!, m.positions[o + 2]!] as const;
      const [a, b, c] = [v(p(0)), v(p(1)), v(p(2))];
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const;
      const t = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as const;
      const cross = [u[1] * t[2] - u[2] * t[1], u[2] * t[0] - u[0] * t[2], u[0] * t[1] - u[1] * t[0]];
      const n = p(0);
      expect(cross.map((c) => c + 0)).toEqual([m.normals[n]!, m.normals[n + 1]!, m.normals[n + 2]!]);
    }
  });
});
