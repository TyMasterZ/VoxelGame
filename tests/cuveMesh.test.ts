import { describe, expect, test } from "vitest";
import { createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { meshChunk, WATER_TOP } from "../src/world/mesher";
import { World } from "../src/world/world";

/**
 * Hauteurs de la surface de l'eau (faces vers le haut) par coin « x,z » ; `sides` : toutes les faces, pas seulement le dessus ; `cells` : niveaux des cases « x,y,z », sur un fond de canal à y = 0,
 * `blocks` : blocs de pierre. `keys` reçoit les clés d'animation de chaque coin.
 */
function surface(cells: Record<string, number>, blocks: string[] = [], keys = new Map<string, Set<number>>(), cy = 0, sides = false): Map<string, Set<number>> {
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
  for (const at of blocks) {
    const [x, y, z] = at.split(",").map(Number) as [number, number, number];
    world.setBlock(x, y, z, registry.require("base:stone"));
  }
  const out = new Map<string, Set<number>>();
  const fluid = meshChunk(world, world.getChunk(0, cy, 0)).fluid!;
  for (let i = 0; i < fluid.positions.length; i += 3) {
    if (fluid.normals[i + 1] !== 1 && !sides) continue;
    const key = `${fluid.positions[i]},${fluid.positions[i + 2]}`;
    (out.get(key) ?? out.set(key, new Set()).get(key)!).add(Math.round(fluid.positions[i + 1]! * 16) / 16);
    (keys.get(key) ?? keys.set(key, new Set()).get(key)!).add(fluid.tops[i / 3]!);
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

  test("une eau basse sous un bloc rejoint aussi la couche du dessus", () => {
    const heights = surface(strip([16, 16, 12, 10], [6, 4]), ["6,2,4", "6,2,5", "6,2,6"]);
    for (const [at, seen] of heights) expect([...seen], at).toHaveLength(1);
  });

  test("au passage d'une couche à l'autre, les deux surfaces glissent ensemble", () => {
    const keys = new Map<string, Set<number>>();
    surface(strip([16, 16, 12, 10], [6, 4]), [], keys);
    // Une seule clé d'animation, celle de la couche du bas (y = 1).
    expect([...keys.get("6,5")!]).toEqual([(1 * 17 + 5) * 17 + 6]);
  });

  test("à la limite de deux chunks, ce coin ne glisse pas", () => {
    // Couches y = 15 et y = 16, de part et d'autre de la limite.
    const cells = Object.fromEntries(Object.entries(strip([16, 16, 12, 10], [6, 4])).map(([at, level]) => {
      const [x, y, z] = at.split(",").map(Number) as [number, number, number];
      return [`${x},${y + 14},${z}`, level];
    }));
    for (const cy of [0, 1]) {
      const keys = new Map<string, Set<number>>();
      surface(cells, [], keys, cy);
      expect([...keys.get("6,5")!], `chunk ${cy}`).toEqual([-1]);
    }
  });

  test("une chute sur une eau basse reste dessinée comme avant", () => {
    const heights = surface(strip([16, 12, 10], [16], [16]));
    // Le haut de la colonne reste plein : sa surface libre, juste sous le plafond de sa case.
    expect(Math.max(...heights.get("5,5")!)).toBe(3 + WATER_TOP);
  });
});

describe("chute sous un bloc", () => {
  test("une case pleine sous un bloc, au-dessus d'une eau, touche le bloc à ses quatre coins : la chute ne s'arrête pas en route", () => {
    const pool: Record<string, number> = {};
    for (let x = 4; x < 7; x++) for (let z = 4; z < 7; z++) pool[`${x},1,${z}`] = 16;
    const heights = surface({ ...pool, "5,2,5": 16, "4,2,5": 2, "6,2,5": 2 }, ["5,3,5"], new Map(), 0, true);
    for (const at of ["5,5", "6,5", "5,6", "6,6"]) expect(Math.max(...heights.get(at)!), at).toBe(3);
  });
});

describe("trou d'une paroi", () => {
  // Cuve en x 4..5, paroi en x = 6 percée en z = 5, sol sous la paroi.
  const walls = ["6,1,4", "6,1,6", "6,2,4", "6,2,6", "6,2,5"];
  const tank = (...levels: number[]): Record<string, number> => {
    const cells: Record<string, number> = {};
    levels.forEach((level, y) => {
      for (let x = 4; x < 6; x++) for (let z = 4; z < 7; z++) cells[`${x},${y + 1},${z}`] = level;
    });
    return cells;
  };

  test("noyé, il est plein jusqu'au bloc du dessus", () => {
    const heights = surface({ ...tank(16, 8), "6,1,5": 16, "7,1,5": 14 }, walls);
    for (const at of ["6,5", "6,6", "7,5", "7,6"]) expect([...heights.get(at)!], at).toContain(2);
  });

  test("la surface dans sa hauteur, il est au niveau de la case voisine, sans marche", () => {
    const heights = surface({ ...tank(7), "6,1,5": 7 }, walls);
    // Côté cuve : à sa hauteur. La face extérieure redescend vers le dehors, sans jamais la dépasser.
    for (const at of ["5,5", "6,5", "6,6"]) expect([...heights.get(at)!], at).toEqual([1 + 7 / 16]);
    const outside = [...heights].filter(([at]) => at.startsWith("7,")).flatMap(([, ys]) => [...ys]);
    expect(outside).not.toHaveLength(0);
    for (const y of outside) expect(y).toBeLessThanOrEqual(1 + 7 / 16);
  });
});
