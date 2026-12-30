import { describe, expect, test } from "vitest";
import { parseHostMsg } from "../src/net/protocol";
import { AutoSaver, MemorySaveStorage, applySave, loadEditsInto } from "../src/save/save";
import { Game } from "../src/game";
import { atlasCols, atlasRows, tileUv } from "../src/world/atlasLayout";
import { BlockRegistry, createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_VOLUME, Chunk } from "../src/world/chunk";
import { EditLog } from "../src/world/editLog";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";

const def = (name: string) => ({ name, solid: true, transparent: false, top: 1, side: 1, bottom: 1 });

describe("registre sans plafond de 256", () => {
  test("5 000 blocs : noms et ids cohérents", () => {
    const r = createDefaultRegistry();
    const first = r.register(def("t:b0"));
    for (let i = 1; i < 5000; i++) r.register(def(`t:b${i}`));
    expect(r.idOf("t:b4999")).toBe(first + 4999);
    expect(r.get(first + 1234).name).toBe("t:b1234");
    expect(() => r.register(def("t:b10"))).toThrow(/déjà/);
    expect(new BlockRegistry().register(def("t:x"))).toBe(1);
  });
});

describe("chunk à palette", () => {
  test("au-delà de 256 puis de 4096 ids distincts : tout se relit, même après compactage", () => {
    const c = new Chunk(0, 0, 0);
    expect(c.compactStorage).toBe(true);
    for (let i = 0; i < 200; i++) c.setIndex(i, 1000 + i);
    expect(c.compactStorage).toBe(true);
    for (let i = 0; i < 400; i++) c.setIndex(i, 5000 + i);
    expect(c.compactStorage).toBe(false);
    // beaucoup plus d'ids différents posés dans le temps que de cellules : la palette se compacte
    const big = 3_000_000_000;
    for (let round = 0; round < 3; round++) for (let i = 0; i < CHUNK_VOLUME; i++) c.setIndex(i, big + round * CHUNK_VOLUME + i);
    for (let i = 0; i < CHUNK_VOLUME; i++) expect(c.getIndex(i)).toBe(big + 2 * CHUNK_VOLUME + i);
    expect(c.paletteSize).toBeLessThanOrEqual(CHUNK_VOLUME + 2);
    c.set(1, 2, 3, 0);
    expect(c.get(1, 2, 3)).toBe(0);
  }, 20_000); // environ 5 s quand toute la suite tourne : la limite par défaut est trop juste

  test("un chunk courant reste sur un octet par cellule", () => {
    const c = new Chunk(0, 0, 0);
    for (let i = 0; i < 100; i++) c.setIndex(i, i % 7);
    expect(c.compactStorage).toBe(true);
    expect(c.getIndex(99)).toBe(99 % 7);
  });
});

describe("journal et réseau avec de très grands ids", () => {
  test("EditLog dense : ids au-delà de 65 535", () => {
    const log = new EditLog();
    for (let i = 0; i < 2000; i++) log.set(i, 70_000 + i);
    expect(new Map(log).get(1999)).toBe(71_999);
  });

  test("un lot réseau peut contenir 4096 noms distincts", () => {
    const names = Array.from({ length: 4096 }, (_, i) => `m:b${i}`);
    const cells = Array.from({ length: 4096 }, (_, i) => [i, i]).flat();
    expect(parseHostMsg({ t: "edits", names, chunks: [[0, 0, 0, cells]] })).toMatchObject({ t: "edits" });
    expect(parseHostMsg({ t: "edits", names: [...names, "m:de-trop"], chunks: [] })).toBeNull(); // palette trop grande
  });

  test("sauvegarde et relecture d'un monde avec 1 000 types de blocs", async () => {
    const registry = createDefaultRegistry();
    for (let i = 0; i < 1000; i++) registry.register(def(`t:b${i}`));
    const world = new World(registry, createGenerator(1, registry));
    const game = new Game(world);
    for (let i = 0; i < 1000; i++) world.setBlock(i % 16, 30 + Math.floor(i / 256), Math.floor(i / 16) % 16, registry.require(`t:b${i}`));
    const storage = new MemorySaveStorage();
    await new AutoSaver(world, game, 1, [], storage).flush();

    const r2 = createDefaultRegistry();
    for (let i = 0; i < 1000; i++) r2.register(def(`t:b${i}`));
    const w2 = new World(r2, createGenerator(1, r2));
    const g2 = new Game(w2);
    applySave(w2, g2, (await storage.load())!);
    expect(await loadEditsInto(w2, storage)).toEqual({ skipped: 0 });
    for (let i = 0; i < 1000; i++) expect(w2.getBlock(i % 16, 30 + Math.floor(i / 256), Math.floor(i / 16) % 16)).toBe(r2.require(`t:b${i}`));
  });
});

describe("atlas dimensionné par le nombre de tuiles", () => {
  test("presque carré, capacité énorme, jamais deux tuiles aux mêmes UV", () => {
    for (const n of [40, 300, 70_000]) {
      const cols = atlasCols(n);
      const rows = atlasRows(n);
      expect(cols * rows).toBeGreaterThanOrEqual(n);
      expect(cols).toBeGreaterThanOrEqual(16);
      expect(rows).toBeLessThanOrEqual(cols);
      const seen = new Set<string>();
      for (const tile of [0, 1, n >> 1, n - 1]) seen.add(tileUv(tile, cols, rows, 0.5, 0.5).join(","));
      expect(seen.size).toBe(4);
    }
    expect(atlasCols(70_000) * 16).toBeLessThanOrEqual(16384); // tient dans un atlas de 16384 px
  });
});
