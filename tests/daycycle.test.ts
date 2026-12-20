import { describe, expect, test } from "vitest";
import { Game } from "../src/game";
import { ClientSession, JoinRequest } from "../src/net/client";
import { HostSession } from "../src/net/host";
import { parseHostMsg } from "../src/net/protocol";
import { SoloSession } from "../src/net/session";
import { memoryPair } from "../src/net/transport";
import { createDefaultRegistry } from "../src/world/blocks";
import { DAY_LENGTH_S, DayClock, START_PHASE, skyAt } from "../src/world/daycycle";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";

function makeGame(seed = 1) {
  const registry = createDefaultRegistry();
  return new Game(new World(registry, createGenerator(seed, registry)));
}

describe("DayClock", () => {
  test("avance au rythme de la durée du jour et boucle", () => {
    const c = new DayClock();
    expect(c.phase).toBe(START_PHASE);
    c.advance(DAY_LENGTH_S / 2);
    expect(c.phase).toBeCloseTo(START_PHASE + 0.5 - 1 + 1, 6);
    c.advance(DAY_LENGTH_S);
    expect(c.phase).toBeGreaterThanOrEqual(0);
    expect(c.phase).toBeLessThan(1);
  });

  test("set ignore les valeurs non finies et ramène dans [0, 1)", () => {
    const c = new DayClock();
    c.set(0.4);
    c.set(NaN);
    c.set(Infinity);
    expect(c.phase).toBe(0.4);
    c.set(-0.25);
    expect(c.phase).toBeCloseTo(0.75, 9);
    c.set(3.5);
    expect(c.phase).toBeCloseTo(0.5, 9);
  });
});

describe("skyAt", () => {
  test("midi est lumineux, minuit sombre mais jamais noir", () => {
    const noon = skyAt(0.5);
    const night = skyAt(0);
    expect(noon.ambient).toBeGreaterThan(night.ambient);
    expect(noon.sun).toBeGreaterThan(night.sun);
    expect(night.ambient).toBeGreaterThan(0.3);
    expect(noon.color).toBe(0x87ceeb);
    expect(night.color).toBe(0x0a1030);
    expect(noon.height).toBeCloseTo(1, 6);
    expect(night.height).toBeCloseTo(-1, 6);
  });

  test("continu : aucune valeur ne saute entre deux phases voisines", () => {
    let prev = skyAt(0);
    for (let i = 1; i <= 1000; i++) {
      const s = skyAt(i / 1000);
      expect(Math.abs(s.ambient - prev.ambient)).toBeLessThan(0.05);
      expect(Math.abs(s.sun - prev.sun)).toBeLessThan(0.05);
      prev = s;
    }
  });
});

describe("heure partagée", () => {
  test("le solo avance son horloge", () => {
    const s = new SoloSession("Moi");
    s.tick(DAY_LENGTH_S / 10);
    expect(s.clock.phase).toBeCloseTo(START_PHASE + 0.1, 6);
  });

  test("le client se recale sur l'hôte", async () => {
    const host = new HostSession(makeGame(), 1, "Hôte");
    const [c, h] = memoryPair("client", "host");
    host.addConnection(h);
    const req = new JoinRequest(c, "Léa");
    const welcome = await req.ready;
    const session: ClientSession = req.attach(makeGame(welcome.seed), welcome);
    host.clock.set(0.8);
    host.tick(0.06); // envoie « states » avec l'heure
    expect(session.clock.phase).toBeCloseTo(0.8, 2);
  });

  test("un message d'heure hors bornes est ignoré", () => {
    const base = { t: "states", s: [] };
    expect(parseHostMsg({ ...base, time: 0.5 })).toMatchObject({ time: 0.5 });
    for (const bad of [-1, 2, NaN, "x", Infinity]) {
      const m = parseHostMsg({ ...base, time: bad });
      expect(m).not.toBeNull();
      expect(m && "time" in m ? m.time : undefined).toBeUndefined();
    }
    expect(parseHostMsg(base)).toEqual({ t: "states", s: [] });
  });
});
