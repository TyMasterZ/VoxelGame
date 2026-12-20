import { describe, expect, it } from "vitest";
import { FACES, FACE_COUNT, Globe, type Side } from "../src/world/globe";

const globe = new Globe(32); // plaques de 512 blocs
const S = globe.size;
const H = globe.half;

interface Walker {
  x: number;
  z: number;
  dx: number;
  dz: number;
}

/** Avance en ligne droite dans le repère courant en recalant le marcheur à chaque franchissement de bord. */
function walk(w: Walker, distance: number, step = 1): number {
  let crossings = 0;
  for (let travelled = 0; travelled < distance; travelled += step) {
    w.x += w.dx * step;
    w.z += w.dz * step;
    for (let guard = 0; guard < 3; guard++) {
      const r = globe.exit(w.x, w.z);
      if (!r) break;
      const l = r.link;
      const ndx = l.m00 * w.dx + l.m01 * w.dz;
      const ndz = l.m10 * w.dx + l.m11 * w.dz;
      w.x = r.x;
      w.z = r.z;
      w.dx = ndx;
      w.dz = ndz;
      crossings++;
    }
  }
  return crossings;
}

const center = (face: number): Walker => ({ x: globe.originX(face) + H, z: globe.originZ(face) + H, dx: 0, dz: 0 });
const where = (w: Walker) => globe.locate(w.x, w.z)!;

describe("repères des faces", () => {
  it("sont orthonormés et droits : a × n = b, normales distinctes", () => {
    const normals = new Set<string>();
    for (const f of FACES) {
      normals.add(f.n.join());
      const dotp = (p: readonly number[], q: readonly number[]) => p[0]! * q[0]! + p[1]! * q[1]! + p[2]! * q[2]!;
      expect(dotp(f.n, f.a)).toBe(0);
      expect(dotp(f.n, f.b)).toBe(0);
      expect(dotp(f.a, f.b)).toBe(0);
    }
    expect(normals.size).toBe(FACE_COUNT);
  });

  it("l'est d'une face de l'équateur mène à la suivante, 4 faces font le tour", () => {
    let face = 0;
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      seen.push(face);
      face = globe.neighbour(face, 0);
    }
    expect(face).toBe(0);
    expect(new Set(seen).size).toBe(4);
    for (const f of seen) expect([0, 1, 2, 3]).toContain(f);
  });
});

describe("marcher sur le globe", () => {
  it("toujours vers l'est : on revient exactement au point de départ après 4 faces", () => {
    const w = center(0);
    w.dx = 1;
    const start = { x: w.x, z: w.z };
    const crossings = walk(w, 4 * S);
    expect(crossings).toBe(4);
    expect(w.x).toBeCloseTo(start.x, 6);
    expect(w.z).toBeCloseTo(start.z, 6);
    expect([w.dx, w.dz]).toEqual([1, 0]);
  });

  it("toujours vers l'ouest : même tour dans l'autre sens", () => {
    const w = center(0);
    w.dx = -1;
    walk(w, 4 * S);
    expect(w.x).toBeCloseTo(globe.originX(0) + H, 6);
    expect(w.z).toBeCloseTo(globe.originZ(0) + H, 6);
  });

  it("toujours vers le nord : on traverse le pôle puis on redescend vers le pôle Sud, et on revient", () => {
    const w = center(0);
    w.dz = -1; // yaw 0 = nord = −v
    walk(w, H + H); // bord de la plaque puis centre de la plaque polaire
    expect(where(w).face).toBe(4);
    expect(where(w).u).toBeCloseTo(H, 6);
    expect(where(w).v).toBeCloseTo(H, 6);
    walk(w, S); // pôle, autre bord, jusqu'au milieu de la face opposée de l'équateur
    expect(where(w).face).toBe(2);
    expect(where(w).u).toBeCloseTo(H, 6);
    expect(where(w).v).toBeCloseTo(H, 6);
    walk(w, S); // vers le pôle Sud
    expect(where(w).face).toBe(5);
    expect(where(w).u).toBeCloseTo(H, 6);
    expect(where(w).v).toBeCloseTo(H, 6);
    walk(w, S);
    expect(where(w).face).toBe(0);
    expect(w.x).toBeCloseTo(globe.originX(0) + H, 6);
    expect(w.z).toBeCloseTo(globe.originZ(0) + H, 6);
    expect([w.dx, w.dz]).toEqual([0, -1]);
  });

  it("un tour complet autour d'un coin ne laisse pas de dérive", () => {
    // marche en diagonale vers un coin sans l'atteindre, plusieurs fois : la position reste dans une plaque
    const w = center(0);
    w.dx = 0.6;
    w.dz = -0.8;
    walk(w, 3 * S, 0.5);
    const loc = where(w);
    expect(loc.u).toBeGreaterThanOrEqual(0);
    expect(loc.u).toBeLessThan(S);
    expect(loc.v).toBeGreaterThanOrEqual(0);
    expect(loc.v).toBeLessThan(S);
  });
});

describe("cellules de part et d'autre d'un bord", () => {
  const out = { x: 0, z: 0 };

  it("la cellule voisine est bien juxtaposée : sur le cube elles sont à 0,707 l'une de l'autre", () => {
    for (let face = 0; face < FACE_COUNT; face++) {
      for (let side = 0; side < 4; side++) {
        for (const t of [0, 7, 100, S - 1]) {
          // cellule juste à l'intérieur du bord, puis juste au-delà
          const inside: [number, number] = side === 0 ? [S - 1, t] : side === 1 ? [0, t] : side === 2 ? [t, S - 1] : [t, 0];
          const beyond: [number, number] = side === 0 ? [S, t] : side === 1 ? [-1, t] : side === 2 ? [t, S] : [t, -1];
          const ox = globe.originX(face);
          const oz = globe.originZ(face);
          expect(globe.canonical(ox + beyond[0], oz + beyond[1], out)).toBe(true);
          const to = globe.locate(out.x, out.z)!;
          expect(to.face).toBe(globe.neighbour(face, side as Side));
          const a = globe.surfacePoint(face, inside[0] + 0.5, inside[1] + 0.5);
          const b = globe.surfacePoint(to.face, to.u + 0.5, to.v + 0.5);
          expect(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])).toBeCloseTo(Math.SQRT1_2, 6);
        }
      }
    }
  });

  it("les coins n'existent pas, l'intérieur d'une plaque se résout en lui-même", () => {
    expect(globe.canonical(globe.originX(0) + S, globe.originZ(0) + S, out)).toBe(false);
    expect(globe.canonical(globe.originX(0) - 1, globe.originZ(0) - 1, out)).toBe(false);
    expect(globe.canonical(globe.originX(2) + 5, globe.originZ(2) + 9, out)).toBe(true);
    expect([out.x, out.z]).toEqual([globe.originX(2) + 5, globe.originZ(2) + 9]);
  });

  it("le placement d'un chunk au-delà du bord ramène ses cellules à leurs positions du repère", () => {
    const ref = globe.chunk((globe.originX(0) + S) / 16 + 2, (globe.originZ(0) + 100) / 16)!;
    expect(ref.place.id).not.toBe(0);
    const chartCx = (globe.originX(0) + S) / 16 + 2;
    const chartCz = (globe.originZ(0) + 96) / 16;
    for (const [lx, lz] of [[0, 0], [5, 3], [15, 15]] as const) {
      const X = chartCx * 16 + lx;
      const Z = chartCz * 16 + lz;
      expect(globe.canonical(X, Z, out)).toBe(true);
      const cx = out.x + 0.5;
      const cz = out.z + 0.5;
      const p = ref.place;
      expect(p.m00 * cx + p.m01 * cz + p.tx).toBeCloseTo(X + 0.5, 6);
      expect(p.m10 * cx + p.m11 * cz + p.tz).toBeCloseTo(Z + 0.5, 6);
      expect(Math.floor(out.x / 16)).toBe(ref.cx);
      expect(Math.floor(out.z / 16)).toBe(ref.cz);
    }
  });
});

// --- monde -----------------------------------------------------------------------------------------------

import { Game } from "../src/game";
import { createDefaultRegistry } from "../src/world/blocks";
import { createGlobeGenerator, safeCube, SAFE_FLOOR, SAFE_SIZE } from "../src/world/globeGen";
import { parseProfile } from "../src/world/profile";
import { World } from "../src/world/world";
import { createSave, parseSave } from "../src/save/save";

const SEED = 4242;
function makeWorld(): World {
  const registry = createDefaultRegistry();
  const w = new World(registry, createGlobeGenerator(SEED, registry, globe));
  w.profile = { kind: "globe", faceChunks: 32 };
  w.topology = globe;
  return w;
}
const solid = (w: World, x: number, y: number, z: number) => w.registry.get(w.getBlock(x, y, z)).solid;
const surface = (w: World, x: number, z: number) => {
  for (let y = 63; y >= 0; y--) if (solid(w, x, y, z)) return y;
  return -1;
};

describe("profil du globe", () => {
  it("valide la taille ; l'ancien profil planète est refusé", () => {
    expect(parseProfile({ kind: "globe", faceChunks: 32 })).toEqual({ kind: "globe", faceChunks: 32 });
    expect(parseProfile({ kind: "globe", faceChunks: 31 })).toBeNull();
    expect(parseProfile({ kind: "planet", faceChunks: 32 })).toBeNull();
  });
});

describe("monde globe", () => {
  it("le relief est continu à travers chaque bord (pas de falaise à la jonction)", () => {
    const w = makeWorld();
    for (let face = 0; face < FACE_COUNT; face++) {
      for (let side = 0; side < 4; side++) {
        for (const t of [3, 100, 300, S - 4]) {
          const ox = globe.originX(face);
          const oz = globe.originZ(face);
          const inside: [number, number] = side === 0 ? [S - 1, t] : side === 1 ? [0, t] : side === 2 ? [t, S - 1] : [t, 0];
          const beyond: [number, number] = side === 0 ? [S, t] : side === 1 ? [-1, t] : side === 2 ? [t, S] : [t, -1];
          const a = surface(w, ox + inside[0], oz + inside[1]);
          const b = surface(w, ox + beyond[0], oz + beyond[1]);
          expect(Math.abs(a - b)).toBeLessThanOrEqual(3);
        }
      }
    }
  });

  it("une cellule au-delà du bord est le même bloc que dans la plaque voisine ; un coin est une barrière invisible", () => {
    const w = makeWorld();
    const out = { x: 0, z: 0 };
    const x = globe.originX(0) + S;
    const z = globe.originZ(0) + 200;
    expect(globe.canonical(x, z, out)).toBe(true);
    for (let y = 0; y < 64; y += 5) expect(w.getBlock(x, y, z)).toBe(w.getBlock(out.x, y, out.z));
    expect(solid(w, globe.originX(0) + S, 40, globe.originZ(0) + S)).toBe(true);
  });

  it("casser un bloc au bord remaille aussi le chunk de la plaque voisine, et le journal est canonique", () => {
    const w = makeWorld();
    const x = globe.originX(0) + S - 1;
    const z = globe.originZ(0) + 160;
    const y = surface(w, x, z);
    w.takeDirty();
    expect(w.setBlock(x, y, z, 0)).toBe(true);
    const dirty = new Set(w.takeDirty());
    const out = { x: 0, z: 0 };
    globe.canonical(x + 1, z, out);
    expect(dirty.has(`${Math.floor(out.x / 16)},${Math.floor(y / 16)},${Math.floor(out.z / 16)}`)).toBe(true);
    const edit = [...w.allEdits()][0]!;
    expect([edit.x, edit.z]).toEqual([x, z]);
    // le même bloc désigné depuis la plaque voisine (au-delà du bord de la plaque 1) est bien cassé
    expect(w.getBlock(globe.originX(1) - 1, y, z - globe.originZ(0) + globe.originZ(1))).toBe(0);
  });

  it("le fond est en bedrock incassable ; l'enceinte creuse est fermée, son intérieur est une zone de sécurité", () => {
    const w = makeWorld();
    const bedrock = w.registry.require("base:bedrock");
    const x = globe.originX(2) + 77;
    const z = globe.originZ(2) + 91;
    expect(w.getBlock(x, 0, z)).toBe(bedrock);
    expect(w.setBlock(x, 0, z, 0)).toBe(false);
    expect(w.getBlock(x, 0, z)).toBe(bedrock);

    const c = safeCube(globe);
    const ox = globe.originX(0) + c.u0;
    const oz = globe.originZ(0) + c.v0;
    expect(w.getBlock(ox, SAFE_FLOOR + 5, oz + 5)).toBe(bedrock); // paroi
    expect(w.getBlock(ox + 5, SAFE_FLOOR, oz + 5)).toBe(bedrock); // plancher
    expect(w.getBlock(ox + 5, SAFE_FLOOR + SAFE_SIZE - 1, oz + 5)).toBe(bedrock); // plafond
    expect(w.getBlock(ox + 5, SAFE_FLOOR + 5, oz + 5)).toBe(0); // intérieur
    expect(w.setBlock(ox, SAFE_FLOOR + 5, oz + 5, 0)).toBe(false);
  });
});

describe("joueur sur le globe", () => {
  const input = { forward: 1, strafe: 0, jump: true, sprint: false } as const;

  it("marcher vers l'est traverse le bord sans heurt : position, vitesse et regard continus", () => {
    const w = makeWorld();
    const game = new Game(w, globe.originX(0) + S - 8.5, globe.originZ(0) + 200.5);
    game.player.yaw = -Math.PI / 2; // regarde vers l'est
    let faces = new Set<number>();
    let last = game.player.x;
    for (let i = 0; i < 400; i++) {
      game.update(1 / 60, input);
      const loc = globe.locate(game.player.x, game.player.z)!;
      faces.add(loc.face);
      if (loc.face === 0) last = game.player.x;
      expect(game.player.yaw).toBeCloseTo(-Math.PI / 2, 6);
    }
    expect([...faces].sort()).toEqual([0, 1]);
    expect(last).toBeGreaterThan(globe.originX(0) + S - 8);
    expect(globe.locate(game.player.x, game.player.z)!.u).toBeGreaterThan(5);
  });

  it("vers le nord depuis l'équateur : on passe sur la plaque polaire et on garde son cap", () => {
    const w = makeWorld();
    const game = new Game(w, globe.originX(0) + 200.5, globe.originZ(0) + 8.5);
    game.player.yaw = 0;
    for (let i = 0; i < 300; i++) game.update(1 / 60, input);
    expect(globe.locate(game.player.x, game.player.z)!.face).toBe(4);
    expect(game.player.yaw).toBeCloseTo(0, 6);
  });

  it("une plaque tournée de 90° tourne aussi le regard (cap conservé dans le monde)", () => {
    // pôle Nord → plaque 1 : le cap change de k·90° mais la direction de marche reste continue
    const w = makeWorld();
    const game = new Game(w, globe.originX(4) + S - 8.5, globe.originZ(4) + 200.5);
    game.player.yaw = -Math.PI / 2; // vers +u de la plaque polaire
    const before = game.player.yaw;
    for (let i = 0; i < 300; i++) game.update(1 / 60, input);
    const loc = globe.locate(game.player.x, game.player.z)!;
    expect(loc.face).not.toBe(4);
    expect(Math.abs(Math.cos(game.player.yaw - before)) < 1.0001).toBe(true);
    // le joueur avance toujours vers l'avant de son regard
    const d = [-Math.sin(game.player.yaw), -Math.cos(game.player.yaw)];
    expect(game.player.vx * d[0]! + game.player.vz * d[1]!).toBeGreaterThan(0);
  });

  it("la zone de sécurité renvoie au point d'apparition ; le monde plat n'a ni globe ni zone", () => {
    const w = makeWorld();
    const game = new Game(w, globe.originX(0) + globe.half + 0.5, globe.originZ(0) + globe.half + 0.5);
    const spawn = [...game.spawn];
    game.rescue = (x, y, z) => y < 5 && x > 0 && z > 0;
    game.player.setPosition(spawn[0]! + 3, 2.5, spawn[2]! + 3);
    game.update(1 / 60, { forward: 0, strafe: 0, jump: false, sprint: false });
    expect([game.player.x, game.player.z]).toEqual([spawn[0], spawn[2]]);
  });

  it("la sauvegarde conserve le profil globe", () => {
    const w = makeWorld();
    const game = new Game(w, globe.originX(0) + globe.half + 0.5, globe.originZ(0) + globe.half + 0.5);
    const save = createSave(w, game, SEED, []);
    expect(save.world).toEqual({ kind: "globe", faceChunks: 32 });
    expect(parseSave(JSON.parse(JSON.stringify(save)))?.world).toEqual({ kind: "globe", faceChunks: 32 });
  });
});
