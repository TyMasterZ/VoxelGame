import type { Game } from "../game";
import { INVENTORY_SIZE, MAX_STACK, type SavedSlot } from "../inventory";
import type { ModRef } from "../modding/api";
import type { DayClock, SavedTime } from "../world/daycycle";
import type { World } from "../world/world";
import { ChunkBudget } from "../world/chunkBudget";
import { parseProfile, type WorldProfile } from "../world/profile";

export const SAVE_VERSION = 1;
/** Garde-fou à la lecture : une sauvegarde bien plus grande n'a pas pu être produite par le jeu. */
const MAX_EDITS = 5_000_000;

/** Sauvegarde d'une partie (solo ou hébergée) : seed + journal des modifications (par nom de bloc) + joueur local. */
export interface SaveData {
  version: typeof SAVE_VERSION;
  seed: number;
  savedAt: number;
  /** `up` : orientation du haut (planète) ; absent = +Y. */
  player: { x: number; y: number; z: number; yaw: number; pitch: number; up?: number };
  /** Nature du monde ; absente des sauvegardes antérieures aux planètes (= monde plat). */
  world?: WorldProfile;
  edits: [number, number, number, string][];
  mods: ModRef[];
  /** Absent des sauvegardes antérieures à l'inventaire. */
  inventory?: SavedSlot[];
  /** Heure du jour ; absente des sauvegardes antérieures au cycle jour/nuit. */
  time?: SavedTime;
}

export function createSave(world: World, game: Game, seed: number, mods: ModRef[], now = Date.now(), clock?: DayClock): SaveData {
  const p = game.player;
  const edits: SaveData["edits"] = [];
  for (const e of world.allEdits()) edits.push([e.x, e.y, e.z, world.registry.get(e.id).name]);
  return { version: SAVE_VERSION, seed, savedAt: now, player: { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, ...(p.upIndex !== 2 ? { up: p.upIndex } : {}) }, ...(world.profile.kind === "flat" ? {} : { world: world.profile }), edits, mods: mods.map((m) => ({ ...m })), inventory: game.inventory.toSaved(world.registry), ...(clock ? { time: clock.toSaved() } : {}) };
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && Math.abs(v) < 2 ** 30;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPos = (v: unknown): v is number => isNum(v) && Math.abs(v) <= 1_000_000;
const isAngle = (v: unknown): v is number => isNum(v) && Math.abs(v) <= 1e4;
const MAX_SAVED_MODS = 32;
/** Écart de phase du jour (0,05 ≈ 30 s) au-delà duquel l'heure est réécrite sans autre modification. */
const TIME_SAVE_STEP = 0.05;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Valide une sauvegarde lue du disque / importée (donnée non fiable). */
export function parseSave(raw: unknown): SaveData | null {
  if (!isRec(raw) || raw.version !== SAVE_VERSION || !isInt(raw.seed) || !isNum(raw.savedAt)) return null;
  const p = raw.player;
  if (!isRec(p) || !isPos(p.x) || !isPos(p.y) || !isPos(p.z) || !isAngle(p.yaw) || !isAngle(p.pitch)) return null;
  if (!Array.isArray(raw.edits) || raw.edits.length > MAX_EDITS || !Array.isArray(raw.mods) || raw.mods.length > MAX_SAVED_MODS) return null;
  const edits: SaveData["edits"] = [];
  for (const e of raw.edits) {
    if (!Array.isArray(e) || e.length !== 4 || !isInt(e[0]) || !isInt(e[1]) || !isInt(e[2]) || typeof e[3] !== "string" || e[3].length > 100) return null;
    edits.push([e[0], e[1], e[2], e[3]]);
  }
  const profile = parseProfile(raw.world);
  if (!profile) return null;
  if (p.up !== undefined && !(typeof p.up === "number" && Number.isInteger(p.up) && p.up >= 0 && p.up <= 5)) return null;
  const mods: ModRef[] = [];
  for (const m of raw.mods) {
    if (!isRec(m) || typeof m.id !== "string" || m.id.length > 64 || typeof m.version !== "string" || m.version.length > 32 || typeof m.hash !== "string" || m.hash.length > 128) return null;
    mods.push({ id: m.id, version: m.version, hash: m.hash });
  }
  let inventory: SavedSlot[] | undefined;
  if (raw.inventory !== undefined) {
    if (!Array.isArray(raw.inventory) || raw.inventory.length > INVENTORY_SIZE) return null;
    inventory = [];
    for (const s of raw.inventory) {
      if (s === null) inventory.push(null);
      else if (Array.isArray(s) && s.length === 2 && typeof s[0] === "string" && s[0].length <= 100 && isInt(s[1]) && s[1] >= 1 && s[1] <= MAX_STACK) inventory.push([s[0], s[1]]);
      else return null;
    }
  }
  let time: SavedTime | undefined;
  if (raw.time !== undefined) {
    const t = raw.time;
    if (!isRec(t) || !isNum(t.phase) || t.phase < 0 || t.phase > 1 || typeof t.frozen !== "boolean") return null;
    time = { phase: t.phase, frozen: t.frozen };
  }
  return { version: SAVE_VERSION, seed: raw.seed, savedAt: raw.savedAt, player: { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, ...(p.up !== undefined ? { up: p.up as number } : {}) }, ...(profile.kind === "flat" ? {} : { world: profile }), edits, mods, ...(inventory ? { inventory } : {}), ...(time ? { time } : {}) };
}

/** Rejoue la sauvegarde ; renvoie le nombre de modifications ignorées (bloc d'un mod absent, hors limites). */
export function applySave(world: World, game: Game, save: SaveData, clock?: DayClock): { skipped: number } {
  let skipped = 0;
  const budget = new ChunkBudget();
  for (const [x, y, z, name] of save.edits) {
    const id = world.registry.idOf(name);
    if (id === undefined || !world.contains(y) || !budget.allows(x, y, z)) skipped++;
    else world.setBlock(x, y, z, id);
  }
  const p = save.player;
  game.player.setUp(p.up ?? 2);
  game.player.setPosition(p.x, p.y, p.z);
  game.player.yaw = p.yaw;
  game.player.pitch = p.pitch;
  if (save.inventory) skipped += game.inventory.load(save.inventory, world.registry);
  if (save.time && clock) clock.load(save.time);
  return { skipped };
}

/** Texte du menu pour une sauvegarde : date et nombre de modifications. */
export const describeSave = (save: SaveData): string => `${new Date(save.savedAt).toLocaleString("fr-FR")} · ${save.edits.length} modification(s)`;

/** Les mods de la sauvegarde sont-ils exactement ceux qui sont actifs ? */
export function sameMods(a: ModRef[], b: ModRef[]): boolean {
  const key = (m: ModRef) => `${m.id}@${m.version}#${m.hash}`;
  const sa = a.map(key).sort();
  const sb = b.map(key).sort();
  return sa.length === sb.length && sa.every((k, i) => k === sb[i]);
}

/** Une sauvegarde existe mais n'est pas lisible (corrompue, ou écrite par une autre version du jeu). */
export class InvalidSaveError extends Error {
  constructor() {
    super("sauvegarde invalide ou écrite par une autre version du jeu");
    this.name = "InvalidSaveError";
  }
}

/** Annonce un échec de sauvegarde une seule fois par série d'échecs, puis le rétablissement. */
export class SaveErrorReporter {
  private failing = false;

  constructor(private notify: (text: string) => void) {}

  failed(e: unknown): void {
    console.warn("[save] échec de la sauvegarde", e);
    if (this.failing) return;
    this.failing = true;
    const why = e instanceof Error ? e.message : String(e);
    this.notify(`La sauvegarde automatique échoue (${why}). Votre progression n'est pas enregistrée ; nouvelle tentative toutes les 10 s.`);
  }

  saved(): void {
    if (!this.failing) return;
    this.failing = false;
    this.notify("Sauvegarde rétablie.");
  }
}

export interface SaveStorage {
  /** `null` : aucune sauvegarde. Lève `InvalidSaveError` si elle existe mais est illisible, ou l'erreur du stockage. */
  load(): Promise<SaveData | null>;
  save(data: SaveData): Promise<void>;
  clear(): Promise<void>;
}

export class MemorySaveStorage implements SaveStorage {
  private data: SaveData | null = null;
  async load() {
    if (!this.data) return null;
    const save = parseSave(structuredClone(this.data));
    if (!save) throw new InvalidSaveError();
    return save;
  }
  async save(data: SaveData) {
    this.data = structuredClone(data);
  }
  async clear() {
    this.data = null;
  }
}

const DB_NAME = "agaf-saves";
const STORE = "saves";
/** Emplacements de sauvegarde : une partie solo et une partie hébergée. */
export type SaveSlot = "solo" | "host";

const wrap = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB : erreur"));
  });

/** Un emplacement de sauvegarde dans IndexedDB. */
export class IdbSaveStorage implements SaveStorage {
  private db: Promise<IDBDatabase> | null = null;

  constructor(private slot: SaveSlot = "solo") {}

  private store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    this.db ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB indisponible"));
      req.onblocked = () => reject(new Error("IndexedDB bloquée par un autre onglet"));
    });
    // Un échec d'ouverture ne doit pas être gardé : la prochaine opération réessaie.
    this.db.catch(() => {
      this.db = null;
    });
    return this.db.then((db) => db.transaction(STORE, mode).objectStore(STORE));
  }

  async load() {
    const raw = await wrap((await this.store("readonly")).get(this.slot));
    if (raw === undefined) return null;
    const save = parseSave(raw);
    if (!save) throw new InvalidSaveError();
    return save;
  }
  async save(data: SaveData) {
    await wrap((await this.store("readwrite")).put(data, this.slot));
  }
  async clear() {
    await wrap((await this.store("readwrite")).delete(this.slot));
  }
}

/** Enregistre la partie quand le monde a changé, à intervalle régulier, et à la demande. */
export class AutoSaver {
  private elapsed = 0;
  private savedRevision: number;
  private savedTime: SavedTime | null;
  private writing = false;

  constructor(
    private world: World,
    private game: Game,
    private seed: number,
    private mods: ModRef[],
    private storage: SaveStorage,
    private intervalSec = 10,
    private onError: (e: unknown) => void = () => {},
    private onSaved: () => void = () => {},
    private clock?: DayClock,
  ) {
    this.savedRevision = world.revision;
    this.savedTime = clock ? clock.toSaved() : null;
  }

  /** L'heure a assez avancé (≈ 30 s de jeu) ou a été changée à la main : elle vaut une écriture même sans modification de bloc. */
  private timeChanged(): boolean {
    if (!this.clock || !this.savedTime) return false;
    const now = this.clock.toSaved();
    if (now.frozen !== this.savedTime.frozen) return true;
    const d = Math.abs(now.phase - this.savedTime.phase);
    return Math.min(d, 1 - d) >= TIME_SAVE_STEP;
  }

  tick(dt: number): void {
    this.elapsed += dt;
    if (this.elapsed < this.intervalSec) return;
    this.elapsed = 0;
    if (this.world.revision !== this.savedRevision || this.timeChanged()) void this.flush();
  }

  /** Écrit maintenant (sans attendre l'intervalle). */
  async flush(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    const revision = this.world.revision;
    const time = this.clock ? this.clock.toSaved() : null;
    try {
      await this.storage.save(createSave(this.world, this.game, this.seed, this.mods, Date.now(), this.clock));
      this.savedRevision = revision;
      this.savedTime = time;
      this.onSaved();
    } catch (e) {
      this.onError(e);
    } finally {
      this.writing = false;
    }
  }
}
