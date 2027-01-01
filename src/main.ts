import { Game } from "./game";
import { type ActiveMods, ModManager } from "./modding/manager";
import { IdbModStorage, MemoryModStorage, type ModStorage } from "./modding/storage";
import { createSandboxWorker } from "./modding/workerFactory";
import { JoinRequest } from "./net/client";
import { HostSession } from "./net/host";
import { hostRoom, joinRoom } from "./net/peer";
import { createAtlas } from "./render/atlas";
import { SoloSession } from "./net/session";
import { AutoSaver, IdbSaveStorage, MemorySaveStorage, SaveErrorReporter, type SaveSlot, type SaveStorage, applySave, describeSave, loadEditsInto, sameMods } from "./save/save";
import { gameNotice, modLog, runGame } from "./run";
import { type MenuChoice, savedViewDistance, showMenu } from "./ui/menu";
import { showModsScreen } from "./ui/modsScreen";
import { createDefaultRegistry } from "./world/blocks";
import { World } from "./world/world";
import { createTerrain, type TerrainSpec } from "./world/terrain";
import { parseTestMap, type TestMap } from "./world/testMap";
import testMapFile from "./world/testMap.json";
import { Torus } from "./world/torus";
import { SAFE_FLOOR, SAFE_SIZE, torusSafeCube } from "./world/torusGen";
import { DEFAULT_FACE_CHUNKS, newProfile, parseProfile, type WorldProfile } from "./world/profile";

const MSG_KEY = "agaf.msg";
const params = new URLSearchParams(location.search);
const randomSeed = () => (Math.random() * 2 ** 31) | 0;
const chosenSeed = () => (params.has("seed") ? Number(params.get("seed")) | 0 : randomSeed());

/** Page ouverte par « Essayer » dans l'éditeur : le monde de test solo utilise le brouillon local (dev seulement). */
const tryDraft = import.meta.env.DEV && params.get("carte") === "brouillon";

/** Carte posée sur le monde de test : l'officielle, ou le brouillon de l'éditeur (jamais en multijoueur : les autres ne l'ont pas). */
async function loadTestMap(draft: boolean): Promise<TestMap> {
  if (!import.meta.env.DEV || !draft) return parseTestMap(testMapFile);
  const res = await fetch("/__carte");
  const data = (await res.json()) as { map?: unknown; error?: string };
  if (!res.ok) throw new Error(`Brouillon de la carte illisible : ${data.error ?? res.status}`);
  return parseTestMap(data.map);
}

/** Crée le monde : même registre (blocs des mods) et mêmes règles de génération chez tous les joueurs. */
async function createWorld(seed: number, active: ActiveMods, profile: WorldProfile, draft = false) {
  const registry = createDefaultRegistry();
  active.registerBlocks(registry);
  const ores = active.oreRules(registry).map(({ block, minY, maxY, chance }) => ({ block, minY, maxY, chance }));
  const terrain: TerrainSpec = { seed, profile, ores, ...(profile.kind === "test" ? { map: await loadTestMap(draft) } : {}) };
  const { generate, topology, openSources } = createTerrain(terrain, registry);
  const world = new World(registry, generate);
  world.profile = profile;
  world.topology = topology;
  world.openSources = openSources ?? null;
  world.wild = profile.kind !== "test";
  world.terrain = terrain;
  let game: Game;
  if (topology instanceof Torus) {
    game = new Game(world, topology.half + 0.5, topology.half + 0.5);
    const c = torusSafeCube(topology);
    const inner = SAFE_SIZE - 2;
    game.rescue = (x, y, z) => x >= c.x0 + 1 && x < c.x0 + 1 + inner && z >= c.z0 + 1 && z < c.z0 + 1 + inner && y >= SAFE_FLOOR + 1 && y < SAFE_FLOOR + 1 + inner;
  } else if (profile.kind === "test") {
    game = new Game(world, topology.half + 0.5, topology.half + 10.5); // à côté du bassin, pas dedans
  } else {
    const [x, z] = Game.dryNear(world, topology.half + 0.5, topology.half + 0.5);
    game = new Game(world, x, z);
  }
  const atlas = createAtlas(registry, active.textureData());
  const missing = await atlas.ready;
  if (missing.length > 0) console.warn("[textures] images illisibles :", missing.join(", "));
  return { world, game, atlas };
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

function openSaves(slot: SaveSlot): { storage: SaveStorage; warning?: string } {
  try {
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB indisponible");
    return { storage: new IdbSaveStorage(slot) };
  } catch {
    return { storage: new MemorySaveStorage(), warning: "Sauvegarde indisponible (IndexedDB) : la partie sera perdue à la fermeture de l'onglet." };
  }
}

const solo = openSaves("solo");
const host = openSaves("host");
const soloSaves = solo.storage;
const hostSaves = host.storage;
const { storage, warning } = await openStorage();
const manager = new ModManager(storage, { createWorker: createSandboxWorker, log: (m, l, t) => modLog.sink(m, l, t) });
let loadWarning = [warning, solo.warning].filter(Boolean).join(" ") || undefined;
try {
  await manager.load();
} catch (e) {
  loadWarning = `Lecture des mods impossible : ${e instanceof Error ? e.message : String(e)}`;
}

// Un échec d'écriture est annoncé au joueur une fois par série (le chat existe une fois la partie lancée).
const saveReporter = new SaveErrorReporter((text) => gameNotice.sink(text));
const saveError = (e: unknown) => saveReporter.failed(e);
const saveOk = () => saveReporter.saved();

/** Recharge une sauvegarde : monde, mods actifs et avertissements (mods différents, blocs inconnus). */
async function restore(storage: SaveStorage) {
  const save = await storage.load(); // lève si la sauvegarde est illisible, avec la raison
  if (!save) throw new Error("Aucune sauvegarde à reprendre");
  if (!save.world) throw new Error("Cette sauvegarde vient de l'ancien monde infini, qui n'existe plus : lancez une nouvelle partie.");
  const active = await manager.prepare();
  const { world, game, atlas } = await createWorld(save.seed, active, save.world, tryDraft && storage === soloSaves);
  const meta = applySave(world, game, save);
  const rest = await loadEditsInto(world, storage); // journal enregistré par chunk, sans limite
  const skipped = meta.skipped + rest.skipped;
  const notices = noticesOf(active);
  if (!sameMods(save.mods, active.refs)) notices.push("Les mods actifs ne sont pas ceux de la sauvegarde : certains blocs peuvent manquer.");
  if (skipped > 0) notices.push(`${skipped} modification(s) ignorée(s) (bloc inconnu).`);
  return { save, active, world, game, atlas, notices, legacy: save.version === 1 };
}

/** Démarre la partie choisie ; renvoie un message d'erreur pour rester dans le menu. */
async function start(choice: MenuChoice): Promise<string | null> {
  const name = choice.name || "Joueur";

  if (choice.kind === "solo") {
    const active = await manager.prepare();
    const seed = chosenSeed();
    const { world, game, atlas } = await createWorld(seed, active, choice.profile, tryDraft);
    await soloSaves.clear().catch((e) => console.warn("[save] ancienne sauvegarde non effacée", e));
    const session = new SoloSession(name);
    const saver = new AutoSaver(world, game, seed, active.refs, soloSaves, 10, saveError, saveOk, session.clock);
    runGame({ atlas, world, game, session, seed, active, notices: noticesOf(active), viewDistance: savedViewDistance(), saver });
    void saver.flush();
    return null;
  }

  if (choice.kind === "continue") {
    const r = await restore(soloSaves);
    const session = new SoloSession(name);
    if (r.save.time) session.clock.load(r.save.time);
    const saver = new AutoSaver(r.world, r.game, r.save.seed, r.active.refs, soloSaves, 10, saveError, saveOk, session.clock);
    if (r.legacy) void saver.flush(); // migration d'une ancienne sauvegarde vers le format par chunk
    runGame({ atlas: r.atlas, world: r.world, game: r.game, session, seed: r.save.seed, active: r.active, notices: r.notices, viewDistance: savedViewDistance(), saver });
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
    const { world, game, atlas } = r ?? (await createWorld(seed, active, (choice as Extract<MenuChoice, { kind: "host" }>).profile));
    if (!r) await hostSaves.clear().catch((e) => console.warn("[save] ancienne sauvegarde non effacée", e));
    const session = new HostSession(game, seed, name, active.refs);
    if (r?.save.time) session.clock.load(r.save.time);
    const saver = new AutoSaver(world, game, seed, active.refs, hostSaves, 10, saveError, saveOk, session.clock);
    if (r?.legacy) void saver.flush();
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
    if (!welcome.world) throw new Error("L'hôte utilise un monde non pris en charge");
    const { world, game, atlas } = await createWorld(welcome.seed, active, welcome.world);
    const session = request.attach(game, welcome);
    session.onClosed((reason) => {
      sessionStorage.setItem(MSG_KEY, reason);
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
  const kind = params.get("world") === "torus" ? "torus" : params.get("world") === "test" ? "test" : "bounded";
  const profile = parseProfile(newProfile(kind, Number(params.get("size") ?? DEFAULT_FACE_CHUNKS))) ?? newProfile("bounded", DEFAULT_FACE_CHUNKS);
  const choice: MenuChoice =
    mode === "host" ? { kind: "host", name, profile } : mode === "host-continue" ? { kind: "continue-host", name } : { kind: "join", name, code: params.get("code") ?? "" };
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
  // Une sauvegarde illisible n'est plus confondue avec l'absence de sauvegarde : on le dit au joueur.
  const read = async (s: SaveStorage, label: string) => {
    try {
      return { save: await s.load() };
    } catch (e) {
      console.warn(`[save] lecture de la sauvegarde ${label} impossible`, e);
      return { save: null, problem: `Sauvegarde ${label} inutilisable (${e instanceof Error ? e.message : String(e)}) : une nouvelle partie la remplacera.` };
    }
  };
  const [soloRead, hostRead] = await Promise.all([read(soloSaves, "solo"), read(hostSaves, "hébergée")]);
  const menuNotice = [notice, soloRead.problem, hostRead.problem].filter(Boolean).join(" ") || undefined;
  void showMenu(start, menuNotice, {
    onMods: () => showModsScreen(manager, () => {}),
    save: soloRead.save ? describeSave(soloRead.save) : undefined,
    hostSave: hostRead.save ? describeSave(hostRead.save) : undefined,
  });
} else if ((window as unknown as { __agafError?: string }).__agafError) {
  void showMenu(start, (window as unknown as { __agafError?: string }).__agafError);
}
