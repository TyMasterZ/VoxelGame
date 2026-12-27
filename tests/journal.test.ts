import { describe, expect, test } from "vitest";
import { Game } from "../src/game";
import { ClientSession, JoinRequest } from "../src/net/client";
import { HostSession } from "../src/net/host";
import { MAX_BATCH_CELLS, parseHostMsg } from "../src/net/protocol";
import { memoryPair } from "../src/net/transport";
import { AutoSaver, MemorySaveStorage, applySave, createSave, loadEditsInto, parseSave } from "../src/save/save";
import { createDefaultRegistry } from "../src/world/blocks";
import { chunkKey } from "../src/world/chunk";
import { EditLog } from "../src/world/editLog";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";

function make(seed = 5) {
  const registry = createDefaultRegistry();
  const world = new World(registry, createGenerator(seed, registry));
  return { registry, world, game: new Game(world) };
}

/** Écrit directement au journal (sans générer de chunk) des modifications étalées sur `chunks` chunks. */
function spread(world: World, stone: number, chunks: number, perChunk = 2) {
  for (let i = 0; i < chunks; i++) {
    const cells: [number, number][] = [];
    for (let k = 0; k < perChunk; k++) cells.push([k * 17 + 3, stone]);
    world.restoreChunkEdits(i * 3 - 5000, 0, (i % 40) - 20, cells);
  }
}

describe("EditLog", () => {
  test("creux puis dense : mêmes cellules, mêmes valeurs, comptes justes", () => {
    const log = new EditLog();
    for (let i = 0; i < 3000; i++) expect(log.set(i, i % 200)).toBe(true);
    expect(log.set(10, 7)).toBe(false);
    expect(log.size).toBe(3000);
    const m = new Map(log);
    expect(m.size).toBe(3000);
    expect(m.get(10)).toBe(7);
    expect(m.get(2999)).toBe(2999 % 200);
    expect(m.get(0)).toBe(0); // id 0 (air) est bien une modification
  });
});

describe("restoreChunkEdits", () => {
  test("ne génère pas de chunk non chargé, mais la génération applique le journal", () => {
    const { world, registry } = make();
    const stone = registry.require("base:stone");
    world.restoreChunkEdits(400, 0, 400, [[5, stone]]);
    expect(world.hasChunk(400, 0, 400)).toBe(false);
    // Marqué à remailler quand même : un chunk affiché peut être maillé par un Worker sans être chargé ici.
    expect(world.takeDirty()).toContain(chunkKey(400, 0, 400));
    expect(world.hasChunk(400, 0, 400)).toBe(false);
    expect(world.getBlock(400 * 16 + 5, 0, 400 * 16)).toBe(stone);
  });

  test("met à jour et remaille un chunk déjà chargé", () => {
    const { world, registry } = make();
    const stone = registry.require("base:stone");
    world.getChunk(0, 1, 0);
    world.takeDirty();
    world.restoreChunkEdits(0, 1, 0, [[0, stone]]);
    expect(world.getBlock(0, 16, 0)).toBe(stone);
    expect(world.takeDirty()).toContain(chunkKey(0, 1, 0));
  });
});

describe("synchronisation sans limite", () => {
  test("un journal étalé sur bien plus de 4096 chunks arrive intégralement chez un client", async () => {
    const h = make();
    const stone = h.registry.require("base:stone");
    spread(h.world, stone, 9000);
    expect(h.world.editedChunkCount).toBe(9000);
    const session = new HostSession(h.game, 5, "Hôte");
    const [c, hostEnd] = memoryPair();
    session.addConnection(hostEnd);
    const req = new JoinRequest(c, "Zoé");
    const welcome = await req.ready;
    expect(welcome.editChunks).toBe(9000);
    const cl = make();
    const client = req.attach(cl.game, welcome);
    for (let i = 0; i < 100000 && !client.synced; i++) session.tick(0.02);
    expect(client.synced).toBe(true);
    expect(client.skippedEdits).toBe(0);
    expect(cl.world.editedChunkCount).toBe(9000);
    expect(cl.world.editCount).toBe(18000);
    expect(cl.world.hasChunk(-5000, 0, -20)).toBe(false); // rien n\u0027a été généré pour autant
    expect(cl.world.getBlock(-5000 * 16 + 3, 0, -20 * 16)).toBe(stone);
  });

  test("une modification en direct pendant la synchronisation n\u0027est jamais écrasée", async () => {
    const h = make();
    const stone = h.registry.require("base:stone");
    const sand = h.registry.require("base:sand");
    spread(h.world, stone, 300);
    const session = new HostSession(h.game, 5, "Hôte");
    const [c, hostEnd] = memoryPair();
    session.addConnection(hostEnd);
    const req = new JoinRequest(c, "Zoé");
    const cl = make();
    const client = req.attach(cl.game, await req.ready);
    const x = (299 * 3 - 5000) * 16 + 3; // cellule du dernier chunk du journal, pas encore envoyée
    const z = (299 % 40 - 20) * 16;
    session.tick(0.02); // un premier lot seulement
    expect(client.synced).toBe(false);
    h.world.setBlock(x, 0, z, sand); // y = 0 : cellule modifiée en direct
    session.onLocalEdit(x, 0, z, sand);
    for (let i = 0; i < 10000 && !client.synced; i++) session.tick(0.02);
    expect(client.synced).toBe(true);
    expect(cl.world.getBlock(x, 0, z)).toBe(sand);
    expect(cl.world.editedChunkCount).toBe(300);
  });

  test("lots hostiles refusés (index hors plage, trop de cellules, palette fausse)", () => {
    const ok = { t: "edits", names: ["base:stone"], chunks: [[0, 0, 0, [1, 0, 2, 0]]] };
    expect(parseHostMsg(ok)).toMatchObject({ t: "edits" });
    expect(parseHostMsg({ ...ok, chunks: [[0, 0, 0, [4096, 0]]] })).toBeNull();
    expect(parseHostMsg({ ...ok, chunks: [[0, 0, 0, [1, 1]]] })).toBeNull();
    expect(parseHostMsg({ ...ok, chunks: [[0, 0, 0, [1]]] })).toBeNull();
    const many = Array.from({ length: MAX_BATCH_CELLS + 1 }, (_, i) => [i % 4096, 0]).flat();
    expect(parseHostMsg({ ...ok, chunks: [[0, 0, 0, many]] })).toBeNull();
    expect(parseHostMsg({ ...ok, names: [""] })).toBeNull();
  });
});

describe("sauvegarde incrémentale", () => {
  test("seul le chunk modifié est réécrit, et tout se relit sans limite", async () => {
    const a = make();
    const stone = a.registry.require("base:stone");
    spread(a.world, stone, 6000);
    a.world.markAllEditsUnsaved();
    const storage = new MemorySaveStorage();
    const saver = new AutoSaver(a.world, a.game, 5, [], storage);
    await saver.flush();
    expect(storage.chunkWrites).toBe(6000);

    a.world.setBlock(3, 30, 3, stone);
    await saver.flush();
    expect(storage.chunkWrites).toBe(6001); // un seul chunk de plus

    const b = make();
    const save = await storage.load();
    applySave(b.world, b.game, save!);
    expect(await loadEditsInto(b.world, storage)).toEqual({ skipped: 0 });
    expect(b.world.editedChunkCount).toBe(6001);
    expect(b.world.getBlock(3, 30, 3)).toBe(stone);
  });

  test("une ancienne sauvegarde v1 se charge et est réécrite au nouveau format", async () => {
    const a = make();
    const stone = a.registry.require("base:stone");
    const v1 = { ...createSave(a.world, a.game, 5, []), version: 1 as const, world: { kind: "bounded" as const, faceChunks: 32 }, edits: [[3, 40, 3, "base:stone"], [-20, 41, 17, "base:stone"]] as [number, number, number, string][] };
    const save = parseSave(JSON.parse(JSON.stringify(v1)))!;
    const b = make();
    expect(applySave(b.world, b.game, save)).toEqual({ skipped: 0 });
    expect(b.world.getBlock(3, 40, 3)).toBe(stone);
    const storage = new MemorySaveStorage();
    await new AutoSaver(b.world, b.game, 5, [], storage).flush();
    expect(storage.chunkWrites).toBe(2);
    expect((await storage.load())!.version).toBe(2);
    expect((await storage.load())!.edits).toBeUndefined();
  });
});

describe("blocs inconnus du client", () => {
  test("modifications ignorées comptées et signalées (synchronisation et direct)", async () => {
    const h = make();
    const stone = h.registry.require("base:stone");
    const mod = h.registry.register({ name: "zzmod:rubis", solid: true, transparent: false, top: 0xff0000, side: 0xff0000, bottom: 0xff0000 });
    h.world.restoreChunkEdits(2, 0, 2, [[3, stone], [4, mod], [5, mod]]);
    const session = new HostSession(h.game, 5, "Hôte");
    const [c, hostEnd] = memoryPair();
    session.addConnection(hostEnd);
    const req = new JoinRequest(c, "Zoé");
    const welcome = await req.ready;
    const cl = make();
    const client = req.attach(cl.game, welcome);
    let doneSkipped = -1;
    const live: string[] = [];
    client.onSyncDone = (n) => (doneSkipped = n);
    client.onEditSkipped = (name) => live.push(name);
    for (let i = 0; i < 1000 && !client.synced; i++) session.tick(0.02);
    expect(client.synced).toBe(true);
    expect(doneSkipped).toBe(2);
    expect(cl.world.getBlock(2 * 16 + 3, 0, 2 * 16)).toBe(stone);
    for (const x of [40, 41]) {
      h.world.setBlock(x, 70, 40, mod);
      session.onLocalEdit(x, 70, 40, mod);
    }
    for (let i = 0; i < 20; i++) session.tick(0.02);
    expect(live).toEqual(["zzmod:rubis"]); // une seule fois par nom
    expect(client.skippedEdits).toBe(4);
  });
});
