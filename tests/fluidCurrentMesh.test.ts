import { describe, expect, it } from "vitest";
import { createDefaultRegistry } from "../src/world/blocks";
import { FALLING, meshChunk } from "../src/world/mesher";
import { World } from "../src/world/world";

/** Courant dessiné, par sommet : normale, position et (x, z, écume). */
function drawn(place: (set: (x: number, y: number, z: number, block: string) => void) => void) {
  const registry = createDefaultRegistry();
  const world = new World(registry, () => {});
  place((x, y, z, block) => world.setBlock(x, y, z, registry.require(block)));
  const f = meshChunk(world, world.getChunk(0, 0, 0)).fluid!;
  expect(f.flows).toHaveLength(f.positions.length);
  return Array.from({ length: f.positions.length / 3 }, (_, i) => ({
    top: f.normals[i * 3 + 1] === 1,
    side: f.normals[i * 3 + 1] === 0,
    x: f.positions[i * 3]!,
    y: f.positions[i * 3 + 1]!,
    z: f.positions[i * 3 + 2]!,
    flow: [f.flows[i * 3]!, f.flows[i * 3 + 1]!] as const,
    foam: f.flows[i * 3 + 2]!,
    trait: f.traits[i]!,
  }));
}

describe("courant dessiné", () => {
  it("suit la pente de la surface", () => {
    const v = drawn((set) => {
      for (let x = 2; x <= 9; x++) for (let z = 4; z <= 6; z++) set(x, 1, z, `base:water_${16 - x}`);
    }).filter((p) => p.top && p.x > 2 && p.x < 10 && p.z === 5);
    expect(v.length).toBeGreaterThan(0);
    for (const p of v) {
      expect(p.flow[0]).toBeGreaterThan(0.5);
      expect(Math.abs(p.flow[1])).toBeLessThan(1e-6);
    }
  });

  it("une nappe plane et une source sont calmes", () => {
    for (const block of ["base:water_16", "base:water_7", "base:water_source"]) {
      const v = drawn((set) => {
        for (let x = 2; x <= 6; x++) for (let z = 2; z <= 6; z++) set(x, 1, z, block);
      });
      for (const p of v) expect([...p.flow, p.foam]).toEqual([0, 0, 0]);
    }
  });

  it("l'eau mousse au pied d'une chute, et descend sur ses parois", () => {
    const v = drawn((set) => {
      for (let x = 2; x <= 8; x++) for (let z = 2; z <= 8; z++) set(x, 1, z, "base:water_8");
      for (let y = 2; y <= 5; y++) set(5, y, 5, "base:water_6");
    });
    const foam = v.filter((p) => p.top && p.y < 2);
    expect(foam.filter((p) => p.x === 5 && p.z === 5).every((p) => p.foam === 1)).toBe(true);
    expect(foam.filter((p) => p.x === 2).every((p) => p.foam === 0)).toBe(true);
    expect(v.some((p) => p.side && p.y >= 3 && p.foam === FALLING)).toBe(true);
  });

  it("la lave a un courant, sans écume", () => {
    const v = drawn((set) => {
      for (let x = 2; x <= 6; x++) set(x, 1, 4, `base:lava_${16 - x}`);
      set(2, 2, 4, "base:lava_8");
    });
    expect(v.some((p) => p.top && p.flow[0] > 0)).toBe(true);
    for (const p of v) expect(p.foam === 0 || p.foam === FALLING).toBe(true);
    for (const p of v.filter((p) => p.top)) expect(p.foam).toBe(0);
  });

  it("l'allure suit la viscosité, et son signe dit si le fluide brûle", () => {
    const traits = (block: string) => new Set(drawn((set) => set(2, 1, 4, block)).map((p) => p.trait));
    expect(traits("base:water_8")).toEqual(new Set([1]));
    expect(traits("base:lava_8")).toEqual(new Set([-0.25]));
  });
});
