import { describe, expect, it } from "vitest";
import { oldWaterRegistry } from "./helpers/oldWater";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { FluidEngine } from "../src/world/fluidEngine";
import { FluidSim, type Viewer } from "../src/world/fluids";
import { isOldRelief, newProfile, parseProfile } from "../src/world/profile";
import { MemorySaveStorage, InvalidSaveError, parseSave } from "../src/save/save";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { Hydrology, LAND_TOP, SEA_SURFACE } from "../src/world/rivers";
import { createTerrain } from "../src/world/terrain";
import { World } from "../src/world/world";

function land(seed: number) {
  const registry = createDefaultRegistry();
  const { generate, topology, openSources } = createTerrain({ seed, profile: newProfile("bounded", 64), ores: [] }, registry);
  const world = new World(registry, generate);
  world.topology = topology;
  world.openSources = openSources ?? null;
  return { registry, world, fluid: (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).fluid };
}

/** Moteur avancé jusqu'au repos autour d'un joueur ; renvoie les écritures. */
function rest(world: World, viewers?: readonly Viewer[]) {
  const engine = new FluidEngine(world);
  let writes = 0;
  for (let i = 0; i < 3000; i++) {
    engine.step(2048, viewers);
    writes += engine.drainChanges().length;
    // Le temps de lire toutes les colonnes à portée, puis que plus rien ne bouge.
    if (i > 200 && i % BEAT_STEPS === 0 && engine.water.activeCount === 0) break;
  }
  return { engine, writes };
}

/** Première rivière en altitude de la zone : une colonne d'eau au-dessus de la mer. */
function findRiver(h: Hydrology, x0: number, z0: number, size: number): [number, number, number] | null {
  for (let z = z0; z < z0 + size; z += 2) for (let x = x0; x < x0 + size; x += 2) {
    const c = h.column(x, z);
    if (c.water !== null && c.water > SEA_SURFACE + 3) return [x, z, c.water];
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
        if (side.solid || side.fluid) continue;
        let under = y - 1;
        while (world.getBlock(x + dx, under, z + dz) === 0) under--;
        expect(fluid(x + dx, under, z + dz)?.source).toBe(true); // dénivelé vers l'eau en contrebas
      }
    }
    expect(water).toBeGreaterThan(200);
  });

  it("les berges sont au niveau de l'eau : jamais plus basses qu'elle, diagonales et limites de chunk comprises", () => {
    for (const seed of [1, 3]) {
      const { registry, world, fluid } = land(seed);
      const h = new Hydrology(seed);
      const solid = (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).solid;
      let banks = 0;
      let flush = 0;
      for (let z = 660; z < 780; z++) for (let x = 320; x < 512; x++) {
        const c = h.column(x, z);
        if (c.water !== null) continue;
        const around: number[] = [];
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          const w = h.column(x + dx, z + dz).water;
          if (w !== null && w > SEA_SURFACE) around.push(w);
        }
        if (around.length === 0) continue;
        const level = Math.max(...around);
        expect(solid(x, level - 1, z), `berge en ${x},${z}`).toBe(true);
        expect(fluid(x, level, z)).toBeUndefined();
        banks++;
        if (!solid(x, level, z)) flush++;
      }
      expect(banks).toBeGreaterThan(100);
      // Avant, une berge sur deux dépassait l'eau d'un bloc.
      expect(flush / banks).toBeGreaterThan(0.8);
    }
  });

  it("l'eau générée n'est faite que de sources pleines, à surfaces entières", () => {
    const h = new Hydrology(3);
    const surfaces = new Set<number>();
    for (let z = 660; z < 780; z++) for (let x = 440; x < 700; x++) {
      const c = h.column(x, z);
      if (c.water === null) continue;
      expect(Number.isInteger(c.water)).toBe(true);
      surfaces.add(c.water);
    }
    expect(surfaces.size).toBeGreaterThan(3); // la rivière descend par marches
    const { registry, fluid } = land(3);
    const source = registry.get(registry.fluidBlock("base:water", "source")).fluid;
    let water = 0;
    for (let x = 440; x < 520; x++) for (let z = 660; z < 780; z++) for (let y = 20; y <= LAND_TOP; y++) {
      const f = fluid(x, y, z);
      if (!f) continue;
      water++;
      expect(f).toBe(source);
    }
    expect(water).toBeGreaterThan(100);
  });

  it("les sources ouvertes annoncées par colonne sont exactement celles qui touchent de l'air sur le côté", () => {
    const { world, fluid } = land(3);
    let total = 0;
    for (let cz = 41; cz < 48; cz++) for (let cx = 27; cx < 34; cx++) {
      const listed = new Set(world.openSources!(cx, cz).map((c) => c.join()));
      const found = new Set<string>();
      for (let z = cz * 16; z < cz * 16 + 16; z++) for (let x = cx * 16; x < cx * 16 + 16; x++) for (let y = 20; y <= LAND_TOP; y++) {
        if (fluid(x, y, z) && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => world.getBlock(x + dx!, y, z + dz!) === 0)) found.add(`${x},${y},${z}`);
      }
      expect(listed).toEqual(found);
      total += found.size;
    }
    expect(total).toBeGreaterThan(0);
  });

  it("à l'approche d'un joueur, les dénivelés se relient ; rechargé, le monde n'est plus réécrit", () => {
    const first = land(3);
    const open = [...Array(7 * 7).keys()].flatMap((i) => first.world.openSources!(27 + (i % 7), 41 + Math.floor(i / 7)));
    const viewers: Viewer[] = [[488, 40, 712]];
    expect(rest(first.world, viewers).writes).toBeGreaterThan(0);
    for (const [x, y, z] of open) {
      if (Math.abs(x - 488) > 80 || Math.abs(y - 40) > 80 || Math.abs(z - 712) > 80) continue;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) expect(first.world.getBlock(x + dx, y, z + dz), `${x + dx},${y},${z + dz}`).not.toBe(0);
    }
    const again = land(3);
    for (const key of first.world.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      again.world.restoreChunkEdits(cx, cy, cz, first.world.chunkEdits(key));
    }
    expect(rest(again.world, viewers).writes).toBe(0);
  });

  it("casser la berge d'une rivière : l'eau sort sur 7 cases, les sources ne bougent pas", () => {
    const { world, registry, fluid } = land(3);
    const [x, z, s] = findRiver(new Hydrology(3), 440, 660, 200)!;
    const y = s - 1;
    let bank = x;
    while (!registry.get(world.getBlock(bank, y, z)).solid) bank++;
    const river = () => {
      const out: string[] = [];
      for (let dz = -12; dz <= 12; dz++) for (let dx = -12; dx <= 12; dx++) for (let dy = -3; dy <= 3; dy++) if (fluid(x + dx, y + dy, z + dz)?.source) out.push(`${dx},${dy},${dz}`);
      return out;
    };
    const before = river();
    world.openSources = null; // seule la brèche agit
    for (let i = 0; i < 10; i++) {
      world.setBlock(bank + i, y - 1, z, registry.require("base:stone"));
      world.setBlock(bank + i, y, z, 0);
    }
    rest(world);
    expect(river()).toEqual(before);
    expect(fluid(bank, y, z)?.level).toBeGreaterThanOrEqual(14);
    for (let i = 1; i < 10; i++) expect(fluid(bank + i, y, z)?.level ?? 0).toBeLessThanOrEqual(Math.max(0, FLUID_LEVELS - 2 * i));
    expect(fluid(bank + 7, y, z)).toBeUndefined();
  });
});

describe("nappe et eau générée", () => {
  /** Deux bassins de sources : le haut (x ≤ 0, surface à `height` blocs au-dessus) et le bas (x > 0, surface en y = 0). */
  const step = (height: number) => {
    const registry = createDefaultRegistry();
    const stone = registry.require("base:stone");
    const source = registry.fluidBlock("base:water", "source");
    const world = new World(registry, (chunk) => {
      for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
        const wx = chunk.cx * 16 + x;
        const wy = chunk.cy * 16 + y;
        const wz = chunk.cz * 16 + z;
        const side = Math.abs(wz) <= 2;
        const top = wx <= 0 ? height : 0;
        if (wx < -3 || wx > 10) {
          if (wy <= height) chunk.set(x, y, z, stone);
        } else if (wy < -1 || (wx <= 0 && wy < height) || (!side && wy <= height)) chunk.set(x, y, z, stone);
        else if (wy <= top) chunk.set(x, y, z, source);
      }
    });
    world.openSources = (cx, cz) => {
      const out: [number, number, number][] = [];
      for (let z = -2; z <= 2; z++) if (cx === 0 && Math.floor(z / 16) === cz) out.push([0, height, z]);
      return out;
    };
    return { registry, world, def: (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).fluid };
  };

  for (const height of [1, 4]) {
    it(`dénivelé de ${height} bloc(s) : la pente part de la source du haut, la chute est absorbée sans étalement`, () => {
      const t = step(height);
      rest(t.world, [[0, height, 0]]);
      for (let z = -2; z <= 2; z++) {
        expect(t.def(1, height, z)?.level).toBeGreaterThanOrEqual(14);
        for (let y = 1; y < height; y++) expect(t.def(1, y, z)?.level).toBe(FLUID_LEVELS);
        expect(t.def(1, 0, z)?.source).toBe(true);
        for (let y = 1; y <= height; y++) expect(t.def(2, y, z)).toBeUndefined();
      }
    });
  }

  /** La pente d'un dénivelé de 4 blocs est en place. */
  const sloped = (t: ReturnType<typeof step>) => {
    for (let z = -2; z <= 2; z++) {
      expect(t.def(1, 4, z)?.level).toBeGreaterThanOrEqual(14);
      for (let y = 1; y < 4; y++) expect(t.def(1, y, z)?.level).toBe(FLUID_LEVELS);
    }
  };
  /** Avance de `steps` pas avec un joueur en `viewer` ; renvoie le nombre d'écritures. */
  const play = (engine: FluidEngine, viewer: Viewer, steps: number) => {
    let writes = 0;
    for (let i = 0; i < steps; i++) {
      engine.step(2048, [viewer]);
      writes += engine.drainChanges().length;
    }
    return writes;
  };

  it("joueur loin : aucune écriture ; il approche, s'éloigne en cours d'écoulement et revient : la pente se termine", () => {
    const t = step(4);
    const engine = new FluidEngine(t.world);
    expect(play(engine, [1000, 4, 0], 300)).toBe(0);
    expect(engine.water.activeCount).toBe(0);
    expect(play(engine, [0, 4, 0], 2 * BEAT_STEPS)).toBeGreaterThan(0);
    expect(t.def(1, 1, 0)).toBeUndefined(); // la chute n'est pas encore en bas
    expect(play(engine, [1000, 4, 0], 300)).toBe(0);
    play(engine, [0, 4, 0], 600);
    expect(engine.water.activeCount).toBe(0);
    sloped(t);
  });

  it("joueur trop haut : rien n'est activé ni accumulé ; redescendu, il voit la pente", () => {
    const t = step(4);
    const engine = new FluidEngine(t.world);
    expect(play(engine, [0, 200, 0], 300)).toBe(0);
    expect(engine.water.activeCount).toBe(0);
    expect(engine.water.work.cells).toBe(0);
    play(engine, [0, 4, 0], 600);
    sloped(t);
  });

  /** Un sol de pierre à y = -1, deux sources posées en (4, 0, 0) et (6, 0, 0) après avoir préparé le sol. */
  const pair = (prepare: (world: World, registry: ReturnType<typeof createDefaultRegistry>) => void) => {
    const registry = createDefaultRegistry();
    const stone = registry.require("base:stone");
    const world = new World(registry, (chunk) => {
      if (chunk.cy !== -1) return;
      for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) chunk.set(x, 15, z, stone);
    });
    prepare(world, registry);
    for (const x of [4, 6]) world.setBlock(x, 0, 0, registry.fluidBlock("base:water", "source"));
    return { world, between: () => registry.get(world.getBlock(5, 0, 0)).fluid };
  };

  it("entre deux sources posées sur un canal, l'eau avance en front au lieu de remplir la case d'un coup", () => {
    const t = pair((world, registry) => {
      for (let x = 4; x <= 6; x++) world.setBlock(x, -1, 0, registry.require("base:canal"));
    });
    const engine = new FluidEngine(t.world);
    for (let i = 0; i < BEAT_STEPS; i++) engine.step();
    expect(t.between()?.level).toBe(2);
  });

  it("des sources suspendues ne remplissent pas la case qu'elles encadrent", () => {
    const t = pair((world, registry) => {
      for (const x of [4, 6]) {
        world.setBlock(x, -1, 0, 0);
        world.setBlock(x, -2, 0, registry.require("base:stone"));
      }
    });
    rest(t.world);
    expect(t.between()).toBeUndefined();
  });

  it("sur la paroi d'une cuve, deux sources remplissent la case comme sur le sol naturel", () => {
    const t = step(0);
    const canal = t.registry.require("base:canal");
    // Fond et paroi en canal autour d'un intérieur d'une case, en (5, 1, 0).
    for (let x = 4; x <= 6; x++) for (let z = -1; z <= 1; z++) {
      t.world.setBlock(x, 0, z, canal);
      if (x !== 5 || z !== 0) t.world.setBlock(x, 1, z, canal);
    }
    const source = t.registry.fluidBlock("base:water", "source");
    t.world.setBlock(6, 2, -1, source);
    t.world.setBlock(6, 2, 1, source);
    const engine = new FluidEngine(t.world);
    for (let i = 0; i < BEAT_STEPS; i++) engine.step();
    expect(t.def(6, 2, 0)?.level).toBe(FLUID_LEVELS);
  });

  it("des mers et des lacs sans face ouverte : aucune écriture ni calcul", () => {
    const t = step(0);
    t.world.openSources = () => [];
    const { engine, writes } = rest(t.world, [[0, 1, 0]]);
    expect(writes).toBe(0);
    expect(engine.water.work.cells).toBe(0);
  });

  it("un bloc cassé dans un lac se remplit entièrement ; contre une seule source, l'eau y arrive en pente", () => {
    const t = step(0);
    const stone = t.registry.require("base:stone");
    for (const [x, z] of [[5, 0], [11, 0]] as const) {
      t.world.setBlock(x, 0, z, stone);
    }
    rest(t.world);
    for (const [x, z] of [[5, 0], [11, 0]] as const) t.world.setBlock(x, 0, z, 0);
    rest(t.world);
    expect(t.def(5, 0, 0)).toMatchObject({ level: FLUID_LEVELS });
    expect(t.def(5, 0, 0)?.source).toBeUndefined();
    expect(t.def(11, 0, 0)?.level).toBe(14);
  });
});

describe("version du relief", () => {
  it("les nouveaux mondes bornés ont le nouveau relief ; une ancienne sauvegarde garde le sien", () => {
    expect(parseProfile(newProfile("bounded", 64))).toEqual({ kind: "bounded", faceChunks: 64, relief: 4 });
    expect(parseProfile({ kind: "bounded", faceChunks: 64 })).toEqual({ kind: "bounded", faceChunks: 64 });
    expect(newProfile("torus", 64)).toEqual({ kind: "torus", faceChunks: 64 });
    for (const relief of [1, 2, 3, 5, "4", null]) expect(parseProfile({ kind: "bounded", faceChunks: 64, relief })).toBeNull();
  });

  it("un monde à l'ancien relief est refusé, avec la raison", async () => {
    const world = { kind: "bounded", faceChunks: 64, relief: 3 };
    expect(isOldRelief(world)).toBe(true);
    expect(isOldRelief(newProfile("bounded", 64))).toBe(false);
    const save = { version: 2, seed: 1, savedAt: 0, player: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, mods: [], world };
    expect(parseSave(save)).toBeNull();
    const storage = new MemorySaveStorage();
    await storage.save(save as never);
    await expect(storage.load()).rejects.toThrow("ancien relief");
    expect(new InvalidSaveError({}).message).not.toContain("relief");
  });
});

describe("brèche dans une eau inépuisable de l'ancien moteur", () => {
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
