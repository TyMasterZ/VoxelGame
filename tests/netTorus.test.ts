import { describe, expect, test } from "vitest";
import { handleBuiltinCommand } from "../src/commands";
import { Game } from "../src/game";
import { ClientSession, JoinRequest } from "../src/net/client";
import { HostSession } from "../src/net/host";
import { parseHostMsg } from "../src/net/protocol";
import { memoryPair } from "../src/net/transport";
import { createDefaultRegistry } from "../src/world/blocks";
import { Bounded } from "../src/world/bounded";
import { type WorldProfile } from "../src/world/profile";
import { Torus } from "../src/world/torus";
import { createTorusGenerator } from "../src/world/torusGen";
import { World } from "../src/world/world";
import { createGenerator } from "../src/world/worldgen";

const N = 32;
const S = N * 16;
const SEED = 9;

function build(profile: WorldProfile, seed: number) {
  const registry = createDefaultRegistry();
  let world: World;
  if (profile.kind === "torus") {
    const t = new Torus(profile.faceChunks);
    world = new World(registry, createTorusGenerator(seed, registry, t));
    world.topology = t;
  } else {
    const b = new Bounded(profile.faceChunks);
    world = new World(registry, createGenerator(seed, registry));
    world.topology = b;
  }
  world.profile = profile;
  const half = profile.faceChunks * 8;
  return { world, game: new Game(world, half + 0.5, half + 0.5), registry };
}

async function setup(profile: WorldProfile) {
  const h = build(profile, SEED);
  const session = new HostSession(h.game, SEED, "Hôte");
  const [clientEnd, hostEnd] = memoryPair("client", "host");
  session.addConnection(hostEnd);
  const req = new JoinRequest(clientEnd, "Zoé");
  const welcome = await req.ready;
  const c = build(welcome.world!, welcome.seed);
  const client: ClientSession = req.attach(c.game, welcome);
  c.game.onEdit = (x, y, z, id) => client.onLocalEdit(x, y, z, id);
  return { h, session, c, client, welcome };
}

describe("multijoueur : mondes bornés", () => {
  for (const kind of ["bounded", "torus"] as const) {
    test(`${kind} : le welcome annonce le monde et le client apparaît au centre`, async () => {
      const { welcome, c, session } = await setup({ kind, faceChunks: N });
      expect(welcome.world).toEqual({ kind, faceChunks: N });
      expect(c.world.profile).toEqual({ kind, faceChunks: N });
      expect(session.remotes.size).toBe(1);
      expect(session.remotes.get(1)!.target.x).toBeCloseTo(S / 2 + 0.5);
    });
  }

  test("welcome : un monde invalide est refusé", () => {
    const state = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
    const base = { t: "welcome", v: 3, id: 1, seed: 1, players: [{ id: 0, name: "H", state }], edits: [] };
    expect(parseHostMsg({ ...base, world: { kind: "torus", faceChunks: 64 } })).toMatchObject({ world: { kind: "torus" } });
    expect(parseHostMsg({ ...base, world: { kind: "flat" } })).toBeNull();
    expect(parseHostMsg({ ...base, world: { kind: "torus", faceChunks: 3 } })).toBeNull();
  });

  test("tore : le client casse un bloc au bord, l'hôte le voit de l'autre côté", async () => {
    const { h, c, session } = await setup({ kind: "torus", faceChunks: N });
    const y = Game.surfaceY(h.world, S - 1, 100) - 1;
    session.teleportRemote(1, S - 1.2, 100.5, 0);
    const stone = h.registry.require("base:stone");
    h.world.setBlock(S - 1, y, 100, stone);
    c.world.setBlock(S - 1, y, 100, stone);
    expect(c.game.world.setBlock(S - 1, y, 100, 0)).toBe(true);
    c.game.onEdit?.(S - 1, y, 100, 0);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.world.getBlock(S - 1, y, 100)).toBe(0);
    expect(h.world.getBlock(-1, y, 100)).toBe(0);
  });

  test("tore : passer le bord n'est pas pris pour une téléportation", async () => {
    const { session, c, client } = await setup({ kind: "torus", faceChunks: N });
    const p = c.game.player;
    session.teleportRemote(1, S - 0.1, 50.5, 0);
    client.tick(0.06);
    session.tick(0.06);
    p.setPosition(0.4, p.y, 50.5); // recalé de l'autre côté
    client.tick(0.06);
    session.tick(0.06);
    const x = session.remotes.get(1)!.target.x;
    expect(((x % S) + S) % S).toBeCloseTo(0.4); // accepté, et sans traverser la carte à l'écran
    expect(Math.abs(x - (S - 0.1))).toBeLessThan(2);
  });

  test("bornée : le mur est incassable côté hôte (la modification est refusée)", async () => {
    const { h, session, c } = await setup({ kind: "bounded", faceChunks: N });
    c.game.player.setPosition(S - 1.5, 30, 100.5);
    client_tick(session);
    expect(h.world.setBlock(S, 20, 100, 0)).toBe(false);
  });

  test("/tpbord d'un client le téléporte (l'hôte exécute, le client reçoit tp)", async () => {
    const { h, session, c } = await setup({ kind: "torus", faceChunks: N });
    const say: string[] = [];
    const local = { profile: h.world.profile, teleport: (id: number, x: number, z: number, yaw: number) => (id === 0 ? h.game.teleport(x, z, yaw) : session.teleportRemote(id, x, z, yaw)) };
    expect(handleBuiltinCommand({ id: 1, name: "Zoé" }, "/tpcoin sud-est", session, (_f, t) => say.push(t), local)).toBe(true);
    expect(c.game.player.x).toBeCloseTo(S - 0.5);
    expect(c.game.player.z).toBeCloseTo(S - 0.5);
    expect(say.at(-1)).toMatch(/Téléporté/);
  });
});

function client_tick(session: HostSession) {
  session.tick(0.1);
}
