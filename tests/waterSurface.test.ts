import { describe, expect, it } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { meshChunk, WATER_TOP } from "../src/world/mesher";
import { World } from "../src/world/world";

/** Monde vide sur un sol de pierre à y = -1 ; `put` pose les blocs de la scène. */
function scene() {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) chunk.set(x, 15, z, stone);
  });
  const water = registry.fluidBlock("base:water", "source");
  const put = (x: number, y: number, z: number, id = water) => world.setBlock(x, y, z, id);
  /** Sommets de fluide du chunk (cx, 0, 0), en coordonnées du monde. */
  const mesh = (cx = 0) => {
    const f = meshChunk(world, world.getChunk(cx, 0, 0)).fluid!;
    return [...Array(f.tops.length).keys()].map((i) => ({
      x: f.positions[i * 3]! + cx * 16,
      y: f.positions[i * 3 + 1]!,
      z: f.positions[i * 3 + 2]!,
      up: f.normals[i * 3 + 1] === 1,
      full: f.full[i] === 1,
    }));
  };
  return { registry, stone, world, water, put, mesh };
}

describe("surface de l'eau sous le plafond de sa case", () => {
  it("une nappe de sources est plate à 14/16, parois comprises, d'un chunk à l'autre", () => {
    const t = scene();
    for (let x = 10; x <= 20; x++) for (let z = 3; z <= 6; z++) t.put(x, 0, z);
    for (const cx of [0, 1]) {
      const heights = new Set(t.mesh(cx).map((v) => v.y));
      expect([...heights].sort()).toEqual([0, WATER_TOP]);
      expect(t.mesh(cx).filter((v) => v.up).every((v) => v.y === WATER_TOP && v.full)).toBe(true);
    }
  });

  it("une colonne reste pleine : seule la case du haut est abaissée, sans fente entre les deux", () => {
    const t = scene();
    for (let y = 0; y < 3; y++) t.put(4, y, 4);
    const all = t.mesh();
    expect(new Set(all.filter((v) => v.up).map((v) => v.y))).toEqual(new Set([2 + WATER_TOP]));
    expect(new Set(all.map((v) => v.y))).toEqual(new Set([0, 1, 2, 2 + WATER_TOP]));
  });

  it("au pied d'une colonne, la surface voisine monte la rejoindre au plafond", () => {
    const t = scene();
    for (let x = 4; x <= 7; x++) t.put(x, 0, 4);
    t.put(4, 1, 4);
    const top = t.mesh().filter((v) => v.up && v.y < 1.5);
    expect(top.filter((v) => v.x === 5).every((v) => v.y === 1)).toBe(true);
    expect(top.filter((v) => v.x >= 6).every((v) => v.y === WATER_TOP)).toBe(true);
  });

  it("une eau posée sur un sol, un bloc plus haut, ne relève pas la surface d'à côté", () => {
    const t = scene();
    t.put(4, 0, 4, t.stone);
    t.put(4, 1, 4);
    t.put(5, 0, 4);
    const low = t.mesh().filter((v) => v.up && v.y < 1.5);
    expect(low.map((v) => v.y)).toEqual(Array(4).fill(WATER_TOP));
  });

  it("sous un plafond solide, la surface reste dessinée", () => {
    const t = scene();
    t.put(4, 0, 4);
    for (const [x, z] of [[3, 4], [5, 4], [4, 3], [4, 5]] as const) t.put(x, 0, z, t.stone);
    t.put(4, 1, 4, t.stone);
    const all = t.mesh();
    expect(all).toHaveLength(4);
    expect(all.every((v) => v.up && v.y === WATER_TOP)).toBe(true);
  });

  it("un niveau 15 ne dépasse pas l'eau pleine ; la lave pleine s'arrête de même ; un fluide de mod garde sa hauteur", () => {
    const t = scene();
    t.put(4, 0, 4, t.registry.fluidBlock("base:water", FLUID_LEVELS - 1));
    for (let x = 3; x <= 5; x++) for (let z = 3; z <= 5; z++) if (x !== 4 || z !== 4) t.put(x, 0, z, t.stone);
    expect(Math.max(...t.mesh().map((v) => v.y))).toBe(WATER_TOP);
    t.put(4, 0, 4, t.registry.fluidBlock("base:lava", "source"));
    expect(Math.max(...t.mesh().map((v) => v.y))).toBe(WATER_TOP);
    t.registry.registerFluid({ name: "m:boue", color: 0x806040, alpha: 1, viscosity: 8, hot: false });
    t.put(4, 0, 4, t.registry.fluidBlock("m:boue", "source"));
    expect(Math.max(...t.mesh().map((v) => v.y))).toBe(1);
  });
});
