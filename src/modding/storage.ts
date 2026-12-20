/** Mod installé tel que persisté : uniquement les fichiers utiles, en texte. */
export interface StoredMod {
  id: string;
  enabled: boolean;
  files: Record<string, string>;
}

export interface ModStorage {
  list(): Promise<StoredMod[]>;
  put(mod: StoredMod): Promise<void>;
  remove(id: string): Promise<void>;
}

export class MemoryModStorage implements ModStorage {
  private mods = new Map<string, StoredMod>();
  async list(): Promise<StoredMod[]> {
    return structuredClone([...this.mods.values()]);
  }
  async put(mod: StoredMod): Promise<void> {
    this.mods.set(mod.id, structuredClone(mod));
  }
  async remove(id: string): Promise<void> {
    this.mods.delete(id);
  }
}

const DB_NAME = "agaf-mods";
const STORE = "mods";

const wrap = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB : erreur"));
  });

/** Persistance dans IndexedDB (navigateur). */
export class IdbModStorage implements ModStorage {
  private db: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB indisponible"));
      req.onblocked = () => reject(new Error("IndexedDB bloquée par un autre onglet"));
    });
    // Un échec d'ouverture ne doit pas être gardé : la prochaine opération réessaie.
    this.db.catch(() => {
      this.db = null;
    });
    return this.db;
  }

  private async store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return (await this.open()).transaction(STORE, mode).objectStore(STORE);
  }

  async list(): Promise<StoredMod[]> {
    return wrap((await this.store("readonly")).getAll() as IDBRequest<StoredMod[]>);
  }
  async put(mod: StoredMod): Promise<void> {
    await wrap((await this.store("readwrite")).put(mod));
  }
  async remove(id: string): Promise<void> {
    await wrap((await this.store("readwrite")).delete(id));
  }
}
