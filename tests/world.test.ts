import { describe, expect, test } from "vitest";
import { AIR, BlockRegistry, createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE, Chunk, FLAT_HEIGHT } from "../src/world/chunk";
import { meshChunk } from "../src/world/mesher";
import { fbm2 } from "../src/world/noise";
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

  test("refuse au-delà de 256 blocs", () => {
    const r = new BlockRegistry();
    for (let i = r.size; i < 256; i++) {
      r.register({ name: `t:${i}`, solid: true, transparent: false, top: 0, side: 0, bottom: 0 });
    }
    expect(() => r.register({ name: "t:x", solid: true, transparent: false, top: 0, side: 0, bottom: 0 })).toThrow();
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
      return c.data;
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
    expect(w.setBlock(0, -1, 0, stone)).toBe(false);
    expect(w.setBlock(0, FLAT_HEIGHT, 0, stone)).toBe(false);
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

  test("le dessous du monde n'est jamais maillé", () => {
    const w = emptyWorld();
    w.setBlock(2, 0, 2, w.registry.require("base:stone"));
    expect(meshChunk(w, w.getChunk(0, 0, 0)).faceCount).toBe(5);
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
