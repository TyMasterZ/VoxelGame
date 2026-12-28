import { describe, expect, test } from "vitest";
import { createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { meshChunk } from "../src/world/mesher";
import { World } from "../src/world/world";

/** Hauteurs de la surface de l'eau (faces vers le haut) par coin « x,z » ; `cells` : niveaux des cases « x,y,z », sur un fond de canal à y = 0. */
function surface(cells: Record<string, number>): Map<string, Set<number>> {
  const registry = createDefaultRegistry();
  const canal = registry.require("base:canal");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== 0) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, 0, z, canal);
  });
  for (const [at, level] of Object.entries(cells)) {
    const [x, y, z] = at.split(",").map(Number) as [number, number, number];
    world.setBlock(x, y, z, registry.fluidBlock("base:water", level));
  }
  const out = new Map<string, Set<number>>();
  const fluid = meshChunk(world, world.getChunk(0, 0, 0)).fluid!;
  for (let i = 0; i < fluid.positions.length; i += 3) {
    if (fluid.normals[i + 1] !== 1) continue;
    const key = `${fluid.positions[i]},${fluid.positions[i + 2]}`;
    (out.get(key) ?? out.set(key, new Set()).get(key)!).add(Math.round(fluid.positions[i + 1]! * 16) / 16);
  }
  return out;
}

/** Une bande de 3 cases de large : niveaux par couche, de x = 4 à x = 7. */
const strip = (...layers: number[][]): Record<string, number> => {
  const cells: Record<string, number> = {};
  layers.forEach((levels, y) => levels.forEach((level, i) => {
    if (level > 0) for (let z = 4; z < 7; z++) cells[`${4 + i},${y + 1},${z}`] = level;
  }));
  return cells;
};

describe("surface d'une cuve qui penche d'une couche à la suivante", () => {
  test("les coins communs des deux couches ont la même hauteur : ni marche ni fente", () => {
    const heights = surface(strip([16, 16, 12, 10], [6, 4]));
    for (const [at, seen] of heights) expect([...seen], at).toHaveLength(1);
    // Au passage, les deux couches se rejoignent au plafond de la couche du bas.
    expect([...heights.get("6,5")!]).toEqual([2]);
  });

  test("une chute sur une eau basse reste dessinée comme avant", () => {
    const heights = surface(strip([16, 12, 10], [16], [16]));
    // Le haut de la colonne reste au plafond de sa case.
    expect(Math.max(...heights.get("5,5")!)).toBe(4);
  });
});
