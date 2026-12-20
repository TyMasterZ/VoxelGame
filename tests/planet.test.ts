import { describe, expect, it } from "vitest";
import { createDefaultRegistry } from "../src/world/blocks";
import { Chunk } from "../src/world/chunk";
import { ChunkKind, Planet } from "../src/world/planet";
import { createPlanetGenerator } from "../src/world/planetgen";
import { parseProfile } from "../src/world/profile";
import { createSave, parseSave } from "../src/save/save";
import { Game } from "../src/game";
import { World } from "../src/world/world";

const SEED = 1234;
const planet = new Planet(8); // faces de 128 blocs, H = 64

function makeWorld(): World {
  const registry = createDefaultRegistry();
  const world = new World(registry, createPlanetGenerator(SEED, registry, planet), -Infinity, Infinity);
  world.profile = { kind: "planet", faceChunks: 8 };
  world.upAt = planet.upAt;
  world.blockUp = (x, y, z) => planet.blockUp(x, y, z);
  return world;
}

describe("profil de monde", () => {
  it("absent = plat ; valeurs hors bornes refusées", () => {
    expect(parseProfile(undefined)).toEqual({ kind: "flat" });
    expect(parseProfile({ kind: "planet", faceChunks: 8 })).toEqual({ kind: "planet", faceChunks: 8 });
    expect(parseProfile({ kind: "planet", faceChunks: 3 })).toBeNull();
    expect(parseProfile({ kind: "planet", faceChunks: 10001 })).toBeNull();
    expect(parseProfile({ kind: "planet", faceChunks: 8.5 })).toBeNull();
    expect(parseProfile("x")).toBeNull();
  });
});

describe("classification des chunks", () => {
  it("est cohérente avec la génération bloc par bloc", () => {
    const registry = createDefaultRegistry();
    const gen = createPlanetGenerator(SEED, registry, planet);
    const stone = registry.require("base:stone");
    const range = [-6, -5, -4, -3, -1, 0, 1, 2, 3, 4, 5];
    let air = 0;
    let solid = 0;
    for (const cx of range) for (const cy of range) for (const cz of range) {
      const kind = planet.classify(cx, cy, cz);
      const chunk = new Chunk(cx, cy, cz);
      gen(chunk);
      if (kind === ChunkKind.Air) {
        air++;
        expect(chunk.data.every((b) => b === 0)).toBe(true);
      } else if (kind === ChunkKind.Solid) {
        solid++;
        expect(chunk.data.every((b) => b === stone)).toBe(true);
      }
    }
    expect(air).toBeGreaterThan(0);
    expect(solid).toBeGreaterThan(0);
  });
});

describe("terrain de la planète", () => {
  it("est déterministe et plein jusqu'au centre (bedrock au cœur)", () => {
    const a = makeWorld();
    const b = makeWorld();
    for (const [x, y, z] of [[0, 0, 0], [-1, -1, -1], [10, -20, 30], [63, 0, 0], [0, -64, 5]] as const) {
      expect(a.getBlock(x, y, z)).toBe(b.getBlock(x, y, z));
    }
    const bedrock = a.registry.require("base:bedrock");
    expect(a.getBlock(0, 0, 0)).toBe(bedrock);
    expect(a.getBlock(-1, -1, -1)).toBe(bedrock);
    expect(a.registry.get(a.getBlock(0, 0, 30)).solid).toBe(true);
  });

  it("n'a pas de coupure aux arêtes : le relief varie peu d'un bloc au suivant", () => {
    const H = planet.half;
    // chemin le long de l'équateur : face +Z puis, après l'arête, face +X
    const path: [number, number, number][] = [];
    for (let x = H - 8; x <= H - 1; x++) path.push([x, 0, H - 1]);
    for (let z = H - 2; z >= H - 8; z--) path.push([H - 1, 0, z]);
    const offs = path.map(([x, y, z]) => planet.surfaceOffset(SEED, planet.project(x, y, z)));
    for (let i = 1; i < offs.length; i++) expect(Math.abs(offs[i]! - offs[i - 1]!)).toBeLessThanOrEqual(3);
    // et la roche est pleine juste sous le sol de chaque côté
    const w = makeWorld();
    const solid = (x: number, y: number, z: number) => w.registry.get(w.getBlock(x, y, z)).solid;
    expect(solid(H - 1, 0, H - 20)).toBe(true);
    expect(solid(H - 20, 0, H - 1)).toBe(true);
  });

  it("apparaît sur le sol, haut = +Z, sans chute", () => {
    const w = makeWorld();
    const spawn = planet.spawn(SEED);
    const game = new Game(w, 0.5, 0.5, spawn);
    expect(game.player.upIndex).toBe(4);
    for (let i = 0; i < 60; i++) game.update(1 / 60, { forward: 0, strafe: 0, jump: false, sprint: false });
    expect(game.player.onGround).toBe(true);
    expect(Math.abs(game.player.z - spawn.z)).toBeLessThan(0.5);
  });
});

describe("sauvegarde d'une planète", () => {
  it("conserve le profil et le haut du joueur ; un ancien fichier reste plat", () => {
    const w = makeWorld();
    const game = new Game(w, 0.5, 0.5, planet.spawn(SEED));
    const save = createSave(w, game, SEED, []);
    expect(save.world).toEqual({ kind: "planet", faceChunks: 8 });
    expect(save.player.up).toBe(4);
    const back = parseSave(JSON.parse(JSON.stringify(save)));
    expect(back?.world).toEqual({ kind: "planet", faceChunks: 8 });
    expect(back?.player.up).toBe(4);

    const flatRegistry = createDefaultRegistry();
    const flat = new World(flatRegistry, () => {});
    const flatSave = createSave(flat, new Game(flat), 1, []);
    expect(flatSave.world).toBeUndefined();
    expect(parseSave(JSON.parse(JSON.stringify(flatSave)))?.world).toBeUndefined();
    expect(parseSave({ ...JSON.parse(JSON.stringify(save)), world: { kind: "planet", faceChunks: 1 } })).toBeNull();
  });
});
