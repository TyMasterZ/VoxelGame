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

/** Plaine synthétique : sa surface mouillée est à y = 25. `lake` : lac de sources à partir de cette abscisse ; `pond` : bassin vide 9 × 9. */
interface Plain {
  lake?: number;
  pond?: number;
}

/**
 * Un aqueduc de pierre amène l'eau d'une source (y = 28) jusqu'à une chute en (0, 0), vers +x. La vanne, en (-2, 28, 0), est posée ;
 * `open` la retire. Le fluide est celui de `oldWaterRegistry` (viscosité 1, sans nappe), comme ceux des mods.
 */
function plain({ lake, pond }: Plain) {
  const registry = oldWaterRegistry();
  const stone = registry.require("base:stone");
  const water = registry.require("base:water_source");
  const block = (x: number, y: number, z: number) => {
    const aqueduct = x >= -4 && x <= -1 && Math.abs(z) <= 1;
    if (aqueduct && y >= 25 && y <= 28) return y < 28 || x === -4 || z !== 0 ? stone : 0;
    if (y === 24 && lake !== undefined && x >= lake) return water;
    if (y === 24 && pond !== undefined && x >= pond && x <= pond + 8 && Math.abs(z) <= 4) return 0;
    return y <= 24 ? stone : 0;
  };
  const fresh = () =>
    new World(registry, (chunk) => {
      for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
        const id = block(chunk.cx * 16 + x, chunk.cy * 16 + y, chunk.cz * 16 + z);
        if (id) chunk.set(x, y, z, id);
      }
    });
  let world = fresh();
  let sim = new FluidSim(world, -100);
  world.setBlock(-3, 28, 0, water);
  world.setBlock(-2, 28, 0, stone);
  const viewers: Viewer[] = [[0, 28, 0]];
  const level = (x: number, y: number, z: number) => {
    const f = registry.get(world.getBlock(x, y, z)).fluid;
    return f && !f.source ? f.level : 0;
  };
  /** Cases d'eau sur la plaine, en [x, z]. */
  const wetCells = () => {
    const out: [number, number][] = [];
    for (let z = -20; z <= 20; z++) for (let x = -15; x <= 40; x++) if (level(x, 25, z) > 0) out.push([x, z]);
    return out;
  };
  return {
    open: () => world.setBlock(-2, 28, 0, 0),
    close: () => world.setBlock(-2, 28, 0, stone),
    step: (n: number, from: readonly Viewer[] = viewers) => {
      for (let i = 0; i < n; i++) sim.step(2048, from);
    },
    far: [[400, 28, 0]] as Viewer[],
    level,
    levels: ([x0, x1, z0, z1]: Box, y: number) => {
      const out: number[] = [];
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) out.push(level(x, y, z));
      return out;
    },
    wetCells,
    wet: () => wetCells().length,
    volume: ([x0, x1, z0, z1]: Box, y: number) => sim.totalVolume(x0, x1, y, y, z0, z1),
    /** Partie sauvegardée puis rechargée : seuls les blocs sont gardés. */
    reload: () => {
      const saved = world;
      world = fresh();
      for (const key of saved.editedChunkKeys()) {
        const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
        world.restoreChunkEdits(cx, cy, cz, saved.chunkEdits(key));
      }
      sim = new FluidSim(world, -100);
    },
  };
}

describe("cours d'eau sur une plaine (fluide de viscosité 1)", () => {
  const POND: Box = [16, 24, -4, 4];

  it("vers un lac : lit de 3 cases, centré derrière l'obstacle au pied de la chute, sans inonder la plaine", () => {
    const t = plain({ lake: 20 });
    t.open();
    t.step(500);
    expect(t.wet()).toBeLessThan(80);
    for (const x of [6, 10, 15]) {
      const across = t.levels([x, x, -5, 5], 25);
      expect(across.map((v) => v > 0), `x=${x}`).toEqual([false, false, false, false, true, true, true, false, false, false, false]);
      expect(across[5]).toBeGreaterThan(across[4]!);
      expect(across[4]).toBe(across[6]);
    }
  });

  it("l'eau avance peu à peu : pas de gerbe au départ", () => {
    const t = plain({ lake: 20 });
    t.open();
    let before = 0;
    let most = 0;
    for (let i = 0; i < 160; i++) {
      t.step(1);
      const wet = t.wet();
      most = Math.max(most, wet - before);
      before = wet;
    }
    expect(before).toBeGreaterThan(20);
    expect(most).toBeLessThanOrEqual(6);
  });

  it("vers un bassin : il se remplit à plat, sans déborder", () => {
    const t = plain({ pond: 16 });
    t.open();
    t.step(900);
    full(t.levels(POND, 24));
    // Hors du lit (3 de large, en amont) et du dessus du bassin : tout est sec, autour comme au-delà.
    const spilled = t.wetCells().filter(([x, z]) => !(x < 16 && Math.abs(z) <= 1) && !(x >= 16 && x <= 24 && Math.abs(z) <= 4));
    expect(spilled).toEqual([]);
  });

  it("pendant le remplissage : la sortie reste mouillée, ne dépasse pas l'amont et ne clignote pas ; la première case du bassin ne bondit pas", () => {
    const t = plain({ pond: 16 });
    t.open();
    const cells = [15, 16, 17, 18, 19];
    const before = cells.map(() => 0);
    const trend = cells.map(() => 0);
    const turns = cells.map(() => 0);
    let above = 0;
    let drops = 0;
    let spikes = 0;
    let filled = 0;
    for (let i = 0; i < 600; i++) {
      t.step(1);
      const now = cells.map((x) => t.level(x, 25, 0));
      filled = t.levels(POND, 24).reduce((a, b) => a + b, 0) / (81 * FLUID_LEVELS);
      if (now[1]! >= 4 && now[1]! > now[0]!) above++;
      if (filled < 0.9 && now[1]! < before[1]!) drops++;
      const sides = [t.level(17, 24, 0), t.level(16, 24, -1), t.level(16, 24, 1)];
      if (t.level(16, 24, 0) === FLUID_LEVELS && sides.includes(0)) spikes++;
      if (filled > 0.2 && filled < 0.9) expect(now[1]).toBeGreaterThan(0);
      now.forEach((v, k) => {
        const d = Math.sign(v - before[k]!);
        if (d && trend[k] && d !== trend[k]) turns[k]!++;
        if (d) trend[k] = d;
        before[k] = v;
      });
    }
    expect(filled).toBe(1);
    expect(above).toBe(0);
    expect(drops).toBe(0);
    expect(spikes).toBe(0);
    expect(Math.max(...turns)).toBeLessThanOrEqual(2);
  });

  it("source coupée : le lit se vide vite, de l'amont vers l'aval, sans reflux", () => {
    const t = plain({ pond: 16 });
    t.open();
    t.step(500);
    const xs = Array.from({ length: 15 }, (_, i) => i + 1); // de l'amont vers l'aval
    const start = xs.map((x) => t.level(x, 25, 0));
    let last = start;
    const first = xs.map(() => 0);
    const dry = xs.map(() => 0);
    let rises = 0;
    t.close();
    for (let i = 1; i <= 140; i++) {
      t.step(1);
      const now = xs.map((x) => t.level(x, 25, 0));
      now.forEach((v, k) => {
        if (v > last[k]!) rises++;
        if (!first[k] && v < start[k]!) first[k] = i;
        if (!dry[k] && v === 0) dry[k] = i;
      });
      last = now;
    }
    expect(rises).toBe(0);
    expect(first[0]).toBeGreaterThan(0);
    expect(first[0]).toBeLessThanOrEqual(30);
    for (let k = 0; k < xs.length; k++) {
      expect(dry[k]).toBeGreaterThan(0);
      expect(dry[k]! - first[k]!).toBeLessThanOrEqual(12);
      if (k > 0) expect(first[k]).toBeGreaterThanOrEqual(first[k - 1]!);
    }
    expect(dry[xs.length - 1]! - dry[0]!).toBeGreaterThan(20); // un front, pas une baisse d'un bloc
  });

  it("source coupée pendant le remplissage : le bassin s'égalise sans perdre d'eau ; une chute endormie, non", () => {
    const spread = (levels: readonly number[]) => Math.max(...levels) - Math.min(...levels);
    const t = plain({ pond: 16 });
    t.open();
    t.step(200);
    t.step(200, t.far);
    t.step(10);
    expect(spread(t.levels(POND, 24))).toBeGreaterThan(1);
    const before = t.volume(POND, 24);
    t.close();
    t.step(600);
    expect(spread(t.levels(POND, 24))).toBeLessThanOrEqual(1);
    expect(t.volume(POND, 24)).toBeGreaterThanOrEqual(before - 1);
    expect(t.volume(POND, 24)).toBeLessThanOrEqual(before + 4 * FLUID_LEVELS); // l'eau encore en route au moment de la coupure
  });

  it("partie rechargée ou joueur qui s'éloigne : le cours d'eau ne bouge pas ; source fermée : il se vide sans laisser de flaque", () => {
    const t = plain({ pond: 16 });
    t.open();
    t.step(500);
    const PLAIN: Box = [-15, 40, -20, 20];
    const still = t.levels(PLAIN, 25);
    expect(t.wet()).toBeGreaterThan(20);
    t.reload();
    // Défaut connu de l'ancien moteur : juste après le rechargement, le lit gonfle en amont, puis retrouve ses niveaux avant 50 pas.
    t.step(50);
    for (let i = 5; i < 20; i++) {
      t.step(10);
      expect(t.levels(PLAIN, 25), `rechargée, ${(i + 1) * 10} pas`).toEqual(still);
    }
    t.step(200, t.far);
    t.step(100);
    expect(t.levels(PLAIN, 25), "joueur revenu").toEqual(still);
    t.close();
    t.step(300);
    // Hors du dessus du bassin : voir le scénario suivant.
    const pondTop = t.levels(POND, 25).filter((v) => v > 0).length;
    expect(t.wet() - pondTop).toBe(0);
    full(t.levels(POND, 24)); // le bassin garde son eau
  });

  // Défaut connu de l'ancien moteur, figé ici : un film de 2/16 reste sur le coin du bassin plein, en (16, 25, -4), même après 1500 pas.
  it("source fermée : seul reste le film connu sur le coin du bassin plein", () => {
    const t = plain({ pond: 16 });
    t.open();
    t.step(500);
    t.close();
    t.step(300);
    const films = t.wetCells().filter(([x, z]) => x >= 16 && x <= 24 && Math.abs(z) <= 4);
    expect(films.map(([x, z]) => [x, z, t.level(x, 25, z)])).toEqual([[16, -4, 2]]);
  });
});
