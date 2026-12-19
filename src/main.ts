import { Game } from "./game";
import { type ActiveMods, ModManager } from "./modding/manager";
import { IdbModStorage, MemoryModStorage, type ModStorage } from "./modding/storage";
import { createSandboxWorker } from "./modding/workerFactory";
import { JoinRequest } from "./net/client";
import { HostSession } from "./net/host";
import { hostRoom, joinRoom } from "./net/peer";
import { createAtlas } from "./render/atlas";
import { SoloSession } from "./net/session";
import { AutoSaver, IdbSaveStorage, MemorySaveStorage, type SaveSlot, type SaveStorage, applySave, describeSave, sameMods } from "./save/save";
import { modLog, runGame } from "./run";
import { type MenuChoice, savedViewDistance, showMenu } from "./ui/menu";
import { showModsScreen } from "./ui/modsScreen";
import { createDefaultRegistry } from "./world/blocks";
import { World } from "./world/world";
import { createGenerator } from "./world/worldgen";

const MSG_KEY = "agaf.msg";
const params = new URLSearchParams(location.search);
const randomSeed = () => (Math.random() * 2 ** 31) | 0;
const chosenSeed = () => (params.has("seed") ? Number(params.get("seed")) | 0 : randomSeed());

/** Crée le monde : même registre (blocs des mods) et mêmes règles de génération chez tous les joueurs. */
async function createWorld(seed: number, active: ActiveMods) {
  const registry = createDefaultRegistry();
  active.registerBlocks(registry);
  const world = new World(registry, createGenerator(seed, registry, active.oreRules(registry)));
  const atlas = createAtlas(registry, active.textureData());
  const missing = await atlas.ready;
  if (missing.length > 0) console.warn("[textures] images illisibles :", missing.join(", "));
  return { world, game: new Game(world), atlas };
}

const noticesOf = (active: ActiveMods) => active.failures.map((f) => `Mod « ${f.id} » ignoré : ${f.error}`);

async function openStorage(): Promise<{ storage: ModStorage; warning?: string }> {
  try {
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB indisponible");
    return { storage: new IdbModStorage() };
  } catch {
    return { storage: new MemoryModStorage(), warning: "Stockage des mods indisponible : ils ne seront pas conservés." };
  }
}

function openSaves(slot: SaveSlot): SaveStorage {
  try {
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB indisponible");
    return new IdbSaveStorage(slot);
  } catch {
    return new MemorySaveStorage();
  }
}

const soloSaves = openSaves("solo");
const hostSaves = openSaves("host");
const { storage, warning } = await openStorage();
const manager = new ModManager(storage, { createWorker: createSandboxWorker, log: (m, l, t) => modLog.sink(m, l, t) });
let loadWarning = warning;
try {
  await manager.load();
} catch (e) {
  loadWarning = `Lecture des mods impossible : ${e instanceof Error ? e.message : String(e)}`;
}

const saveError = (e: unknown) => console.warn("[save] échec de la sauvegarde", e);

/** Recharge une sauvegarde : monde, mods actifs et avertissements (mods différents, blocs inconnus). */
async function restore(storage: SaveStorage) {
  const save = await storage.load().catch(() => null);
  if (!save) throw new Error("Sauvegarde introuvable ou illisible");
  const active = await manager.prepare();
  const { world, game, atlas } = await createWorld(save.seed, active);
  const { skipped } = applySave(world, game, save);
  const notices = noticesOf(active);
  if (!sameMods(save.mods, active.refs)) notices.push("Les mods actifs ne sont pas ceux de la sauvegarde : certains blocs peuvent manquer.");
  if (skipped > 0) notices.push(`${skipped} modification(s) ignorée(s) (bloc inconnu).`);
  return { save, active, world, game, atlas, notices };
}

/** Démarre la partie choisie ; renvoie un message d'erreur pour rester dans le menu. */
async function start(choice: MenuChoice): Promise<string | null> {
  const name = choice.name || "Joueur";

  if (choice.kind === "solo") {
    const active = await manager.prepare();
    const seed = chosenSeed();
    const { world, game, atlas } = await createWorld(seed, active);
    await soloSaves.clear().catch(() => {});
    const saver = new AutoSaver(world, game, seed, active.refs, soloSaves, 10, saveError);
    runGame({ atlas, world, game, session: new SoloSession(name), seed, active, notices: noticesOf(active), viewDistance: savedViewDistance(), saver });
    void saver.flush();
    return null;
  }

  if (choice.kind === "continue") {
    const r = await restore(soloSaves);
    const saver = new AutoSaver(r.world, r.game, r.save.seed, r.active.refs, soloSaves, 10, saveError);
    runGame({ atlas: r.atlas, world: r.world, game: r.game, session: new SoloSession(name), seed: r.save.seed, active: r.active, notices: r.notices, viewDistance: savedViewDistance(), saver });
    return null;
  }

  if (choice.kind === "host" || choice.kind === "continue-host") {
    // Nouvelle partie : monde neuf (l'ancienne sauvegarde est remplacée) ; sinon on reprend la sauvegarde.
    const r = choice.kind === "host" ? null : await restore(hostSaves);
    const active = r?.active ?? (await manager.prepare());
    let room;
    try {
      room = await hostRoom();
    } catch (e) {
      active.dispose();
      throw e;
    }
    const seed = r?.save.seed ?? chosenSeed();
    const { world, game, atlas } = r ?? (await createWorld(seed, active));
    if (!r) await hostSaves.clear().catch(() => {});
    const saver = new AutoSaver(world, game, seed, active.refs, hostSaves, 10, saveError);
    const session = new HostSession(game, seed, name, active.refs);
    room.onConnection((conn) => session.addConnection(conn));
    const hosted = room;
    runGame({ atlas, world, game, session, seed, active, notices: r?.notices ?? noticesOf(active), viewDistance: savedViewDistance(), roomCode: hosted.code, saver, cleanup: () => hosted.close() });
    void saver.flush();
    return null;
  }

  const joined = await joinRoom(choice.code);
  let active: ActiveMods | null = null;
  try {
    const request = new JoinRequest(joined.conn, name);
    const welcome = await request.ready;
    // L'hôte impose ses mods : on charge exactement cette liste ou on refuse avec la raison.
    active = await manager.prepare(welcome.mods);
    const { world, game, atlas } = await createWorld(welcome.seed, active);
    const session = request.attach(game, welcome);
    session.onClosed(() => {
      sessionStorage.setItem(MSG_KEY, "La partie a été fermée par l'hôte");
      location.reload();
    });
    runGame({ atlas, world, game, session, seed: welcome.seed, active, viewDistance: savedViewDistance(), cleanup: () => joined.peer.destroy() });
    return null;
  } catch (e) {
    active?.dispose();
    joined.conn.close();
    joined.peer.destroy();
    return e instanceof Error ? e.message : String(e);
  }
}

const notice = sessionStorage.getItem(MSG_KEY) ?? loadWarning;
sessionStorage.removeItem(MSG_KEY);
/** Démarrage sans interface (simulation, tests) : ?autostart=host | host-continue | join&code=ABC123 [&name=..]. */
async function autostart(): Promise<boolean> {
  const mode = params.get("autostart");
  if (!mode || import.meta.env.VITE_SIM !== "true") return false;
  const name = params.get("name") ?? "Bot";
  const choice: MenuChoice =
    mode === "host" ? { kind: "host", name } : mode === "host-continue" ? { kind: "continue-host", name } : { kind: "join", name, code: params.get("code") ?? "" };
  let err: string | null;
  try {
    err = await start(choice);
  } catch (e) {
    err = e instanceof Error ? e.message : String(e);
  }
  if (err) (window as unknown as { __agafError?: string }).__agafError = err;
  return true;
}

if (notice || !(await autostart())) {
  const [solo, host] = await Promise.all([soloSaves.load().catch(() => null), hostSaves.load().catch(() => null)]);
  void showMenu(start, notice ?? undefined, {
    onMods: () => showModsScreen(manager, () => {}),
    save: solo ? describeSave(solo) : undefined,
    hostSave: host ? describeSave(host) : undefined,
  });
} else if ((window as unknown as { __agafError?: string }).__agafError) {
  void showMenu(start, (window as unknown as { __agafError?: string }).__agafError);
}
