/** La hauteur montrée dans un trou n'est le volume de personne : ni rechargement ni bloc posé ne la comptent. */
import { describe, expect, test, vi } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { restoreChunkRecord, toChunkRecord } from "../src/save/save";
import { FluidEngine } from "../src/world/fluidEngine";
import { isFed } from "../src/world/water/terrain";
import { BEAT_STEPS } from "../src/world/water/waterSim";
import { World } from "../src/world/world";

vi.setConfig({ testTimeout: 120_000 });

/** Deux cuves intérieures 5 x 5 (x 1..5 et 7..11, z 1..5) à paroi commune en x = 6, parois jusqu'à 4 ; `full` remplie sur 3 couches. */
function make(full: 0 | 1, from?: World) {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const canal = registry.require("base:canal");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  for (let z = 0; z <= 6; z++) {
    for (let x = 0; x <= 12; x++) {
      world.setBlock(x, 0, z, canal);
      if (x % 6 === 0 || z % 6 === 0) for (let y = 1; y <= 4; y++) world.setBlock(x, y, z, canal);
      else if (Math.floor(x / 6) === full) for (let y = 1; y <= 3; y++) world.setBlock(x, y, z, registry.fluidBlock("base:water", FLUID_LEVELS));
    }
  }
  // Par le format de sauvegarde, comme un vrai rechargement.
  for (const key of from?.editedChunkKeys() ?? []) restoreChunkRecord(world, key, toChunkRecord(from!, key));
  const engine = new FluidEngine(world);
  const beat = () => {
    for (let i = 0; i < BEAT_STEPS; i++) engine.step(2048);
  };
  const total = () => {
    let sum = 0;
    for (const { id } of world.allEdits()) {
      const def = registry.get(id);
      if (isFed(def)) sum += def.fluid!.level;
    }
    return sum;
  };
  const run = () => {
    for (let i = 0; i < 1000 && engine.water.activeCount > 0; i++) beat();
    expect(engine.water.activeCount).toBe(0);
  };
  const level = (x: number, y: number, z: number) => registry.get(world.getBlock(x, y, z)).fluid?.level ?? 0;
  return { world, engine, beat, run, total, level, block: registry.fluidBlock("base:water", FLUID_LEVELS) };
}

describe("rechargement pendant l'écoulement par un trou entre cuves", () => {
  const holes: [string, [number, number][]][] = [
    ["d'une case", [[1, 3]]],
    ["au milieu de la paroi", [[2, 3]]],
    ["de trois cases de large", [[1, 2], [1, 3], [1, 4]]],
    ["de deux cases de haut", [[1, 3], [2, 3]]],
  ];
  for (const [name, cells] of holes) {
    for (const full of [0, 1] as const) {
      test(`trou ${name}, cuve ${full === 0 ? "ouest" : "est"} remplie : jamais plus d'eau après qu'avant`, () => {
        const t = make(full);
        const before = t.total();
        t.run();
        for (const [y, z] of cells) t.world.setBlock(6, y, z, 0);
        const gains: string[] = [];
        // Les premiers battements un à un, puis de loin en loin jusqu'au repos.
        for (let beat = 1; beat <= 60; beat++) {
          t.beat();
          if (beat > 20 && beat % 5 !== 0) continue;
          const saved = make(full, t.world);
          saved.run();
          const after = saved.total();
          if (after > before) gains.push(`battement ${beat} : +${after - before}`);
          // Au plus quelques seizièmes perdus par case de trou, sur chacune des 25 cases d'une couche comptée à plat.
          expect(before - after, `battement ${beat}`).toBeLessThanOrEqual(8 * cells.length);
        }
        expect(gains).toEqual([]);
      });
    }
  }
});

describe("bloc d'eau posé dans un trou", () => {
  for (const full of [0, 1] as const) {
    test(`entre deux cuves, cuve ${full === 0 ? "ouest" : "est"} remplie : il s'ajoute en entier, sans la hauteur montrée`, () => {
      const wrong: string[] = [];
      let tried = 0;
      for (const y of [1, 2, 3]) {
        for (let at = 1; at <= 30; at++) {
          const t = make(full);
          t.run();
          const before = t.total();
          t.world.setBlock(6, y, 3, 0);
          for (let i = 0; i < at; i++) t.beat();
          // Une case qui montre déjà 16/16 d'eau ne change pas : il n'y a rien à poser.
          if (!t.world.setBlock(6, y, 3, t.block)) continue;
          tried++;
          t.run();
          const gained = t.total() - before;
          // Quelques seizièmes de reste d'un partage peuvent se perdre.
          if (gained > 16 || gained < 14) wrong.push(`couche ${y}, battement ${at} : ${gained}`);
        }
      }
      expect(tried).toBeGreaterThan(20);
      expect(wrong).toEqual([]);
    });
  }

  test("trou vers le dehors : le bloc ne crée rien dans la cuve", () => {
    for (let at = 1; at <= 30; at += 2) {
      // La paroi nord de la cuve ouest : dehors, sol naturel.
      const run = (block: boolean) => {
        const t = make(0);
        t.run();
        t.world.setBlock(3, 3, 0, 0);
        for (let i = 0; i < at; i++) t.beat();
        const shown = t.level(3, 3, 0);
        if (block) t.world.setBlock(3, 3, 0, t.block);
        t.run();
        return { shown, total: t.total() };
      };
      const [plain, placed] = [run(false), run(true)];
      // La cuve sans le bloc est la référence : avec lui, ni plus, ni sensiblement moins (la flaque dehors disparaît).
      expect(placed.total, `battement ${at}, trou à ${plain.shown}/16`).toBeLessThanOrEqual(plain.total);
      expect(plain.total - placed.total, `battement ${at}`).toBeLessThanOrEqual(16);
    }
  });
});
