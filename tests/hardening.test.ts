import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { Game } from "../src/game";
import { sha256Hex } from "../src/modding/sha256";
import { ClientSession, JoinRequest } from "../src/net/client";
import { HostSession } from "../src/net/host";
import { parseHostMsg } from "../src/net/protocol";
import { CODE_LENGTH, generateCode, normalizeCode } from "../src/net/roomCode";
import { memoryPair } from "../src/net/transport";
import { SAVE_VERSION, applySave, createSave, parseSave } from "../src/save/save";
import { createDefaultRegistry } from "../src/world/blocks";
import { ChunkBudget, MAX_EDIT_CHUNKS } from "../src/world/chunkBudget";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";

function makeWorld(seed = 1) {
  const registry = createDefaultRegistry();
  const world = new World(registry, createGenerator(seed, registry));
  return { registry, world, game: new Game(world) };
}

describe("sha256Hex", () => {
  test.each(["", "abc", "é€😀", "x".repeat(55), "x".repeat(56), "x".repeat(64), "x".repeat(1000)])("identique à node:crypto (%#)", (text) => {
    expect(sha256Hex(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
  });
});

describe("code de salle", () => {
  test("tiré de crypto : bon format et assez varié", () => {
    const codes = new Set(Array.from({ length: 200 }, () => generateCode()));
    expect(codes.size).toBeGreaterThan(190);
    for (const c of codes) {
      expect(c).toHaveLength(CODE_LENGTH);
      expect(normalizeCode(c)).toBe(c);
    }
  });
});

describe("sauvegarde : bornes", () => {
  const good = () => {
    const { world, game } = makeWorld();
    return JSON.parse(JSON.stringify(createSave(world, game, 1, []))) as Record<string, unknown> & { player: Record<string, number>; mods: unknown[] };
  };

  test("refuse position ou angles démesurés, trop de mods, champs de mod énormes", () => {
    expect(parseSave(good())).not.toBeNull();
    const far = good();
    far.player.x = 1e12;
    expect(parseSave(far)).toBeNull();
    const spin = good();
    spin.player.yaw = 1e9;
    expect(parseSave(spin)).toBeNull();
    const many = good();
    many.mods = Array.from({ length: 33 }, () => ({ id: "a", version: "1", hash: "h" }));
    expect(parseSave(many)).toBeNull();
    const huge = good();
    huge.mods = [{ id: "a".repeat(1000), version: "1", hash: "h" }];
    expect(parseSave(huge)).toBeNull();
    expect(good().version).toBe(SAVE_VERSION);
  });

  test("applySave borne les chunks créés par un journal étalé", () => {
    const { world, game } = makeWorld();
    const stone = "base:stone";
    const edits: [number, number, number, string][] = [];
    for (let i = 0; i < MAX_EDIT_CHUNKS + 100; i++) edits.push([i * 16, 10, 0, stone]);
    const save = { ...createSave(world, game, 1, []), edits };
    const { skipped } = applySave(world, game, save);
    expect(skipped).toBe(100);
  });
});

describe("ChunkBudget", () => {
  test("laisse passer les chunks déjà vus, refuse les nouveaux au-delà de la limite", () => {
    const b = new ChunkBudget(2);
    expect(b.allows(0, 0, 0)).toBe(true);
    expect(b.allows(5, 5, 5)).toBe(true); // même chunk
    expect(b.allows(16, 0, 0)).toBe(true);
    expect(b.allows(32, 0, 0)).toBe(false);
    expect(b.allows(-1, 0, 0)).toBe(false);
    expect(b.allows(0, 0, 0)).toBe(true);
  });
});

describe("accueil de l'hôte", () => {
  test("un accueil hostile aux modifications étalées ne fait pas créer des milliers de chunks", () => {
    const host = makeWorld();
    const [c, h] = memoryPair();
    const edits: [number, number, number, string][] = [];
    for (let i = 0; i < MAX_EDIT_CHUNKS + 50; i++) edits.push([i * 16, 10, 0, "base:stone"]);
    const welcome = parseHostMsg({ t: "welcome", v: 2, id: 1, seed: 1, players: [], edits, mods: [] });
    expect(welcome?.t).toBe("welcome");
    if (welcome?.t !== "welcome") return;
    const session = new ClientSession(c, host.game, welcome, "Moi", [], false);
    expect(session.skippedEdits).toBe(50);
    h.close();
  });

  test("le pseudo attribué par l'hôte est connu du client", async () => {
    const reg = createDefaultRegistry();
    const world = new World(reg, createGenerator(1, reg));
    const hostSession = new HostSession(new Game(world), 1, "Hôte");
    const [c, h] = memoryPair("client", "host");
    hostSession.addConnection(h);
    const req = new JoinRequest(c, "Hôte"); // doublon du pseudo de l'hôte
    const welcome = await req.ready;
    const me = makeWorld(welcome.seed);
    const session = req.attach(me.game, welcome);
    expect(session.localName).not.toBe("Hôte");
    expect(session.localName).toBe(welcome.name);
  });
});
