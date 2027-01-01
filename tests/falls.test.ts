import { describe, expect, test } from "vitest";
import { AIR, createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { fallLevel, fallSides, fallThickness } from "../src/world/falls";
import { World } from "../src/world/world";

/** Sol en y = 0, falaise de dix blocs pour x <= 2, et une chute en x = 3 alimentée par la case x = 2. */
function make() {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    for (let y = 0; y < CHUNK_SIZE; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) {
      const [wx, wy] = [chunk.cx * CHUNK_SIZE + x, chunk.cy * CHUNK_SIZE + y];
      if (wy <= 0 || (wx <= 2 && wy <= 20)) chunk.set(x, y, z, stone);
    }
  });
  const water = (level: number) => registry.fluidBlock("base:water", level);
  return { registry, world, water, stone };
}
const Z = 5;

/** Verse une chute de `level` seizièmes, du bord (y = 21) jusqu'au sol. */
function pour(t: ReturnType<typeof make>, level: number, bottom = 1) {
  t.world.setBlock(2, 21, Z, t.water(Math.min(16, level + 2)));
  t.world.setBlock(3, 21, Z, t.water(level));
  for (let y = 20; y >= bottom; y--) t.world.setBlock(3, y, Z, t.water(16));
}

describe("volume des chutes", () => {
  test("toute la chute a le niveau et le côté d'arrivée de son bord, d'un chunk à l'autre", () => {
    const t = make();
    pour(t, 6);
    for (const y of [21, 20, 16, 15, 1]) {
      expect(fallLevel(t.world.streams.at(3, y, Z))).toBe(6);
      expect(fallSides(t.world.streams.at(3, y, Z))).toBe(1); // l'eau arrive de x - 1
    }
    expect(fallThickness(t.world.streams.at(3, 10, Z))).toBeCloseTo(6 / 16);
  });

  test("une chute pleine, ou tombée d'une source, n'a rien de particulier", () => {
    const t = make();
    pour(t, 14);
    expect(t.world.streams.at(3, 10, Z)).toBe(0);
    expect(fallThickness(0)).toBe(1);
  });

  test("quand le bord change, la chute suit et ses cases sont à redessiner", () => {
    const t = make();
    pour(t, 6);
    t.world.takeDirty();
    t.world.setBlock(3, 21, Z, t.water(4));
    expect(fallLevel(t.world.streams.at(3, 1, Z))).toBe(4);
    const dirty = [...t.world.takeDirty()];
    expect(dirty).toContain("0,0,0");
    expect(dirty).toContain("0,1,0");
  });

  test("le sol cassé sous l'eau fait un bord, avec le volume de l'eau", () => {
    const t = make();
    t.world.setBlock(3, 20, Z, t.stone);
    t.world.setBlock(2, 21, Z, t.water(8));
    t.world.setBlock(3, 21, Z, t.water(6));
    expect(t.world.streams.at(3, 21, Z)).toBe(0);
    t.world.setBlock(3, 20, Z, AIR);
    for (let y = 20; y >= 1; y--) t.world.setBlock(3, y, Z, t.water(16));
    expect(fallLevel(t.world.streams.at(3, 1, Z))).toBe(6);
  });

  test("les côtés d'arrivée suivent l'eau qui vient s'ajouter au bord", () => {
    const t = make();
    pour(t, 6);
    t.world.setBlock(3, 20, Z + 1, t.stone);
    t.world.setBlock(3, 21, Z + 1, t.water(8));
    expect(fallSides(t.world.streams.at(3, 1, Z))).toBe(1 | 8);
  });

  test("une chute coupée garde son épaisseur, même si l'eau du bord est partie avant elle", () => {
    const t = make();
    pour(t, 6);
    t.world.setBlock(2, 21, Z, AIR);
    t.world.setBlock(3, 21, Z, t.water(2));
    expect(fallLevel(t.world.streams.at(3, 10, Z))).toBe(2);
    t.world.setBlock(3, 21, Z, AIR);
    t.world.setBlock(3, 20, Z, AIR);
    expect(t.world.streams.at(3, 20, Z)).toBe(0);
    expect(fallLevel(t.world.streams.at(3, 10, Z))).toBe(2);
  });

  test("un bord reçu après le reste de la chute la met à jour, jusqu'en bas", () => {
    const [a, b] = [make(), make()];
    pour(a, 6);
    b.world.restoreChunkEdits(0, 0, 0, a.world.chunkEdits("0,0,0"));
    expect(b.world.streams.at(3, 1, Z)).toBe(0);
    b.world.takeDirty();
    b.world.restoreChunkEdits(0, 1, 0, a.world.chunkEdits("0,1,0"));
    expect(fallLevel(b.world.streams.at(3, 1, Z))).toBe(6);
  });

  test("lire les chutes de chunks absents n'en laisse aucun chargé", () => {
    const [a, b] = [make(), make()];
    pour(a, 6);
    for (const cy of [0, 1]) b.world.restoreChunkEdits(0, cy, 0, a.world.chunkEdits(`0,${cy},0`));
    expect(b.world.streams.list(0, 0, 0).length).toBeGreaterThan(0);
    for (const cy of [-1, 0, 1, 2]) for (const cx of [-1, 0, 1]) expect(b.world.hasChunk(cx, cy, 0)).toBe(false);
  });

  test("lu depuis un journal reçu d'ailleurs (sauvegarde, hôte), le volume est le même", () => {
    const [a, b] = [make(), make()];
    pour(a, 6);
    for (const cy of [0, 1]) b.world.restoreChunkEdits(0, cy, 0, a.world.chunkEdits(`0,${cy},0`));
    for (const y of [21, 16, 15, 1]) expect(b.world.streams.at(3, y, Z)).toBe(a.world.streams.at(3, y, Z));
  });
});
