import { describe, expect, test } from "vitest";
import { AIR, createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { meshChunk } from "../src/world/mesher";
import { Torus } from "../src/world/torus";
import { World } from "../src/world/world";

/** Suite de nombres de 0 à 1, toujours la même. */
function suite(seed: number) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}
const SIZE = CHUNK_SIZE;

function make() {
  const registry = createDefaultRegistry();
  const world = new World(registry, () => {});
  world.ghostClock = () => 0;
  const blocks = [AIR, AIR, registry.require("base:stone"), ...[2, 4, 8, 14, 16].map((n) => registry.fluidBlock("base:water", n)), registry.fluidBlock("base:water", "source")];
  const pick = (random: () => number) => blocks[Math.floor(random() * blocks.length)]!;
  const drawn = (cx: number, cy: number, cz: number) => {
    const fluid = meshChunk(world, world.getChunk(cx, cy, cz)).fluid;
    return fluid ? [fluid.positions, fluid.tops, fluid.flows, fluid.indices].map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString("latin1")).join("|") : "";
  };
  return { world, stone: registry.require("base:stone"), pick, drawn };
}

describe("eau dessinée d'un chunk à l'autre", () => {
  test("à la couture du tore, le dessin est le même qu'au milieu du monde", () => {
    for (let n = 0; n < 12; n++) {
      const t = make();
      t.world.topology = new Torus(4);
      // Le même terrain autour du coin (0, 0) et autour du coin (32, 32).
      for (const at of [0, 2 * SIZE]) {
        const random = suite(n + 1);
        for (let x = -4; x < 4; x++) for (let z = -4; z < 4; z++) {
          t.world.setBlock(at + x, 3, at + z, t.stone);
          for (const y of [4, 5]) t.world.setBlock(at + x, y, at + z, t.pick(random));
        }
      }
      expect(t.drawn(0, 0, 0)).not.toBe("");
      for (const [dx, dz] of [[0, 0], [-1, 0], [0, -1], [-1, -1]] as const) {
        const seam = { cx: (4 + dx) % 4, cz: (4 + dz) % 4 };
        expect(t.drawn(seam.cx, 0, seam.cz), `terrain ${n}, chunk ${dx},${dz}`).toBe(t.drawn(2 + dx, 0, 2 + dz));
      }
    }
  });

  test("à la couture du tore, un angle rentrant que seuls les chunks voisins bordent est dessiné", () => {
    const t = make();
    t.world.topology = new Torus(4);
    const water = t.world.registry.fluidBlock("base:water", 8);
    for (const at of [0, 2 * SIZE]) {
      for (let x = -3; x < 3; x++) for (let z = -3; z < 3; z++) t.world.setBlock(at + x, 3, at + z, t.stone);
      for (const [x, z] of [[-1, -1], [-1, 0], [0, -1]] as const) t.world.setBlock(at + x, 4, at + z, water);
    }
    expect(t.drawn(0, 0, 0)).not.toBe("");
    expect(t.drawn(0, 0, 0)).toBe(t.drawn(2, 0, 2));
  });

  test("un chunk dont le dessin change est toujours à remailler", () => {
    const random = suite(5);
    const t = make();
    const chunks = [-1, 0].flatMap((cx) => [-1, 0].map((cz) => [cx, 0, cz] as const));
    const near = () => Math.floor(random() * 8) - 4;
    for (let x = -6; x < 6; x++) for (let z = -6; z < 6; z++) t.world.setBlock(x, 3, z, t.stone);
    // Des nappes entre quelques blocs, sur une ou deux couches : on change une case à la fois, près du coin de quatre chunks.
    for (let x = -5; x < 5; x++) for (let z = -5; z < 5; z++) t.world.setBlock(x, 4, z, t.pick(random));
    let before = chunks.map((c) => t.drawn(...c));
    for (let n = 0; n < 220; n++) {
      const [x, y, z] = [near(), random() < 0.8 ? 4 : 5, near()];
      t.world.takeDirty();
      t.world.setBlock(x, y, z, t.pick(random));
      const dirty = new Set(t.world.takeDirty());
      const after = chunks.map((c) => t.drawn(...c));
      after.forEach((mesh, i) => mesh !== before[i] && expect(dirty.has(chunks[i]!.join()), `essai ${n}, case ${x},${y},${z} et chunk ${chunks[i]!.join()}`).toBe(true));
      before = after;
    }
  }, 20_000);

  test("le chunk voisin est remaillé pour une eau à trois cases ou quatre couches de lui, pas plus loin", () => {
    const t = make();
    const water = t.world.registry.fluidBlock("base:water", 8);
    const dirtied = (x: number, y: number, z: number) => {
      t.world.takeDirty();
      t.world.setBlock(x, y, z, water);
      return t.world.takeDirty();
    };
    expect(dirtied(2, 8, 8)).toContain("-1,0,0");
    expect(dirtied(3, 8, 8)).not.toContain("-1,0,0");
    expect(dirtied(8, 12, 8)).toContain("0,1,0");
    expect(dirtied(8, 11, 8)).not.toContain("0,1,0");
  });
});
