import { Game } from "./game";
import { type ActiveMods, ModManager } from "./modding/manager";
import { IdbModStorage, MemoryModStorage, type ModStorage } from "./modding/storage";
import { createSandboxWorker } from "./modding/workerFactory";
import { JoinRequest } from "./net/client";
import { HostSession } from "./net/host";
import { hostRoom, joinRoom } from "./net/peer";
import { createAtlas } from "./render/atlas";
import { SoloSession } from "./net/session";
import { AutoSaver, IdbSaveStorage, MemorySaveStorage, type SaveStorage, applySave, sameMods } from "./save/save";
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

function openSaves(): SaveStorage {
  try {
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB indisponible");
    return new IdbSaveStorage();
  } catch {
    return new MemorySaveStorage();
  }
}

const saves = openSaves();
const { storage, warning } = await openStorage();
const manager = new ModManager(storage, { createWorker: createSandboxWorker, log: (m, l, t) => modLog.sink(m, l, t) });
let loadWarning = warning;
try {
  await manager.load();
} catch (e) {
  loadWarning = `Lecture des mods impossible : ${e instanceof Error ? e.message : String(e)}`;
}

const saveError = (e: unknown) => console.warn("[save] échec de la sauvegarde", e);

/** Démarre la partie choisie ; renvoie un message d'erreur pour rester dans le menu. */
async function start(choice: MenuChoice): Promise<string | null> {
  const name = choice.name || "Joueur";

  if (choice.kind === "solo") {
    const active = await manager.prepare();
    const seed = chosenSeed();
    const { world, game, atlas } = await createWorld(seed, active);
    await saves.clear().catch(() => {});
    const saver = new AutoSaver(world, game, seed, active.refs, saves, 10, saveError);
    runGame({ atlas, world, game, session: new SoloSession(name), seed, active, notices: noticesOf(active), viewDistance: savedViewDistance(), saver });
    void saver.flush();
    return null;
  }

  if (choice.kind === "continue") {
    const save = await saves.load().catch(() => null);
    if (!save) return "Sauvegarde introuvable ou illisible";
    const active = await manager.prepare();
    const { world, game, atlas } = await createWorld(save.seed, active);
    const { skipped } = applySave(world, game, save);
    const notices = noticesOf(active);
    if (!sameMods(save.mods, active.refs)) notices.push("Les mods actifs ne sont pas ceux de la sauvegarde : certains blocs peuvent manquer.");
    if (skipped > 0) notices.push(`${skipped} modification(s) ignorée(s) (bloc inconnu).`);
    const saver = new AutoSaver(world, game, save.seed, active.refs, saves, 10, saveError);
    runGame({ atlas, world, game, session: new SoloSession(name), seed: save.seed, active, notices, viewDistance: savedViewDistance(), saver });
    return null;
  }

  if (choice.kind === "host") {
    const active = await manager.prepare();
    let room;
    try {
      room = await hostRoom();
    } catch (e) {
      active.dispose();
      throw e;
    }
    const seed = chosenSeed();
    const { world, game, atlas } = await createWorld(seed, active);
    const session = new HostSession(game, seed, name, active.refs);
    room.onConnection((conn) => session.addConnection(conn));
    const hosted = room;
    runGame({ atlas, world, game, session, seed, active, notices: noticesOf(active), viewDistance: savedViewDistance(), roomCode: hosted.code, cleanup: () => hosted.close() });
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
/** Démarrage sans interface (simulation, tests) : ?autostart=host | ?autostart=join&code=ABC123[&name=..]. */
async function autostart(): Promise<boolean> {
  const mode = params.get("autostart");
  if (!mode || import.meta.env.VITE_SIM !== "true") return false;
  const name = params.get("name") ?? "Bot";
  const err =
    mode === "host"
      ? await start({ kind: "host", name })
      : await start({ kind: "join", name, code: params.get("code") ?? "" });
  if (err) (window as unknown as { __agafError?: string }).__agafError = err;
  return true;
}

if (notice || !(await autostart())) {
  const existing = await saves.load().catch(() => null);
  const saveInfo = existing ? `${new Date(existing.savedAt).toLocaleString("fr-FR")} · ${existing.edits.length} modification(s)` : undefined;
  void showMenu(start, notice ?? undefined, { onMods: () => showModsScreen(manager, () => {}), save: saveInfo });
} else if ((window as unknown as { __agafError?: string }).__agafError) {
  void showMenu(start, (window as unknown as { __agafError?: string }).__agafError);
}
