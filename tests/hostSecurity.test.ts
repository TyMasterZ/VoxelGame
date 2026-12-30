import { describe, expect, test } from "vitest";
import { Game } from "../src/game";
import { HELLO_TIMEOUT_MS, HostSession, MAX_PLAYER_SPEED, POSITION_RESERVE, POSITION_SLACK, uniqueName } from "../src/net/host";
import { MAX_PLAYERS, PROTOCOL_VERSION } from "../src/net/protocol";
import { type Connection, memoryPair } from "../src/net/transport";
import { createDefaultRegistry } from "../src/world/blocks";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";

const SEED = 4242;

function makeHost(hostName = "Hôte") {
  const registry = createDefaultRegistry();
  const world = new World(registry, createGenerator(SEED, registry));
  const game = new Game(world);
  const clock = { t: 1_000_000 };
  const session = new HostSession(game, SEED, hostName, [], () => clock.t);
  return { registry, world, game, session, clock };
}
type Host = ReturnType<typeof makeHost>;

/** Client « brut » : parle le protocole sans la logique du vrai client, et note les réponses de l'hôte. */
function rawClient(host: Host, name: string, hello = true) {
  const [c, h] = memoryPair("client", "host");
  const got: Record<string, unknown>[] = [];
  let closed = false;
  c.onMessage((m) => got.push(m as Record<string, unknown>));
  c.onClose(() => (closed = true)); // avant addConnection : l'hôte peut fermer tout de suite
  host.session.addConnection(h);
  if (hello) c.send({ t: "hello", v: PROTOCOL_VERSION, name });
  return { conn: c as Connection, got, get closed() { return closed; } };
}

const groundY = (w: World) => Game.surfaceY(w, 0.5, 0.5) - 1;
const state = (x: number, y: number, z: number) => ({ t: "state", s: { x, y, z, yaw: 0, pitch: 0 } });

describe("pseudos", () => {
  test("uniqueName : libre tel quel ; doublon, casse et noms réservés reçoivent un suffixe ; borné à 16 caractères", () => {
    expect(uniqueName("Zoé", ["Hôte"])).toBe("Zoé");
    expect(uniqueName("Hôte", ["Hôte"])).toBe("Hôte (2)");
    expect(uniqueName("hôte", ["Hôte"])).toBe("hôte (2)");
    expect(uniqueName("Zoé", ["Zoé", "Zoé (2)"])).toBe("Zoé (3)");
    expect(uniqueName("Serveur", [])).toBe("Serveur (2)");
    expect(uniqueName("MODS", [])).toBe("MODS (2)");
    const long = uniqueName("a".repeat(16), ["a".repeat(16)]);
    expect(long).toHaveLength(16);
    expect(long.endsWith(" (2)")).toBe(true);
  });

  test("à l'arrivée, un client qui prend le nom de l'hôte ou « Serveur » est renommé", () => {
    const host = makeHost("Hôte");
    rawClient(host, "Hôte");
    rawClient(host, "Serveur");
    rawClient(host, "Hôte");
    expect([...host.session.remotes.values()].map((r) => r.name)).toEqual(["Hôte (2)", "Serveur (2)", "Hôte (3)"]);
  });
});

describe("fluides posés par un client", () => {
  test("la source et le bloc plein sont acceptés, un niveau calculé par l'hôte est refusé", () => {
    const host = makeHost();
    const y = groundY(host.world) + 2;
    const a = rawClient(host, "A");
    host.clock.t += 100;
    a.conn.send(state(0.5, y - 1, 0.5));
    for (const [x, b] of [[1, "base:water_7"], [2, "base:water_0"], [3, "base:water_17"], [-1, "base:water_source"], [-2, "base:water_16"]] as const) a.conn.send({ t: "setBlock", x, y, z: 0, b });
    const names = [1, 2, 3, -1, -2].map((x) => host.registry.get(host.world.getBlock(x, y, 0)).name);
    expect(names).toEqual(["base:air", "base:air", "base:air", "base:water_source", "base:water_16"]);
  });
});

describe("blocs incassables", () => {
  test("un client ne peut pas en poser", () => {
    const host = makeHost();
    const y = groundY(host.world) + 2;
    const a = rawClient(host, "A");
    host.clock.t += 100;
    a.conn.send(state(0.5, y - 1, 0.5));
    a.got.length = 0;
    a.conn.send({ t: "setBlock", x: 1, y, z: 0, b: "base:bedrock" });
    a.conn.send({ t: "setBlock", x: 2, y, z: 0, b: "base:barrier" });
    expect([1, 2].map((x) => host.world.getBlock(x, y, 0))).toEqual([0, 0]);
    expect(a.got.filter((m) => m.t === "setBlock").map((m) => m.b)).toEqual(["base:air", "base:air"]); // correction renvoyée
  });
});

describe("position : pas de téléportation", () => {
  test("une position hors de portée de vitesse est ignorée : le setBlock lointain n'est pas appliqué et aucun chunk n'est généré", () => {
    const host = makeHost();
    const a = rawClient(host, "A");
    host.clock.t += 50;
    a.conn.send(state(5000, 20, 5000));
    a.conn.send({ t: "setBlock", x: 5000, y: 20, z: 5000, b: "base:stone" });
    // (ne pas appeler getBlock ici : il génère le chunk)
    expect(host.world.hasChunk(Math.floor(5000 / 16), 1, Math.floor(5000 / 16))).toBe(false);
    expect(host.world.editCount).toBe(0);
  });

  test("un déplacement à vitesse crédible est accepté, et la tolérance grandit avec le temps", () => {
    const host = makeHost();
    const y = groundY(host.world);
    const a = rawClient(host, "A");
    // 100 ms : au plus 60 × 0,1 + 8 = 14 m
    host.clock.t += 100;
    a.conn.send(state(0.5 + POSITION_SLACK, y + 1, 0.5));
    a.conn.send({ t: "setBlock", x: 8, y, z: 0, b: "base:stone" });
    expect(host.world.getBlock(8, y, 0)).toBe(host.registry.require("base:stone"));

    // 30 m en 100 ms : refusé ; la même distance 1 s plus tard : acceptée
    const farX = 8.5 + 30;
    a.conn.send(state(farX, y + 1, 0.5));
    a.conn.send({ t: "setBlock", x: 38, y, z: 0, b: "base:dirt" });
    expect(host.world.getBlock(38, y, 0)).not.toBe(host.registry.require("base:dirt"));
    host.clock.t += 1000;
    a.conn.send(state(farX, y + 1, 0.5));
    expect(MAX_PLAYER_SPEED * 1.1 + POSITION_SLACK).toBeGreaterThan(30);
    a.conn.send({ t: "setBlock", x: 38, y, z: 0, b: "base:dirt" });
    expect(host.world.getBlock(38, y, 0)).toBe(host.registry.require("base:dirt"));
  });
});

describe("débit et file d'attente", () => {
  test("plus de 40 modifications par seconde : le surplus est écarté sans réponse", () => {
    const host = makeHost();
    const y = groundY(host.world);
    const a = rawClient(host, "A");
    a.got.length = 0;
    const names = ["base:stone", "base:dirt"];
    for (let i = 0; i < 80; i++) a.conn.send({ t: "setBlock", x: 1, y, z: 0, b: names[i % 2]! });
    const confirmations = a.got.filter((m) => m.t === "setBlock").length;
    expect(confirmations).toBeLessThanOrEqual(40);
    expect(confirmations).toBeGreaterThan(0);
    host.clock.t += 1000;
    a.got.length = 0;
    a.conn.send({ t: "setBlock", x: 1, y, z: 0, b: "base:sand" });
    expect(a.got.some((m) => m.t === "setBlock")).toBe(true); // le débit se rétablit
  });

  test("un déluge de messages déconnecte le client", () => {
    const host = makeHost();
    const a = rawClient(host, "A");
    for (let i = 0; i < 400 && !a.closed; i++) a.conn.send({ t: "chat", text: "x" });
    expect(a.closed).toBe(true);
  });

  test("connexions sans hello : plafonnées, et fermées après le délai", () => {
    const host = makeHost();
    const idle = Array.from({ length: MAX_PLAYERS * 2 }, () => rawClient(host, "", false));
    expect(idle.every((c) => !c.closed)).toBe(true);
    const extra = rawClient(host, "", false);
    expect(extra.closed).toBe(true);

    host.clock.t += HELLO_TIMEOUT_MS + 1;
    host.session.tick(0.016);
    expect(idle.every((c) => c.closed)).toBe(true);
  });

  test("un joueur qui a dit hello n'est pas fermé par le délai de hello", () => {
    const host = makeHost();
    const a = rawClient(host, "A");
    host.clock.t += HELLO_TIMEOUT_MS + 1;
    a.conn.send(state(0.5, 20, 0.5)); // signe de vie
    host.session.tick(0.016);
    expect(a.closed).toBe(false);
  });
});

describe("position : réserve de déplacement et limites du monde", () => {
  /** Hôte avec un client, et l'abscisse que l'hôte retient pour lui. */
  const joined = () => {
    const host = makeHost();
    const a = rawClient(host, "A");
    const send = (x: number, y = 40) => a.conn.send(state(x, y, 0.5));
    const kept = () => (host.session as unknown as { entries: Set<{ state: { x: number; y: number } }> }).entries.values().next().value!.state;
    send(0.5);
    return { host, send, kept };
  };

  test("la marge n'est pas redonnée à chaque message", () => {
    const { send, kept } = joined();
    for (let i = 1; i <= 20; i++) send(0.5 + i * 7);
    expect(kept().x).toBeLessThanOrEqual(0.5 + POSITION_SLACK);
  });

  test("la réserve se recharge avec le temps et reste bornée", () => {
    const { host, send, kept } = joined();
    for (let i = 0; i < 100; i++) {
      host.clock.t += 100;
      send(0.5);
    }
    send(0.5 + POSITION_RESERVE + 1);
    expect(kept().x).toBe(0.5);
    send(0.5 + POSITION_RESERVE);
    expect(kept().x).toBe(0.5 + POSITION_RESERVE);
    send(1.5 + POSITION_RESERVE); // tout est dépensé
    expect(kept().x).toBe(0.5 + POSITION_RESERVE);
  });

  test("latence irrégulière : des positions retenues 1 s puis reçues d'un coup sont toutes acceptées", () => {
    const { host, send, kept } = joined();
    host.clock.t += 1000;
    for (let i = 1; i <= 20; i++) send(0.5 + i * 2.5);
    expect(kept().x).toBe(50.5);
  });

  test("une altitude hors du monde est refusée, même au point d'apparition", () => {
    const { host, send, kept } = joined();
    host.clock.t += 60_000;
    for (const y of [host.world.yMax + 100, host.world.yMin - 100]) send(0.5, y);
    expect(kept().y).toBe(40);
  });
});
