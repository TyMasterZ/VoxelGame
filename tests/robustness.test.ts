import { describe, expect, test, vi } from "vitest";
import { startLoop } from "../src/core/loop";
import { Game } from "../src/game";
import { ModManager } from "../src/modding/manager";
import { MemoryModStorage } from "../src/modding/storage";
import { AutoSaver, InvalidSaveError, MemorySaveStorage, SaveErrorReporter, createSave } from "../src/save/save";
import { createDefaultRegistry } from "../src/world/blocks";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";
import { fakeWorkers } from "./helpers/fakeWorkers";

/** requestAnimationFrame de test : on déclenche les frames à la main. */
function fakeRaf() {
  let next: ((now: number) => void) | null = null;
  let n = 0;
  return {
    raf: (cb: (now: number) => void) => {
      next = cb;
      return ++n;
    },
    caf: () => {
      next = null;
    },
    frame: (now = 16) => {
      const cb = next;
      next = null;
      cb?.(now);
    },
    get pending() {
      return next !== null;
    },
  };
}

describe("boucle de jeu", () => {
  test("une exception ne l'arrête pas ; la même erreur n'est signalée qu'une fois", () => {
    const r = fakeRaf();
    let calls = 0;
    const onError = vi.fn();
    startLoop(
      () => {
        calls++;
        if (calls >= 2 && calls <= 4) throw new Error("boum");
      },
      onError,
      r.raf,
      r.caf,
    );
    for (let i = 0; i < 6; i++) r.frame();
    expect(calls).toBe(6);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(r.pending).toBe(true);
  });

  test("une erreur différente est signalée ; la même, après un long retour au calme, l'est de nouveau", () => {
    const r = fakeRaf();
    let mode = "ok";
    const onError = vi.fn();
    startLoop(
      () => {
        if (mode !== "ok") throw new Error(mode);
      },
      onError,
      r.raf,
      r.caf,
    );
    mode = "a";
    r.frame();
    mode = "b";
    r.frame();
    expect(onError).toHaveBeenCalledTimes(2);
    mode = "ok";
    for (let i = 0; i < 130; i++) r.frame();
    mode = "b";
    r.frame();
    expect(onError).toHaveBeenCalledTimes(3);
  });

  test("le signalement qui lève lui-même n'arrête pas la boucle ; l'arrêt annule la frame planifiée", () => {
    const r = fakeRaf();
    const stop = startLoop(
      () => {
        throw new Error("x");
      },
      () => {
        throw new Error("signalement");
      },
      r.raf,
      r.caf,
    );
    r.frame();
    expect(r.pending).toBe(true);
    stop();
    expect(r.pending).toBe(false);
  });
});

function makeGame() {
  const registry = createDefaultRegistry();
  const world = new World(registry, createGenerator(1, registry));
  return { world, game: new Game(world) };
}

describe("sauvegarde : erreurs visibles", () => {
  test("SaveErrorReporter : une annonce par série d'échecs, puis le rétablissement", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const notify = vi.fn();
    const rep = new SaveErrorReporter(notify);
    rep.saved(); // rien à rétablir
    expect(notify).not.toHaveBeenCalled();
    rep.failed(new Error("quota"));
    rep.failed(new Error("quota"));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0]).toContain("quota");
    rep.saved();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]?.[0]).toContain("rétablie");
    rep.failed("encore"); // nouvelle série
    expect(notify).toHaveBeenCalledTimes(3);
  });

  test("AutoSaver : onError à l'échec, onSaved au succès suivant", async () => {
    const { world, game } = makeGame();
    const storage = new MemorySaveStorage();
    let fail = true;
    const real = storage.save.bind(storage);
    storage.save = async (d) => {
      if (fail) throw new Error("disque plein");
      return real(d);
    };
    const onError = vi.fn();
    const onSaved = vi.fn();
    const saver = new AutoSaver(world, game, 1, [], storage, 10, onError, onSaved);
    await saver.flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    fail = false;
    await saver.flush();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  test("une sauvegarde illisible lève InvalidSaveError au lieu de passer pour absente", async () => {
    const { world, game } = makeGame();
    const storage = new MemorySaveStorage();
    expect(await storage.load()).toBeNull(); // absente
    await storage.save({ ...createSave(world, game, 1, []), version: 999 as never });
    await expect(storage.load()).rejects.toBeInstanceOf(InvalidSaveError);
  });
});

describe("mods : l'état en mémoire suit ce qui est réellement enregistré", () => {
  class FlakyStorage extends MemoryModStorage {
    failing = false;
    async put(mod: Parameters<MemoryModStorage["put"]>[0]) {
      if (this.failing) throw new Error("quota dépassé");
      return super.put(mod);
    }
    async remove(id: string) {
      if (this.failing) throw new Error("quota dépassé");
      return super.remove(id);
    }
  }
  const files = () => new Map([["mod.json", JSON.stringify({ id: "demo", name: "Demo", version: "1.0.0", apiVersion: 1 })]]);

  test("installation, activation et suppression qui échouent ne changent rien", async () => {
    const storage = new FlakyStorage();
    const manager = new ModManager(storage, { createWorker: fakeWorkers({}).createWorker });

    storage.failing = true;
    await expect(manager.install(files())).rejects.toThrow("quota");
    expect(manager.list()).toHaveLength(0);

    storage.failing = false;
    expect((await manager.install(files())).ok).toBe(true);
    expect(manager.list()[0]?.enabled).toBe(true);

    storage.failing = true;
    await expect(manager.setEnabled("demo", false)).rejects.toThrow("quota");
    expect(manager.list()[0]?.enabled).toBe(true);
    await expect(manager.remove("demo")).rejects.toThrow("quota");
    expect(manager.list()).toHaveLength(1);

    storage.failing = false;
    await manager.setEnabled("demo", false);
    expect(manager.list()[0]?.enabled).toBe(false);
    await manager.remove("demo");
    expect(manager.list()).toHaveLength(0);
  });
});
