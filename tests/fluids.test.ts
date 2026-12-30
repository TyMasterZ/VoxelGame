import { oldWaterRegistry } from "./helpers/oldWater";
import { createGenerator, SEA_LEVEL, terrainHeight } from "../src/world/worldgen";
import { createTorusGenerator } from "../src/world/torusGen";
import { Game } from "../src/game";
import { FOLLOW_KEY, HANG_KEY, meshChunk } from "../src/world/mesher";
import { describe, expect, it } from "vitest";
import { Bounded } from "../src/world/bounded";
import { FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FED_REACH, FluidSim } from "../src/world/fluids";
import { createTerrain } from "../src/world/terrain";
import { TEST_GROUND } from "../src/world/testWorld";
import { Torus } from "../src/world/torus";
import { World } from "../src/world/world";

/** Monde de test : un sol de pierre à y = -1 (la couche de chunks cy = -1, ligne locale 15), le reste est de l'air. */
function make(topology?: Bounded | Torus) {
  const registry = oldWaterRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  if (topology) world.topology = topology;
  const sim = new FluidSim(world);
  const level = (x: number, y: number, z: number) => world.registry.get(world.getBlock(x, y, z)).fluid?.level ?? 0;
  const put = (name: string, x: number, y: number, z: number, amount = FLUID_LEVELS) => {
    world.setBlock(x, y, z, registry.fluidBlock(name, amount));
  };
  const run = (maxSteps = 4000) => {
    let n = 0;
    while (sim.activeCount > 0 && n++ < maxSteps) sim.step();
    return n;
  };
  /** Volume précis (en niveaux) : les sources comptent pour un bloc plein, le reste vient du volume fractionnaire de la simulation. */
  const volume = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, fluid = "") => {
    let v = 0;
    for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
      const f = registry.get(world.getBlock(x, y, z)).fluid;
      if (f?.source && (fluid === "" || f.fluid === fluid)) v += f.level;
    }
    return v + sim.totalVolume(x0, x1, y0, y1, z0, z1, fluid);
  };
  return { registry, world, sim, level, put, run, volume, stone };
}

describe("registre des fluides", () => {
  it("16 blocs niveau par fluide, non solides, identifiés par leur nom", () => {
    const r = oldWaterRegistry();
    for (let l = 1; l <= FLUID_LEVELS; l++) {
      const id = r.fluidBlock("base:water", l);
      expect(r.get(id).name).toBe(`base:water_${l}`);
      expect(r.get(id).solid).toBe(false);
      expect(r.get(id).fluid).toEqual({ fluid: "base:water", level: l });
    }
    expect(r.fluidNames).toEqual(["base:water", "base:lava"]);
    expect(() => r.fluidBlock("base:water", FLUID_LEVELS + 1)).toThrow();
    expect(() => r.registerFluid({ name: "base:water", color: 0, alpha: 1, viscosity: 1, hot: false })).toThrow();
  });
});

/** L'eau ne se crée pas ; l'eau finie qui ne peut plus couvrir plus de surface s'évapore (en partie ou en totalité). */
function expectKept(actual: number, total: number, minShare = 0): void {
  expect(actual).toBeLessThanOrEqual(total + 1e-6);
  expect(actual).toBeGreaterThanOrEqual(total * minShare);
}

describe("simulation de fluides", () => {
  it("l'eau tombe, s'étale sur le sol et le volume est conservé", () => {
    const t = make();
    t.put("base:water", 0, 5, 0);
    t.run();
    expectKept(t.volume(-30, 30, 0, 10, -30, 30), FLUID_LEVELS);
    expect(t.level(0, 5, 0)).toBe(0);
    for (let y = 1; y <= 10; y++) expect(t.volume(-30, 30, y, y, -30, 30)).toBeCloseTo(0, 6); // tout est au sol (y = 0)
    // Stabilisé : deux cellules voisines contenant de l'eau diffèrent d'au plus 2 niveaux.
    for (let z = -10; z <= 10; z++) for (let x = -10; x <= 10; x++) {
      const a = t.level(x, 0, z);
      const b = t.level(x + 1, 0, z);
      if (a > 0 && b > 0) expect(Math.abs(a - b)).toBeLessThanOrEqual(2);
    }
  });

  it("remplit un bassin entouré de murs sans déborder", () => {
    const t = make();
    for (let i = -2; i <= 2; i++) for (const [x, z] of [[i, -2], [i, 2], [-2, i], [2, i]] as const) for (let y = 0; y <= 9; y++) t.world.setBlock(x, y, z, t.stone);
    for (let k = 0; k < 6; k++) t.put("base:water", 0, 3 + k, 0);
    t.run();
    expect(t.volume(-2, 2, 0, 20, -2, 2)).toBeCloseTo(6 * FLUID_LEVELS, 6);
    expect(t.volume(-40, 40, 0, 20, -40, 40) - t.volume(-1, 1, 0, 20, -1, 1)).toBeCloseTo(0, 6); // rien dehors
  });

  it("déterminisme : mêmes actions, même état", () => {
    const run = () => {
      const t = make();
      t.put("base:water", 3, 6, 4);
      t.put("base:water", -2, 9, 1);
      t.run();
      const cells: number[] = [];
      for (let z = -20; z <= 20; z++) for (let x = -20; x <= 20; x++) cells.push(t.level(x, 0, z));
      return cells;
    };
    expect(run()).toEqual(run());
  });

  it("monde borné : le mur invisible retient l'eau", () => {
    const t = make(new Bounded(2)); // 32 × 32
    t.put("base:water", 0, 4, 0);
    t.run(40);
    expectKept(t.volume(0, 31, 0, 10, 0, 31), FLUID_LEVELS);
    expect(t.level(0, 0, 0)).toBeGreaterThan(0);
  });

  it("tore : l'eau passe de l'autre côté", () => {
    const t = make(new Torus(2));
    t.put("base:water", 30, 4, 0);
    let wrapped = 0;
    for (let i = 0; i < 120; i++) {
      t.sim.step();
      wrapped = Math.max(wrapped, t.sim.volumeAt(0, 0, 0), t.sim.volumeAt(1, 0, 0)); // de l'autre côté du bord
    }
    expect(wrapped).toBeGreaterThan(0);
  });

  it("lave + eau : obsidienne, l'eau perd un niveau", () => {
    const t = make();
    t.put("base:lava", 0, 0, 0);
    t.put("base:water", 1, 0, 0);
    t.sim.activateAround(0, 0, 0);
    t.sim.activateAround(1, 0, 0);
    for (let i = 0; i < 72; i++) t.sim.step();
    expect(t.registry.get(t.world.getBlock(0, 0, 0)).name).toBe("base:obsidian");
    expect(t.volume(-5, 5, 0, 3, -5, 5, "base:water")).toBeLessThan(FLUID_LEVELS);
  });

  it("la lave visqueuse s'écoule plus lentement que l'eau", () => {
    const t = make();
    t.put("base:water", 0, 1, 0);
    t.put("base:lava", 20, 1, 0);
    for (let i = 0; i < 6; i++) t.sim.step(); // le front d'une chute descend d'un bloc tous les 5 pas
    expect(t.level(0, 0, 0)).toBeGreaterThan(0);
    expect(t.level(20, 0, 0)).toBe(0);
    for (let i = 0; i < 120; i++) t.sim.step();
    expect(t.level(20, 0, 0)).toBeGreaterThan(0);
  });

  it("budget : au plus maxCells cellules par pas, le reste attend", () => {
    const t = make();
    t.put("base:water", 0, 6, 0);
    const before = t.sim.activeCount;
    expect(before).toBeGreaterThan(2);
    expect(t.sim.step(2)).toBe(2);
    expect(t.sim.activeCount).toBeGreaterThan(0);
    t.run();
    expectKept(t.volume(-30, 30, 0, 10, -30, 30), FLUID_LEVELS);
  });

  it("les modifications sont rapportées (dernier état de chaque cellule)", () => {
    const t = make();
    t.put("base:water", 0, 2, 0);
    t.run();
    const changes = t.sim.drainChanges();
    expect(changes.length).toBeGreaterThan(0);
    for (const c of changes) expect(t.world.getBlock(c.x, c.y, c.z)).toBe(c.id);
    expect(t.sim.drainChanges()).toEqual([]);
  });
});

describe("portée autour des joueurs", () => {
  it("les cellules loin des joueurs dorment puis reprennent à leur approche", () => {
    const t = make();
    t.put("base:water", 500, 4, 0);
    const far = [[0, 5, 0]] as const;
    for (let i = 0; i < 30; i++) t.sim.step(4096, far);
    expect(t.level(500, 4, 0)).toBe(FLUID_LEVELS); // rien n'a bougé
    expect(t.sim.dormantCount).toBeGreaterThan(0);
    const near = [[500, 5, 0]] as const;
    for (let i = 0; i < 200 && t.sim.activeCount + t.sim.dormantCount > 0; i++) t.sim.step(4096, near);
    expect(t.level(500, 4, 0)).toBe(0);
    expectKept(t.volume(480, 520, 0, 10, -20, 20), FLUID_LEVELS);
  });

  it("le fluide du journal d'un chunk modifié est réveillé quand un joueur s'en approche", () => {
    const t = make();
    t.world.restoreChunkEdits(40, 0, 0, [[0, t.registry.fluidBlock("base:water", FLUID_LEVELS)]]); // (640, 0, 0), en l'air
    expect(t.sim.activeCount).toBe(0);
    for (let i = 0; i < 40; i++) t.sim.step(4096, [[0, 1, 0]]);
    expect(t.level(640, 0, 0)).toBe(FLUID_LEVELS); // trop loin : reste figé
    for (let i = 0; i < 40; i++) t.sim.step(4096, [[640, 1, 0]]);
    expectKept(t.volume(620, 660, -5, 10, -20, 20), FLUID_LEVELS);
    expect(t.level(640, 0, 0)).toBeLessThan(FLUID_LEVELS);
  });
});

describe("rendu, nage et lave", () => {
  it("le maillage des fluides : surface abaissée, faces entre cellules identiques masquées", () => {
    const t = make();
    t.put("base:water", 2, 0, 2, 4);
    const one = meshChunk(t.world, t.world.getChunk(0, 0, 0));
    expect(one.faceCount).toBe(0);
    expect(one.fluid?.faceCount).toBe(5 + 0); // 4 côtés + dessus ; le dessous touche la pierre du chunk du dessous
    const tops = one.fluid!.positions.filter((_, i) => i % 3 === 1);
    // Surface lisse : les cellules vides ne comptent pas, une cellule isolée garde sa hauteur (4/16).
    expect(Math.max(...tops)).toBeCloseTo(0.25);
    t.put("base:water", 2, 1, 2, 8);
    const two = meshChunk(t.world, t.world.getChunk(0, 0, 0));
    expect(two.fluid!.faceCount).toBe(9); // 4 côtés de chaque cellule et le dessus de celle du haut : aucune face entre les deux, le dessous touche la pierre
  });

  it("nage : on monte en sautant, on coule doucement sinon", () => {
    const t = make();
    for (let y = 0; y <= 6; y++) for (let z = -1; z <= 1; z++) for (let x = -1; x <= 1; x++) t.put("base:water", x, y, z);
    const game = new Game(t.world, 0.5, 0.5);
    game.player.setPosition(0.5, 1, 0.5);
    for (let i = 0; i < 60; i++) game.player.update(0.016, { forward: 0, strafe: 0, jump: true, sprint: false });
    expect(game.player.y).toBeGreaterThan(2.5);
    const top = game.player.y;
    for (let i = 0; i < 60; i++) game.player.update(0.016, { forward: 0, strafe: 0, jump: false, sprint: false });
    expect(game.player.y).toBeLessThan(top);
    expect(game.player.y).toBeGreaterThan(0); // descente lente : pas de chute libre
  });

  it("la lave renvoie le joueur au point d'apparition", () => {
    const t = make();
    const game = new Game(t.world, 0.5, 0.5);
    const [sx, sy, sz] = game.spawn;
    game.player.setPosition(10.5, 0.01, 10.5);
    t.put("base:lava", 10, 0, 10);
    game.update(0.016, { forward: 0, strafe: 0, jump: false, sprint: false });
    expect([game.player.x, game.player.y, game.player.z]).toEqual([sx, sy, sz]);
  });

  it("l'eau compte comme sol à l'apparition", () => {
    const t = make();
    t.put("base:water", 5, 0, 5);
    t.put("base:water", 5, 1, 5);
    expect(Game.surfaceY(t.world, 5.5, 5.5)).toBe(2);
  });
});

describe("fluides de mods et mers", () => {
  it("un fluide de mod enregistre ses 8 niveaux et s'écoule", async () => {
    const { parseModPackage } = await import("../src/modding/package");
    const { ActiveMods } = await import("../src/modding/manager");
    const r = parseModPackage(new Map([
      ["mod.json", JSON.stringify({ id: "chimie", name: "Chimie", version: "1.0.0", apiVersion: 1 })],
      ["fluids.json", JSON.stringify({ fluids: [{ name: "acide", color: "#33ff44", viscosity: 2 }] })],
    ]));
    if (!r.ok) throw new Error(r.error);
    const registry = oldWaterRegistry();
    new ActiveMods([r.pkg], new Map(), null, []).registerBlocks(registry);
    expect(registry.fluidNames).toContain("chimie:acide");
    expect(registry.get(registry.fluidBlock("chimie:acide", 3)).name).toBe("chimie:acide_3");
    expect(registry.fluidDef("chimie:acide")?.viscosity).toBe(2);
  });

  it("monde borné et tore : l'eau comble les creux jusqu'au niveau de la mer", () => {
    const registry = oldWaterRegistry();
    const water = registry.fluidBlock("base:water", "source");
    const gen = createGenerator(3, registry);
    const world = new World(registry, gen);
    let found = 0;
    for (let x = -200; x < 200 && found < 5; x += 7) {
      const h = terrainHeight(3, x, 5);
      if (h >= SEA_LEVEL) continue;
      found++;
      expect(world.getBlock(x, h, 5)).not.toBe(water);
      expect(world.getBlock(x, h + 1, 5)).toBe(water);
      expect(world.getBlock(x, SEA_LEVEL, 5)).toBe(water);
      expect(world.getBlock(x, SEA_LEVEL + 1, 5)).toBe(0);
    }
    expect(found).toBeGreaterThan(0);
    const dry = new World(registry, createGenerator(3, registry, [], false));
    for (let x = -200; x < 200; x += 7) expect(dry.getBlock(x, SEA_LEVEL, 5)).not.toBe(water);
    const torus = new Torus(8);
    const tw = new World(registry, createTorusGenerator(3, registry, torus));
    tw.topology = torus;
    let wet = 0;
    for (let x = 0; x < torus.size && wet === 0; x += 5) for (let z = 0; z < torus.size; z += 5) if (tw.getBlock(x, SEA_LEVEL, z) === water) wet++;
    expect(wet).toBeGreaterThan(0);
  });
});

describe("sources naturelles", () => {
  /** Mer de sources de 10 × 10 × 3 à x ∈ [0, 9] fermée à l'est par un mur de pierre (x = 10, y 0..3). */
  function sea(kind: "source" | "fini") {
    const t = make();
    const id = kind === "source" ? t.registry.fluidBlock("base:water", "source") : t.registry.fluidBlock("base:water", FLUID_LEVELS);
    for (let y = 0; y <= 2; y++) for (let z = 0; z < 10; z++) for (let x = 0; x < 10; x++) t.world.setBlock(x, y, z, id);
    for (let y = 0; y <= 3; y++) for (let z = -1; z <= 10; z++) t.world.setBlock(10, y, z, t.stone);
    for (let y = 0; y <= 3; y++) for (let x = -1; x <= 10; x++) { t.world.setBlock(x, y, -1, t.stone); t.world.setBlock(x, y, 10, t.stone); }
    for (let y = 0; y <= 3; y++) for (let z = 0; z < 10; z++) t.world.setBlock(-1, y, z, t.stone);
    t.run();
    return t;
  }
  const seaVolume = (t: ReturnType<typeof make>) => t.volume(0, 9, 0, 2, 0, 9);

  it("casser un bord de mer : la mer reste à niveau (les sources ne diminuent jamais)", () => {
    const t = sea("source");
    const before = seaVolume(t);
    t.world.setBlock(10, 0, 5, 0); // brèche au fond du mur
    t.world.setBlock(11, 0, 5, 0);
    t.run();
    expect(seaVolume(t)).toBe(before); // tout le volume de la mer est intact
    expect(t.volume(10, 40, 0, 3, 0, 10)).toBeGreaterThan(0); // et l'eau est passée dans la brèche
    for (let z = 0; z < 10; z++) for (let x = 0; x < 10; x++) for (let y = 0; y <= 2; y++) {
      expect(t.registry.get(t.world.getBlock(x, y, z)).fluid?.source).toBe(true);
    }
  });

  it("à l'inverse, un fluide posé par le joueur est fini : la brèche le vide", () => {
    const t = sea("fini");
    const before = seaVolume(t);
    t.world.setBlock(10, 0, 5, 0);
    t.run(120); // la nappe qui s'étale dehors est immense : on regarde seulement le début de la vidange
    expect(seaVolume(t)).toBeLessThan(before);
    expectKept(t.volume(-5, 40, 0, 3, -5, 15), before, 0.4); // mais rien n'est créé ; ce qui s'étale en couche trop mince s'évapore
  });

  it("une source de lave touchée par l'eau devient de l'obsidienne ; une source d'eau ne perd rien", () => {
    const t = make();
    t.world.setBlock(0, 0, 0, t.registry.fluidBlock("base:lava", "source"));
    t.world.setBlock(1, 0, 0, t.registry.fluidBlock("base:water", "source"));
    t.run();
    expect(t.registry.get(t.world.getBlock(0, 0, 0)).name).toBe("base:obsidian");
    expect(t.registry.get(t.world.getBlock(1, 0, 0)).fluid?.source).toBe(true);
  });
});

describe("écoulement symétrique et surface lisse", () => {
  it("un versement ponctuel sur sol plat donne une figure symétrique (miroir et rotation)", () => {
    const t = make();
    t.put("base:water", 0, 1, 0, FLUID_LEVELS);
    t.put("base:water", 0, 2, 0, FLUID_LEVELS);
    t.put("base:water", 0, 3, 0, FLUID_LEVELS);
    for (let i = 0; i < 40; i++) t.sim.step();
    for (let dx = -8; dx <= 8; dx++) {
      for (let dz = -8; dz <= 8; dz++) {
        const a = t.level(dx, 0, dz);
        expect(t.level(-dx, 0, dz)).toBe(a);
        expect(t.level(dx, 0, -dz)).toBe(a);
        expect(t.level(dz, 0, dx)).toBe(a);
      }
    }
    expectKept(t.volume(-12, 12, 0, 6, -12, 12, "base:water"), 3 * FLUID_LEVELS);
  });

  it("l'écoulement se stabilise avec des pentes douces (écart d'au plus 2 niveaux sur 16 entre voisins)", () => {
    const t = make();
    for (let y = 1; y <= 3; y++) t.put("base:water", 0, y, 0, FLUID_LEVELS);
    for (let i = 0; i < 2000; i++) t.sim.step();
    for (let x = -10; x <= 10; x++) {
      for (let z = -10; z <= 10; z++) {
        const a = t.level(x, 0, z);
        const b = t.level(x + 1, 0, z);
        if (a > 0 && b > 0) expect(Math.abs(a - b)).toBeLessThanOrEqual(2);
      }
    }
  });

  it("les surfaces sont continues : un coin partagé a la même hauteur pour toutes les cellules voisines", () => {
    const t = make();
    t.put("base:water", 2, 0, 2, 12);
    t.put("base:water", 3, 0, 2, 6);
    const data = meshChunk(t.world, t.world.getChunk(0, 0, 0));
    const f = data.fluid!;
    const byKey = new Map<number, Set<string>>();
    for (let i = 0; i < f.tops.length; i++) {
      const k = f.tops[i]!;
      if (k < 0) continue;
      let set = byKey.get(k);
      if (!set) byKey.set(k, (set = new Set()));
      set.add(f.positions[i * 3 + 1]!.toFixed(4));
    }
    expect(byKey.size).toBeGreaterThan(0);
    for (const heights of byKey.values()) expect(heights.size).toBe(1);
  });
});

describe("canal vers un trou", () => {
  /** Un canal d'une cellule de large (murs de pierre) de x = 1 à 6, une source en x = 0, un trou de 2 de profondeur en x = 7. */
  function canal(source: boolean) {
    const t = make();
    const air = 0;
    for (let x = 0; x <= 7; x++) for (const z of [-1, 1]) t.world.setBlock(x, 0, z, t.stone);
    t.world.setBlock(7, 0, 0, air);
    for (let d = 1; d <= 2; d++) t.world.setBlock(7, -d, 0, air);
    for (const z of [-1, 0, 1]) t.world.setBlock(7, -3, z, t.stone);
    t.world.setBlock(7, -1, -1, t.stone);
    t.world.setBlock(7, -1, 1, t.stone);
    t.world.setBlock(7, -2, -1, t.stone);
    t.world.setBlock(7, -2, 1, t.stone);
    t.world.setBlock(-1, 0, 0, t.stone);
    t.world.setBlock(8, -1, 0, t.stone);
    t.world.setBlock(8, -2, 0, t.stone);
    t.world.setBlock(8, 0, 0, t.stone);
    t.world.setBlock(6, -1, 0, t.stone);
    t.world.setBlock(6, -2, 0, t.stone);
    t.world.setBlock(0, 0, 0, source ? t.registry.fluidBlock("base:water", "source") : t.registry.fluidBlock("base:water", FLUID_LEVELS));
    return t;
  }

  it("avec une source, l'eau tombe en colonne dans le trou et le remplit", () => {
    const t = canal(true);
    for (let i = 0; i < 80; i++) t.sim.step();
    expect(t.level(7, -2, 0)).toBeGreaterThan(0); // le fond reçoit de l'eau
    for (let i = 0; i < 2000; i++) t.sim.step();
    expect(t.level(7, -2, 0)).toBe(FLUID_LEVELS);
    expect(t.level(7, -1, 0)).toBe(FLUID_LEVELS);
  });

  it("sans source, le canal se vide dans le trou et le volume est conservé", () => {
    const t = canal(false);
    for (let i = 0; i < 600; i++) t.sim.step();
    expect(t.volume(-2, 9, -3, 1, -2, 2, "base:water")).toBeCloseTo(FLUID_LEVELS, 6);
    expect(t.volume(0, 6, 0, 0, 0, 0, "base:water")).toBeCloseTo(0, 6);
    expect(t.volume(7, 7, -2, -1, 0, 0, "base:water")).toBeCloseTo(FLUID_LEVELS, 6);
  });
});

describe("remplissage d'une colonne", () => {
  it("rideau : le front descend d'un bloc tous les 5 pas, chaque cellule traversée laisse passer son débit sans attendre d'être pleine", () => {
    const t = make();
    for (let y = 0; y <= 2; y++) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) t.world.setBlock(dx, y, dz, t.stone);
    t.world.setBlock(0, 2, 0, t.registry.fluidBlock("base:water", "source"));
    const top: number[] = [];
    const bottom: number[] = [];
    for (let i = 0; i < 60; i++) {
      t.sim.step();
      top.push(t.level(0, 1, 0));
      bottom.push(t.level(0, 0, 0));
    }
    const firstTop = top.findIndex((l) => l > 0);
    const firstBottom = bottom.findIndex((l) => l > 0);
    expect(firstTop).toBe(5); // le front quitte la source au 6e pas (délai de 5 pas)
    expect(firstBottom - firstTop).toBeGreaterThanOrEqual(5); // un bloc de plus tous les 5 pas (6 avec le pas d'arrivée)
    expect(firstBottom - firstTop).toBeLessThanOrEqual(6);
    expect(top[firstTop]).toBe(1); // un seizième : un filet, pas une cellule pleine
    expect(bottom[firstBottom]).toBeLessThanOrEqual(4); // au plus 4/16 par pas : le front n'éclate pas en bloc plein
    expect(bottom[59]).toBe(FLUID_LEVELS); // la source finit par remplir la colonne
  });
});

describe("rideau : rendu", () => {
  const ys = (t: ReturnType<typeof make>) => {
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const out: number[] = [];
    for (let i = 0; i < f.positions.length; i += 3) if (f.positions[i]! >= 2 && f.positions[i]! <= 3 && f.positions[i + 2]! >= 2 && f.positions[i + 2]! <= 3) out.push(f.positions[i + 1]!);
    return out;
  };

  it("une cellule partielle sous du fluide est une colonne pleine, sans cellule suspendue", () => {
    const t = make();
    t.put("base:water", 2, 3, 2);
    t.put("base:water", 2, 2, 2, 1); // un filet de 1/16 sous de l'eau, rien en dessous
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const cell = ys(t);
    expect(Math.min(...cell)).toBeCloseTo(2); // jusqu'au bas de sa case, sans interstice
    expect(f.tops.some((k) => k >= HANG_KEY && k < FOLLOW_KEY)).toBe(false);
  });

  it("la surface descend jusqu'au bord de la chute : le haut de la chute n'est pas plus haut que la cellule amont", () => {
    const t = make();
    for (let x = 0; x <= 2; x++) t.world.setBlock(x, 1, 2, t.stone); // fond du canal, qui s'arrête au bord
    t.put("base:water", 1, 2, 2, 3);
    t.put("base:water", 2, 2, 2, 1); // la dernière case du canal, au bord
    t.put("base:water", 3, 2, 2, 8); // la première case de la chute (niveau qui oscille)
    t.put("base:water", 3, 1, 2, 8); // l'eau qui tombe dessous
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    let top = 0;
    for (let i = 0; i < f.positions.length; i += 3) {
      const x = f.positions[i]!, y = f.positions[i + 1]!, z = f.positions[i + 2]!;
      if (x >= 3 && x <= 4 && z >= 2 && z <= 3 && y > 2) top = Math.max(top, y);
    }
    expect(top).toBeLessThanOrEqual(2 + 1 / 16 + 1e-6); // pas de remontée au-dessus du bord (1/16)
  });

  it("une cellule de rideau qui se vide un instant reste dessinée, puis disparaît au bout de 0,5 s", () => {
    const t = make();
    let now = 1000;
    t.world.ghostClock = () => now;
    t.put("base:water", 2, 3, 2);
    t.put("base:water", 2, 2, 2, 1);
    t.world.setBlock(2, 2, 2, 0); // le filet se vide sous l'eau qui l'alimente
    expect(t.world.ghostCount).toBe(1);
    expect(Math.min(...ys(t))).toBeCloseTo(2); // toujours dessiné : pas de vide dans la chute
    now += 400;
    expect(Math.min(...ys(t))).toBeCloseTo(2);
    now += 200;
    expect(t.world.takeDirty().length).toBeGreaterThan(0); // l'expiration demande un remaillage
    expect(Math.min(...ys(t))).toBeGreaterThanOrEqual(3 - 1e-6); // plus que la cellule du dessus
    expect(t.world.ghostCount).toBe(0);
  });

  it("pas de fantôme pour une flaque posée sur le sol, sans fluide au-dessus (rien à maintenir)", () => {
    const t = make();
    t.put("base:water", 2, 0, 2, 1);
    t.world.setBlock(2, 0, 2, 0);
    expect(t.world.ghostCount).toBe(0);
  });
});

describe("remplissage couche par couche", () => {
  it("le dessus ne s'écarte de la colonne qu'au-dessus d'une case du bas déjà pleine", () => {
    const t = make();
    // Un trou de 2 × 2 × 2 (x, z de 0 à 1 ; y = 0 et 1) entouré de pierre, une source au-dessus de la case (0, 0).
    for (let y = 0; y <= 2; y++) for (let z = -1; z <= 2; z++) for (let x = -1; x <= 2; x++) {
      const inside = x >= 0 && x <= 1 && z >= 0 && z <= 1 && y <= 1;
      if (!inside && !(x === 0 && z === 0 && y === 2)) t.world.setBlock(x, y, z, t.stone);
    }
    t.world.setBlock(0, 2, 0, t.registry.fluidBlock("base:water", "source"));
    const cells = [[0, 0], [1, 0], [0, 1], [1, 1]] as const;
    let upperSpread = false;
    const started = new Set<string>();
    for (let i = 0; i < 600; i++) {
      t.sim.step();
      for (const [x, z] of cells) {
        if (x === 0 && z === 0) continue;
        if (t.level(x, 1, z) > 0 && !started.has(`${x},${z}`)) {
          started.add(`${x},${z}`);
          upperSpread = true;
          expect(t.level(x, 0, z)).toBeGreaterThanOrEqual(FLUID_LEVELS - 1); // le haut ne démarre qu'au-dessus d'une case du bas (quasi) pleine
        }
      }
    }
    expect(upperSpread).toBe(true); // ensuite la couche du dessus se remplit bien
    const filled = t.volume(0, 1, 0, 1, 0, 1, "base:water");
    expect(filled).toBeGreaterThan(7.5 * FLUID_LEVELS); // plein, à la tolérance d'écoulement près (écart de charge d'au plus 2 niveaux)
    expect(filled).toBeLessThanOrEqual(8 * FLUID_LEVELS + 1e-6);
  });
});

describe("sortir de l'eau", () => {
  it("on grimpe sur une berge à fleur de la surface en avançant et en sautant", () => {
    const t = make();
    for (let y = 0; y <= 1; y++) for (let z = -2; z <= 2; z++) for (let x = 0; x <= 3; x++) t.put("base:water", x, y, z);
    for (let y = 0; y <= 1; y++) for (let z = -2; z <= 2; z++) for (let x = 4; x <= 8; x++) t.world.setBlock(x, y, z, t.stone); // berge : dessus à y = 2, comme la surface
    for (let y = 0; y <= 1; y++) for (const z of [-3, 3]) for (let x = 0; x <= 8; x++) t.world.setBlock(x, y, z, t.stone);
    const game = new Game(t.world, 1.5, 0.5);
    game.player.setPosition(1.5, 0.5, 0.5);
    game.player.yaw = -Math.PI / 2; // vers l'est (+x)
    let onLedge = false;
    for (let i = 0; i < 240; i++) {
      game.player.update(0.016, { forward: 1, strafe: 0, jump: true, sprint: false });
      if (game.player.x > 5 && game.player.x < 7.5 && game.player.y >= 1.99) onLedge = true; // sur le dessus de la berge (y = 2)
    }
    expect(onLedge).toBe(true);
  });
});

describe("stabilité de l'affichage", () => {
  it("une cellule d'eau partielle sous un plafond solide dessine sa surface (pas de bloc d'air visuel)", () => {
    const t = make();
    t.put("base:water", 2, 0, 2, 8); // moitié remplie
    t.world.setBlock(2, 1, 2, t.stone); // un bloc solide dessus
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const top: number[] = [];
    for (let i = 0; i < f.normals.length; i += 3) if (f.normals[i + 1] === 1 && f.positions[i]! >= 2 && f.positions[i]! <= 3 && f.positions[i + 2]! >= 2 && f.positions[i + 2]! <= 3) top.push(f.positions[i + 1]!);
    expect(top.length).toBeGreaterThanOrEqual(4);
    for (const y of top) expect(y).toBeCloseTo(0.5, 5); // surface à mi-hauteur
  });

  it("une cellule d'eau pleine sous un plafond solide ne dessine pas de face de dessus (elle touche le plafond)", () => {
    const t = make();
    t.put("base:water", 2, 0, 2, FLUID_LEVELS);
    t.world.setBlock(2, 1, 2, t.stone);
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    let up = 0;
    for (let i = 0; i < f.normals.length; i += 3) if (f.normals[i + 1] === 1) up++;
    expect(up).toBe(0);
  });

  it("la cellule du fond (pierre dessous), sous du fluide, est une colonne posée sur le sol (elle ne pend pas du plafond)", () => {
    const t = make();
    t.put("base:water", 2, 1, 2); // plein au-dessus
    t.put("base:water", 2, 0, 2, 4); // fond : 4/16, la pierre du sol dessous
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const ys = Array.from(f.positions).filter((_, i) => i % 3 === 1 && f.positions[i - 1]! >= 2 && f.positions[i - 1]! <= 3 && f.positions[i + 1]! >= 2 && f.positions[i + 1]! <= 3);
    expect(ys.some((y) => Math.abs(y - 0.75) < 1e-6)).toBe(false); // pas de dessous suspendu à 1 - 4/16
    expect(Math.min(...ys)).toBeCloseTo(0); // l'eau repose sur le sol
    expect(Math.max(...ys.filter((y) => y <= 1 + 1e-9))).toBeCloseTo(1); // et monte jusqu'au fluide du dessus
  });
});

describe("colonne dont le bas est entouré d'eau moins haute", () => {
  it("la paroi de la cellule du bas, à l'air libre au-dessus de la surface voisine, est dessinée", () => {
    const t = make();
    t.put("base:water", 2, 1, 2); // la colonne
    t.put("base:water", 2, 0, 2); // sa case du bas : pleine, pierre dessous
    for (const [x, z] of [[1, 2], [3, 2], [2, 1], [2, 3]] as const) t.put("base:water", x, 0, z, 6); // voisines peu remplies
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const ys: number[] = [];
    for (let i = 0; i < f.positions.length; i += 3) {
      if (f.normals[i] === 1 && f.positions[i]! === 3 && f.positions[i + 2]! >= 2 && f.positions[i + 2]! <= 3 && f.positions[i + 1]! <= 1 + 1e-9) ys.push(f.positions[i + 1]!); // la case du bas seulement (y de 0 à 1)
    }
    expect(ys.length).toBeGreaterThan(0);
    expect(Math.max(...ys)).toBeCloseTo(1); // jusqu'au plafond de la case
    expect(ys.some((y) => y > 0.4 && y < 0.9)).toBe(true); // la bande commence à la surface voisine (coins partagés), pas au sol
  });
});

describe("maillage étanche", () => {
  it("aucune arête de surface ne reste ouverte à l'air libre (pas d'interstice entre cellules voisines)", () => {
    const t = make();
    t.put("base:water", 2, 1, 2); // colonne
    t.put("base:water", 2, 0, 2);
    const levels: [number, number, number, number][] = [[1, 0, 2, 6], [3, 0, 2, 3], [2, 0, 1, 9], [2, 0, 3, 1], [3, 0, 3, 12], [4, 0, 2, 16]];
    for (const [x, y, z, l] of levels) t.put("base:water", x, y, z, l);
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const r = (v: number) => Math.round(v * 1000) / 1000;
    const edges = new Map<string, number>();
    for (let q = 0; q < f.positions.length / 3; q += 4) {
      for (let j = 0; j < 4; j++) {
        const i = (q + j) * 3;
        const k = (q + ((j + 1) % 4)) * 3;
        const A = [r(f.positions[i]!), r(f.positions[i + 1]!), r(f.positions[i + 2]!)];
        const B = [r(f.positions[k]!), r(f.positions[k + 1]!), r(f.positions[k + 2]!)];
        const key = [A, B].sort((s, u) => s[0]! - u[0]! || s[1]! - u[1]! || s[2]! - u[2]!).map((p) => p.join(",")).join("|");
        edges.set(key, (edges.get(key) ?? 0) + 1);
      }
    }
    const solid = (x: number, y: number, z: number) => {
      const d = t.world.registry.get(t.world.getBlock(x, y, z));
      return !d.fluid && (!d.transparent || d.barrier);
    };
    const open: string[] = [];
    for (const [key, n] of edges) {
      if (n !== 1) continue;
      const [A, B] = key.split("|").map((s) => s.split(",").map(Number)) as [number[], number[]];
      const m = [0, 1, 2].map((c) => (A[c]! + B[c]!) / 2);
      let touchesSolid = false;
      for (const dx of [-0.01, 0.01]) for (const dy of [-0.01, 0.01]) for (const dz of [-0.01, 0.01]) if (solid(Math.floor(m[0]! + dx), Math.floor(m[1]! + dy), Math.floor(m[2]! + dz))) touchesSolid = true;
      if (!touchesSolid) open.push(key);
    }
    expect(open).toEqual([]);
  });
});

describe("joint vertical", () => {
  it("le pied de la cellule qui commence à se remplir suit la surface voisine du dessous (aucun saut au raccord)", () => {
    const t = make();
    t.put("base:water", 2, 0, 2); // dessous plein
    t.put("base:water", 3, 0, 2); // voisine du dessous, à l'air libre
    t.put("base:water", 2, 1, 2, 3); // cellule du dessus qui commence à se remplir
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const idx: number[] = [];
    for (let i = 0; i < f.tops.length; i++) if (f.tops[i]! >= FOLLOW_KEY && Math.abs(f.positions[i * 3 + 1]! - 1) < 1e-9) idx.push(i);
    expect(idx.length).toBeGreaterThan(0);
    // ceux du raccord avec la voisine (x = 3) suivent un coin de surface qui existe bien dans ce maillage
    const keys = new Set(Array.from(f.tops).filter((k) => k >= 0 && k < FOLLOW_KEY));
    const joint = idx.filter((i) => f.positions[i * 3] === 3);
    expect(joint.length).toBeGreaterThan(0);
    for (const i of joint) expect(keys.has(f.tops[i]! - FOLLOW_KEY)).toBe(true);
  });
});

describe("débit de l'eau alimentée", () => {
  it("monde de test : le canal de 4 cases remplit les 3 couches du fond de la fosse en moins de 20 s", () => {
    const registry = oldWaterRegistry();
    const { generate, topology } = createTerrain({ seed: 1, profile: { kind: "test", faceChunks: 8 }, ores: [] }, registry);
    const world = new World(registry, generate);
    world.topology = topology;
    const sim = new FluidSim(world);
    const c = topology.half;
    world.setBlock(c + 5, TEST_GROUND, c, 0); // la vanne entre le bassin de sources et le canal
    const pit = () => sim.totalVolume(c + 10, c + 12, TEST_GROUND - 3, TEST_GROUND - 1, c - 1, c + 1, "base:water");
    let steps = 0;
    while (pit() < 27 * FLUID_LEVELS - 9 && steps < 400) {
      sim.step();
      steps++;
    }
    expect(steps).toBeLessThan(400); // 20 pas par seconde : moins de 20 s (une seule passe d'étalement : 70 s)
  });

  it("en terrain ouvert, une source s'étale en figure symétrique, sans damier, à pentes douces et dans sa portée", () => {
    const t = make();
    t.world.setBlock(0, 0, 0, t.registry.fluidBlock("base:water", "source"));
    t.run(3000);
    for (let dx = -FED_REACH - 2; dx <= FED_REACH + 2; dx++) {
      for (let dz = -FED_REACH - 2; dz <= FED_REACH + 2; dz++) {
        const a = t.level(dx, 0, dz);
        expect(t.level(-dx, 0, dz)).toBe(a);
        expect(t.level(dz, 0, dx)).toBe(a);
        if (Math.abs(dx) + Math.abs(dz) > FED_REACH) expect(a).toBe(0);
        const b = t.level(dx + 1, 0, dz);
        if (a > 0 && b > 0) expect(Math.abs(a - b)).toBeLessThanOrEqual(2); // pas de cases pleines et vides en alternance
      }
    }
    expect(t.level(1, 0, 0)).toBeGreaterThan(t.level(4, 0, 0)); // la pente descend depuis la source
  });

  it("une modification extérieure entre deux pas est vue aussitôt malgré le mémo de lecture", () => {
    const t = make();
    t.put("base:water", 0, 0, 0, 8);
    t.sim.step();
    expect(t.sim.volumeAt(0, 0, 0)).toBeGreaterThan(0); // lu (et mémorisé) pendant ce pas
    t.world.setBlock(0, 0, 0, t.stone);
    expect(t.sim.volumeAt(0, 0, 0)).toBe(0);
    t.world.setBlock(0, 0, 0, t.registry.fluidBlock("base:water", 5));
    expect(t.sim.volumeAt(0, 0, 0)).toBe(5);
  });
});
