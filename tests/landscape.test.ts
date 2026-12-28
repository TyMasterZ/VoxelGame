import { describe, expect, it } from "vitest";
import { oldWaterRegistry } from "./helpers/oldWater";
import { FLUID_LEVELS } from "../src/world/blocks";
import { FluidSim } from "../src/world/fluids";
import { newProfile, parseProfile } from "../src/world/profile";
import { Hydrology, LAND_TOP, SEA_SURFACE } from "../src/world/rivers";
import { createTerrain } from "../src/world/terrain";
import { World } from "../src/world/world";

function land(seed: number) {
  const registry = oldWaterRegistry();
  const { generate, topology } = createTerrain({ seed, profile: newProfile("bounded", 64), ores: [] }, registry);
  const world = new World(registry, generate);
  world.topology = topology;
  return { registry, world, fluid: (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).fluid };
}

/** Première rivière en altitude de la zone : une colonne d'eau au-dessus de la mer, plus basse que 16/16. */
function findRiver(h: Hydrology, x0: number, z0: number, size: number): [number, number, number] | null {
  for (let z = z0; z < z0 + size; z += 2) for (let x = x0; x < x0 + size; x += 2) {
    const c = h.column(x, z);
    if (c.water !== null && c.water > SEA_SURFACE + 3 && c.water % 1 !== 0) return [x, z, c.water];
  }
  return null;
}

describe("paysages", () => {
  it("même seed, même relief, quel que soit l'ordre de calcul", () => {
    const a = new Hydrology(3);
    const b = new Hydrology(3);
    const at: [number, number][] = [];
    for (let i = 0; i < 400; i++) at.push([(i * 37) % 900, (i * 101) % 900]);
    const forward = at.map(([x, z]) => a.column(x, z));
    const backward = [...at].reverse().map(([x, z]) => b.column(x, z)).reverse();
    expect(backward).toEqual(forward);
    const other = new Hydrology(4);
    expect(at.map(([x, z]) => other.column(x, z))).not.toEqual(forward);
  });

  it("pas de falaise au bord des marais : en plaine, le terrain ne saute pas de plusieurs blocs", () => {
    let cliffs = 0;
    for (const seed of [1, 3]) {
      const h = new Hydrology(seed);
      for (let z = 0; z < 1024; z += 8) {
        let before = h.column(0, z);
        for (let x = 1; x < 1024; x++) {
          const c = h.column(x, z);
          if (c.water === null && before.water === null && c.mountain < 0.05 && Math.abs(c.ground - before.ground) > 3) cliffs++;
          before = c;
        }
      }
    }
    expect(cliffs).toBe(0);
  });

  it("montagnes, lacs en hauteur, marais et mer existent, dans les bornes du relief", () => {
    let top = 0;
    let lake = 0;
    let marsh = 0;
    let sea = 0;
    for (const seed of [1, 3]) {
      const h = new Hydrology(seed);
      for (let z = 0; z < 1024; z += 6) for (let x = 0; x < 1024; x += 6) {
        const c = h.column(x, z);
        expect(c.ground).toBeLessThanOrEqual(LAND_TOP);
        top = Math.max(top, c.ground);
        if (c.marsh) marsh++;
        else if (c.water === SEA_SURFACE) sea++;
        else if (c.water !== null && c.water % 1 === 0) lake++;
      }
    }
    expect(top).toBeGreaterThan(80);
    for (const n of [lake, marsh, sea]) expect(n).toBeGreaterThan(50);
  });

  it("aucune eau suspendue, aucune fuite : chaque case d'eau est retenue par du sol, de l'eau, ou tombe d'une marche", () => {
    const { registry, world, fluid } = land(3);
    let water = 0;
    for (let x = 320; x < 512; x++) for (let z = 660; z < 780; z++) for (let y = 20; y <= LAND_TOP; y++) {
      const f = fluid(x, y, z);
      if (!f) continue;
      water++;
      const below = registry.get(world.getBlock(x, y - 1, z));
      expect(below.solid || below.fluid !== undefined).toBe(true);
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const side = registry.get(world.getBlock(x + dx, y, z + dz));
        if (side.solid || side.fluid || !f.source) continue;
        expect(fluid(x + dx, y - 1, z + dz)?.source).toBe(true); // marche d'un bloc vers l'eau en contrebas
      }
    }
    expect(water).toBeGreaterThan(200);
  });

  it("une rivière descend en pente continue : sa surface n'est pas une suite de paliers pleins", () => {
    const h = new Hydrology(3);
    const levels = new Set<number>();
    for (let z = 660; z < 780; z++) for (let x = 440; x < 700; x++) {
      const c = h.column(x, z);
      if (c.water !== null && c.water > SEA_SURFACE + 1) levels.add((c.water % 1) * FLUID_LEVELS);
    }
    expect(levels.size).toBeGreaterThan(10);
  });

  it("casser la berge d'une rivière ne la vide pas et n'inonde pas le pays", () => {
    const { world, registry, fluid } = land(3);
    const [x, z, s] = findRiver(new Hydrology(3), 440, 660, 200)!;
    const y = Math.ceil(s) - 1;
    let bank = x;
    while (!registry.get(world.getBlock(bank, y, z)).solid) bank++;
    const before: number[] = [];
    const river = () => {
      const out: number[] = [];
      for (let dz = -12; dz <= 12; dz++) for (let dx = -12; dx <= 12; dx++) for (let dy = -3; dy <= 3; dy++) if (fluid(x + dx, y + dy, z + dz)?.source) out.push(world.getBlock(x + dx, y + dy, z + dz));
      return out;
    };
    before.push(...river());
    const sim = new FluidSim(world);
    for (let i = 0; i < 3; i++) world.setBlock(bank + i, y, z, 0);
    for (let i = 0; i < 600; i++) sim.step();
    expect(river()).toEqual(before);
    let wet = 0;
    for (const key of world.editedChunkKeys()) for (const [, id] of world.chunkEdits(key)) if (registry.get(id).fluid) wet++;
    expect(wet).toBeGreaterThan(0);
    expect(wet).toBeLessThan(150);
  });
});

describe("version du relief", () => {
  it("les nouveaux mondes bornés ont le nouveau relief ; une ancienne sauvegarde garde le sien", () => {
    expect(parseProfile(newProfile("bounded", 64))).toEqual({ kind: "bounded", faceChunks: 64, relief: 2 });
    expect(parseProfile({ kind: "bounded", faceChunks: 64 })).toEqual({ kind: "bounded", faceChunks: 64 });
    expect(newProfile("torus", 64)).toEqual({ kind: "torus", faceChunks: 64 });
    for (const relief of [1, 3, "2", null]) expect(parseProfile({ kind: "bounded", faceChunks: 64, relief })).toBeNull();
  });
});

describe("brèche dans une eau inépuisable", () => {
  /** Plateau de pierre à y = 10, creusé d'un lac de sources (z 4 à 8) ; `dig` : cases enlevées dans la couche du lac. */
  const breach = (dig: readonly [number, number][], edge: number) => {
    const registry = oldWaterRegistry();
    const stone = registry.require("base:stone");
    const source = registry.require("base:water_source");
    const world = new World(registry, (chunk) => {
      for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
        const wx = chunk.cx * 16 + x;
        const wy = chunk.cy * 16 + y;
        const wz = chunk.cz * 16 + z;
        if (wy > 10 || (wy > 6 && wx > edge)) continue; // falaise de 4 blocs en x = edge
        chunk.set(x, y, z, wy === 10 && wx >= 0 && wx <= 4 && wz >= 4 && wz <= 8 ? source : stone);
      }
    });
    const sim = new FluidSim(world);
    for (const [x, z] of dig) world.setBlock(x, 10, z, 0);
    for (let i = 0; i < 400; i++) sim.step();
    return (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).fluid?.level ?? 0;
  };
  const trench = (n: number): [number, number][] => Array.from({ length: n }, (_, i) => [5 + i, 6]);

  it("une longue tranchée vers une falaise coule jusqu'au bout, en pente", () => {
    const level = breach(trench(14), 18);
    const row = trench(14).map(([x, z]) => level(x, 10, z));
    for (let i = 1; i < row.length; i++) expect(row[i]).toBeLessThanOrEqual(row[i - 1]!);
    expect(row[13]).toBeGreaterThan(0);
    expect(level(19, 7, 6)).toBeGreaterThan(0); // au pied de la falaise
  });

  it("une tranchée sans issue garde la règle ordinaire : l'eau s'arrête à sa portée", () => {
    const level = breach(trench(14), 100);
    expect(level(5, 10, 6)).toBeGreaterThan(0);
    expect(level(18, 10, 6)).toBe(0);
  });

  it("une case rebouchée puis rouverte au milieu du lac se remplit entièrement", () => {
    const level = breach([[5, 6]], 100); // une seule case, entre une source et des murs
    expect(level(5, 10, 6)).toBe(FLUID_LEVELS);
  });
});
