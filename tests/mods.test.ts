import { exampleModFiles } from "./helpers/example";
import { describe, expect, test, vi } from "vitest";
import { Game } from "../src/game";
import { ModManager } from "../src/modding/manager";
import { normalizeFiles, parseModPackage } from "../src/modding/package";
import { createModServices, bindModEvents } from "../src/modding/services";
import { MemoryModStorage } from "../src/modding/storage";
import { JoinRequest } from "../src/net/client";
import { HostSession } from "../src/net/host";
import { SoloSession } from "../src/net/session";
import { memoryPair } from "../src/net/transport";
import { AIR, createDefaultRegistry } from "../src/world/blocks";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";
import { evalModule, fakeWorkers, flush } from "./helpers/fakeWorkers";

const mj = (o: Record<string, unknown>) => JSON.stringify({ id: "demo", name: "Demo", version: "1.0.0", apiVersion: 1, ...o });
const dataMod = (id: string, extra: Record<string, string> = {}, manifest: Record<string, unknown> = {}) =>
  new Map<string, string>([["mod.json", mj({ id, name: id, ...manifest })], ...Object.entries(extra)]);
const blocksJson = (...names: string[]) => JSON.stringify({ blocks: names.map((name, i) => ({ name, top: 0x100000 + i })) });
const scriptMod = (id: string, key: string, manifest: Record<string, unknown> = {}) =>
  dataMod(id, { "main.js": key }, manifest);

function newManager(modules: Record<string, { default?: unknown }> = {}, storage = new MemoryModStorage()) {
  const w = fakeWorkers(modules);
  const log = vi.fn();
  return { manager: new ModManager(storage, { createWorker: w.createWorker, log }), storage, w, log };
}

/** Installe puis active (les mods à script arrivent désactivés). */
async function add(m: ModManager, files: Map<string, string>) {
  const r = await m.install(files);
  if (!r.ok) throw new Error(r.error);
  await m.setEnabled(r.id, true);
  return r.id;
}

describe("mod exemple (sur disque)", () => {
  const files = exampleModFiles();

  test("est un mod valide", () => {
    const r = parseModPackage(normalizeFiles(files));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.pkg.manifest.id).toBe("exemple");
      expect(r.pkg.blocks.map((b) => b.name)).toEqual(["rubis"]);
      expect(r.pkg.ores).toHaveLength(1);
      expect(r.pkg.mainSource).toContain("export default function init");
    }
  });
});

describe("ModManager : cycle de vie", () => {
  test("installation, persistance, activation, suppression", async () => {
    const { manager, storage } = newManager();
    expect(await manager.install(dataMod("rubis", { "blocks.json": blocksJson("a") }))).toEqual({ ok: true, id: "rubis" });
    expect(manager.list()[0]).toMatchObject({ id: "rubis", enabled: true, scripted: false, blockCount: 1 });

    // un mod à script n'est jamais activé sans geste explicite
    await manager.install(scriptMod("magie", "x"));
    expect(manager.list().find((m) => m.id === "magie")).toMatchObject({ enabled: false, scripted: true });

    // persistance : un autre gestionnaire relit le même stockage
    const second = new ModManager(storage, { createWorker: fakeWorkers({}).createWorker });
    await second.load();
    expect(second.list().map((m) => m.id)).toEqual(["magie", "rubis"]);
    await second.setEnabled("magie", true);
    await second.load();
    expect(second.list().find((m) => m.id === "magie")!.enabled).toBe(true);

    await second.remove("rubis");
    await second.load();
    expect(second.list().map((m) => m.id)).toEqual(["magie"]);
  });

  test("refuse un dossier invalide sans rien installer", async () => {
    const { manager } = newManager();
    const r = await manager.install(new Map([["a/mod.json", "{pas du json"]]));
    expect(r.ok).toBe(false);
    expect(manager.list()).toEqual([]);
  });

  test("un mod corrompu en stockage est signalé sans bloquer les autres", async () => {
    const storage = new MemoryModStorage();
    await storage.put({ id: "casse", enabled: true, files: { "mod.json": "{" } });
    const { manager } = newManager({}, storage);
    await manager.install(dataMod("sain"));
    await manager.load();
    const list = manager.list();
    expect(list.find((m) => m.id === "casse")!.error).toContain("JSON invalide");
    expect(list.find((m) => m.id === "sain")!.error).toBeUndefined();
    expect((await manager.prepare()).packages.map((p) => p.manifest.id)).toEqual(["sain"]);
  });

  test("réinstaller remplace le contenu et garde l'état d'activation", async () => {
    const { manager } = newManager();
    await manager.install(dataMod("rubis"));
    await manager.setEnabled("rubis", false);
    await manager.install(dataMod("rubis", { "blocks.json": blocksJson("nouveau") }, { version: "1.1.0" }));
    expect(manager.list()[0]).toMatchObject({ version: "1.1.0", enabled: false, blockCount: 1 });
  });
});

describe("prepare : blocs et minerais", () => {
  test("blocs namespacés, dans l'ordre des dépendances", async () => {
    const { manager } = newManager();
    await add(manager, dataMod("zz", { "blocks.json": blocksJson("z1") }, { dependencies: ["aa"] }));
    await add(manager, dataMod("aa", { "blocks.json": blocksJson("a1", "a2") }));
    const active = await manager.prepare();
    expect(active.packages.map((p) => p.manifest.id)).toEqual(["aa", "zz"]);
    const reg = createDefaultRegistry();
    const base = reg.size;
    active.registerBlocks(reg);
    expect(reg.idOf("aa:a1")).toBe(base);
    expect(reg.idOf("aa:a2")).toBe(base + 1);
    expect(reg.idOf("zz:z1")).toBe(base + 2);
    expect(active.refs.map((r) => r.id)).toEqual(["aa", "zz"]);
    expect(active.runtime).toBeNull();
  });

  const oreMod = (extra: Record<string, unknown> = {}) =>
    dataMod("gem", {
      "blocks.json": blocksJson("rubis"),
      "worldgen.json": JSON.stringify({ ores: [{ block: "rubis", minY: 5, maxY: 15, chance: 0.01, ...extra }] }),
    });

  async function worldWith(seed: number, withMod: boolean) {
    const { manager } = newManager();
    if (withMod) await add(manager, oreMod());
    const active = await manager.prepare();
    const reg = createDefaultRegistry();
    active.registerBlocks(reg);
    const world = new World(reg, createGenerator(seed, reg, active.oreRules(reg)));
    return { world, reg };
  }

  test("les minerais apparaissent dans la plage, sur de la pierre, à peu près à la bonne fréquence", async () => {
    const { world, reg } = await worldWith(99, true);
    const rubis = reg.require("gem:rubis");
    let count = 0;
    let stoneCandidates = 0;
    const stone = reg.require("base:stone");
    for (let x = 0; x < 64; x++) {
      for (let z = 0; z < 64; z++) {
        for (let y = 0; y < 64; y++) {
          const id = world.getBlock(x, y, z);
          if (id === rubis) {
            count++;
            expect(y).toBeGreaterThanOrEqual(5);
            expect(y).toBeLessThanOrEqual(15);
          }
          if (y >= 5 && y <= 15 && (id === stone || id === rubis)) stoneCandidates++;
        }
      }
    }
    expect(count).toBeGreaterThan(0);
    expect(count / stoneCandidates).toBeGreaterThan(0.006);
    expect(count / stoneCandidates).toBeLessThan(0.015);
  });

  test("déterministe ; sans le mod, aucun minerai et le reste du terrain est identique", async () => {
    const a = await worldWith(7, true);
    const b = await worldWith(7, true);
    const plain = await worldWith(7, false);
    const rubisA = a.reg.require("gem:rubis");
    let same = true;
    let diff = 0;
    for (let x = 0; x < 20; x++) for (let z = 0; z < 20; z++) for (let y = 0; y < 40; y++) {
      const va = a.world.getBlock(x, y, z);
      if (va !== b.world.getBlock(x, y, z)) same = false;
      if (va === rubisA) diff++;
      else expect(va).toBe(plain.world.getBlock(x, y, z)); // hors minerai : identique
    }
    expect(same).toBe(true);
    expect(diff).toBeGreaterThan(0);
  });

  test("minerai vers un bloc inexistant : le mod est écarté, pas le jeu", async () => {
    const { manager } = newManager();
    await add(manager, dataMod("bad", { "worldgen.json": JSON.stringify({ ores: [{ block: "ghost:rock", minY: 1, maxY: 5, chance: 0.1 }] }) }));
    await add(manager, dataMod("ok"));
    const active = await manager.prepare();
    expect(active.packages.map((p) => p.manifest.id)).toEqual(["ok"]);
    expect(active.failures).toEqual([{ id: "bad", error: expect.stringContaining("ghost:rock") }]);
  });

  test("aucun plafond de blocs : quatre mods de 300 blocs sont tous actifs (au-delà de 256 ids)", async () => {
    const { manager } = newManager();
    const names = (p: string) => Array.from({ length: 300 }, (_, i) => `${p}${i}`);
    for (const id of ["m1", "m2", "m3", "m4"]) await add(manager, dataMod(id, { "blocks.json": blocksJson(...names("b")) }));
    const active = await manager.prepare();
    expect(active.packages.map((p) => p.manifest.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(active.failures).toEqual([]);
    const reg = createDefaultRegistry();
    active.registerBlocks(reg);
    expect(reg.size).toBeGreaterThan(1200);
    expect(reg.idOf("m4:b299")).toBe(reg.size - 1);
  });

  test("mods désactivés ignorés ; dépendance manquante signalée", async () => {
    const { manager } = newManager();
    await add(manager, dataMod("needs", {}, { dependencies: ["absent"] }));
    await add(manager, dataMod("off"));
    await manager.setEnabled("off", false);
    const active = await manager.prepare();
    expect(active.packages).toEqual([]);
    expect(active.failures).toEqual([{ id: "needs", error: expect.stringContaining("absent") }]);
  });
});

describe("prepare : cohérence avec l'hôte", () => {
  async function host() {
    const h = newManager();
    await add(h.manager, dataMod("aa", { "blocks.json": blocksJson("x") }));
    await add(h.manager, dataMod("bb", { "blocks.json": blocksJson("y") }, { dependencies: ["aa"] }));
    return { h, refs: (await h.manager.prepare()).refs };
  }

  test("mêmes mods → ensemble identique, ordre de l'hôte conservé", async () => {
    const { refs } = await host();
    const c = newManager();
    await add(c.manager, dataMod("bb", { "blocks.json": blocksJson("y") }, { dependencies: ["aa"] }));
    await add(c.manager, dataMod("aa", { "blocks.json": blocksJson("x") }));
    await add(c.manager, dataMod("extra")); // activé chez le client mais absent chez l'hôte : ignoré
    expect((await c.manager.prepare(refs)).refs).toEqual(refs);
  });

  test("hôte sans mod : le client joue sans aucun mod, même s'il en a d'activés", async () => {
    const c = newManager();
    await add(c.manager, dataMod("extra"));
    expect((await c.manager.prepare([])).packages).toEqual([]);
  });

  test("mod manquant ou différent : message explicite listant tout", async () => {
    const { refs } = await host();
    const c = newManager();
    await add(c.manager, dataMod("aa", { "blocks.json": blocksJson("autre") })); // même version, contenu différent
    await expect(c.manager.prepare(refs)).rejects.toThrow(/« aa » 1\.0\.0 \(vous avez 1\.0\.0, contenu différent\).*« bb » 1\.0\.0 \(non installé\)/);
    const old = newManager();
    await add(old.manager, dataMod("aa", { "blocks.json": blocksJson("x") }, { version: "0.9.0" }));
    await expect(old.manager.prepare([refs[0]!])).rejects.toThrow("vous avez 0.9.0");
  });

  test("un script requis qui ne démarre pas : refus explicite", async () => {
    const good = newManager({ s: { default: () => {} } });
    await add(good.manager, scriptMod("scr", "s"));
    const refs = (await good.manager.prepare()).refs;
    const bad = newManager({ s: { default: () => { throw new Error("explose"); } } });
    await add(bad.manager, scriptMod("scr", "s"));
    await expect(bad.manager.prepare(refs)).rejects.toThrow(/« scr » ne peut pas être chargé.*explose/);
  });
});

describe("mods à script", () => {
  test("blocs déclarés par script enregistrés ; échec d'un script écarte le mod et ses dépendants", async () => {
    const { manager, w } = newManager({
      ok: { default: (api: { registerBlock: (d: unknown) => void }) => api.registerBlock({ name: "or", top: "#ffcc00" }) },
      boom: { default: () => { throw new Error("pan"); } },
    });
    await add(manager, scriptMod("bon", "ok"));
    await add(manager, scriptMod("mauvais", "boom"));
    await add(manager, dataMod("fils", {}, { dependencies: ["mauvais"] }));
    const active = await manager.prepare();
    expect(active.packages.map((p) => p.manifest.id)).toEqual(["bon"]);
    expect(active.failures.map((f) => f.id).sort()).toEqual(["fils", "mauvais"]);
    expect(active.failures.find((f) => f.id === "mauvais")!.error).toContain("pan");
    const reg = createDefaultRegistry();
    active.registerBlocks(reg);
    expect(reg.idOf("bon:or")).toBeDefined();
    expect(active.runtime!.count).toBe(1);
    expect(w.created.filter((c) => c.terminated)).toHaveLength(1); // le worker du mod fautif est arrêté
    active.dispose();
    expect(w.created.every((c) => c.terminated)).toBe(true);
  });
});

describe("mod exemple de bout en bout", () => {
  const exampleFiles = exampleModFiles();

  async function boot() {
    const w = fakeWorkers(evalModule);
    const manager = new ModManager(new MemoryModStorage(), { createWorker: w.createWorker });
    await add(manager, exampleFiles);
    const active = await manager.prepare();
    const registry = createDefaultRegistry();
    active.registerBlocks(registry);
    const world = new World(registry, createGenerator(31, registry, active.oreRules(registry)));
    const game = new Game(world);
    const session = new SoloSession("Zoé");
    const hud = new Map<string, string | null>();
    const said: [string, string][] = [];
    const say = (from: string, text: string) => said.push([from, text]);
    const runtime = active.runtime!;
    runtime.attach(createModServices({ game, session, say, setHud: (m, id, t) => void hud.set(`${m}/${id}`, t) }));
    bindModEvents(runtime, game, session);
    return { active, registry, world, game, session, runtime, hud, said, say };
  }

  test("enregistre les blocs de données et de script, et la commande /tour", async () => {
    const { registry, runtime } = await boot();
    expect(registry.idOf("exemple:rubis")).toBeDefined();
    expect(registry.idOf("exemple:or")).toBeDefined();
    expect(runtime.commandList().map((c) => c.name)).toEqual(["tour"]);
  });

  test("/tour bâtit une tour d'or à côté du joueur", async () => {
    const { world, registry, game, runtime, said, say } = await boot();
    await runtime.handleChat({ id: 0, name: "Zoé" }, "/tour 4", say);
    const or = registry.require("exemple:or");
    const x = Math.floor(game.player.x) + 2;
    const y0 = Math.floor(game.player.y);
    const z = Math.floor(game.player.z);
    for (let i = 0; i < 4; i++) expect(world.getBlock(x, y0 + i, z)).toBe(or);
    expect(world.getBlock(x, y0 + 4, z)).toBe(AIR);
    expect(said).toEqual([["exemple", "Zoé a bâti une tour de 4 blocs d'or !"]]);
  });

  test("/tour : hauteur bornée, argument absurde ramené à une valeur valide", async () => {
    const { world, registry, game, runtime, say } = await boot();
    await runtime.handleChat({ id: 0, name: "Zoé" }, "/tour 9999", say);
    const or = registry.require("exemple:or");
    const x = Math.floor(game.player.x) + 2;
    const y0 = Math.floor(game.player.y);
    expect(world.getBlock(x, y0 + 19, 0)).toBe(or);
    expect(world.getBlock(x, y0 + 20, 0)).toBe(AIR);
  });

  test("casser un rubis met à jour le HUD du mod", async () => {
    const { world, registry, hud } = await boot();
    const rubis = registry.require("exemple:rubis");
    world.setBlock(3, 40, 3, rubis);
    world.setBlock(3, 40, 3, AIR);
    world.setBlock(4, 40, 3, rubis);
    world.setBlock(4, 40, 3, AIR);
    await flush();
    expect(hud.get("exemple/rubis")).toBe("Rubis cassés : 2");
  });

  test("services : le bloc d'eau de niveau 0, réservé au dessin, est refusé", () => {
    const registry = createDefaultRegistry();
    const game = new Game(new World(registry, () => {}));
    const session = { mode: "solo", onLocalEdit: () => {} } as never;
    const s = createModServices({ game, session, say: () => {}, setHud: () => {} });
    game.world.getChunk(0, 0, 0);
    expect(s.setBlock(1, 1, 1, "base:water_0")).toBe(false);
    expect(s.setBlock(1, 1, 1, "base:water_8")).toBe(true);
  });

  test("services : accès limités aux chunks chargés, blocs inconnus refusés", async () => {
    const { world, game, session } = await boot();
    const s = createModServices({ game, session, say: () => {}, setHud: () => {} });
    world.getChunk(0, 0, 0); // le rendu charge les chunks proches ; ici on le fait à la main
    expect(s.getBlock(0, 0, 0)).toBe("base:stone");
    expect(s.getBlock(100_000, 5, 100_000)).toBeNull(); // chunk non chargé
    expect(s.getBlock(0, 999, 0)).toBeNull();
    expect(s.setBlock(100_000, 5, 100_000, "base:stone")).toBe(false);
    expect(world.hasChunk(Math.floor(100_000 / 16), 0, Math.floor(100_000 / 16))).toBe(false); // rien n'a été généré
    expect(s.setBlock(0, 30, 0, "mod:inconnu")).toBe(false);
    expect(s.setBlock(0, 30, 0, "base:stone")).toBe(true);
    expect(s.isHost).toBe(true);
    expect(s.players()).toEqual([{ id: 0, name: "Zoé", x: game.player.x, y: game.player.y, z: game.player.z }]);
  });
});

describe("mods en multijoueur", () => {
  test("l'hôte annonce ses mods ; une modification de script est répercutée chez le client", async () => {
    const w = fakeWorkers(evalModule);
    const manager = new ModManager(new MemoryModStorage(), { createWorker: w.createWorker });
    await add(manager, exampleModFiles());
    const active = await manager.prepare();

    const hostReg = createDefaultRegistry();
    active.registerBlocks(hostReg);
    const hostWorld = new World(hostReg, createGenerator(5, hostReg, active.oreRules(hostReg)));
    const hostGame = new Game(hostWorld);
    const host = new HostSession(hostGame, 5, "Hôte", active.refs);
    const hostSay = (from: string, text: string) => host.say(from, text);
    host.onChatRequest = (p, text) => void active.runtime!.handleChat(p, text, hostSay);
    active.runtime!.attach(createModServices({ game: hostGame, session: host, say: hostSay, setHud: () => {} }));

    // Le client a les mêmes mods (installés chez lui) : il charge exactement la liste de l'hôte.
    const clientMgr = new ModManager(new MemoryModStorage(), { createWorker: fakeWorkers(evalModule).createWorker });
    await add(clientMgr, exampleModFiles());
    const [c, h] = memoryPair();
    host.addConnection(h);
    const req = new JoinRequest(c, "Zoé");
    const welcome = await req.ready;
    expect(welcome.mods).toEqual(active.refs);
    const clientActive = await clientMgr.prepare(welcome.mods);
    const clientReg = createDefaultRegistry();
    clientActive.registerBlocks(clientReg);
    const clientWorld = new World(clientReg, createGenerator(welcome.seed, clientReg, clientActive.oreRules(clientReg)));
    const clientGame = new Game(clientWorld);
    const client = req.attach(clientGame, welcome);
    for (let i = 0; i < 100000 && !client.synced; i++) host.tick(0.02);
    const clientChat: [string, string][] = [];
    client.onChatMessage = (f, t) => clientChat.push([f, t]);
    expect(client.skippedEdits).toBe(0);

    // Les deux mondes sont identiques grâce aux mêmes règles de génération.
    for (let i = 0; i < 400; i++) expect(clientWorld.getBlock(i % 20, 3 + (i % 15), (i * 7) % 20) === clientReg.idOf(hostReg.get(hostWorld.getBlock(i % 20, 3 + (i % 15), (i * 7) % 20)).name)).toBe(true);

    // Le client tape /tour : la commande s'exécute sur l'hôte, le résultat est visible partout.
    client.sendChat("/tour 3");
    await flush();
    await flush();
    const or = hostReg.require("exemple:or");
    const probe = hostGame.player;
    const x = Math.floor(probe.x) + 2;
    // la tour se construit à côté de la position de l'hôte-vue du joueur 1 (position de spawn du client)
    const colonne = [...Array(64).keys()].filter((y) => hostWorld.getBlock(Math.floor(0.5) + 2, y, 0) === or);
    expect(colonne.length).toBe(3);
    for (const y of colonne) expect(clientWorld.getBlock(2, y, 0)).toBe(clientReg.require("exemple:or"));
    expect(x).toBe(2);
    expect(clientChat.some(([, t]) => t.includes("a bâti une tour de 3 blocs"))).toBe(true);
  });
});
