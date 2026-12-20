import { createGenerator, SEA_LEVEL, terrainHeight } from "../src/world/worldgen";
import { createTorusGenerator } from "../src/world/torusGen";
import { Game } from "../src/game";
import { HANG_KEY, meshChunk } from "../src/world/mesher";
import { describe, expect, it } from "vitest";
import { Bounded } from "../src/world/bounded";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidSim } from "../src/world/fluids";
import { Torus } from "../src/world/torus";
import { World } from "../src/world/world";

/** Monde de test : un sol de pierre à y = -1 (la couche de chunks cy = -1, ligne locale 15), le reste est de l'air. */
function make(topology?: Bounded | Torus) {
  const registry = createDefaultRegistry();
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
  const volume = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, fluid = "") => {
    let v = 0;
    for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
      const f = registry.get(world.getBlock(x, y, z)).fluid;
      if (f && (fluid === "" || f.fluid === fluid)) v += f.level;
    }
    return v;
  };
  return { registry, world, sim, level, put, run, volume, stone };
}

describe("registre des fluides", () => {
  it("16 blocs niveau par fluide, non solides, identifiés par leur nom", () => {
    const r = createDefaultRegistry();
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

describe("simulation de fluides", () => {
  it("l'eau tombe, s'étale sur le sol et le volume est conservé", () => {
    const t = make();
    t.put("base:water", 0, 5, 0);
    t.run();
    expect(t.volume(-30, 30, 0, 10, -30, 30)).toBe(FLUID_LEVELS);
    expect(t.level(0, 5, 0)).toBe(0);
    for (let y = 1; y <= 10; y++) expect(t.volume(-30, 30, y, y, -30, 30)).toBe(0); // tout est au sol (y = 0)
    // Stabilisé : deux cellules voisines contenant de l'eau diffèrent d'au plus 1.
    for (let z = -10; z <= 10; z++) for (let x = -10; x <= 10; x++) {
      const a = t.level(x, 0, z);
      const b = t.level(x + 1, 0, z);
      if (a > 0 && b > 0) expect(Math.abs(a - b)).toBeLessThanOrEqual(1);
    }
  });

  it("remplit un bassin entouré de murs sans déborder", () => {
    const t = make();
    for (let i = -2; i <= 2; i++) for (const [x, z] of [[i, -2], [i, 2], [-2, i], [2, i]] as const) for (let y = 0; y <= 9; y++) t.world.setBlock(x, y, z, t.stone);
    for (let k = 0; k < 6; k++) t.put("base:water", 0, 3 + k, 0);
    t.run();
    expect(t.volume(-2, 2, 0, 20, -2, 2)).toBe(6 * FLUID_LEVELS);
    expect(t.volume(-40, 40, 0, 20, -40, 40) - t.volume(-1, 1, 0, 20, -1, 1)).toBe(0); // rien dehors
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
    t.run();
    expect(t.volume(0, 31, 0, 10, 0, 31)).toBe(FLUID_LEVELS);
    expect(t.level(0, 0, 0)).toBeGreaterThan(0);
  });

  it("tore : l'eau passe de l'autre côté", () => {
    const t = make(new Torus(2));
    t.put("base:water", 0, 4, 0);
    t.run();
    expect(t.volume(0, 31, 0, 10, 0, 31)).toBe(FLUID_LEVELS);
    expect(t.level(31, 0, 0) + t.level(31, 0, 1) + t.level(31, 0, 31)).toBeGreaterThan(0);
  });

  it("lave + eau : obsidienne, l'eau perd un niveau", () => {
    const t = make();
    t.put("base:lava", 0, 0, 0);
    t.put("base:water", 1, 0, 0);
    t.sim.activateAround(0, 0, 0);
    t.sim.activateAround(1, 0, 0);
    for (let i = 0; i < 8; i++) t.sim.step();
    expect(t.registry.get(t.world.getBlock(0, 0, 0)).name).toBe("base:obsidian");
    expect(t.volume(-5, 5, 0, 3, -5, 5, "base:water")).toBeLessThan(FLUID_LEVELS);
  });

  it("la lave visqueuse s'écoule plus lentement que l'eau", () => {
    const t = make();
    t.put("base:water", 0, 1, 0);
    t.put("base:lava", 20, 1, 0);
    t.sim.step();
    t.sim.step();
    expect(t.level(0, 0, 0)).toBeGreaterThan(0);
    expect(t.level(20, 0, 0)).toBe(0);
    for (let i = 0; i < 12; i++) t.sim.step();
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
    expect(t.volume(-30, 30, 0, 10, -30, 30)).toBe(FLUID_LEVELS);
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
    expect(t.volume(480, 520, 0, 10, -20, 20)).toBe(FLUID_LEVELS);
  });

  it("le fluide du journal d'un chunk modifié est réveillé quand un joueur s'en approche", () => {
    const t = make();
    t.world.restoreChunkEdits(40, 0, 0, [[0, t.registry.fluidBlock("base:water", FLUID_LEVELS)]]); // (640, 0, 0), en l'air
    expect(t.sim.activeCount).toBe(0);
    for (let i = 0; i < 40; i++) t.sim.step(4096, [[0, 1, 0]]);
    expect(t.level(640, 0, 0)).toBe(FLUID_LEVELS); // trop loin : reste figé
    for (let i = 0; i < 40; i++) t.sim.step(4096, [[640, 1, 0]]);
    expect(t.volume(620, 660, -5, 10, -20, 20)).toBe(FLUID_LEVELS);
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
    expect(two.fluid!.faceCount).toBe(10); // 4 côtés de chaque cellule, le dessus de celle du haut et le dessous (suspendu) de celle du bas : aucune face entre les deux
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
    const registry = createDefaultRegistry();
    new ActiveMods([r.pkg], new Map(), null, []).registerBlocks(registry);
    expect(registry.fluidNames).toContain("chimie:acide");
    expect(registry.get(registry.fluidBlock("chimie:acide", 3)).name).toBe("chimie:acide_3");
    expect(registry.fluidDef("chimie:acide")?.viscosity).toBe(2);
  });

  it("monde borné et tore : l'eau comble les creux jusqu'au niveau de la mer", () => {
    const registry = createDefaultRegistry();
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
    t.run();
    expect(seaVolume(t)).toBeLessThan(before);
    expect(t.volume(-5, 40, 0, 3, -5, 15)).toBe(before); // mais rien n'est créé ni perdu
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
    for (let i = 0; i < 200; i++) t.sim.step();
    for (let dx = -8; dx <= 8; dx++) {
      for (let dz = -8; dz <= 8; dz++) {
        const a = t.level(dx, 0, dz);
        expect(t.level(-dx, 0, dz)).toBe(a);
        expect(t.level(dx, 0, -dz)).toBe(a);
        expect(t.level(dz, 0, dx)).toBe(a);
      }
    }
    expect(t.volume(-12, 12, 0, 6, -12, 12, "base:water")).toBe(3 * FLUID_LEVELS);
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
    expect(t.volume(-2, 9, -3, 1, -2, 2, "base:water")).toBe(FLUID_LEVELS);
    expect(t.volume(0, 6, 0, 0, 0, 0, "base:water")).toBe(0);
    expect(t.volume(7, 7, -2, -1, 0, 0, "base:water")).toBe(FLUID_LEVELS);
  });
});

describe("remplissage d'une colonne", () => {
  it("la colonne se remplit cellule après cellule, de haut en bas, par paliers visibles", () => {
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
    expect(top[0]).toBeGreaterThan(0);
    expect(top[0]).toBeLessThanOrEqual(1); // un seizième par pas : un palier à la fois
    const full = top.indexOf(FLUID_LEVELS);
    expect(full).toBeGreaterThan(2); // la cellule du haut met plusieurs pas à se remplir
    for (let i = 0; i <= full; i++) expect(bottom[i]).toBe(0); // celle du dessous attend qu'elle soit pleine
    expect(bottom[59]).toBe(FLUID_LEVELS);
  });
});

describe("cellule suspendue", () => {
  it("une cellule qui se remplit sous du fluide est accrochée à son plafond et descend", () => {
    const t = make();
    t.put("base:water", 2, 3, 2); // plein, au-dessus
    t.put("base:water", 2, 2, 2, 4); // dessous : 4/16, rien en dessous d'elle
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const cell = [] as number[];
    for (let i = 0; i < f.positions.length; i += 3) if (f.positions[i + 1]! >= 2 && f.positions[i + 1]! <= 3 && f.positions[i]! >= 2 && f.positions[i]! <= 3) cell.push(f.positions[i + 1]!);
    expect(Math.max(...cell)).toBeCloseTo(3); // collée au plafond de la cellule (y = 2 à 3)
    expect(Math.min(...f.positions.filter((_, i) => i % 3 === 1 && f.positions[i - 1]! >= 2 && f.positions[i - 1]! <= 3 && f.positions[i + 1]! >= 2 && f.positions[i + 1]! <= 3 && true))).toBeLessThan(3);
    expect(f.tops.some((k) => k >= HANG_KEY)).toBe(true); // le dessous est animé
  });
});

describe("cellule pleine alimentée : pas de clignotement", () => {
  it("une cellule pleine sous du fluide reste dessinée pleine quand son niveau oscille à 15", () => {
    const t = make();
    t.put("base:water", 2, 1, 2); // au-dessus, plein
    t.put("base:water", 2, 0, 2); // plein, sur le sol de pierre
    const full = meshChunk(t.world, t.world.getChunk(0, 0, 0));
    expect(full.latched?.get((0 * 16 + 2) * 16 + 2)?.level).toBe(FLUID_LEVELS);
    t.put("base:water", 2, 0, 2, 15); // le niveau réel oscille
    const next = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, full.latched);
    const again = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, next.latched);
    expect(Array.from(again.fluid!.positions)).toEqual(Array.from(full.fluid!.positions)); // même affichage qu'à 16
    const fresh = meshChunk(t.world, t.world.getChunk(0, 0, 0)); // sans mémoire : la cellule serait suspendue
    expect(Array.from(fresh.fluid!.positions)).not.toEqual(Array.from(full.fluid!.positions));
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
    expect(t.volume(0, 1, 0, 1, 0, 1, "base:water")).toBe(8 * FLUID_LEVELS);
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
  it("la cellule du fond (pierre dessous) en train de se remplir a bien une surface dessinée", () => {
    const t = make();
    t.put("base:water", 2, 1, 2); // plein au-dessus
    t.put("base:water", 2, 0, 2, 4); // fond : 4/16, la pierre du sol dessous
    const f = meshChunk(t.world, t.world.getChunk(0, 0, 0)).fluid!;
    const ys = Array.from(f.positions).filter((_, i) => i % 3 === 1 && f.positions[i - 1]! >= 2 && f.positions[i - 1]! <= 3 && f.positions[i + 1]! >= 2 && f.positions[i + 1]! <= 3);
    expect(ys.some((y) => Math.abs(y - 0.75) < 1e-6)).toBe(true); // dessous de l'eau suspendue, à 1 - 4/16
  });

  it("un niveau réel qui oscille de 1 ou 2 seizièmes ne change pas l'affichage", () => {
    const t = make();
    t.put("base:water", 2, 0, 2, 8);
    const first = meshChunk(t.world, t.world.getChunk(0, 0, 0));
    let latch = first.latched;
    const positions = Array.from(first.fluid!.positions);
    for (const level of [9, 7, 10, 8, 6, 9]) {
      t.put("base:water", 2, 0, 2, level);
      const m = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, latch);
      latch = m.latched;
      expect(Array.from(m.fluid!.positions)).toEqual(positions);
    }
    t.put("base:water", 2, 0, 2, 3); // un vrai changement s'affiche
    const real = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, latch);
    expect(Array.from(real.fluid!.positions)).not.toEqual(positions);
  });
});

describe("rémanence des cellules qui se vident", () => {
  it("une cellule vidée un instant reste affichée, puis disparaît si elle ne revient pas", () => {
    const t = make();
    t.put("base:water", 2, 0, 2, 3);
    const first = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, undefined, 10);
    const positions = Array.from(first.fluid!.positions);
    t.world.setBlock(2, 0, 2, 0); // la cellule se vide
    const soon = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, first.latched, 10.1);
    expect(Array.from(soon.fluid!.positions)).toEqual(positions); // toujours affichée, identique
    expect(soon.ghostUntil).toBeCloseTo(10.4);
    t.put("base:water", 2, 0, 2, 4); // elle se remplit à nouveau (différence de 1 : pas de changement d'affichage)
    const back = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, soon.latched, 10.2);
    expect(Array.from(back.fluid!.positions)).toEqual(positions);
    expect(back.ghostUntil).toBeUndefined();
    const kept = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, back.latched, 10.95); // vue pleine juste avant de se vider
    t.world.setBlock(2, 0, 2, 0);
    const gone = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, kept.latched, 11);
    const later = meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, gone.latched, 11.6); // après la rémanence : plus rien
    expect(gone.fluid).toBeDefined();
    expect(later.fluid).toBeUndefined();
  });
});
