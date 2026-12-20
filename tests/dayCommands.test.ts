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
  test("day = 7 h, night = 21 h, heures entières de 0 à 23", () => {
    expect(parseTime("day")).toBeCloseTo(7 / 24, 9);
    expect(parseTime("NIGHT")).toBeCloseTo(21 / 24, 9);
    expect(parseTime("12")).toBeCloseTo(0.5, 9);
    expect(parseTime("0")).toBe(0);
    expect(parseTime("23")).toBeCloseTo(23 / 24, 9);
  });

  test("tout le reste est refusé (pas de 12h, pas de HH:MM, pas d'ancien nom)", () => {
    for (const bad of ["", "24", "12h", "12:30", "7h15", "-3", "1.5", "1e3", "midi", "minuit", "aube", "demain", "007"]) expect(parseTime(bad)).toBeNull();
  });

  test("formatTime et describePhase suivent 7 h / 21 h", () => {
    expect(formatTime(0.5)).toBe("12:00");
    expect(formatTime(0)).toBe("00:00");
    expect(formatTime(parseTime("18")!)).toBe("18:00");
    expect(formatTime(0.9999999)).toBe("23:59");
    expect(describePhase(parseTime("day")!)).toBe("jour");
    expect(describePhase(parseTime("19")!)).toBe("jour");
    expect(describePhase(parseTime("20")!)).toBe("crépuscule");
    expect(describePhase(parseTime("night")!)).toBe("nuit");
    expect(describePhase(parseTime("3")!)).toBe("nuit");
    expect(describePhase(parseTime("6")!)).toBe("aube");
  });
});

describe("commandes /setDayTime et /setDayNightCycle", () => {
  test("l'hôte règle l'heure", () => {
    const s = new SoloSession("Moi");
    expect(chat(s, 0, "/setDayTime night").handled).toBe(true);
    expect(s.clock.phase).toBeCloseTo(21 / 24, 9);
    expect(chat(s, 0, "/setDayTime 12").said[0]).toMatch(/12:00 \(jour\)/);
    expect(s.clock.phase).toBeCloseTo(0.5, 9);
    chat(s, 0, "/setdaytime DAY"); // casse libre
    expect(s.clock.phase).toBeCloseTo(7 / 24, 9);
  });

  test("anciennes commandes supprimées : /heure et /cycle passent aux mods", () => {
    const s = new SoloSession("Moi");
    const before = s.clock.phase;
    for (const line of ["/heure", "/heure midi", "/time", "/cycle off"]) expect(chat(s, 0, line).handled).toBe(false);
    expect(s.clock.phase).toBe(before);
    expect(s.clock.frozen).toBe(false);
  });

  test("sans argument ou argument invalide : usage, horloge intacte", () => {
    const s = new SoloSession("Moi");
    const before = s.clock.phase;
    for (const line of ["/setDayTime", "/setDayTime 12h", "/setDayTime 25", "/setDayTime a b", "/setDayTime midi"]) {
      const r = chat(s, 0, line);
      expect(r.handled).toBe(true);
      expect(r.said[0]).toMatch(/^Usage : \/setDayTime/);
    }
    expect(s.clock.phase).toBe(before);
    expect(chat(s, 0, "/setDayNightCycle").said[0]).toMatch(/^Usage : \/setDayNightCycle .*actif/);
    expect(chat(s, 0, "/setDayNightCycle maybe").said[0]).toMatch(/^Usage/);
    expect(s.clock.frozen).toBe(false);
  });

  test("un autre joueur ne peut rien changer", () => {
    const s = new SoloSession("Moi");
    const before = s.clock.phase;
    expect(chat(s, 3, "/setDayTime night").said[0]).toMatch(/Seul l'hôte/);
    expect(chat(s, 3, "/setDayNightCycle off").said[0]).toMatch(/Seul l'hôte/);
    expect(s.clock.phase).toBe(before);
    expect(s.clock.frozen).toBe(false);
  });

  test("off arrête l'horloge, on la relance", () => {
    const s = new SoloSession("Moi");
    chat(s, 0, "/setDayNightCycle off");
    const p = s.clock.phase;
    s.tick(100);
    expect(s.clock.phase).toBe(p);
    expect(chat(s, 0, "/setDayNightCycle").said[0]).toMatch(/arrêté/);
    chat(s, 0, "/setDayNightCycle on");
    s.tick(DAY_LENGTH_S / 100);
    expect(s.clock.phase).toBeGreaterThan(p);
  });

  test("/help complète celle des mods ; le reste passe aux mods", () => {
    const s = new SoloSession("Moi");
    const r = chat(s, 0, "/help");
    expect(r.handled).toBe(false);
    expect(r.said[0]).toMatch(/setDayNightCycle.*setDayTime|setDayTime.*setDayNightCycle/);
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
