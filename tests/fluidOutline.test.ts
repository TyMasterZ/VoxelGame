import { describe, expect, test } from "vitest";
import { DRY, NONE, OUTLINE_SIDES, outline, SOON, WET, type OutlinePiece } from "../src/world/fluidOutline";

/** Terrain écrit en lignes (z) : `#` mouillé, `.` sec, `X` bloc, `s` bientôt mouillé ; sec tout autour. */
const plan = (...rows: string[]) => (x: number, z: number) => ({ "#": WET, X: NONE, s: SOON })[rows[z]?.[x] ?? "."] ?? DRY;
const cell = (ground: (x: number, z: number) => number, x: number, z: number) => outline((dx, dz) => ground(x + dx, z + dz));

/** Aire d'un morceau, en éventail depuis son milieu. */
const area = (p: OutlinePiece) =>
  p.side.reduce((sum, _, i) => {
    const [a, b] = [p.points[i]!, p.points[(i + 1) % p.points.length]!];
    return sum + Math.abs((a.x - p.hub.x) * (b.z - p.hub.z) - (a.z - p.hub.z) * (b.x - p.hub.x)) / 2;
  }, 0);

/** Longueur du côté `s` d'une case où l'eau passe chez la voisine, sur chacune de ses deux moitiés (un bord posé pile sur la limite n'y passe pas). */
const along = (pieces: OutlinePiece[], s: number) => {
  const [dx, dz] = OUTLINE_SIDES[s]!;
  const on = (v: number, d: number) => d === 0 || Math.abs(v - (d + 1) / 2) < 1e-7;
  const halves = [0, 0];
  for (const p of pieces) {
    const parts = p.side.flatMap((side, i) => (side === s && !p.edge[i] ? [[p.points[i]!, p.points[(i + 1) % p.points.length]!]] : []));
    if (!p.closed) for (const end of [p.points[0]!, p.points.at(-1)!]) parts.push([p.hub, end]);
    for (const [a, b] of parts) {
      if (![a!, b!].every((q) => on(q.x, dx) && on(q.z, dz))) continue;
      const [from, to] = [dx === 0 ? a!.x : a!.z, dx === 0 ? b!.x : b!.z].sort((u, v) => u - v) as [number, number];
      halves[0]! += Math.max(0, Math.min(to, 0.5) - Math.min(from, 0.5));
      halves[1]! += Math.max(0, Math.max(to, 0.5) - Math.max(from, 0.5));
    }
  }
  return halves.map((v) => v.toFixed(6));
};

describe("contour lissé", () => {
  test("une case au milieu de l'eau est pleine ; une case seule est un rond", () => {
    const [full] = cell(plan("###", "###", "###"), 1, 1);
    expect(area(full!)).toBeCloseTo(1);
    expect(full!.edge).not.toContain(true);
    const [alone] = cell(plan("#"), 0, 0);
    expect(alone!.edge).not.toContain(false);
    const radii = alone!.points.map((p) => Math.hypot(p.x - 0.5, p.z - 0.5));
    expect(Math.max(...radii) - Math.min(...radii)).toBeLessThan(0.1);
  });

  test("un bord droit reste sur le bord de la case", () => {
    const [piece] = cell(plan("...", "###", "###"), 1, 1);
    expect(area(piece!)).toBeCloseTo(1);
    piece!.edge.forEach((e, i) => e && expect(piece!.points[i]!.z).toBeCloseTo(0));
  });

  test("un angle rentrant se remplit, loin de l'eau rien n'est dessiné", () => {
    const ground = plan("##", "#.");
    expect(cell(ground, 1, 1)).toHaveLength(1);
    expect(area(cell(ground, 1, 1)[0]!)).toBeGreaterThan(0);
    expect(cell(ground, 3, 3)).toHaveLength(0);
  });

  test("contre un bloc, l'eau va jusqu'à lui", () => {
    const [piece] = cell(plan("XXX", "X#X", "XXX"), 1, 1);
    expect(area(piece!)).toBeCloseTo(1);
  });

  test("l'eau passe d'une case à sa voisine sur la même largeur des deux côtés, quel que soit le terrain", () => {
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 150; n++) {
      const rows = Array.from({ length: 6 }, () => Array.from({ length: 6 }, () => "##..Xs"[Math.floor(random() * 6)]).join(""));
      const ground = plan(...rows);
      for (let z = 1; z < 5; z++) {
        for (let x = 1; x < 5; x++) {
          for (const s of [0, 1]) {
            const [dx, dz] = OUTLINE_SIDES[s]!;
            // Derrière un bloc, rien n'est dessiné.
            if (ground(x, z) === NONE || ground(x + dx, z + dz) === NONE) continue;
            expect(along(cell(ground, x, z), s), `${rows.join("/")} en ${x},${z} côté ${s}`).toEqual(along(cell(ground, x + dx, z + dz), s + 2));
          }
        }
      }
    }
  });
});
