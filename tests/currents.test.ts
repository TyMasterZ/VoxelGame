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

type Cell = readonly [number, number, number];
type Box = readonly [number, number, number, number];

/** Monde de test (carte officielle), vanne cassée. Coordonnées relatives au centre ; `watch` : zone copiée au rechargement. */
function open(gate: Cell) {
  const registry = oldWaterRegistry();
  const { generate, topology } = createTerrain({ seed: 1, profile: { kind: "test", faceChunks: 32 }, ores: [], map: parseTestMap(officialMap) }, registry);
  const c = topology.half;
  const viewers: Viewer[] = [[c + gate[0], gate[1], c + gate[2]]];
  const fresh = () => {
    const w = new World(registry, generate);
    w.topology = topology;
    return w;
  };
  let world = fresh();
  let sim = new FluidSim(world);
  const plug = world.getBlock(c + gate[0], gate[1], c + gate[2]);
  world.setBlock(c + gate[0], gate[1], c + gate[2], 0);
  const levelAt = (x: number, y: number, z: number) => {
    const f = registry.get(world.getBlock(c + x, y, c + z)).fluid;
    return f && !f.source ? f.level : 0;
  };
  return {
    step: (n: number, from: readonly Viewer[] = viewers) => {
      for (let i = 0; i < n; i++) sim.step(2048, from);
    },
    level: levelAt,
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
    close: () => world.setBlock(c + gate[0], gate[1], c + gate[2], plug),
    /** Partie sauvegardée puis rechargée : seuls les blocs sont gardés. */
    reload: () => {
      const saved = world;
      world = fresh();
      for (const key of saved.editedChunkKeys()) {
        const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
        for (const [i, id] of saved.chunkEdits(key)) world.setBlock(cx * 16 + (i % 16), cy * 16 + Math.floor(i / 256), cz * 16 + (Math.floor(i / 16) % 16), id);
      }
      sim = new FluidSim(world);
    },
    /** Volume précis de l'eau d'une couche, en niveaux. */
    volume: ([x0, x1, z0, z1]: Box, y: number) => sim.totalVolume(c + x0, c + x1, y, y, c + z0, c + z1),
    far: [[c + gate[0] + 300, gate[1], c + gate[2]]] as Viewer[],
  };
}

const full = (levels: readonly number[]) => expect(new Set(levels)).toEqual(new Set([FLUID_LEVELS]));

describe("cascade dans un terrain creusé (y = 24)", () => {
  it("bassin fermé : plein et plat", () => {
    const t = open([24, 28, 35]);
    t.step(900);
    full(t.levels([18, 21, 33, 37], 24));
    expect(t.wet([5, 24, 25, 45])).toBe(1); // le pied de la chute, au-dessus du bassin
  });

  it("canal sans issue : plein et plat jusqu'au fond", () => {
    const t = open([24, 28, 83]);
    t.step(1200);
    full(t.levels([10, 21, 82, 84], 24));
  });

  it("lac à la même hauteur, proche ou éloigné : l'eau le rejoint sans marche", () => {
    for (const [z, x0] of [[47, 10], [71, -8]] as const) {
      const t = open([24, 28, z]);
      t.step(1200);
      full(t.levels([x0, 21, z, z], 24));
      expect(t.wet([x0 - 8, 24, z - 10, z + 10])).toBe(1);
    }
  });

  it("lac plus bas : l'eau descend en pente régulière jusqu'à lui", () => {
    const t = open([24, 28, 59]);
    t.step(900);
    const row = t.levels([10, 21, 59, 59], 24);
    for (let i = 1; i < row.length; i++) expect(row[i]).toBeGreaterThanOrEqual(row[i - 1]!);
    expect(row[0]).toBeGreaterThan(0);
    expect(row[0]).toBeLessThan(8);
    expect(row[row.length - 1]).toBe(FLUID_LEVELS);
  });
});

describe("cours d'eau en terrain ouvert", () => {
  it("vers un lac : lit de 3 cases, centré derrière l'obstacle au pied de la chute, sans inonder la plaine", () => {
    const t = open([-12, 28, 20]);
    t.step(500);
    expect(t.wet([-60, 10, -5, 45])).toBeLessThan(60);
    for (const x of [-20, -25, -30]) {
      const across = t.levels([x, x, 15, 25], 25);
      expect(across.map((v) => v > 0)).toEqual([false, false, false, false, true, true, true, false, false, false, false]);
      expect(across[5]).toBeGreaterThan(across[4]!);
      expect(across[4]).toBe(across[6]);
    }
  });

  it("l'eau avance peu à peu : pas de gerbe au départ", () => {
    const t = open([-12, 28, 20]);
    let before = 0;
    let most = 0;
    for (let i = 0; i < 160; i++) {
      t.step(1);
      const wet = t.wet([-45, -5, 5, 35]);
      most = Math.max(most, wet - before);
      before = wet;
    }
    expect(most).toBeLessThanOrEqual(6);
  });

  it("vers un bassin, proche ou éloigné : il se remplit à plat, sans déborder", () => {
    const far = open([-12, 28, 36]);
    far.step(900);
    full(far.levels([-39, -31, 32, 40], 24));
    expect(far.wet([-60, 10, 12, 60])).toBeLessThan(60);
    const near = open([9, 28, 35]);
    near.step(700);
    full(near.levels([-3, 1, 32, 38], 24));
    expect(near.wet([-15, 12, 20, 50])).toBeLessThan(25);
  });

  it("arrivée au bassin : la sortie ne dépasse jamais l'amont et ne clignote pas", () => {
    const t = open([-12, 28, 36]);
    const cells = [-31, -30, -29, -28, -27];
    const before = cells.map(() => 0);
    const trend = cells.map(() => 0);
    const turns = cells.map(() => 0);
    let above = 0;
    for (let i = 0; i < 500; i++) {
      t.step(1);
      const now = cells.map((x) => t.level(x, 25, 36));
      if (now[1]! >= 4 && now[0]! > now[1]!) above++;
      now.forEach((v, k) => {
        const d = Math.sign(v - before[k]!);
        if (d && trend[k] && d !== trend[k]) turns[k]!++;
        if (d) trend[k] = d;
        before[k] = v;
      });
    }
    expect(above).toBe(0);
    expect(Math.max(...turns)).toBeLessThanOrEqual(2);
  });

  it("pendant le remplissage : la sortie reste mouillée et stable, la première case du bassin ne bondit pas", () => {
    const t = open([-12, 28, 36]);
    const pond: Box = [-39, -31, 32, 40];
    let outlet = 0;
    let drops = 0;
    let spikes = 0;
    let filled = 0;
    for (let i = 0; i < 600; i++) {
      t.step(1);
      const now = t.level(-31, 25, 36);
      filled = t.levels(pond, 24).reduce((a, b) => a + b, 0) / (81 * FLUID_LEVELS);
      if (filled < 0.9 && now < outlet) drops++;
      outlet = now;
      const sides = [t.level(-32, 24, 36), t.level(-31, 24, 35), t.level(-31, 24, 37)];
      if (t.level(-31, 24, 36) === FLUID_LEVELS && sides.includes(0)) spikes++;
      if (filled > 0.2 && filled < 0.9) expect(now).toBeGreaterThan(0);
    }
    expect(filled).toBe(1);
    expect(drops).toBe(0);
    expect(spikes).toBe(0);
  });

  it("source coupée : le lit se vide vite, de l'amont vers l'aval, sans reflux", () => {
    const t = open([-12, 28, 36]);
    t.step(500);
    const xs = Array.from({ length: 15 }, (_, i) => -16 - i); // de l'amont vers l'aval
    const start = xs.map((x) => t.level(x, 25, 36));
    let last = start;
    const first = xs.map(() => 0);
    const dry = xs.map(() => 0);
    let rises = 0;
    t.close();
    for (let i = 1; i <= 140; i++) {
      t.step(1);
      const now = xs.map((x) => t.level(x, 25, 36));
      now.forEach((v, k) => {
        if (v > last[k]!) rises++;
        if (!first[k] && v < start[k]!) first[k] = i;
        if (!dry[k] && v === 0) dry[k] = i;
      });
      last = now;
    }
    expect(rises).toBe(0);
    expect(first[0]).toBeGreaterThan(0);
    expect(first[0]).toBeLessThanOrEqual(30); // la chute s'arrête vers le pas 12
    for (let k = 0; k < xs.length; k++) {
      expect(dry[k]).toBeGreaterThan(0);
      expect(dry[k]! - first[k]!).toBeLessThanOrEqual(12);
      if (k > 0) expect(first[k]).toBeGreaterThanOrEqual(first[k - 1]!);
    }
    expect(dry[xs.length - 1]! - dry[0]!).toBeGreaterThan(20); // un front, pas une baisse d'un bloc
  });

  it("source coupée pendant le remplissage : le bassin s'égalise sans perdre d'eau ; une chute endormie, non", () => {
    const pond: Box = [-39, -31, 32, 40];
    const spread = (levels: readonly number[]) => Math.max(...levels) - Math.min(...levels);
    const t = open([-12, 28, 36]);
    t.step(200);
    t.step(200, t.far);
    t.step(10);
    expect(spread(t.levels(pond, 24))).toBeGreaterThan(1);
    const before = t.volume(pond, 24);
    t.close();
    t.step(600);
    expect(spread(t.levels(pond, 24))).toBeLessThanOrEqual(1);
    expect(t.volume(pond, 24)).toBeGreaterThanOrEqual(before - 1);
    expect(t.volume(pond, 24)).toBeLessThanOrEqual(before + 4 * FLUID_LEVELS); // l'eau encore en route au moment de la coupure
  });

  it("dénivelé ouvert : une seule chute par dalle, tout droit, jusqu'au bassin", () => {
    const t = open([-35, 35, 59]);
    t.step(1300);
    expect(t.levels([-39, -31, 51, 51], 32).filter((v) => v > 0)).toHaveLength(1);
    expect(t.levels([-39, -31, 43, 43], 28).filter((v) => v > 0)).toHaveLength(1);
    expect(t.wet([-60, -10, 25, 70])).toBeLessThan(25);
    full(t.levels([-39, -31, 32, 40], 24));
  });

  it("partie rechargée ou joueur qui s'éloigne : le cours d'eau ne bouge pas ; source fermée : il se vide sans laisser de flaque", () => {
    const zone: Box = [-8, 12, 22, 48];
    const t = open([9, 28, 35]);
    t.step(500);
    const wet = t.wet(zone);
    t.reload();
    for (let i = 0; i < 20; i++) {
      t.step(10);
      expect(Math.abs(t.wet(zone) - wet)).toBeLessThanOrEqual(2);
    }
    t.step(200, t.far);
    t.step(100);
    expect(Math.abs(t.wet(zone) - wet)).toBeLessThanOrEqual(2);
    t.close();
    t.step(300);
    expect(t.wet(zone)).toBe(0);
    full(t.levels([-3, 1, 32, 38], 24)); // le bassin garde son eau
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
