import { CHUNK_SIZE } from "./chunk";

/**
 * Globe « plaques collées » : six plaques plates (les faces d'un cube) dont les bords sont recollés. Le sol
 * reste plat pour le joueur ; en franchissant un bord il passe sur la plaque voisine, dépliée à plat dans le
 * prolongement (rotation de 0/90/180/270° dans le plan horizontal, la hauteur ne change jamais).
 *
 * Chaque plaque occupe une région des coordonnées entières globales : x = origine(face).x + u, z = origine(face).z + v.
 * Les régions sont séparées par `STRIDE` ; au-delà du bord d'une plaque (jusqu'à `MARGIN`) les coordonnées restent
 * celles de la même région : elles sont résolues vers la plaque voisine (`canonical`).
 */

export const STRIDE = 262144;
export const MARGIN = 4096;

type V3 = readonly [number, number, number];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1] + 0, a[2] * b[0] - a[0] * b[2] + 0, a[0] * b[1] - a[1] * b[0] + 0];
const neg = (a: V3): V3 => [-a[0] + 0, -a[1] + 0, -a[2] + 0];
const same = (a: V3, b: V3) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

export interface FaceFrame {
  /** Normale sortante. */
  n: V3;
  /** Axe de u (vers l'est sur les faces de l'équateur). */
  a: V3;
  /** Axe de v (= a × n : vers le sud sur les faces de l'équateur ; le regard « yaw 0 » va vers -v). */
  b: V3;
}

/** Faces 0..3 : équateur dans le sens de l'est (+Z → +X → −Z → −X) ; 4 : pôle Nord (+Y) ; 5 : pôle Sud (−Y). */
const AXES: [V3, V3][] = [
  [[0, 0, 1], [1, 0, 0]],
  [[1, 0, 0], [0, 0, -1]],
  [[0, 0, -1], [-1, 0, 0]],
  [[-1, 0, 0], [0, 0, 1]],
  [[0, 1, 0], [1, 0, 0]],
  [[0, -1, 0], [1, 0, 0]],
];
export const FACES: readonly FaceFrame[] = AXES.map(([n, a]) => ({ n, a, b: cross(a, n) }));

export const FACE_COUNT = 6;
/** Bords d'une plaque : 0 = +u, 1 = −u, 2 = +v, 3 = −v. */
export type Side = 0 | 1 | 2 | 3;

/** Liaison entre un repère de plaque et celui de la voisine : canonique = M·repère + T (coordonnées globales). */
export interface Link {
  to: number;
  m00: number;
  m01: number;
  m10: number;
  m11: number;
  tx: number;
  tz: number;
}

/** Placement d'un chunk canonique dans le repère du joueur : repère = M·canonique + T. */
export interface Placement {
  id: number;
  m00: number;
  m01: number;
  m10: number;
  m11: number;
  tx: number;
  tz: number;
}

export const IDENTITY: Placement = { id: 0, m00: 1, m01: 0, m10: 0, m11: 1, tx: 0, tz: 0 };

export interface ChunkRef {
  cx: number;
  cz: number;
  place: Placement;
}

const originX = (f: number) => (f % 3) * STRIDE + MARGIN;
const originZ = (f: number) => Math.floor(f / 3) * STRIDE + MARGIN;

export class Globe {
  /** Côté d'une plaque en blocs. */
  readonly size: number;
  readonly half: number;
  private links: Link[] = [];
  private placements: Placement[] = [IDENTITY];

  constructor(readonly faceChunks: number) {
    this.size = faceChunks * CHUNK_SIZE;
    this.half = this.size / 2;
    for (let f = 0; f < FACE_COUNT; f++) for (let s = 0; s < 4; s++) this.buildLink(f, s as Side);
  }

  originX(face: number): number {
    return originX(face);
  }

  originZ(face: number): number {
    return originZ(face);
  }

  /** Voisine d'une plaque par un bord. */
  neighbour(face: number, side: Side): number {
    return this.links[face * 4 + side]!.to;
  }

  link(face: number, side: Side): Link {
    return this.links[face * 4 + side]!;
  }

  /** Plaque et coordonnées locales (u, v) d'un point global ; null hors de toute région. */
  locate(x: number, z: number): { face: number; u: number; v: number } | null {
    const fx = Math.floor(x / STRIDE);
    const fz = Math.floor(z / STRIDE);
    if (fx < 0 || fx > 2 || fz < 0 || fz > 1) return null;
    const face = fz * 3 + fx;
    return { face, u: x - fx * STRIDE - MARGIN, v: z - fz * STRIDE - MARGIN };
  }

  /** Point de la surface du cube (rayon H) au-dessus du point (u, v) de la plaque : sert au relief et à la latitude. */
  surfacePoint(face: number, u: number, v: number): V3 {
    const f = FACES[face]!;
    const H = this.half;
    return [f.n[0] * H + f.a[0] * (u - H) + f.b[0] * (v - H), f.n[1] * H + f.a[1] * (u - H) + f.b[1] * (v - H), f.n[2] * H + f.a[2] * (u - H) + f.b[2] * (v - H)];
  }

  /** Résout une cellule du repère d'une plaque (éventuellement au-delà de son bord) vers sa cellule canonique. Faux dans un coin ou hors du monde. */
  canonical(x: number, z: number, out: { x: number; z: number }): boolean {
    const loc = this.locate(x, z);
    if (!loc) return false;
    const S = this.size;
    const { u, v } = loc;
    const beyondU = u < 0 || u >= S;
    const beyondV = v < 0 || v >= S;
    if (!beyondU && !beyondV) {
      out.x = x;
      out.z = z;
      return true;
    }
    if (beyondU && beyondV) return false; // coin : il manque un quart d'horizon
    const side: Side = u >= S ? 0 : u < 0 ? 1 : v >= S ? 2 : 3;
    const l = this.links[loc.face * 4 + side]!;
    const cx = x + 0.5;
    const cz = z + 0.5;
    out.x = Math.floor(l.m00 * cx + l.m01 * cz + l.tx);
    out.z = Math.floor(l.m10 * cx + l.m11 * cz + l.tz);
    return this.locate(out.x, out.z) !== null;
  }

  /**
   * Chunk du repère du joueur → chunk canonique et placement. Les chunks sont alignés sur les plaques, donc
   * un chunk est entièrement dans une plaque ou entièrement au-delà d'un bord ; null dans un coin.
   */
  chunk(ccx: number, ccz: number): ChunkRef | null {
    const X = ccx * CHUNK_SIZE;
    const Z = ccz * CHUNK_SIZE;
    const loc = this.locate(X, Z);
    if (!loc) return null;
    const S = this.size;
    const beyondU = loc.u < 0 || loc.u >= S;
    const beyondV = loc.v < 0 || loc.v >= S;
    if (!beyondU && !beyondV) return { cx: ccx, cz: ccz, place: IDENTITY };
    if (beyondU && beyondV) return null;
    const side: Side = loc.u >= S ? 0 : loc.u < 0 ? 1 : loc.v >= S ? 2 : 3;
    const l = this.links[loc.face * 4 + side]!;
    const mx = X + CHUNK_SIZE / 2;
    const mz = Z + CHUNK_SIZE / 2;
    const cxm = l.m00 * mx + l.m01 * mz + l.tx;
    const czm = l.m10 * mx + l.m11 * mz + l.tz;
    return { cx: Math.floor(cxm / CHUNK_SIZE), cz: Math.floor(czm / CHUNK_SIZE), place: this.placements[1 + loc.face * 4 + side]! };
  }

  /** Placement d'identifiant `id` (voir `ChunkRef.place`). */
  placement(id: number): Placement {
    return this.placements[id]!;
  }

  /** Point continu du repère d'une plaque : s'il a franchi un bord, sa position dans la plaque voisine et la liaison utilisée. */
  exit(x: number, z: number): { x: number; z: number; link: Link } | null {
    const loc = this.locate(x, z);
    if (!loc) return null;
    const S = this.size;
    const { u, v } = loc;
    // Un coin franchi en diagonale : on passe d'abord par le bord le plus dépassé.
    const eu = u >= S ? u - S : u < 0 ? -u : 0;
    const ev = v >= S ? v - S : v < 0 ? -v : 0;
    if (eu === 0 && ev === 0) return null;
    const side: Side = eu >= ev ? (u >= S ? 0 : 1) : v >= S ? 2 : 3;
    const l = this.links[loc.face * 4 + side]!;
    return { x: l.m00 * x + l.m01 * z + l.tx, z: l.m10 * x + l.m11 * z + l.tz, link: l };
  }

  // --- construction -------------------------------------------------------------------------------------

  /** Image d'un point continu (u, v) d'une plaque situé au-delà d'un seul de ses bords, d'après la géométrie du cube. */
  private mapPoint(face: number, u: number, v: number): { face: number; u: number; v: number } {
    const F = FACES[face]!;
    const S = this.size;
    const H = this.half;
    let side: Side;
    let e: number;
    if (u >= S) (side = 0), (e = u - S);
    else if (u < 0) (side = 1), (e = -u);
    else if (v >= S) (side = 2), (e = v - S);
    else (side = 3), (e = -v);
    const t = side === 0 ? F.a : side === 1 ? neg(F.a) : side === 2 ? F.b : neg(F.b);
    const along = side < 2 ? F.b : F.a; // l'autre axe tangent
    const cs = side < 2 ? v - H : u - H;
    const gi = FACES.findIndex((g) => same(g.n, t));
    const G = FACES[gi]!;
    // Au-delà du bord on descend le long de -n : décalage dans le plan de la plaque voisine.
    const off: V3 = [F.n[0] * (H - e) + along[0] * cs, F.n[1] * (H - e) + along[1] * cs, F.n[2] * (H - e) + along[2] * cs];
    return { face: gi, u: dot(off, G.a) + H, v: dot(off, G.b) + H };
  }

  private buildLink(face: number, side: Side): void {
    const S = this.size;
    const H = this.half;
    const p = (du: number, dv: number): [number, number] => {
      const base: [number, number] = side === 0 ? [S + 8, H] : side === 1 ? [-8, H] : side === 2 ? [H, S + 8] : [H, -8];
      return [base[0] + du, base[1] + dv];
    };
    const at = (du: number, dv: number) => {
      const [u, v] = p(du, dv);
      const m = this.mapPoint(face, u, v);
      return { chart: [originX(face) + u, originZ(face) + v] as const, canon: [originX(m.face) + m.u, originZ(m.face) + m.v] as const, to: m.face };
    };
    const p0 = at(0, 0);
    const p1 = at(1, 0);
    const p2 = at(0, 1);
    const m00 = Math.round(p1.canon[0] - p0.canon[0]);
    const m10 = Math.round(p1.canon[1] - p0.canon[1]);
    const m01 = Math.round(p2.canon[0] - p0.canon[0]);
    const m11 = Math.round(p2.canon[1] - p0.canon[1]);
    const tx = p0.canon[0] - (m00 * p0.chart[0] + m01 * p0.chart[1]);
    const tz = p0.canon[1] - (m10 * p0.chart[0] + m11 * p0.chart[1]);
    const link: Link = { to: p0.to, m00, m01, m10, m11, tx, tz };
    this.links[face * 4 + side] = link;
    // repère = Mᵀ·(canonique − T)
    this.placements[1 + face * 4 + side] = { id: 1 + face * 4 + side, m00, m01: m10, m10: m01, m11, tx: -(m00 * tx + m10 * tz), tz: -(m01 * tx + m11 * tz) };
  }
}
