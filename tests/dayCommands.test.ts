import { describe, expect, test } from "vitest";
import { handleBuiltinCommand } from "../src/commands";
import { Game } from "../src/game";
import { SoloSession } from "../src/net/session";
import { AutoSaver, MemorySaveStorage, applySave, createSave, parseSave } from "../src/save/save";
import { createDefaultRegistry } from "../src/world/blocks";
import { DAY_LENGTH_S, DayClock, describePhase, formatTime, parseTime } from "../src/world/daycycle";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";

function make() {
  const registry = createDefaultRegistry();
  const world = new World(registry, createGenerator(1, registry));
  return { world, game: new Game(world) };
}

function chat(session: SoloSession, id: number, line: string): { handled: boolean; said: string[] } {
  const said: string[] = [];
  const handled = handleBuiltinCommand({ id, name: "X" }, line, session, (_f, t) => said.push(t));
  return { handled, said };
}

describe("parseTime / formatTime", () => {
  test("noms, HH:MM et XhYY", () => {
    expect(parseTime("midi")).toBeCloseTo(0.5, 9);
    expect(parseTime("MINUIT")).toBe(0);
    expect(parseTime("18:30")).toBeCloseTo((18.5 * 60) / 1440, 9);
    expect(parseTime("7h")).toBeCloseTo(7 / 24, 9);
    expect(parseTime("7h15")).toBeCloseTo((7 * 60 + 15) / 1440, 9);
    expect(parseTime("6")).toBeCloseTo(0.25, 9);
  });

  test("valeurs invalides refusées", () => {
    for (const bad of ["", "25:00", "12:60", "demain", "-3", "1e3", "12:30:10"]) expect(parseTime(bad)).toBeNull();
  });

  test("formatTime est l'inverse de parseTime", () => {
    expect(formatTime(0.5)).toBe("12:00");
    expect(formatTime(0)).toBe("00:00");
    expect(formatTime(parseTime("18:30")!)).toBe("18:30");
    expect(formatTime(0.9999999)).toBe("23:59");
    expect(describePhase(0.5)).toBe("jour");
    expect(describePhase(0)).toBe("nuit");
    expect(describePhase(parseTime("18:30")!)).toBe("crépuscule");
    expect(describePhase(parseTime("6:00")!)).toBe("aube");
  });
});

describe("commandes /heure et /cycle", () => {
  test("l'hôte règle l'heure, tout le monde peut la lire", () => {
    const s = new SoloSession("Moi");
    expect(chat(s, 0, "/heure nuit").handled).toBe(true);
    expect(s.clock.phase).toBeCloseTo(22 / 24, 9);
    const r = chat(s, 7, "/heure");
    expect(r.said[0]).toMatch(/22:00/);
  });

  test("un autre joueur ne peut pas la changer", () => {
    const s = new SoloSession("Moi");
    const before = s.clock.phase;
    const r = chat(s, 3, "/heure midi");
    expect(r.said[0]).toMatch(/Seul l'hôte/);
    expect(s.clock.phase).toBe(before);
    chat(s, 3, "/cycle off");
    expect(s.clock.frozen).toBe(false);
  });

  test("heure inconnue : message d'aide, horloge intacte", () => {
    const s = new SoloSession("Moi");
    const before = s.clock.phase;
    expect(chat(s, 0, "/heure demain").said[0]).toMatch(/Heure inconnue/);
    expect(s.clock.phase).toBe(before);
  });

  test("/cycle off arrête l'horloge, on la relance avec /cycle on", () => {
    const s = new SoloSession("Moi");
    chat(s, 0, "/cycle off");
    const p = s.clock.phase;
    s.tick(100);
    expect(s.clock.phase).toBe(p);
    expect(chat(s, 0, "/heure").said[0]).toMatch(/cycle arrêté/);
    chat(s, 0, "/cycle on");
    s.tick(DAY_LENGTH_S / 100);
    expect(s.clock.phase).toBeGreaterThan(p);
    expect(chat(s, 0, "/cycle bof").said[0]).toMatch(/Usage/);
  });

  test("/aide complète celle des mods ; le reste passe aux mods", () => {
    const s = new SoloSession("Moi");
    const r = chat(s, 0, "/aide");
    expect(r.handled).toBe(false);
    expect(r.said[0]).toMatch(/\/heure/);
    expect(chat(s, 0, "/inconnue").handled).toBe(false);
    expect(chat(s, 0, "bonjour").handled).toBe(false);
  });
});

describe("heure dans la sauvegarde", () => {
  test("aller-retour : phase et arrêt sont restitués", () => {
    const a = make();
    const clock = new DayClock();
    clock.set(0.8);
    clock.frozen = true;
    const save = parseSave(JSON.parse(JSON.stringify(createSave(a.world, a.game, 1, [], 1, clock))));
    expect(save?.time).toEqual({ phase: 0.8, frozen: true });
    const b = make();
    const restored = new DayClock();
    applySave(b.world, b.game, save!, restored);
    expect(restored.phase).toBe(0.8);
    expect(restored.frozen).toBe(true);
  });

  test("une sauvegarde sans heure (ancienne) reste valide ; une heure absurde est refusée", () => {
    const a = make();
    const old = JSON.parse(JSON.stringify(createSave(a.world, a.game, 1, [])));
    expect(parseSave(old)?.time).toBeUndefined();
    for (const bad of [{ phase: 2, frozen: false }, { phase: -1, frozen: false }, { phase: 0.5 }, { phase: "x", frozen: false }, null, 5]) {
      expect(parseSave({ ...old, time: bad })).toBeNull();
    }
  });

  test("AutoSaver écrit l'heure même sans modification de bloc, mais pas à chaque tick", async () => {
    const a = make();
    const storage = new MemorySaveStorage();
    const clock = new DayClock();
    const saver = new AutoSaver(a.world, a.game, 1, [], storage, 10, undefined, undefined, clock);
    const settle = () => new Promise((r) => setTimeout(r, 0));
    saver.tick(10);
    await settle();
    expect(await storage.load()).toBeNull(); // ni bloc ni heure n'ont bougé
    clock.advance(DAY_LENGTH_S * 0.02);
    saver.tick(10);
    await settle();
    expect(await storage.load()).toBeNull(); // 12 s de jeu : pas encore une écriture
    clock.advance(DAY_LENGTH_S * 0.04);
    saver.tick(10);
    await settle();
    expect((await storage.load())?.time?.phase).toBeCloseTo(clock.phase, 6);
    clock.frozen = true;
    saver.tick(10);
    await settle();
    expect((await storage.load())?.time?.frozen).toBe(true);
  });
});
