import { describe, expect, test } from "vitest";
import { Game } from "../src/game";
import { ClientSession, JoinRequest } from "../src/net/client";
import { HostSession } from "../src/net/host";
import { MAX_PLAYERS, PROTOCOL_VERSION, parseClientMsg, parseHostMsg, sanitizeName } from "../src/net/protocol";
import { RemotePlayer } from "../src/net/remotePlayers";
import { CODE_LENGTH, generateCode, normalizeCode, peerIdFor } from "../src/net/roomCode";
import { type Connection, memoryPair } from "../src/net/transport";
import { AIR, createDefaultRegistry } from "../src/world/blocks";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";

const SEED = 4242;

function makeHost(name = "Hôte") {
  const registry = createDefaultRegistry();
  const world = new World(registry, createGenerator(SEED, registry));
  const game = new Game(world);
  const session = new HostSession(game, SEED, name);
  return { registry, world, game, session };
}
type Host = ReturnType<typeof makeHost>;

async function join(host: Host, name: string) {
  const [clientEnd, hostEnd] = memoryPair("client", "host");
  host.session.addConnection(hostEnd);
  const req = new JoinRequest(clientEnd, name);
  const welcome = await req.ready;
  const registry = createDefaultRegistry();
  const world = new World(registry, createGenerator(welcome.seed, registry));
  const game = new Game(world);
  const session: ClientSession = req.attach(game, welcome);
  game.onEdit = (x, y, z, id) => session.onLocalEdit(x, y, z, id);
  return { session, game, world, registry, conn: clientEnd, welcome };
}

/** Bloc de surface sous le point d'apparition. */
const groundY = (w: World) => Game.surfaceY(w, 0.5, 0.5) - 1;

describe("protocole : validation", () => {
  test("accepte des messages bien formés", () => {
    expect(parseClientMsg({ t: "hello", v: 1, name: "Zoé" })).toEqual({ t: "hello", v: 1, name: "Zoé" });
    expect(parseClientMsg({ t: "setBlock", x: 1, y: 2, z: -3, b: "base:stone" })).toMatchObject({ t: "setBlock" });
    expect(parseClientMsg({ t: "state", s: { x: 1, y: 2, z: 3, yaw: 0.5, pitch: -0.2 } })).toMatchObject({ t: "state" });
  });

  test("rejette les messages mal formés ou hostiles", () => {
    const bad: unknown[] = [
      null, 42, "x", [], {}, { t: "inconnu" },
      { t: "setBlock", x: 1.5, y: 2, z: 3, b: "base:stone" },
      { t: "setBlock", x: NaN, y: 2, z: 3, b: "base:stone" },
      { t: "setBlock", x: Infinity, y: 2, z: 3, b: "base:stone" },
      { t: "setBlock", x: 1e12, y: 2, z: 3, b: "base:stone" },
      { t: "setBlock", x: 1, y: 2, z: 3, b: "" },
      { t: "setBlock", x: 1, y: 2, z: 3, b: "x".repeat(500) },
      { t: "setBlock", x: 1, y: 2, z: 3, b: 7 },
      { t: "state", s: { x: 1, y: 2, z: 3, yaw: NaN, pitch: 0 } },
      { t: "state", s: null },
      { t: "hello", v: "1", name: "a" },
    ];
    for (const m of bad) expect(parseClientMsg(m)).toBeNull();
  });

  test("messages de l'hôte : welcome valide, tableaux malformés refusés", () => {
    const state = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
    const ok = { t: "welcome", v: 1, id: 3, seed: 5, players: [{ id: 0, name: "H", state }], edits: [[1, 2, 3, "base:dirt"]] };
    expect(parseHostMsg(ok)).toMatchObject({ t: "welcome", id: 3 });
    expect(parseHostMsg({ ...ok, edits: [[1, 2, 3]] })).toBeNull();
    expect(parseHostMsg({ ...ok, edits: [[1, 2, "3", "base:dirt"]] })).toBeNull();
    expect(parseHostMsg({ ...ok, players: [{ id: -1, name: "H", state }] })).toBeNull();
    expect(parseHostMsg({ ...ok, players: new Array(MAX_PLAYERS + 1).fill({ id: 0, name: "H", state }) })).toBeNull();
    expect(parseHostMsg({ t: "states", s: [[1, 0, 0, 0, 0]] })).toBeNull();
    expect(parseHostMsg({ t: "leave", id: 1.5 })).toBeNull();
  });

  test("sanitizeName", () => {
    expect(sanitizeName("  Zoé  ")).toBe("Zoé");
    expect(sanitizeName("")).toBe("Joueur");
    expect(sanitizeName(123)).toBe("Joueur");
    expect(sanitizeName("<b>x\u0000y</b>")).toBe("bxy/b");
    expect(sanitizeName("a".repeat(100))).toHaveLength(16);
  });
});

describe("codes de salle", () => {
  test("génération et normalisation", () => {
    const c = generateCode();
    expect(c).toHaveLength(CODE_LENGTH);
    expect(normalizeCode(c)).toBe(c);
    expect(normalizeCode(" ab-cd 23 ")).toBe("ABCD23");
    expect(normalizeCode("ABC")).toBeNull();
    expect(normalizeCode("ABCDE0")).toBeNull(); // 0 exclu
    expect(normalizeCode("ABCDEI")).toBeNull(); // I exclu
    expect(peerIdFor("ABCD23")).toBe("agaf-abcd23");
  });
});

describe("hôte / client (lien mémoire)", () => {
  test("le welcome transmet seed, joueurs et modifications existantes", async () => {
    const host = makeHost();
    const y = groundY(host.world);
    host.world.setBlock(0, y, 0, AIR);
    host.world.setBlock(2, y + 1, 2, host.registry.require("base:wood"));
    const c = await join(host, "Zoé");
    expect(c.welcome.seed).toBe(SEED);
    expect(c.welcome.id).toBe(1);
    expect(c.welcome.players.map((p) => p.name)).toEqual(["Hôte"]);
    expect(c.world.getBlock(0, y, 0)).toBe(AIR);
    expect(c.world.getBlock(2, y + 1, 2)).toBe(c.registry.require("base:wood"));
    // le terrain non modifié est identique (régénéré depuis la seed)
    expect(c.world.getBlock(5, 10, 5)).toBe(host.world.getBlock(5, 10, 5));
    expect(host.session.playerCount).toBe(2);
  });

  test("un client casse un bloc : l'hôte et les autres clients le voient", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    const b = await join(host, "B");
    const y = groundY(host.world);
    a.game.player.pitch = -Math.PI / 2 + 0.01;
    a.game.updateTarget();
    expect(a.game.target).toMatchObject({ x: 0, y });
    expect(a.game.breakTarget()).toBe(true);
    expect(host.world.getBlock(0, y, 0)).toBe(AIR);
    expect(b.world.getBlock(0, y, 0)).toBe(AIR);
  });

  test("un client pose un bloc, l'hôte aussi : tout le monde converge", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    const b = await join(host, "B");
    const stone = host.registry.require("base:stone");
    const y = groundY(host.world) + 1;
    host.game.player.setPosition(3.5, y, 0.5);
    // L'hôte pose un bloc via son propre Game → diffusé aux deux clients.
    host.game.onEdit = (x, yy, z, id) => host.session.onLocalEdit(x, yy, z, id);
    host.game.player.pitch = -Math.PI / 2 + 0.01;
    host.game.updateTarget();
    host.game.select(host.game.hotbar.indexOf(stone));
    host.game.breakTarget();
    const t = host.game.target!;
    for (const c of [a, b]) expect(c.world.getBlock(t.x, t.y, t.z)).toBe(AIR);
  });

  test("modification hors de portée : refusée et corrigée chez l'émetteur seulement", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    const b = await join(host, "B");
    const y = groundY(host.world);
    const before = host.world.getBlock(14, y, 0);
    expect(before).not.toBe(AIR);
    // A triche : modifie localement un bloc à 14 blocs de lui puis l'annonce.
    a.world.setBlock(14, y, 0, AIR);
    a.session.onLocalEdit(14, y, 0, AIR);
    expect(host.world.getBlock(14, y, 0)).toBe(before);
    expect(b.world.getBlock(14, y, 0)).toBe(before);
    expect(a.world.getBlock(14, y, 0)).toBe(before); // correction reçue
  });

  test("bloc inconnu : refusé, aucune modification, correction renvoyée", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    const y = groundY(host.world);
    const before = host.world.getBlock(0, y, 0);
    a.conn.send({ t: "setBlock", x: 0, y, z: 0, b: "mod:inexistant" });
    expect(host.world.getBlock(0, y, 0)).toBe(before);
    expect([...host.world.allEdits()]).toEqual([]);
  });

  test("hauteur invalide et messages mal formés n'ont aucun effet", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    a.conn.send({ t: "setBlock", x: 0, y: 9999, z: 0, b: "base:stone" });
    a.conn.send({ t: "setBlock", x: 0, y: -5, z: 0, b: "base:stone" });
    a.conn.send({ t: "setBlock", x: 0.5, y: 5, z: 0, b: "base:stone" });
    a.conn.send("n'importe quoi");
    a.conn.send(null);
    expect([...host.world.allEdits()]).toEqual([]);
    expect(host.session.playerCount).toBe(2);
  });

  test("un pair qui n'envoie pas hello en premier est déconnecté", () => {
    const host = makeHost();
    const [c, h] = memoryPair();
    host.session.addConnection(h);
    let closed = false;
    c.onClose(() => (closed = true));
    c.send({ t: "setBlock", x: 0, y: 5, z: 0, b: "base:stone" });
    expect(closed).toBe(true);
    expect(host.session.playerCount).toBe(1);
  });

  test("version de protocole incompatible : rejet explicite", () => {
    const host = makeHost();
    const [c, h] = memoryPair();
    host.session.addConnection(h);
    const got: unknown[] = [];
    c.onMessage((m) => got.push(m));
    c.send({ t: "hello", v: PROTOCOL_VERSION + 1, name: "X" });
    expect(got[0]).toMatchObject({ t: "reject", reason: expect.stringContaining("protocole") });
    expect(host.session.playerCount).toBe(1);
  });

  test("salle pleine : le joueur en trop est refusé", async () => {
    const host = makeHost();
    for (let i = 1; i < MAX_PLAYERS; i++) await join(host, `J${i}`);
    expect(host.session.playerCount).toBe(MAX_PLAYERS);
    await expect(join(host, "En trop")).rejects.toThrow("Salle pleine");
    expect(host.session.playerCount).toBe(MAX_PLAYERS);
  });

  test("arrivée et départ sont annoncés, ids jamais réutilisés", async () => {
    const host = makeHost();
    let changes = 0;
    host.session.onPlayersChanged = () => changes++;
    const a = await join(host, "A");
    const b = await join(host, "B");
    expect([...a.session.remotes.keys()].sort()).toEqual([0, 2]);
    expect([...b.session.remotes.keys()].sort()).toEqual([0, 1]);
    b.conn.close();
    expect([...a.session.remotes.keys()]).toEqual([0]);
    expect(host.session.playerCount).toBe(2);
    const c = await join(host, "C");
    expect(c.welcome.id).toBe(3);
    expect(changes).toBe(4); // A, B, départ B, C
  });

  test("positions : relayées aux autres, jamais renvoyées à leur émetteur", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    const b = await join(host, "B");
    a.game.player.setPosition(7, 30, -2);
    a.game.player.yaw = 1.25;
    host.game.player.setPosition(1, 2, 3);
    a.session.tick(0.06); // envoie son état
    host.session.tick(0.06); // relaie
    expect(b.session.remotes.get(1)!.target).toMatchObject({ x: 7, y: 30, z: -2, yaw: 1.25 });
    expect(b.session.remotes.get(0)!.target).toMatchObject({ x: 1, y: 2, z: 3 });
    expect(a.session.remotes.has(1)).toBe(false);
    expect(host.session.remotes.get(1)!.target).toMatchObject({ x: 7, y: 30, z: -2 });
  });

  test("un nouvel arrivant reçoit l'historique complet des modifications", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    const y = groundY(host.world);
    a.game.player.pitch = -Math.PI / 2 + 0.01;
    a.game.updateTarget();
    a.game.breakTarget();
    const late = await join(host, "Tardif");
    expect(late.world.getBlock(0, y, 0)).toBe(AIR);
  });

  test("la fermeture de l'hôte est signalée au client", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    let closed = 0;
    a.session.onClosed(() => closed++);
    host.session.dispose();
    expect(closed).toBe(1);
    a.session.onClosed(() => closed++); // déjà fermé : appel immédiat
    expect(closed).toBe(2);
  });

  test("blocs inconnus du client (mod manquant) : ignorés et comptés", async () => {
    const host = makeHost();
    host.registry.register({ name: "mod:rubis", solid: true, transparent: false, top: 0xff0000, side: 0xff0000, bottom: 0xff0000 });
    host.world.setBlock(2, 40, 2, host.registry.require("mod:rubis"));
    const c = await join(host, "Sans mod");
    expect(c.session.skippedEdits).toBe(1);
    expect(c.world.getBlock(2, 40, 2)).toBe(AIR);
  });

  test("handshake : délai dépassé si l'hôte ne répond jamais", async () => {
    const [c] = memoryPair();
    await expect(new JoinRequest(c, "X", 20).ready).rejects.toThrow("Délai dépassé");
  });

  test("handshake : fermeture avant welcome", async () => {
    const [c, h] = memoryPair();
    const req = new JoinRequest(c, "X");
    h.close();
    await expect(req.ready).rejects.toThrow("fermée");
  });
});

describe("joueurs distants", () => {
  const s0 = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };

  test("le lissage converge vers la cible", () => {
    const r = new RemotePlayer(1, "A", s0);
    r.setTarget({ x: 10, y: 5, z: -4, yaw: 0, pitch: 0.3 });
    for (let i = 0; i < 120; i++) r.smooth(1 / 60);
    expect(r.shown.x).toBeCloseTo(10, 2);
    expect(r.shown.y).toBeCloseTo(5, 2);
    expect(r.shown.z).toBeCloseTo(-4, 2);
    expect(r.shown.pitch).toBeCloseTo(0.3, 2);
  });

  test("le lacet prend le plus court chemin autour de ±π", () => {
    const r = new RemotePlayer(1, "A", { ...s0, yaw: 3 });
    r.setTarget({ ...s0, yaw: -3 });
    r.smooth(1 / 60);
    expect(r.shown.yaw).toBeGreaterThan(3); // passe par π, pas par 0
    expect(r.shown.yaw).toBeLessThan(3 + 0.5);
  });

  test("n'est pas affecté par le framerate", () => {
    const a = new RemotePlayer(1, "A", s0);
    const b = new RemotePlayer(2, "B", s0);
    a.setTarget({ ...s0, x: 10 });
    b.setTarget({ ...s0, x: 10 });
    for (let i = 0; i < 30; i++) a.smooth(1 / 60);
    for (let i = 0; i < 120; i++) b.smooth(1 / 240);
    expect(a.shown.x).toBeCloseTo(b.shown.x, 3);
  });
});

// typage : `Connection` reste importé pour documenter le contrat utilisé ci-dessus.
export type _Conn = Connection;
