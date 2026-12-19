import { describe, expect, test, vi } from "vitest";
import type { ModApi } from "../src/modding/api";
import { parseModPackage } from "../src/modding/package";
import { ModRuntime } from "../src/modding/runtime";
import { type ModServices, RateLimit, ScriptedMod } from "../src/modding/scripted";
import { fakeWorkers, flush } from "./helpers/fakeWorkers";

function pkgFor(id: string, source: string) {
  const r = parseModPackage(new Map([
    ["mod.json", JSON.stringify({ id, name: id, version: "1.0.0", apiVersion: 1 })],
    ["main.js", source],
  ]));
  if (!r.ok) throw new Error(r.error);
  return r.pkg;
}

function fakeServices(over: Partial<ModServices> = {}) {
  const calls: unknown[][] = [];
  const hud = new Map<string, string | null>();
  const said: string[] = [];
  const services: ModServices = {
    isHost: true,
    getBlock: (x, y, z) => (calls.push(["getBlock", x, y, z]), "base:stone"),
    setBlock: (x, y, z, n) => (calls.push(["setBlock", x, y, z, n]), true),
    players: () => [{ id: 0, name: "Hôte", x: 1, y: 2, z: 3 }],
    say: (_m, t) => void said.push(t),
    setHud: (m, id, t) => void hud.set(`${m}/${id}`, t),
    ...over,
  };
  return { services, calls, hud, said };
}

function setup(init: (api: ModApi) => unknown, opts: { timeout?: number } = {}) {
  const w = fakeWorkers({ m: { default: init } });
  const log = vi.fn();
  const mod = new ScriptedMod(pkgFor("modtest", "m"), { createWorker: w.createWorker, log });
  return { mod, w, log, init: () => mod.init(opts.timeout) };
}

describe("init", () => {
  test("récupère blocs et commandes déclarés", async () => {
    const { init } = setup((api) => {
      api.registerBlock({ name: "ruby", top: "#aa0000", solid: true });
      api.addCommand("hello", () => {}, "dit bonjour");
    });
    const r = await init();
    expect(r.blocks[0]).toMatchObject({ name: "ruby", top: 0xaa0000, side: 0xaa0000 });
    expect(r.commands).toEqual([{ name: "hello", help: "dit bonjour" }]);
  });

  test("accepte aussi un export nommé init et un init asynchrone", async () => {
    const w = fakeWorkers({ a: { init: async (api: ModApi) => { await Promise.resolve(); api.registerBlock({ name: "x", top: 1 }); } } });
    const mod = new ScriptedMod(pkgFor("modtest", "a"), { createWorker: w.createWorker, log: vi.fn() });
    expect((await mod.init()).blocks).toHaveLength(1);
  });

  test.each([
    ["bloc invalide", (api: ModApi) => api.registerBlock({ name: "Mauvais!", top: 1 }), "nom de bloc"],
    ["couleur manquante", (api: ModApi) => api.registerBlock({ name: "ok" } as never), "couleur"],
    ["bloc déclaré deux fois", (api: ModApi) => { api.registerBlock({ name: "a", top: 1 }); api.registerBlock({ name: "a", top: 2 }); }, "deux fois"],
    ["exception dans init", () => { throw new Error("boum"); }, "boum"],
    ["événement inconnu", (api: ModApi) => api.on("nimporte" as never, () => {}), "Événement inconnu"],
    ["commande invalide", (api: ModApi) => api.addCommand("Pas Bon", () => {}), "Nom de commande"],
  ])("échec propre : %s", async (_l, fn, fragment) => {
    await expect(setup(fn).init()).rejects.toThrow(fragment);
  });

  test("le script doit exporter init", async () => {
    const w = fakeWorkers({ m: { default: 42 } });
    const mod = new ScriptedMod(pkgFor("modtest", "m"), { createWorker: w.createWorker, log: vi.fn() });
    await expect(mod.init()).rejects.toThrow("export default function init");
  });

  test("délai dépassé : le Worker est arrêté", async () => {
    const { init, w } = setup(() => new Promise(() => {}), { timeout: 30 });
    await expect(init()).rejects.toThrow("n'a pas terminé");
    expect(w.created[0]!.terminated).toBe(true);
  });

  test("registerBlock refusé après init", async () => {
    let api!: ModApi;
    const { init } = setup((a) => void (api = a));
    await init();
    expect(() => api.registerBlock({ name: "tard", top: 1 })).toThrow("pendant init");
    expect(() => api.addCommand("tard", () => {})).toThrow("pendant init");
  });
});

describe("événements et services", () => {
  test("seuls les événements souscrits sont livrés, en copie", async () => {
    const seen: unknown[] = [];
    const { mod, init } = setup((api) => api.on("blockBroken", (p) => seen.push(p)));
    await init();
    const { services } = fakeServices();
    mod.attach(services);
    const payload = { x: 1, y: 2, z: 3, block: "base:stone" };
    mod.emit("blockPlaced", payload); // non souscrit
    mod.emit("blockBroken", payload);
    payload.x = 999; // modifié après coup : le script a reçu une copie
    await flush();
    expect(seen).toEqual([{ x: 1, y: 2, z: 3, block: "base:stone" }]);
  });

  test("getBlock / setBlock / players passent par les services", async () => {
    let result: unknown[] = [];
    const { mod, init } = setup((api) => {
      api.on("tick", async () => {
        result = [await api.getBlock(1, 2, 3), await api.setBlock(4, 5, 6, "base:dirt"), await api.players(), api.isHost];
      });
    });
    await init();
    const f = fakeServices();
    mod.attach(f.services);
    mod.emit("tick", {});
    await flush();
    expect(result).toEqual(["base:stone", true, [{ id: 0, name: "Hôte", x: 1, y: 2, z: 3 }], true]);
    expect(f.calls).toEqual([["getBlock", 1, 2, 3], ["setBlock", 4, 5, 6, "base:dirt"]]);
  });

  test("sur un client, setBlock est sans effet (l'hôte seul est autoritaire)", async () => {
    let result: unknown;
    const { mod, init } = setup((api) => api.on("tick", async () => (result = await api.setBlock(0, 0, 0, "base:stone"))));
    await init();
    const f = fakeServices({ isHost: false });
    mod.attach(f.services);
    mod.emit("tick", {});
    await flush();
    expect(result).toBe(false);
    expect(f.calls).toEqual([]);
  });

  test("avant attach : appels refusés sans bloquer init", async () => {
    let error = "";
    const { init } = setup(async (api) => {
      await api.getBlock(0, 0, 0).catch((e: Error) => (error = e.message));
    });
    await init();
    expect(error).toContain("Monde indisponible");
  });

  test("requêtes hostiles refusées", async () => {
    const errors: string[] = [];
    const { mod, init } = setup((api) => {
      api.on("tick", async () => {
        for (const fn of [
          () => api.getBlock(1.5, 0, 0),
          () => api.getBlock(NaN, 0, 0),
          () => api.getBlock(1e9, 0, 0),
          () => api.setBlock(0, 0, 0, "x".repeat(100)),
          () => api.setBlock(0, 0, 0, 42 as never),
        ]) await fn().catch((e: Error) => errors.push(e.message));
      });
    });
    await init();
    const f = fakeServices();
    mod.attach(f.services);
    mod.emit("tick", {});
    await flush();
    expect(errors).toHaveLength(5);
    expect(f.calls).toEqual([]);
  });

  test("une exception du service est renvoyée au script, pas au jeu", async () => {
    let error = "";
    const { mod, init } = setup((api) => api.on("tick", () => api.getBlock(0, 0, 0).catch((e: Error) => (error = e.message))));
    await init();
    mod.attach(fakeServices({ getBlock: () => { throw new Error("chunk cassé"); } }).services);
    mod.emit("tick", {});
    await flush();
    expect(error).toBe("chunk cassé");
  });

  test("messages malformés du Worker ignorés", async () => {
    const { mod, init, w } = setup(() => {});
    await init();
    const f = fakeServices();
    mod.attach(f.services);
    for (const junk of [null, 42, "x", [], {}, { t: 7 }, { t: "request" }, { t: "request", callId: 1, method: "getBlock", args: "oops" }, { t: "hud", id: {}, text: 1 }, { t: "say", text: 5 }, { t: "subscribe", event: "inconnu" }]) {
      w.created[0]!.raw(junk);
    }
    await flush();
    expect(f.calls).toEqual([]);
    expect(f.said).toEqual([]);
    expect(f.hud.size).toBe(0);
    expect(mod.disabled).toBe(false);
  });
});

describe("HUD, say, erreurs", () => {
  test("HUD : ids valides, plafond de 8, nettoyé à l'arrêt", async () => {
    const { mod, init } = setup((api) => {
      api.on("tick", () => {
        api.ui.setHud("score", "Score : 3");
        api.ui.setHud("id invalide!", "x");
        for (let i = 0; i < 12; i++) api.ui.setHud(`l${i}`, "x");
        api.ui.setHud("long", "y".repeat(500));
      });
    });
    await init();
    const f = fakeServices();
    mod.attach(f.services);
    mod.emit("tick", {});
    await flush();
    expect(f.hud.get("modtest/score")).toBe("Score : 3");
    expect(f.hud.has("modtest/id invalide!")).toBe(false);
    expect(f.hud.size).toBe(8); // score + 7 lignes ; "long" est refusé par le plafond
    mod.dispose();
    expect([...f.hud.values()].every((v) => v === null)).toBe(true);
  });

  test("say : limité en débit et en taille", async () => {
    const { mod, init } = setup((api) => api.on("tick", () => { for (let i = 0; i < 50; i++) api.say("a".repeat(500)); }));
    await init();
    const f = fakeServices();
    mod.attach(f.services);
    mod.emit("tick", {});
    await flush();
    expect(f.said).toHaveLength(20);
    expect(f.said[0]).toHaveLength(200);
  });

  test("après 20 erreurs, le mod est coupé et le jeu continue", async () => {
    const { mod, init, log, w } = setup((api) => api.on("tick", () => { throw new Error("raté"); }));
    await init();
    mod.attach(fakeServices().services);
    for (let i = 0; i < 25; i++) mod.emit("tick", {});
    await flush();
    expect(mod.disabled).toBe(true);
    expect(w.created[0]!.terminated).toBe(true);
    expect(log).toHaveBeenCalledWith("modtest", "error", expect.stringContaining("Mod désactivé"));
    expect(() => mod.emit("tick", {})).not.toThrow();
  });

  test("RateLimit : fenêtre glissante", () => {
    let t = 0;
    const r = new RateLimit(3, 1000, () => t);
    expect([r.take(), r.take(), r.take(), r.take()]).toEqual([true, true, true, false]);
    t = 999;
    expect(r.take()).toBe(false);
    t = 1000;
    expect(r.take()).toBe(true);
  });
});

describe("commandes et discussion (ModRuntime)", () => {
  async function runtimeWith(init: (api: ModApi) => unknown) {
    const { mod, init: go } = setup(init);
    const { commands } = await go();
    const log = vi.fn();
    const runtime = new ModRuntime([{ mod, commands }], log);
    const f = fakeServices();
    runtime.attach(f.services);
    const said: [string, string][] = [];
    const say = (from: string, text: string) => said.push([from, text]);
    return { runtime, said, say, f, log };
  }
  const player = { id: 1, name: "Zoé" };

  test("une commande s'exécute avec le joueur et les arguments", async () => {
    let got: unknown;
    const { runtime, say, said } = await runtimeWith((api) => api.addCommand("echo", (ctx) => void (got = ctx), "répète"));
    await runtime.handleChat(player, "/echo a  b", say);
    expect(got).toEqual({ player, args: ["a", "b"] });
    expect(said).toEqual([]);
  });

  test("message normal : diffusé + événement chat ; vide ignoré", async () => {
    const seen: unknown[] = [];
    const { runtime, say, said } = await runtimeWith((api) => api.on("chat", (p) => seen.push(p)));
    await runtime.handleChat(player, "  bonjour  ", say);
    await runtime.handleChat(player, "   ", say);
    await flush();
    expect(said).toEqual([["Zoé", "bonjour"]]);
    expect(seen).toEqual([{ player, text: "bonjour" }]);
  });

  test("/help liste les commandes ; commande inconnue signalée", async () => {
    const { runtime, say, said } = await runtimeWith((api) => api.addCommand("tour", () => {}, "bâtit une tour"));
    await runtime.handleChat(player, "/help", say);
    await runtime.handleChat(player, "/nexistepas", say);
    expect(said[0]![1]).toContain("/tour (bâtit une tour)");
    expect(said[1]![1]).toContain("Commande inconnue");
  });

  test("une commande qui échoue est signalée sans planter", async () => {
    const { runtime, say, said } = await runtimeWith((api) => api.addCommand("casse", () => { throw new Error("pas possible"); }));
    await runtime.handleChat(player, "/casse", say);
    expect(said).toEqual([["Serveur", "/casse a échoué : pas possible"]]);
  });

  test("commande trop lente : délai", async () => {
    const { mod, init } = setup((api) => api.addCommand("lent", () => new Promise(() => {})));
    await init();
    mod.attach(fakeServices().services);
    expect(await mod.runCommand("lent", [], player, 30)).toContain("délai");
  });

  test("conflit de commande entre deux mods : le premier gagne, le second est signalé", async () => {
    const a = setup((api) => api.addCommand("dup", () => {}));
    const b = setup((api) => api.addCommand("dup", () => {}));
    const ra = await a.init();
    const rb = await b.init();
    const log = vi.fn();
    const runtime = new ModRuntime([{ mod: a.mod, commands: ra.commands }, { mod: b.mod, commands: rb.commands }], log);
    expect(runtime.commandList()).toHaveLength(1);
    expect(log).toHaveBeenCalledWith("modtest", "error", expect.stringContaining("/dup"));
  });

  test("tick : émis à 20 Hz au plus", async () => {
    let n = 0;
    const { runtime } = await runtimeWith((api) => api.on("tick", () => void n++));
    for (let i = 0; i < 60; i++) runtime.tick(1 / 60); // 1 s
    await flush();
    expect(n).toBeGreaterThanOrEqual(19);
    expect(n).toBeLessThanOrEqual(21);
  });
});
