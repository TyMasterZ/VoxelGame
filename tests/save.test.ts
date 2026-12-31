import { describe, expect, test } from "vitest";
import { Game } from "../src/game";
import { AutoSaver, MemorySaveStorage, SAVE_VERSION, applySave, createSave, loadEditsInto, parseSave, sameMods } from "../src/save/save";
import { AIR, createDefaultRegistry } from "../src/world/blocks";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";

function make(seed = 99) {
  const registry = createDefaultRegistry();
  const world = new World(registry, createGenerator(seed, registry));
  return { registry, world, game: new Game(world) };
}

describe("sauvegarde solo", () => {
  test("aller-retour : modifications et joueur retrouvés dans un monde neuf", async () => {
    const a = make();
    const stone = a.registry.idOf("base:stone")!;
    a.world.setBlock(3, 40, 3, stone);
    a.world.setBlock(-20, 41, 17, stone);
    const surface = Game.surfaceY(a.world, 5.5, 5.5) - 1;
    a.world.setBlock(5, surface, 5, AIR);
    a.game.player.setPosition(7.5, 50, -2.5);
    a.game.player.yaw = 1.25;
    a.game.inventory.add(stone, 70); // 64 + 6 : deux piles
    a.game.inventory.add(a.registry.idOf("base:sand")!, 3);

    const storage = new MemorySaveStorage();
    await new AutoSaver(a.world, a.game, 99, [], storage).flush();
    const save = await storage.load();
    expect(save).not.toBeNull();

    const b = make();
    expect(applySave(b.world, b.game, save!)).toEqual({ skipped: 0 });
    expect(await loadEditsInto(b.world, storage)).toEqual({ skipped: 0 });
    expect(b.world.getBlock(3, 40, 3)).toBe(stone);
    expect(b.world.getBlock(-20, 41, 17)).toBe(stone);
    expect(b.world.getBlock(5, surface, 5)).toBe(AIR);
    expect(b.game.player.x).toBe(7.5);
    expect(b.game.player.yaw).toBe(1.25);
    expect(b.game.inventory.slots.slice(0, 3)).toEqual([
      { id: stone, count: 64 },
      { id: stone, count: 6 },
      { id: b.registry.idOf("base:sand"), count: 3 },
    ]);
    expect([...b.world.allEdits()].length).toBe([...a.world.allEdits()].length);
  });

  test("toute graine que le jeu peut tirer se relit, jusqu'aux bornes de 32 bits", () => {
    const { world, game } = make();
    for (const seed of [0, 1, 2 ** 30, 1487397405, 2 ** 31 - 1, -(2 ** 31)]) expect(parseSave(createSave(world, game, seed, []))?.seed, `${seed}`).toBe(seed);
    for (const seed of [2 ** 31, 1.5, Number.NaN, "5"]) expect(parseSave({ ...createSave(world, game, 1, []), seed }), `${seed}`).toBeNull();
  });

  test("un bloc inconnu (mod absent) est ignoré et compté (ancienne sauvegarde v1)", () => {
    const a = make();
    const save = { ...createSave(a.world, a.game, 99, []), version: 1 as const, edits: [[1, 30, 1, "mod:absent"], [2, 30, 2, "base:stone"]] as [number, number, number, string][] };
    const b = make();
    expect(applySave(b.world, b.game, save).skipped).toBe(1);
    expect(b.world.getBlock(2, 30, 2)).toBe(b.registry.idOf("base:stone"));
  });

  test("une sauvegarde sans inventaire (ancien format) se charge, inventaire vide", () => {
    const a = make();
    const save = createSave(a.world, a.game, 99, []);
    delete save.inventory;
    const parsed = parseSave(JSON.parse(JSON.stringify(save)));
    expect(parsed).not.toBeNull();
    const b = make();
    b.game.inventory.add(1, 5);
    expect(applySave(b.world, b.game, parsed!)).toEqual({ skipped: 0 });
    expect(b.game.inventory.count(1)).toBe(5); // inchangé : rien à restaurer
  });

  test("un bloc de mod absent dans l'inventaire est ignoré et compté", () => {
    const a = make();
    const save = createSave(a.world, a.game, 99, []);
    save.inventory = [["mod:absent", 4], ["base:stone", 2]];
    const b = make();
    expect(applySave(b.world, b.game, save).skipped).toBe(1);
    expect(b.game.inventory.slots[0]).toBeNull();
    expect(b.game.inventory.slots[1]).toEqual({ id: b.registry.idOf("base:stone"), count: 2 });
  });

  test("parseSave refuse un inventaire mal formé", () => {
    const good = createSave(make().world, make().game, 1, []);
    const bads: unknown[] = ["x", [["a", 0]], [["a", 65]], [["a", 1.5]], [[1, 2]], [["a"]], Array(37).fill(null)];
    for (const inv of bads) expect(parseSave({ ...good, inventory: inv })).toBeNull();
    expect(parseSave({ ...good, inventory: [null, ["base:stone", 64]] })).not.toBeNull();
  });

  test("parseSave refuse les données mal formées", () => {
    const good = createSave(make().world, make().game, 1, [{ id: "m", version: "1", hash: "h" }]);
    expect(parseSave(good)).not.toBeNull();
    const bad: unknown[] = [
      null, 3, "x", {}, { ...good, version: SAVE_VERSION + 1 }, { ...good, seed: 1.5 }, { ...good, player: null },
      { ...good, player: { ...good.player, x: NaN } }, { ...good, version: 1, edits: [[1, 2, 3]] }, { ...good, version: 1, edits: [[1, 2, "3", "a"]] },
      { ...good, version: 1, edits: [[1e12, 2, 3, "a"]] }, { ...good, mods: [{ id: 1 }] }, { ...good, version: 1, edits: "x" }, { ...good, version: 1 },
    ];
    for (const b of bad) expect(parseSave(b)).toBeNull();
  });

  test("sameMods ignore l'ordre mais pas la version ni le hash", () => {
    const m1 = { id: "a", version: "1", hash: "x" };
    const m2 = { id: "b", version: "1", hash: "y" };
    expect(sameMods([m1, m2], [m2, m1])).toBe(true);
    expect(sameMods([m1], [{ ...m1, hash: "z" }])).toBe(false);
    expect(sameMods([m1], [])).toBe(false);
  });

  test("AutoSaver : n'écrit que si le monde a changé, et flush force l'écriture", async () => {
    const a = make();
    const storage = new MemorySaveStorage();
    let writes = 0;
    const original = storage.save.bind(storage);
    storage.save = async (d) => {
      writes++;
      await original(d);
    };
    const saver = new AutoSaver(a.world, a.game, 99, [], storage, 10);
    saver.tick(11);
    await Promise.resolve();
    expect(writes).toBe(0);

    a.world.setBlock(1, 35, 1, a.registry.idOf("base:stone")!);
    saver.tick(5);
    expect(writes).toBe(0);
    saver.tick(6);
    await new Promise((r) => setTimeout(r, 0));
    expect(writes).toBe(1);
    expect(storage.chunkWrites).toBe(1);

    saver.tick(11);
    await new Promise((r) => setTimeout(r, 0));
    expect(writes).toBe(1);
    await saver.flush();
    expect(writes).toBe(2);
  });
});
