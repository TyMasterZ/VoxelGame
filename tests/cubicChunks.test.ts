import { describe, expect, test } from "vitest";
import { createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE, Chunk, FLAT_HEIGHT, chunkKey } from "../src/world/chunk";
import { ChunkBudget } from "../src/world/chunkBudget";
import { hash3 } from "../src/world/noise";
import { World } from "../src/world/world";
import { type OreRule, SEA_LEVEL, createGenerator, terrainHeight } from "../src/world/worldgen";

/** Générateur d'avant les chunks cubiques (colonne 16×64×16) : sert de référence bloc par bloc. */
function legacyColumn(seed: number, registry: ReturnType<typeof createDefaultRegistry>, ores: readonly OreRule[], cx: number, cz: number): Uint8Array {
  const grass = registry.require("base:grass");
  const dirt = registry.require("base:dirt");
  const stone = registry.require("base:stone");
  const sand = registry.require("base:sand");
  const out = new Uint8Array(CHUNK_SIZE * FLAT_HEIGHT * CHUNK_SIZE);
  const pick = (x: number, y: number, z: number) => {
    for (let i = 0; i < ores.length; i++) {
      const o = ores[i]!;
      if (y >= o.minY && y <= o.maxY && hash3(seed + i * 7919, x, y, z) < o.chance) return o.block;
    }
    return stone;
  };
  for (let lz = 0; lz < CHUNK_SIZE; lz++) {
    for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      const wx = cx * CHUNK_SIZE + lx;
      const wz = cz * CHUNK_SIZE + lz;
      const h = terrainHeight(seed, wx, wz);
      const beach = h <= SEA_LEVEL + 1;
      for (let y = 0; y <= h; y++) {
        let id = stone;
        if (y === h) id = beach ? sand : grass;
        else if (y >= h - 3) id = beach ? sand : dirt;
        else if (ores.length > 0) id = pick(wx, y, wz);
        out[(y * CHUNK_SIZE + lz) * CHUNK_SIZE + lx] = id;
      }
    }
  }
  return out;
}

describe("chunks cubiques : monde plat identique à l'ancien générateur", () => {
  const registry = createDefaultRegistry();
  const ores: OreRule[] = [
    { block: registry.require("base:wood"), minY: 2, maxY: 30, chance: 0.05 },
    { block: registry.require("base:sand"), minY: 0, maxY: 63, chance: 0.01 },
  ];

  test.each([
    [1, []],
    [42, []],
    [7, ores],
    [-123456, ores],
  ] as const)("seed %i, %i règle(s) de minerai", (seed, rules) => {
    const world = new World(registry, createGenerator(seed, registry, rules));
    for (const [cx, cz] of [[0, 0], [-1, 3], [5, -7], [40, 40]] as const) {
      const legacy = legacyColumn(seed, registry, rules, cx, cz);
      for (let cy = 0; cy < FLAT_HEIGHT / CHUNK_SIZE; cy++) {
        const chunk = world.getChunk(cx, cy, cz);
        const expected = legacy.subarray(cy * CHUNK_SIZE ** 3, (cy + 1) * CHUNK_SIZE ** 3);
        expect(Buffer.from(chunk.data).equals(Buffer.from(expected))).toBe(true);
      }
    }
  });

  test("hors de la dalle : de l'air, et rien ne s'écrit", () => {
    const world = new World(registry, createGenerator(3, registry));
    expect(world.getBlock(0, -1, 0)).toBe(0);
    expect(world.getBlock(0, FLAT_HEIGHT, 0)).toBe(0);
    expect(world.setBlock(0, -1, 0, registry.require("base:stone"))).toBe(false);
    expect(world.contains(0)).toBe(true);
    expect(world.contains(FLAT_HEIGHT - 1)).toBe(true);
    expect(world.contains(FLAT_HEIGHT)).toBe(false);
  });
});

describe("chunks cubiques : monde et journal", () => {
  const stone = () => createDefaultRegistry().require("base:stone");

  test("clés 3D et édition à travers les hauteurs", () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {});
    const s = registry.require("base:stone");
    expect(world.setBlock(3, 17, -2, s)).toBe(true);
    expect(world.hasChunk(0, 1, -1)).toBe(true);
    expect(world.getChunk(0, 1, -1).get(3, 1, 14)).toBe(s);
    expect([...world.allEdits()]).toEqual([{ x: 3, y: 17, z: -2, id: s }]);
    expect(chunkKey(1, 2, 3)).toBe("1,2,3");
    void stone;
  });

  test("un bloc d'angle marque ses six voisins", () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {});
    world.setBlock(0, 16, 15, registry.require("base:stone"));
    expect(new Set(world.takeDirty())).toEqual(new Set(["0,1,0", "-1,1,0", "0,0,0", "0,1,1"]));
    world.setBlock(15, 31, 0, registry.require("base:stone"));
    expect(new Set(world.takeDirty())).toEqual(new Set(["0,1,0", "1,1,0", "0,2,0", "0,1,-1"]));
  });

  test("monde sans bornes verticales : y négatif et grand acceptés", () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {}, -Infinity, Infinity);
    const s = registry.require("base:stone");
    expect(world.setBlock(1, -100, 1, s)).toBe(true);
    expect(world.setBlock(1, 5000, 1, s)).toBe(true);
    expect(world.getBlock(1, -100, 1)).toBe(s);
    expect(world.getBlock(1, 5000, 1)).toBe(s);
    expect(world.getChunk(0, -7, 0).cy).toBe(-7);
  });

  test("chunk : index local en 3D", () => {
    const c = new Chunk(0, 0, 0);
    c.set(15, 15, 15, 9);
    expect(c.get(15, 15, 15)).toBe(9);
    expect(c.data.length).toBe(4096);
  });

  test("ChunkBudget : un chunk = un cube de 16 blocs de côté", () => {
    const b = new ChunkBudget(2);
    expect(b.allows(0, 0, 0)).toBe(true);
    expect(b.allows(15, 15, 15)).toBe(true); // même chunk
    expect(b.allows(0, 16, 0)).toBe(true); // chunk du dessus
    expect(b.allows(0, 32, 0)).toBe(false);
    expect(b.allows(0, -1, 0)).toBe(false);
  });
});
