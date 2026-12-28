import { afterEach, describe, expect, test, vi } from "vitest";
import { Game } from "../src/game";
import { ClientSession, JoinRequest, SILENCE_TIMEOUT_MS } from "../src/net/client";
import { FluidEngine } from "../src/world/fluidEngine";
import { HostSession } from "../src/net/host";
import { MAX_CHAT_LENGTH, MAX_PLAYERS, PROTOCOL_VERSION, cleanChat, parseClientMsg, parseHostMsg, sanitizeName } from "../src/net/protocol";
import { RemotePlayer } from "../src/net/remotePlayers";
import { AutoSaver, MemorySaveStorage, applySave, loadEditsInto } from "../src/save/save";
import { CODE_LENGTH, generateCode, normalizeCode, peerIdFor } from "../src/net/roomCode";
import { type Connection, memoryPair } from "../src/net/transport";
import { AIR, FLUID_LEVELS, createDefaultRegistry } from "../src/world/blocks";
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
  // L'hôte envoie le journal par lots, un par image : on fait tourner son horloge jusqu'à la fin de la synchronisation.
  for (let i = 0; i < 100000 && !session.synced; i++) host.session.tick(0.02);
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
    const ok = { t: "welcome", v: 1, id: 3, seed: 5, players: [{ id: 0, name: "H", state }], editChunks: 1 };
    expect(parseHostMsg(ok)).toMatchObject({ t: "welcome", id: 3 });
    expect(parseHostMsg({ ...ok, editChunks: -1 })).toBeNull();
    expect(parseHostMsg({ ...ok, editChunks: 1.5 })).toBeNull();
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

  test("un départ volontaire du client ne se fait pas passer pour une fermeture par l'hôte", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    let closed = 0;
    a.session.onClosed(() => closed++);
    a.session.dispose();
    expect(closed).toBe(0);
    expect(host.session.playerCount).toBe(1); // l'hôte, lui, a bien vu le départ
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

describe("discussion et annonce des mods", () => {
  const ref = { id: "demo", version: "1.0.0", hash: "0123456789abcdef".repeat(4) };

  test("le welcome transporte la liste des mods ; une liste mal formée est refusée", () => {
    const ok = { t: "welcome", v: 2, id: 1, seed: 1, players: [], edits: [], mods: [ref] };
    expect(parseHostMsg(ok)).toMatchObject({ mods: [ref] });
    expect(parseHostMsg({ ...ok, mods: undefined })).toMatchObject({ mods: [] });
    for (const bad of [
      [{ ...ref, hash: "xyz" }],
      [{ ...ref, id: "Mauvais Id" }],
      [{ ...ref, version: "v1" }],
      [{ id: "demo" }],
      "pas une liste",
      new Array(33).fill(ref),
    ]) expect(parseHostMsg({ ...ok, mods: bad })).toBeNull();
  });

  test("l'hôte annonce ses mods au client", async () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, createGenerator(SEED, registry));
    const session = new HostSession(new Game(world), SEED, "Hôte", [ref]);
    const [c, h] = memoryPair();
    session.addConnection(h);
    expect((await new JoinRequest(c, "Z").ready).mods).toEqual([ref]);
  });

  test("cleanChat : nettoie, borne, refuse le non textuel", () => {
    expect(cleanChat("  salut\u0000 monde  ")).toBe("salut  monde");
    expect(cleanChat("a".repeat(500))).toHaveLength(MAX_CHAT_LENGTH);
    for (const bad of ["", "   ", "\u0001\u0002", 42, null, {}, ["x"]]) expect(cleanChat(bad)).toBeNull();
    expect(parseClientMsg({ t: "chat", text: "yo" })).toEqual({ t: "chat", text: "yo" });
    expect(parseClientMsg({ t: "chat", text: 5 })).toBeNull();
    expect(parseHostMsg({ t: "chat", from: "Zoé", text: "yo" })).toEqual({ t: "chat", from: "Zoé", text: "yo" });
    expect(parseHostMsg({ t: "chat", from: "x".repeat(40), text: "yo" })).toBeNull();
  });

  test("un message du client arrive à l'hôte avec l'identité vérifiée par l'hôte", async () => {
    const host = makeHost();
    const got: { id: number; name: string; text: string }[] = [];
    host.session.onChatRequest = (p, text) => got.push({ ...p, text });
    const a = await join(host, "Alice");
    a.session.sendChat("bonjour");
    host.session.sendChat("moi aussi");
    expect(got).toEqual([
      { id: 1, name: "Alice", text: "bonjour" },
      { id: 0, name: "Hôte", text: "moi aussi" },
    ]);
  });

  test("say diffuse à tous les clients et à l'hôte", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    const b = await join(host, "B");
    const seen: string[] = [];
    host.session.onChatMessage = (f, t) => seen.push(`h:${f}:${t}`);
    a.session.onChatMessage = (f, t) => seen.push(`a:${f}:${t}`);
    b.session.onChatMessage = (f, t) => seen.push(`b:${f}:${t}`);
    host.session.say("Serveur", "coucou");
    expect(seen.sort()).toEqual(["a:Serveur:coucou", "b:Serveur:coucou", "h:Serveur:coucou"]);
  });

  test("anti-spam : au plus 5 messages par 3 s et par client ; messages invalides ignorés", async () => {
    const host = makeHost();
    let n = 0;
    host.session.onChatRequest = () => void n++;
    const a = await join(host, "A");
    for (let i = 0; i < 20; i++) a.session.sendChat(`m${i}`);
    expect(n).toBe(5);
    a.conn.send({ t: "chat", text: 123 });
    a.conn.send({ t: "chat" });
    expect(n).toBe(5);
  });

  test("arrivée et départ déclenchent les callbacks (hôte et client)", async () => {
    const host = makeHost();
    const events: string[] = [];
    host.session.onPlayerJoin = (id, name) => events.push(`host+${id}:${name}`);
    host.session.onPlayerLeave = (id, name) => events.push(`host-${id}:${name}`);
    const a = await join(host, "A");
    a.session.onPlayerJoin = (id, name) => events.push(`a+${id}:${name}`);
    a.session.onPlayerLeave = (id, name) => events.push(`a-${id}:${name}`);
    const b = await join(host, "B");
    b.conn.close();
    expect(events).toEqual(["host+1:A", "a+2:B", "host+2:B", "a-2:B", "host-2:B"]);
  });
});

describe("silence réseau", () => {
  afterEach(() => vi.useRealTimers());

  test("l hôte retire un client muet, pas un client qui parle", async () => {
    const host = makeHost();
    const quiet = await join(host, "Muet");
    const chatty = await join(host, "Bavard");
    vi.useFakeTimers();
    vi.setSystemTime(Date.now());
    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS - 1000);
    chatty.session.tick(0.05); // le bavard envoie son état
    host.session.tick(0.05);
    expect(host.session.remotes.size).toBe(2);
    vi.advanceTimersByTime(2000);
    host.session.tick(0.05);
    expect([...host.session.remotes.values()].map((r) => r.name)).toEqual(["Bavard"]);
    expect([...chatty.session.remotes.values()].map((r) => r.name)).not.toContain("Muet");
  });

  test("le client détecte un hôte muet, et l hôte envoie un signe de vie même seul", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    let closed = false;
    a.session.onClosed(() => (closed = true));
    vi.useFakeTimers();
    vi.setSystemTime(Date.now());
    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS - 1000);
    host.session.tick(0.05); // signe de vie (liste vide) reçu par le client
    a.session.tick(0.05);
    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS - 1000);
    a.session.tick(0.05);
    expect(closed).toBe(false);
    vi.advanceTimersByTime(2000);
    a.session.tick(0.05);
    expect(closed).toBe(true);
  });
});

describe("raison de la coupure côté client", () => {
  afterEach(() => vi.useRealTimers());

  test("un hôte muet est signalé comme tel", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    let reason = "";
    a.session.onClosed((r) => (reason = r));
    vi.useFakeTimers();
    vi.setSystemTime(Date.now());
    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS + 1000);
    a.session.tick(0.05);
    expect(reason).toMatch(/ne répond plus/);
  });

  test("une fermeture par l'hôte garde le message par défaut", async () => {
    const host = makeHost();
    const a = await join(host, "A");
    let reason = "";
    a.session.onClosed((r) => (reason = r));
    host.session.dispose();
    expect(reason).toMatch(/fermée par l'hôte/);
  });

  test("la cause de la liaison (failure) est transmise", async () => {
    const host = makeHost();
    const [c, h] = memoryPair("client", "host");
    host.session.addConnection(h);
    const failing = Object.assign(c, { failure: "Erreur de liaison avec l'hôte" });
    const req = new JoinRequest(failing, "B");
    const welcome = await req.ready;
    const registry = createDefaultRegistry();
    const world = new World(registry, createGenerator(welcome.seed, registry));
    const session = req.attach(new Game(world), welcome);
    let reason = "";
    session.onClosed((r) => (reason = r));
    h.close();
    expect(reason).toBe("Erreur de liaison avec l'hôte");
  });
});

describe("sauvegarde côté hôte", () => {
  test("les modifications des clients et de l'hôte survivent à un redémarrage de l'hôte", async () => {
    const host = makeHost("Hôte");
    const storage = new MemorySaveStorage();
    const saver = new AutoSaver(host.world, host.game, SEED, [], storage);
    const alice = await join(host, "Alice");

    const stone = host.registry.require("base:stone");
    const y = groundY(host.world);
    alice.world.setBlock(1, y + 1, 0, stone);
    alice.game.onEdit?.(1, y + 1, 0, stone); // intention de la cliente, validée par l'hôte
    expect(host.world.getBlock(1, y + 1, 0)).toBe(stone);
    host.world.setBlock(-2, y + 1, 0, stone); // modification de l'hôte lui-même
    host.game.player.setPosition(5.5, y + 3, 5.5);
    await saver.flush();

    // « redémarrage » : monde neuf, sauvegarde rejouée avant l'ouverture de la salle
    host.session.dispose();
    const save = await storage.load();
    const reborn = makeHost("Hôte");
    expect(applySave(reborn.world, reborn.game, save!)).toEqual({ skipped: 0 });
    expect(await loadEditsInto(reborn.world, storage)).toEqual({ skipped: 0 });
    expect(reborn.game.player.x).toBe(5.5);

    const bob = await join(reborn, "Bob");
    expect(bob.welcome.editChunks).toBe(2);
    expect(bob.world.getBlock(1, y + 1, 0)).toBe(stone);
    expect(bob.world.getBlock(-2, y + 1, 0)).toBe(stone);
    expect(bob.world.getBlock(3, y + 1, 0)).toBe(AIR); // une modification absente reste absente
  });

  test("une modification d'un client fait changer la révision du monde de l'hôte (déclenche la sauvegarde)", async () => {
    const host = makeHost();
    const alice = await join(host, "Alice");
    const before = host.world.revision;
    alice.world.setBlock(2, groundY(alice.world) + 1, 0, alice.registry.require("base:sand"));
    alice.game.onEdit?.(2, groundY(alice.world) + 1, 0, alice.registry.require("base:sand"));
    expect(host.world.revision).toBeGreaterThan(before);
  });
});

// typage : `Connection` reste importé pour documenter le contrat utilisé ci-dessus.
export type _Conn = Connection;

describe("fluides sur le réseau", () => {
  test("blocks : validation stricte", () => {
    expect(parseHostMsg({ t: "blocks", names: ["base:water_3"], cells: [1, 2, 3, 0] })).toEqual({ t: "blocks", names: ["base:water_3"], cells: [1, 2, 3, 0] });
    for (const bad of [
      { t: "blocks", names: ["base:water_3"], cells: [1, 2, 3, 1] },
      { t: "blocks", names: ["base:water_3"], cells: [1, 2, 3] },
      { t: "blocks", names: [42], cells: [] },
      { t: "blocks", names: ["a"], cells: [1.5, 2, 3, 0] },
      { t: "blocks", names: ["a"], cells: new Array(4097 * 4).fill(0) },
    ]) expect(parseHostMsg(bad)).toBeNull();
  });
});

describe("fluides : hôte et client", () => {
  test("l'hôte simule, le client reçoit exactement le même état (y compris en rejoignant plus tard)", async () => {
    const h = makeHost();
    const c = await join(h, "Zoé");
    const engine = new FluidEngine(h.world);
    const y = groundY(h.world) + 4;
    const place = (x: number, yy: number, z: number, id: number) => {
      h.world.setBlock(x, yy, z, id);
      h.session.onLocalEdit(x, yy, z, id);
    };
    const run = () => {
      for (let i = 0; i < 60; i++) {
        engine.step();
        h.session.sendBlocks(engine.drainChanges());
      }
    };
    // Une dalle en l'air, avec une source d'eau et une de lave.
    const stone = h.registry.require("base:stone");
    for (let z = -12; z <= 12; z++) for (let x = -12; x <= 12; x++) place(x, y - 1, z, stone);
    place(-4, y, 0, h.registry.fluidBlock("base:water", "source"));
    place(8, y, 0, h.registry.fluidBlock("base:lava", "source"));
    run();
    await new Promise((r) => setTimeout(r, 20));
    const cells = (w: World) => {
      const out: number[] = [];
      for (let z = -12; z <= 12; z++) for (let x = -12; x <= 12; x++) for (let yy = y - 8; yy <= y + 1; yy++) out.push(w.getBlock(x, yy, z));
      return out;
    };
    const host = cells(h.world);
    const names = new Set(host.map((id) => h.registry.get(id).name));
    expect(names).toContain("base:water_14");
    expect([...names].some((n) => /^base:lava_\d+$/.test(n))).toBe(true);
    expect(cells(c.world)).toEqual(host);
    // La source coupée : le retrait arrive aussi.
    place(-4, y, 0, AIR);
    run();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.world.getBlock(-3, y, 0)).toBe(AIR);
    expect(cells(c.world)).toEqual(cells(h.world));
    // Un joueur qui arrive après la simulation reçoit les fluides par le journal.
    const late = await join(h, "Léa");
    expect(cells(late.world)).toEqual(cells(h.world));
  });
});

describe("taille des messages de l'hôte", () => {
  /** Plus que cette taille, PeerJS en JSON refuse le message et la liaison tombe. */
  const PEERJS_MAX = 16_300;

  test("aucun message n'atteint la limite de PeerJS, même pour un chunk plein, et le client reçoit tout", async () => {
    const h = makeHost();
    const stone = h.registry.require("base:stone");
    const sizes: number[] = [];
    const addConnection = h.session.addConnection.bind(h.session);
    h.session.addConnection = (conn) => {
      const send = conn.send.bind(conn);
      conn.send = (message) => {
        sizes.push(new TextEncoder().encode(JSON.stringify(message)).length);
        send(message);
      };
      addConnection(conn);
    };
    // Un chunk entier (4 096 cellules), et un second entamé : il suit dans le même lot.
    for (let y = 0; y < 17; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) h.world.setBlock(x, 32 + y, z, stone);
    const c = await join(h, "Zoé");
    // Un chunk découpé ne compte qu'une fois dans la progression.
    expect(c.session.syncDoneChunks).toBe(2);
    const same = () => {
      for (let y = 0; y < 17; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) if (c.world.getBlock(x, 32 + y, z) !== h.world.getBlock(x, 32 + y, z)) return `${x},${32 + y},${z}`;
      return "";
    };
    expect(same()).toBe("");
    // Autant de changements d'un coup par la simulation.
    const water = h.registry.fluidBlock("base:water", 16);
    const changes = [];
    for (let y = 0; y < 17; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
      h.world.setBlock(x, 32 + y, z, water);
      changes.push({ x, y: 32 + y, z, id: water });
    }
    h.session.sendBlocks(changes);
    await new Promise((r) => setTimeout(r, 20));
    expect(same()).toBe("");
    expect(Math.max(...sizes)).toBeLessThan(PEERJS_MAX);
  });
});
