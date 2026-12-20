import { WORLD_MAX_Y, WORLD_MIN_Y } from "../src/world/chunk";
import { describe, expect, it } from "vitest";
import { handleBuiltinCommand } from "../src/commands";
import { Game } from "../src/game";
import { SoloSession } from "../src/net/session";
import { Bounded } from "../src/world/bounded";
import { createDefaultRegistry } from "../src/world/blocks";
import { parseProfile, type WorldProfile } from "../src/world/profile";
import { edgeTarget } from "../src/world/teleport";
import { World } from "../src/world/world";
import { createGenerator, withBedrockFloor } from "../src/world/worldgen";

const N = 32;
const S = N * 16;

function make() {
  const registry = createDefaultRegistry();
  const w = new World(registry, withBedrockFloor(registry, createGenerator(3, registry)));
  w.topology = new Bounded(N);
  w.profile = { kind: "bounded", faceChunks: N };
  return { w, game: new Game(w, S / 2 + 0.5, S / 2 + 0.5), registry };
}

describe("monde plat borné", () => {
  it("le mur invisible est solide, non brisable et jamais visé", () => {
    const { w, registry } = make();
    const barrier = registry.require("base:barrier");
    for (const [x, z] of [[-1, 10], [S, 10], [10, -1], [10, S]] as const) {
      expect(w.getBlock(x, 20, z)).toBe(barrier);
      expect(w.setBlock(x, 20, z, 0)).toBe(false);
    }
    expect(w.getBlock(0, 20, 0)).not.toBe(barrier);
  });

  it("le joueur ne peut pas franchir le mur", () => {
    const { w, game } = make();
    const p = game.player;
    game.teleport(S - 1.5, 100.5, 0);
    p.yaw = -Math.PI / 2; // vers l'est
    for (let i = 0; i < 240; i++) game.update(1 / 60, { forward: 1, back: 0, left: 0, right: 0, jump: false, sprint: true } as never);
    expect(p.x).toBeLessThan(S);
    expect(w.getBlock(Math.floor(p.x), 30, Math.floor(p.z))).not.toBe(w.registry.require("base:barrier"));
  });

  it("le sol est en bedrock incassable", () => {
    const { w, registry } = make();
    const bedrock = registry.require("base:bedrock");
    for (const [x, z] of [[0, 0], [100, 37], [S - 1, S - 1]] as const) {
      expect(w.getBlock(x, WORLD_MIN_Y, z)).toBe(bedrock);
      expect(w.setBlock(x, WORLD_MIN_Y, z, 0)).toBe(false);
      expect(w.getBlock(x, WORLD_MIN_Y + 1, z)).not.toBe(bedrock);
      expect(w.getBlock(x, 0, z)).not.toBe(bedrock);
    }
  });

  it("profil sauvegardable", () => {
    expect(parseProfile({ kind: "bounded", faceChunks: 40 })).toEqual({ kind: "bounded", faceChunks: 40 });
    expect(parseProfile({ kind: "globe", faceChunks: 40 })).toBeNull();
    expect(parseProfile({ kind: "flat" })).toBeNull();
    expect(parseProfile(undefined)).toBeNull();
  });
});

describe("téléportation aux bords et aux coins", () => {
  const bounded: WorldProfile = { kind: "bounded", faceChunks: N };
  const torus: WorldProfile = { kind: "torus", faceChunks: N };

  it("calcule les 4 bords et les 4 coins", () => {
    expect(edgeTarget(bounded, "nord")).toEqual({ x: S / 2, z: 1.5, yaw: Math.atan2(-0, 1) });
    expect(edgeTarget(bounded, "sud")!.z).toBe(S - 1.5);
    expect(edgeTarget(bounded, "est")!.x).toBe(S - 1.5);
    expect(edgeTarget(bounded, "ouest")!.x).toBe(1.5);
    const ne = edgeTarget(bounded, "nord-est")!;
    expect([ne.x, ne.z]).toEqual([S - 1.5, 1.5]);
    const so = edgeTarget(torus, "sud-ouest")!;
    expect([so.x, so.z]).toEqual([0.5, S - 0.5]);
    expect(edgeTarget(bounded, "haut")).toBeNull();
    expect(edgeTarget(null, "nord")).toBeNull();
  });

  it("les commandes /tpbord et /tpcoin déplacent le joueur local", () => {
    const { game } = make();
    const session = new SoloSession("X");
    const said: string[] = [];
    const local = { profile: bounded as WorldProfile | null, teleport: (_id: number, x: number, z: number, yaw: number) => game.teleport(x, z, yaw) };
    const run = (line: string) => handleBuiltinCommand({ id: session.localId, name: "X" }, line, session, (_f, t) => said.push(t), local);
    expect(run("/tpbord est")).toBe(true);
    expect(game.player.x).toBe(S - 1.5);
    expect(run("/tpcoin sud-ouest")).toBe(true);
    expect([game.player.x, game.player.z]).toEqual([1.5, S - 1.5]);
    expect(run("/tpbord dessus")).toBe(true);
    expect(said.at(-1)).toMatch(/Usage/);
    expect(handleBuiltinCommand({ id: session.localId, name: "X" }, "/tpbord nord", session, (_f, t) => said.push(t), { profile: null, teleport: () => {} })).toBe(true);
    expect(said.at(-1)).toMatch(/indisponible/);
  });
});

describe("hauteur du monde", () => {
  it("plafond invisible à y = 256 : infranchissable, rien ne s'y pose", () => {
    const { w, registry } = make();
    const barrier = registry.require("base:barrier");
    expect(w.getBlock(10, WORLD_MAX_Y, 10)).toBe(barrier);
    expect(w.getBlock(10, WORLD_MAX_Y - 1, 10)).toBe(0);
    expect(w.setBlock(10, WORLD_MAX_Y - 1, 10, registry.require("base:stone"))).toBe(true);
    expect(w.setBlock(10, WORLD_MAX_Y, 10, registry.require("base:stone"))).toBe(false);
  });
});
