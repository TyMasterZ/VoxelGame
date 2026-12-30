import { describe, expect, it } from "vitest";
import { oldWaterRegistry } from "./helpers/oldWater";
import { FLUID_LEVELS } from "../src/world/blocks";
import { findRoute, type Ground, type Water } from "../src/world/current";
import { FluidSim, type Viewer } from "../src/world/fluids";
import { createTerrain } from "../src/world/terrain";
import { parseTestMap } from "../src/world/testMap";
import officialMap from "../src/world/testMap.json";
import { World } from "../src/world/world";

const STILL = { x: 0, z: 0 };

/** Couche dessinée en texte : `#` mur, `.` sol, `L` lac en dessous, `v` vide, `=` eau à la même hauteur ; hors du dessin, du sol. */
function layer(rows: readonly string[]): Water {
  const kinds: Record<string, Ground> = { "#": "wall", ".": "floor", L: "lake", v: "drop", "=": "level" };
  return { period: 0, canon: (x, z) => ({ x, z }), ground: (x, _y, z) => kinds[rows[z]?.[x] ?? "."]!, volume: () => 0, setVolume: () => {}, fall: () => 0 };
}

describe("recherche de la sortie", () => {
  it("terrain fermé : tout le bassin, à plat", () => {
    const r = findRoute(layer(["######", "#....#", "#....#", "######"]), 0, "eau", { x: 1, z: 1 }, STILL)!;
    expect(r).toMatchObject({ kind: "basin", open: false });
    expect(r.cells).toHaveLength(8);
    expect(r.cells.every((c) => c.goal === 1)).toBe(true);
  });

  it("canal vers un lac à la même hauteur : plein jusqu'au bout ; vers un lac plus bas : en pente", () => {
    const flat = findRoute(layer(["########", "#.....==", "########"]), 0, "eau", { x: 1, z: 1 }, STILL)!;
    expect(flat).toMatchObject({ kind: "level", open: false, length: 4 });
    expect(flat.cells.every((c) => c.goal === 1)).toBe(true);
    const down = findRoute(layer(["########", "#.....LL", "########"]), 0, "eau", { x: 1, z: 1 }, STILL)!;
    expect(down.kind).toBe("lake");
    for (let i = 1; i < down.cells.length; i++) expect(down.cells[i]!.goal).toBeLessThan(down.cells[i - 1]!.goal);
  });

  it("terrain ouvert : un lit de 3 cases de large, moins profond sur les bords", () => {
    const rows = Array.from({ length: 40 }, (_, z) => ".".repeat(30) + (z >= 15 && z <= 25 ? "LLLL" : "....") + ".".repeat(20));
    const r = findRoute(layer(rows), 0, "eau", { x: 10, z: 20 }, { x: 1, z: 0 })!;
    expect(r).toMatchObject({ kind: "lake", open: true, outlet: { x: 30, z: 20 } });
    const across = r.cells.filter((c) => c.x === 20).sort((a, b) => a.z - b.z);
    expect(across.map((c) => c.z)).toEqual([19, 20, 21]);
    expect(across[1]!.goal).toBeGreaterThan(across[0]!.goal);
    expect(across[0]!.goal).toBe(across[2]!.goal);
  });

  it("l'eau garde son élan : elle préfère un lac devant elle à un lac un peu plus proche derrière", () => {
    const rows = Array.from({ length: 40 }, () => "LL" + ".".repeat(18) + "LL" + ".".repeat(10));
    const water = layer(rows);
    expect(findRoute(water, 0, "eau", { x: 9, z: 20 }, { x: 1, z: 0 })!.outlet!.x).toBe(20);
    expect(findRoute(water, 0, "eau", { x: 9, z: 20 }, STILL)!.outlet!.x).toBe(1);
  });

  it("tranchée étroite qui débouche sur une plaine : un lit, pas toute la plaine", () => {
    const rows = Array.from({ length: 41 }, (_, z) => (z === 20 ? "#" + ".".repeat(11) : "#".repeat(12)) + ".".repeat(14) + (z === 20 ? "v" : "."));
    const r = findRoute(layer(rows), 0, "eau", { x: 1, z: 20 }, { x: 1, z: 0 })!;
    expect(r).toMatchObject({ kind: "drop", open: true });
    expect(r.cells.length).toBeLessThan(80);
  });

  it("bord tout près du pied : la dernière case du lit est celle qui touche la sortie, sur l'axe", () => {
    for (const length of [0, 1, 2]) {
      const cliff = Array.from({ length: 41 }, () => ".".repeat(21 + length) + "v".repeat(10));
      const notch = Array.from({ length: 41 }, (_, z) => ".".repeat(21) + (z === 20 ? ".".repeat(length) + "v" : Math.abs(z - 20) === 1 ? "#".repeat(length + 1) : "."));
      for (const rows of [cliff, notch]) {
        const r = findRoute(layer(rows), 0, "eau", { x: 20, z: 20 }, { x: 1, z: 0 })!;
        expect(r).toMatchObject({ open: true, length, lip: { x: 20 + length, z: 20 }, outlet: { x: 21 + length, z: 20 } });
        expect(r.cells.some((c) => c.x === r.lip!.x && c.z === r.lip!.z)).toBe(true);
      }
    }
  });

  it("plaine sans sortie à portée : pas de cours d'eau", () => {
    expect(findRoute(layer([]), 0, "eau", { x: 0, z: 0 }, STILL)).toBeNull();
  });
});

type Box = readonly [number, number, number, number];

/** Monde de test (carte officielle), vanne cassée. Coordonnées relatives au centre. */
function open(gate: readonly [number, number, number]) {
  const registry = oldWaterRegistry();
  const { generate, topology } = createTerrain({ seed: 1, profile: { kind: "test", faceChunks: 32 }, ores: [], map: parseTestMap(officialMap) }, registry);
  const c = topology.half;
  const viewers: Viewer[] = [[c + gate[0], gate[1], c + gate[2]]];
  const world = new World(registry, generate);
  world.topology = topology;
  const sim = new FluidSim(world);
  world.setBlock(c + gate[0], gate[1], c + gate[2], 0);
  const levelAt = (x: number, y: number, z: number) => {
    const f = registry.get(world.getBlock(c + x, y, c + z)).fluid;
    return f && !f.source ? f.level : 0;
  };
  return {
    step: (n: number) => {
      for (let i = 0; i < n; i++) sim.step(2048, viewers);
    },
    /** Niveaux d'une couche, case par case. */
    levels: ([x0, x1, z0, z1]: Box, y: number) => {
      const out: number[] = [];
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) out.push(levelAt(x, y, z));
      return out;
    },
    /** Cases d'eau sur la plaine (y = 25). */
    wet: ([x0, x1, z0, z1]: Box) => {
      let n = 0;
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) if (levelAt(x, 25, z) > 0) n++;
      return n;
    },
  };
}

const full = (levels: readonly number[]) => expect(new Set(levels)).toEqual(new Set([FLUID_LEVELS]));

describe("cascade dans un terrain creusé (y = 24)", () => {
  it("bassin fermé : plein et plat", () => {
    const t = open([9, 28, 22]);
    t.step(900);
    full(t.levels([3, 6, 20, 24], 24));
    expect(t.wet([-10, 9, 12, 32])).toBe(1); // le pied de la chute, au-dessus du bassin
  });
});

describe("chute tout près d'un trou", () => {
  it("cours de 0 à 2 cases sur une plaine : l'eau coule par la sortie, sans erreur", () => {
    for (const length of [0, 1, 2]) {
      const registry = oldWaterRegistry();
      const stone = registry.require("base:stone");
      const hole = length + 1;
      const world = new World(registry, (chunk) => {
        for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
          const wx = chunk.cx * 16 + x;
          const wy = chunk.cy * 16 + y;
          const wz = chunk.cz * 16 + z;
          const wall = wy === 1 && Math.abs(wz) === 1 && wx >= 1 && wx <= length;
          if (wall || wy === -5 || (wy === 0 && !(wx === hole && wz === 0))) chunk.set(x, y, z, stone);
        }
      });
      const sim = new FluidSim(world, -100);
      world.setBlock(0, 4, 0, registry.require("base:water_source"));
      for (let i = 0; i < 400; i++) sim.step();
      expect(registry.get(world.getBlock(hole, 1, 0)).fluid?.level ?? 0).toBeGreaterThan(0);
      expect(registry.get(world.getBlock(hole, -4, 0)).fluid?.level ?? 0).toBeGreaterThan(0);
    }
  });
});
