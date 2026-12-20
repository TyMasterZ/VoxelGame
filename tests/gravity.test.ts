import { describe, expect, test } from "vitest";
import { NO_INPUT, PLAYER_HEIGHT, Player } from "../src/player/controller";
import { createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { UP_NX, UP_NY, UP_NZ, UP_X, UP_Y, UP_Z, type UpIndex, axisOf, dominantUp, frameOf, lookVector, signOf, turnVector, yawPitchOf, type Vec3 } from "../src/world/frames";
import { World } from "../src/world/world";

const ALL: UpIndex[] = [UP_X, UP_NX, UP_Y, UP_NY, UP_Z, UP_NZ];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const near = (a: readonly number[], b: readonly number[], eps = 1e-9) => a.every((v, i) => Math.abs(v - b[i]!) < eps);

/** Cube plein de blocs [-R, R[ sur chaque axe, gravité vers son centre. */
function cubeWorld(R: number): World {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(
    registry,
    (chunk) => {
      for (let y = 0; y < CHUNK_SIZE; y++) {
        for (let z = 0; z < CHUNK_SIZE; z++) {
          for (let x = 0; x < CHUNK_SIZE; x++) {
            const wx = chunk.cx * CHUNK_SIZE + x;
            const wy = chunk.cy * CHUNK_SIZE + y;
            const wz = chunk.cz * CHUNK_SIZE + z;
            if (Math.max(Math.abs(wx + 0.5), Math.abs(wy + 0.5), Math.abs(wz + 0.5)) <= R) chunk.set(x, y, z, stone);
          }
        }
      }
    },
    -Infinity,
    Infinity,
  );
  world.upAt = (x, y, z, current) => dominantUp(x, y, z, current);
  return world;
}

const settle = (p: Player, seconds = 2) => {
  for (let i = 0; i < seconds * 60; i++) p.update(1 / 60, NO_INPUT);
};

describe("repères de gravité", () => {
  test("six repères orthonormés, droite × haut = arrière", () => {
    for (const up of ALL) {
      const { up: u, forward: f, right: r } = frameOf(up);
      expect(dot(u, f)).toBe(0);
      expect(dot(u, r)).toBe(0);
      expect(dot(f, r)).toBe(0);
      expect(near(cross(r, u), [-f[0], -f[1], -f[2]])).toBe(true);
      expect(axisOf(up) * 0 + signOf(up) * (u[axisOf(up)] as number)).toBe(1);
    }
  });

  test("haut +Y : même regard que le jeu d'origine", () => {
    for (const [yaw, pitch] of [[0, 0], [0.7, -0.3], [-2, 0.5], [3, 1]] as const) {
      const cp = Math.cos(pitch);
      expect(near(lookVector(UP_Y, yaw, pitch), [-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp])).toBe(true);
    }
  });

  test("lacet/tangage ↔ direction : aller-retour dans les six repères", () => {
    for (const up of ALL) {
      for (const [yaw, pitch] of [[0, 0], [1.1, 0.4], [-2.5, -0.9]] as const) {
        const back = yawPitchOf(up, lookVector(up, yaw, pitch));
        expect(near(lookVector(up, back.yaw, back.pitch), lookVector(up, yaw, pitch), 1e-9)).toBe(true);
      }
    }
  });

  test("turnVector : le haut ancien devient le haut nouveau, l'inclinaison par rapport au sol est conservée", () => {
    for (const from of ALL) {
      for (const to of ALL) {
        const a = frameOf(from).up;
        const b = frameOf(to).up;
        expect(near(turnVector(from, to, a), b)).toBe(true);
        const v = lookVector(from, 0.9, 0.35);
        const w = turnVector(from, to, v);
        expect(dot(w, b)).toBeCloseTo(dot(v, a), 9);
        expect(Math.hypot(...w)).toBeCloseTo(1, 9);
      }
    }
  });

  test("dominantUp : l'axe le plus grand, avec hystérésis", () => {
    expect(dominantUp(1, 20, 3, UP_Y)).toBe(UP_Y);
    expect(dominantUp(1, -20, 3, UP_NY)).toBe(UP_NY);
    expect(dominantUp(6.5, 6, 0, UP_Y)).toBe(UP_Y); // pas encore de plus d'un bloc
    expect(dominantUp(7.5, 6, 0, UP_Y)).toBe(UP_X);
    expect(dominantUp(6.5, 6, 0, UP_X)).toBe(UP_X); // et on ne revient pas tout de suite
    expect(dominantUp(0, 0, -30, UP_Z)).toBe(UP_NZ); // de l'autre côté du centre
    expect(dominantUp(0, 0, 0, UP_Y)).toBe(UP_Y);
  });
});

describe("joueur : gravité vers le centre", () => {
  test.each(ALL)("se pose sur la face du haut %i", (up) => {
    const R = 8;
    const world = cubeWorld(R);
    const p = new Player(world);
    const a = axisOf(up);
    const pos = [0.5, 0.5, 0.5];
    pos[a] = signOf(up) * (R + 8);
    p.setPosition(pos[0]!, pos[1]!, pos[2]!);
    expect(p.upIndex).toBe(up);
    settle(p);
    expect(p.onGround).toBe(true);
    expect([p.x, p.y, p.z][a]).toBeCloseTo(signOf(up) * R, 3);
    expect(p.upIndex).toBe(up);
  });

  test("saute d'environ 1,2 bloc au-dessus du sol, face du dessous comprise", () => {
    const world = cubeWorld(8);
    const p = new Player(world);
    p.setPosition(0.5, -16, 0.5);
    expect(p.upIndex).toBe(UP_NY);
    settle(p, 1);
    const ground = p.y;
    let max = 0;
    p.update(1 / 60, { ...NO_INPUT, jump: true });
    for (let i = 0; i < 90; i++) {
      p.update(1 / 60, NO_INPUT);
      max = Math.max(max, ground - p.y); // le haut est -Y
    }
    expect(max).toBeGreaterThan(1.1);
    expect(max).toBeLessThan(1.4);
    expect(p.y).toBeCloseTo(ground, 3);
  });

  test("la boîte du joueur suit le haut local", () => {
    const world = cubeWorld(8);
    const p = new Player(world);
    p.setPosition(0.5, -8, 0.5);
    p.update(1 / 60, NO_INPUT);
    expect(p.upIndex).toBe(UP_NY);
    expect(p.intersectsBlock(0, -9, 0)).toBe(true); // le corps s'étend vers -Y
    expect(p.intersectsBlock(0, -9 - Math.ceil(PLAYER_HEIGHT), 0)).toBe(false);
    expect(p.intersectsBlock(0, 0, 0)).toBe(false);
    expect(p.eye()[1]).toBeCloseTo(-8 - 1.62, 3);
  });

  test("on marche par-dessus une arête : le sol suivant devient le sol, le regard reste incliné pareil", () => {
    const R = 8;
    const world = cubeWorld(R);
    const p = new Player(world);
    p.setPosition(5.5, R, 0.5);
    settle(p, 0.3);
    p.yaw = -Math.PI / 2; // vers +X
    p.pitch = 0.2;
    const turns: [UpIndex, UpIndex][] = [];
    p.onGravityTurn = (from, to) => turns.push([from, to]);
    for (let i = 0; i < 60 * 3; i++) p.update(1 / 60, { ...NO_INPUT, forward: 1 });
    expect(turns).toEqual([[UP_Y, UP_X]]);
    expect(p.upIndex).toBe(UP_X);
    expect(p.x).toBeCloseTo(R, 3); // debout sur la face +X
    expect(p.y).toBeLessThan(R - 2); // en descendant le long de la face
    expect(p.pitch).toBeCloseTo(0.2, 6);
    expect(p.onGround).toBe(true);
  });

  test("on fait le tour du cube sans traverser le sol ni osciller sur les arêtes", () => {
    const R = 8;
    const world = cubeWorld(R);
    const p = new Player(world);
    p.setPosition(0.5, R, 0.5);
    settle(p, 0.3);
    p.yaw = -Math.PI / 2;
    let turns = 0;
    p.onGravityTurn = () => turns++;
    for (let i = 0; i < 60 * 25; i++) {
      p.update(1 / 60, { ...NO_INPUT, forward: 1 });
      const rho = Math.max(Math.abs(p.x), Math.abs(p.y), Math.abs(p.z));
      expect(rho).toBeGreaterThanOrEqual(R - 0.01);
      expect(rho).toBeLessThan(R + 4);
    }
    expect(turns).toBeGreaterThanOrEqual(4); // 25 s à 4,5 blocs/s : environ 112 blocs, soit plus d'un tour de 4×16
    expect(turns).toBeLessThan(20); // pas d'oscillation
  });
});
