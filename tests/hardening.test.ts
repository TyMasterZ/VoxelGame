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

});

describe("accueil de l'hôte", () => {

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
