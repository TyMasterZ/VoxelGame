import type { Game } from "../game";
import { INVENTORY_SIZE, MAX_STACK, type SavedSlot } from "../inventory";
import type { ModRef } from "../modding/api";
import type { DayClock, SavedTime } from "../world/daycycle";
import { blockIndex, CHUNK_SIZE } from "../world/chunk";
import type { World } from "../world/world";
import { isOldRelief, parseProfile, type WorldProfile } from "../world/profile";

/** v2 : le journal des modifications est enregistré à part, un enregistrement par chunk (aucune limite de taille). v1 : journal dans le même enregistrement. */
export const SAVE_VERSION = 2;

/** Sauvegarde d'une partie (solo ou hébergée) : seed, joueur local, inventaire, heure ; le journal des modifications est à part (voir `SaveStorage`). */
export interface SaveData {
  version: 1 | typeof SAVE_VERSION;
  seed: number;
  savedAt: number;
  player: { x: number; y: number; z: number; yaw: number; pitch: number };
  /** Nature du monde ; absente des sauvegardes de l'ancien monde infini (qui n'existe plus). */
  world?: WorldProfile;
  /** Anciennes sauvegardes (v1) seulement : journal complet, migré à la première écriture. */
  edits?: [number, number, number, string][];
  mods: ModRef[];
  /** Absent des sauvegardes antérieures à l'inventaire. */
  inventory?: SavedSlot[];
  /** Heure du jour ; absente des sauvegardes antérieures au cycle jour/nuit. */
  time?: SavedTime;
}

export function createSave(world: World, game: Game, seed: number, mods: ModRef[], now = Date.now(), clock?: DayClock): SaveData {
  const p = game.player;
  return { version: SAVE_VERSION, seed, savedAt: now, player: { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch }, ...(world.profile ? { world: world.profile } : {}), mods: mods.map((m) => ({ ...m })), inventory: game.inventory.toSaved(world.registry), ...(clock ? { time: clock.toSaved() } : {}) };
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && Math.abs(v) < 2 ** 30;
/** Graine d'un monde : tout entier signé de 32 bits. Une limite plus basse refuserait des parties que le jeu crée lui-même. */
const isSeed = (v: unknown): v is number => typeof v === "number" && v === (v | 0);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPos = (v: unknown): v is number => isNum(v) && Math.abs(v) <= 1_000_000;
const isAngle = (v: unknown): v is number => isNum(v) && Math.abs(v) <= 1e4;
const MAX_SAVED_MODS = 32;
/** Écart de phase du jour (0,05 ≈ 30 s) au-delà duquel l'heure est réécrite sans autre modification. */
const TIME_SAVE_STEP = 0.05;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Valide une sauvegarde lue du disque / importée (donnée non fiable). */
export function parseSave(raw: unknown): SaveData | null {
  if (!isRec(raw) || (raw.version !== 1 && raw.version !== SAVE_VERSION) || !isSeed(raw.seed) || !isNum(raw.savedAt)) return null;
  const p = raw.player;
  if (!isRec(p) || !isPos(p.x) || !isPos(p.y) || !isPos(p.z) || !isAngle(p.yaw) || !isAngle(p.pitch)) return null;
  if (!Array.isArray(raw.mods) || raw.mods.length > MAX_SAVED_MODS) return null;
  let edits: NonNullable<SaveData["edits"]> | undefined;
  if (raw.version === 1) {
    if (!Array.isArray(raw.edits)) return null;
    edits = [];
    for (const e of raw.edits) {
      if (!Array.isArray(e) || e.length !== 4 || !isInt(e[0]) || !isInt(e[1]) || !isInt(e[2]) || typeof e[3] !== "string" || e[3].length > 100) return null;
      edits.push([e[0], e[1], e[2], e[3]]);
    }
  }
  // Absent des sauvegardes de l'ancien monde infini : lisible, mais le jeu refuse de la reprendre.
  const profile = raw.world === undefined ? undefined : parseProfile(raw.world);
  if (profile === null) return null;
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
  return { version: raw.version, seed: raw.seed, savedAt: raw.savedAt, player: { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch }, ...(profile ? { world: profile } : {}), ...(edits ? { edits } : {}), mods, ...(inventory ? { inventory } : {}), ...(time ? { time } : {}) };
}

/** Modifications d'un chunk dans une sauvegarde : palette de noms + [index, numéro de nom, …]. */
export interface ChunkRecord {
  n: string[];
  c: number[];
}

const KEY_RE = /^-?\d+,-?\d+,-?\d+$/;

/** Valide un enregistrement de chunk lu du disque (donnée non fiable) ; null s'il est corrompu. */
export function parseChunkRecord(raw: unknown): ChunkRecord | null {
  if (!isRec(raw) || !Array.isArray(raw.n) || !Array.isArray(raw.c) || raw.c.length % 2 !== 0) return null;
  if (!raw.n.every((x) => typeof x === "string" && x.length <= 100)) return null;
  for (let i = 0; i < raw.c.length; i += 2) {
    const index = raw.c[i];
    const name = raw.c[i + 1];
    if (!isInt(index) || index < 0 || index >= 4096 || !isInt(name) || name < 0 || name >= raw.n.length) return null;
  }
  return { n: raw.n as string[], c: raw.c as number[] };
}

/** Cellules modifiées d'un chunk, prêtes à être écrites. */
export function toChunkRecord(world: World, key: string): ChunkRecord {
  const n: string[] = [];
  const idx = new Map<number, number>();
  const c: number[] = [];
  for (const [index, id] of world.savedEdits(key)) {
    let k = idx.get(id);
    if (k === undefined) {
      k = n.length;
      n.push(world.registry.get(id).name);
      idx.set(id, k);
    }
    c.push(index, k);
  }
  return { n, c };
}

/** Rejoue le journal d'un enregistrement dans le monde, sans générer le chunk ; renvoie les cellules ignorées (bloc inconnu). */
export function restoreChunkRecord(world: World, key: string, rec: ChunkRecord): number {
  if (!KEY_RE.test(key)) return 0;
  const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
  const ids = rec.n.map((name) => world.registry.idOf(name));
  const cells: [number, number][] = [];
  let skipped = 0;
  for (let i = 0; i < rec.c.length; i += 2) {
    const id = ids[rec.c[i + 1]!];
    if (id === undefined) skipped++;
    else cells.push([rec.c[i]!, id]);
  }
  world.restoreChunkEdits(cx, cy, cz, cells);
  return skipped;
}

/** Rejoue la sauvegarde (joueur, inventaire, heure, et journal d'une ancienne sauvegarde v1) ; renvoie le nombre d'éléments ignorés (bloc d'un mod absent). */
export function applySave(world: World, game: Game, save: SaveData, clock?: DayClock): { skipped: number } {
  let skipped = 0;
  if (save.edits) {
    // Ancienne sauvegarde : le journal est regroupé par chunk, puis tout sera réécrit au nouveau format.
    const byChunk = new Map<string, [number, number][]>();
    for (const [x, y, z, name] of save.edits) {
      const id = world.registry.idOf(name);
      if (id === undefined || !world.contains(y)) {
        skipped++;
        continue;
      }
      const cx = Math.floor(x / CHUNK_SIZE);
      const cy = Math.floor(y / CHUNK_SIZE);
      const cz = Math.floor(z / CHUNK_SIZE);
      const key = `${cx},${cy},${cz}`;
      let list = byChunk.get(key);
      if (!list) byChunk.set(key, (list = []));
      list.push([blockIndex(x - cx * CHUNK_SIZE, y - cy * CHUNK_SIZE, z - cz * CHUNK_SIZE), id]);
    }
    for (const [key, cells] of byChunk) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      world.restoreChunkEdits(cx, cy, cz, cells);
    }
    world.markAllEditsUnsaved();
  }
  const p = save.player;
  game.player.setPosition(p.x, p.y, p.z);
  game.player.yaw = p.yaw;
  game.player.pitch = p.pitch;
  if (save.inventory) skipped += game.inventory.load(save.inventory, world.registry);
  if (save.time && clock) clock.load(save.time);
  return { skipped };
}

/** Relit tout le journal enregistré par chunk (aucune limite : un chunk à la fois, sans générer de terrain). */
export async function loadEditsInto(world: World, storage: SaveStorage): Promise<{ skipped: number }> {
  let skipped = 0;
  await storage.loadEdits((key, rec) => {
    skipped += restoreChunkRecord(world, key, rec);
  });
  return { skipped };
}

/** Texte du menu pour une sauvegarde : date et nombre de modifications. */
export const describeSave = (save: SaveData): string => `${new Date(save.savedAt).toLocaleString("fr-FR")} ${save.edits ? ` · ${save.edits.length} modification(s)` : ""}`;

/** Les mods de la sauvegarde sont-ils exactement ceux qui sont actifs ? */
export function sameMods(a: ModRef[], b: ModRef[]): boolean {
  const key = (m: ModRef) => `${m.id}@${m.version}#${m.hash}`;
  const sa = a.map(key).sort();
  const sb = b.map(key).sort();
  return sa.length === sb.length && sa.every((k, i) => k === sb[i]);
}

/** Une sauvegarde existe mais n'est pas lisible (corrompue, ou écrite par une autre version du jeu). */
export class InvalidSaveError extends Error {
  /** `raw` : la donnée refusée, pour dire pourquoi. */
  constructor(raw?: unknown) {
    const old = typeof raw === "object" && raw !== null && isOldRelief((raw as { world?: unknown }).world);
    super(old ? "monde créé avec l'ancien relief : les rivières, les lacs et les mers ont changé, il ne peut plus être repris" : "sauvegarde invalide ou écrite par une autre version du jeu");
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
  /** Enregistre les chunks dont le journal a changé (clé « cx,cy,cz » → enregistrement ; vide = chunk sans modification). */
  saveEdits(chunks: Map<string, ChunkRecord>): Promise<void>;
  /** Parcourt tous les chunks enregistrés, un par un. */
  loadEdits(visit: (key: string, rec: ChunkRecord) => void): Promise<void>;
  clear(): Promise<void>;
}

export class MemorySaveStorage implements SaveStorage {
  private data: SaveData | null = null;
  private chunks = new Map<string, ChunkRecord>();
  /** Nombre d'enregistrements de chunk écrits depuis la création (tests de la sauvegarde incrémentale). */
  chunkWrites = 0;
  async load() {
    if (!this.data) return null;
    const save = parseSave(structuredClone(this.data));
    if (!save) throw new InvalidSaveError(this.data);
    return save;
  }
  async save(data: SaveData) {
    this.data = structuredClone(data);
  }
  async saveEdits(chunks: Map<string, ChunkRecord>) {
    for (const [key, rec] of chunks) {
      this.chunkWrites++;
      if (rec.c.length === 0) this.chunks.delete(key);
      else this.chunks.set(key, structuredClone(rec));
    }
  }
  async loadEdits(visit: (key: string, rec: ChunkRecord) => void) {
    for (const [key, raw] of this.chunks) {
      const rec = parseChunkRecord(structuredClone(raw));
      if (rec) visit(key, rec);
    }
  }
  async clear() {
    this.data = null;
    this.chunks.clear();
  }
}

const DB_NAME = "agaf-saves";
const STORE = "saves";
const CHUNKS = "chunks";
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

  private store(mode: IDBTransactionMode, name: string = STORE): Promise<IDBObjectStore> {
    this.db ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
        if (!req.result.objectStoreNames.contains(CHUNKS)) req.result.createObjectStore(CHUNKS);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB indisponible"));
      req.onblocked = () => reject(new Error("IndexedDB bloquée par un autre onglet"));
    });
    // Un échec d'ouverture ne doit pas être gardé : la prochaine opération réessaie.
    this.db.catch(() => {
      this.db = null;
    });
    return this.db.then((db) => db.transaction(name, mode).objectStore(name));
  }

  async load() {
    const raw = await wrap((await this.store("readonly")).get(this.slot));
    if (raw === undefined) return null;
    const save = parseSave(raw);
    if (!save) throw new InvalidSaveError(raw);
    return save;
  }
  async save(data: SaveData) {
    await wrap((await this.store("readwrite")).put(data, this.slot));
  }
  async saveEdits(chunks: Map<string, ChunkRecord>) {
    if (chunks.size === 0) return;
    const store = await this.store("readwrite", CHUNKS);
    const tx = store.transaction;
    for (const [key, rec] of chunks) {
      if (rec.c.length === 0) store.delete(`${this.slot}|${key}`);
      else store.put(rec, `${this.slot}|${key}`);
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB : erreur d'écriture"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB : écriture annulée"));
    });
  }
  async loadEdits(visit: (key: string, rec: ChunkRecord) => void) {
    const store = await this.store("readonly", CHUNKS);
    const prefix = `${this.slot}|`;
    await new Promise<void>((resolve, reject) => {
      const req = store.openCursor(IDBKeyRange.bound(prefix, prefix + "\uffff"));
      req.onerror = () => reject(req.error ?? new Error("IndexedDB : erreur de lecture"));
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return resolve();
        const rec = parseChunkRecord(cur.value);
        if (rec) visit(String(cur.key).slice(prefix.length), rec);
        cur.continue();
      };
    });
  }
  async clear() {
    await wrap((await this.store("readwrite")).delete(this.slot));
    const prefix = `${this.slot}|`;
    await wrap((await this.store("readwrite", CHUNKS)).delete(IDBKeyRange.bound(prefix, prefix + "\uffff")));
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
    // Seuls les chunks modifiés depuis la dernière écriture sont réécrits ; les chunks d'abord, puis le reste (une coupure laisse un état cohérent).
    const keys = this.world.takeEditedChunks();
    try {
      const records = new Map<string, ChunkRecord>();
      for (const key of keys) records.set(key, toChunkRecord(this.world, key));
      await this.storage.saveEdits(records);
      await this.storage.save(createSave(this.world, this.game, this.seed, this.mods, Date.now(), this.clock));
      this.savedRevision = revision;
      this.savedTime = time;
      this.onSaved();
    } catch (e) {
      this.world.markEditsUnsaved(keys);
      this.onError(e);
    } finally {
      this.writing = false;
    }
  }
}
