import { WORLD_MIN_Y } from "../src/world/chunk";
import { describe, expect, it } from "vitest";
import { Torus } from "../src/world/torus";
import { createTorusGenerator, SAFE_FLOOR, SAFE_SIZE, torusSafeCube } from "../src/world/torusGen";

import { createDefaultRegistry } from "../src/world/blocks";
import { World } from "../src/world/world";
import { Game } from "../src/game";
import { parseProfile } from "../src/world/profile";
import { CHUNK_SIZE } from "../src/world/chunk";

const N = 32;
function make(seed = 7) {
  const registry = createDefaultRegistry();
  const torus = new Torus(N);
  const w = new World(registry, createTorusGenerator(seed, registry, torus));
  w.topology = torus;
  w.profile = { kind: "torus", faceChunks: N };
  return { w, torus, registry };
}
const surface = (w: World, x: number, z: number) => {
  for (let y = 62; y > 0; y--) if (w.getBlock(x, y, z) !== 0) return y;
  return 0;
};

describe("Torus", () => {
  it("revient au point de départ après un tour complet", () => {
    const t = new Torus(N);
    const o = { x: 0, z: 0 };
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as [number, number][]) {
      t.canonical(100 + dx * t.size, 200 + dz * t.size, o);
      expect(o).toEqual({ x: 100, z: 200 });
    }
  });

  it("exit recale par translation pure", () => {
    const t = new Torus(N);
    expect(t.exit(10, 10)).toBeNull();
    const r = t.exit(t.size + 0.5, -0.25)!;
    expect(r.x).toBeCloseTo(0.5);
    expect(r.z).toBeCloseTo(t.size - 0.25);
    expect([r.link.m00, r.link.m01, r.link.m10, r.link.m11]).toEqual([1, 0, 0, 1]);
  });

  it("place les chunks au-delà du bord par translation", () => {
    const t = new Torus(N);
    expect(t.chunk(3, 4)).toEqual({ cx: 3, cz: 4, place: t.placement(0) });
    const r = t.chunk(N + 2, -1)!;
    expect([r.cx, r.cz]).toEqual([2, N - 1]);
    expect([r.place.tx, r.place.tz]).toEqual([t.size, -t.size]);
    expect(r.place.id).not.toBe(0);
  });
});

describe("monde en tore", () => {
  it("le relief est continu et identique de part et d'autre des bords", () => {
    const { w, torus } = make();
    const S = torus.size;
    for (const z of [10, 123, 300]) {
      expect(Math.abs(surface(w, S - 1, z) - surface(w, S, z))).toBeLessThanOrEqual(3);
      expect(surface(w, S, z)).toBe(surface(w, 0, z));
      expect(surface(w, -1, z)).toBe(surface(w, S - 1, z));
    }
    for (const x of [10, 123, 300]) {
      expect(Math.abs(surface(w, x, S - 1) - surface(w, x, S))).toBeLessThanOrEqual(3);
      expect(surface(w, x, S + 1)).toBe(surface(w, x, 1));
    }
  });

  it("casser un bloc au bord remaille le chunk du côté opposé", () => {
    const { w, torus } = make();
    const S = torus.size;
    const y = surface(w, 0, 50);
    w.takeDirty();
    expect(w.setBlock(-1 + S, y, 50, 0)).toBe(true);
    expect(w.getBlock(-1, y, 50)).toBe(0);
    w.setBlock(0, y, 50, 0);
    const dirty = w.takeDirty();
    expect(dirty).toContain(`${N - 1},${Math.floor(y / CHUNK_SIZE)},${Math.floor(50 / CHUNK_SIZE)}`);
  });

  it("fond en bedrock incassable et enceinte de sécurité", () => {
    const { w, torus, registry } = make();
    const bedrock = registry.require("base:bedrock");
    expect(w.getBlock(40, WORLD_MIN_Y, 40)).toBe(bedrock);
    expect(w.setBlock(40, WORLD_MIN_Y, 40, 0)).toBe(false);
    expect(w.getBlock(40, WORLD_MIN_Y + 1, 40)).not.toBe(bedrock);
    const c = torusSafeCube(torus);
    expect(w.getBlock(c.x0, SAFE_FLOOR, c.z0)).toBe(bedrock);
    expect(w.getBlock(c.x0 + 5, SAFE_FLOOR + 5, c.z0 + 5)).toBe(0);
    expect(SAFE_SIZE).toBe(16);
  });

  it("le joueur traverse un bord sans changer de regard ni de vitesse", () => {
    const { w, torus } = make();
    const g = new Game(w, torus.half + 0.5, torus.half + 0.5);
    const p = g.player;
    p.setPosition(torus.size - 0.2, 40, 100.5);
    p.yaw = 1.3;
    p.vx = 3;
    p.vz = -1;
    (g as unknown as { recenter(): void }).recenter();
    p.x += torus.size + 0.1 - p.x; // sécurité : on force un dépassement
    (g as unknown as { recenter(): void }).recenter();
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(p.x).toBeLessThan(torus.size);
    expect(p.yaw).toBeCloseTo(1.3);
    expect(p.vx).toBeCloseTo(3);
    expect(p.vz).toBeCloseTo(-1);
  });

  it("le profil torus se relit", () => {
    expect(parseProfile({ kind: "torus", faceChunks: 64 })).toEqual({ kind: "torus", faceChunks: 64 });
    expect(parseProfile({ kind: "torus", faceChunks: 3 })).toBeNull();
  });
});
