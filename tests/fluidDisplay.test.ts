import { describe, expect, it } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidDisplay } from "../src/world/fluidDisplay";
import { FluidSim } from "../src/world/fluids";
import { meshChunk } from "../src/world/mesher";
import { World } from "../src/world/world";

/** Monde plat : un sol de pierre à y = -1, le reste est de l'air ; une horloge simulée pilote la couche d'affichage. */
function make() {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const clock = { now: 0 };
  const display = new FluidDisplay(world, () => clock.now);
  const sim = new FluidSim(world);
  const put = (x: number, y: number, z: number, amount = FLUID_LEVELS) => world.setBlock(x, y, z, registry.fluidBlock("base:water", amount));
  const shown = (x: number, y: number, z: number) => display.levelAt(x, y, z)?.level ?? 0;
  /** Avance l'horloge (par pas de 10 ms) en mettant l'affichage à jour. */
  const advance = (seconds: number, onTick?: () => void) => {
    const end = clock.now + seconds;
    while (clock.now < end - 1e-9) {
      clock.now += 0.01;
      display.update(clock.now);
      onTick?.();
    }
  };
  return { registry, world, sim, display, clock, stone, put, shown, advance };
}

describe("couche d'affichage des fluides", () => {
  it("une source est montrée pleine tout de suite", () => {
    const t = make();
    t.world.setBlock(2, 0, 2, t.registry.fluidBlock("base:water", "source"));
    expect(t.shown(2, 0, 2)).toBe(FLUID_LEVELS);
    expect(t.display.levelAt(2, 0, 2)?.source).toBe(true);
  });

  it("du fluide déjà présent au premier accès est montré tel quel, sans animation", () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, (chunk) => {
      if (chunk.cy === 0) chunk.set(3, 0, 3, registry.fluidBlock("base:water", 7));
    });
    const display = new FluidDisplay(world, () => 0);
    expect(display.levelAt(3, 0, 3)).toEqual({ fluid: "base:water", level: 7, source: false, falling: false });
    expect(display.pendingCount).toBe(0);
  });

  it("une cellule qui apparaît monte à vitesse fixe (16/16 en 0,4 s), sans jamais redescendre", () => {
    const t = make();
    t.put(2, 0, 2);
    expect(t.shown(2, 0, 2)).toBe(0); // le délai de stabilité n'est pas écoulé
    let previous = 0;
    let reachedAt = -1;
    t.advance(1, () => {
      const s = t.shown(2, 0, 2);
      expect(s).toBeGreaterThanOrEqual(previous);
      previous = s;
      if (s === FLUID_LEVELS && reachedAt < 0) reachedAt = t.clock.now;
    });
    expect(reachedAt).toBeGreaterThan(0.2 + 0.4 - 0.05);
    expect(reachedAt).toBeLessThan(0.2 + 0.4 + 0.1);
  });

  it("des va-et-vient courts du niveau réel ne changent pas l'affichage", () => {
    const t = make();
    t.put(2, 0, 2, 8);
    t.advance(1);
    expect(t.shown(2, 0, 2)).toBe(8);
    for (const level of [9, 7, 10, 8, 6, 9, 8]) {
      t.put(2, 0, 2, level);
      t.advance(0.1);
      expect(t.shown(2, 0, 2)).toBe(8);
    }
  });

  it("une cellule pleine qui oscille à 15 reste pleine", () => {
    const t = make();
    t.put(2, 0, 2);
    t.advance(1);
    for (let i = 0; i < 20; i++) {
      t.put(2, 0, 2, i % 2 ? FLUID_LEVELS : FLUID_LEVELS - 1);
      t.advance(0.05);
      expect(t.shown(2, 0, 2)).toBe(FLUID_LEVELS);
    }
  });

  it("une vraie baisse n'est suivie qu'après 1 s, puis la cellule disparaît", () => {
    const t = make();
    t.put(2, 0, 2, 8);
    t.advance(1);
    t.world.setBlock(2, 0, 2, 0); // se vide
    t.advance(0.9);
    expect(t.shown(2, 0, 2)).toBe(8);
    t.advance(1.5);
    expect(t.shown(2, 0, 2)).toBe(0);
    expect(t.display.pendingCount).toBe(0);
  });

  it("une vidange interrompue avant 1 s est ignorée", () => {
    const t = make();
    t.put(2, 0, 2, 8);
    t.advance(1);
    t.world.setBlock(2, 0, 2, 0);
    t.advance(0.6);
    t.put(2, 0, 2, 8);
    t.advance(2);
    expect(t.shown(2, 0, 2)).toBe(8);
  });

  it("le remaillage suit l'affichage : une cellule montée marque son chunk", () => {
    const t = make();
    t.put(2, 0, 2);
    t.world.takeDirty();
    t.advance(0.5);
    expect(t.world.takeDirty().length).toBeGreaterThan(0);
  });

  it("le mailleur dessine l'état affiché (rien tant que la cellule n'est pas montée)", () => {
    const t = make();
    t.put(2, 0, 2);
    expect(meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, t.display).fluid).toBeUndefined();
    t.advance(1);
    expect(meshChunk(t.world, t.world.getChunk(0, 0, 0), undefined, t.display).fluid).toBeDefined();
  });

  it("colonne : les cellules se remplissent l'une après l'autre de haut en bas et restent pleines", () => {
    const t = make();
    // Puits de 1 × 1 (y = 0..2) entouré de pierre, une source au-dessus.
    for (let y = 0; y <= 3; y++) for (let z = -1; z <= 1; z++) for (let x = -1; x <= 1; x++) {
      if (x === 0 && z === 0) continue;
      t.world.setBlock(x, y, z, t.stone);
    }
    t.world.setBlock(0, 3, 0, t.registry.fluidBlock("base:water", "source"));
    const fullAt = [-1, -1, -1];
    const last = [0, 0, 0];
    for (let i = 0; i < 400; i++) {
      t.sim.step();
      t.advance(0.05, () => {
        for (let y = 0; y <= 2; y++) {
          const s = t.shown(0, y, 0);
          expect(s).toBeGreaterThanOrEqual(last[y]!); // jamais de retour en arrière
          last[y] = s;
          if (s === FLUID_LEVELS && fullAt[y]! < 0) fullAt[y] = t.clock.now;
        }
      });
    }
    expect(fullAt.every((v) => v > 0)).toBe(true);
    expect(fullAt[2]!).toBeLessThan(fullAt[1]!);
    expect(fullAt[1]!).toBeLessThan(fullAt[0]!);
    expect(fullAt[1]! - fullAt[2]!).toBeGreaterThan(0.3); // chaque bloc prend son temps : pas de remplissage simultané
  });
});
