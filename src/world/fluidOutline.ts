/**
 * Contour lissé d'une eau peu profonde, case par case. Chaque case vaut `WET`, `DRY`, `SOON` (l'eau y sera au battement suivant) ou `NONE` (un
 * bloc : il ne compte pas) ; entre les centres des cases la valeur varie en ligne droite, et l'eau est dessinée là où elle est positive. Un bord
 * droit reste sur le bord des cases, un angle s'arrondit, un escalier devient une diagonale, un départ devient un rond. Deux cases voisines
 * calculent les mêmes points sur leur côté commun : ni fente ni recouvrement, même entre deux chunks.
 */
export const WET = 0.5;
export const DRY = -0.5;
export const SOON = 0.1;
export const NONE = 0;

/** Un point du contour d'un morceau, dans la case (0 à 1). `corner` : un coin de case, à l'intérieur de l'eau ; sinon un point du bord. */
export interface OutlinePoint {
  readonly x: number;
  readonly z: number;
  readonly corner: boolean;
}

/**
 * Un morceau d'eau dans une case, en éventail depuis `hub`. `side` : pour chaque tronçon (du point i au suivant), le côté de la case qu'il longe
 * (indice dans `OUTLINE_SIDES`), ou -1 s'il traverse la case : c'est alors le bord de l'eau. `edge` : l'eau s'arrête sur ce tronçon.
 */
export interface OutlinePiece {
  readonly hub: OutlinePoint;
  /** Vrai si le dernier point rejoint le premier (éventail autour du centre). */
  readonly closed: boolean;
  readonly points: OutlinePoint[];
  readonly side: number[];
  readonly edge: boolean[];
}

/** Coins et côtés d'une case, en tournant dans le sens direct vu du dessus ; le côté i va du coin i au suivant. */
export const CORNERS = [[0, 1], [1, 1], [1, 0], [0, 0]] as const;
export const OUTLINE_SIDES = [[0, 1], [1, 0], [0, -1], [-1, 0]] as const;

const EPSILON = 1e-9;
/** Valeur, au coin commun, du passage entre deux cases mouillées en diagonale. */
const BRIDGE = 0.4;
/** Points ajoutés le long d'un arc. */
const ARC = 3;

/**
 * Morceaux d'eau d'une case. `at(dx, dz)` : valeur de la case voisine. Une case mouillée donne un morceau autour de son centre ; une case sèche, un
 * morceau dans chaque angle rentrant de l'eau qui la borde.
 */
export function outline(at: (dx: number, dz: number) => number): OutlinePiece[] {
  const own = at(0, 0);
  const pieces: OutlinePiece[] = [];
  const points: OutlinePoint[] = [];
  const side: number[] = [];
  const edge: boolean[] = [];
  const whole = own > EPSILON;
  /** Ajoute un point ; (`s`, `e`) décrivent le tronçon qui y mène. */
  const put = (x: number, z: number, corner: boolean, s: number, e: boolean): void => {
    const last = points.at(-1);
    if (last && Math.abs(last.x - x) < 1e-7 && Math.abs(last.z - z) < 1e-7) return;
    if (last) {
      side.push(s);
      edge.push(e);
    }
    points.push({ x, z, corner });
  };
  for (let i = 0; i < 4; i++) {
    const before = (i + 3) % 4;
    // Quart de la case, du centre au coin i : `a` vers le côté précédent, `b` vers le côté i.
    const [ax, az] = OUTLINE_SIDES[before]!;
    const [bx, bz] = OUTLINE_SIDES[i]!;
    const [n1, n2] = [at(ax, az), at(bx, bz)];
    // Derrière deux blocs, la case en diagonale ne touche pas celle-ci.
    const across = n1 === NONE && n2 === NONE ? NONE : at(ax + bx, az + bz);
    // Deux cases mouillées qui ne se touchent que par un coin restent jointes par un passage étroit.
    const bridge = own === across && n1 === n2 && own === -n1 && own !== 0 ? 4 * BRIDGE : 0;
    const value = (a: number, b: number): number => own * (1 - a) * (1 - b) + n1 * a * (1 - b) + n2 * (1 - a) * b + (across + bridge) * a * b;
    const px = (a: number, b: number): number => 0.5 + ax * a + bx * b;
    const pz = (a: number, b: number): number => 0.5 + az * a + bz * b;
    const [m1, k, m2] = [(own + n1) / 2, value(0.5, 0.5), (own + n2) / 2];
    /** Point où la valeur s'annule entre deux nœuds de valeurs opposées. */
    const zero = (from: number, to: number): number => from / (from - to);
    type Spot = readonly [a: number, b: number];
    // Points du bord sur les deux moitiés de contour du quart : avant et après le coin.
    const first: Spot = Math.abs(m1) <= EPSILON ? [0.5, 0] : m1 > 0 === k > 0 ? [0.5 * zero(own, m1), 0] : [0.5, 0.5 * zero(m1, k)];
    const last: Spot = Math.abs(m2) <= EPSILON ? [0, 0.5] : m2 > 0 === k > 0 ? [0, 0.5 * zero(own, m2)] : [0.5 * zero(m2, k), 0.5];
    /** Le bord entre deux points, suivi de près. */
    const arc = (from: Spot, to: Spot): void => {
      const [ra, rb] = [to[0] - from[0], to[1] - from[1]];
      const length = Math.hypot(ra, rb);
      if (length < 1e-7) return;
      for (let j = 1; j <= ARC; j++) {
        const t = j / (ARC + 1);
        const [ca, cb] = [from[0] + ra * t, from[1] + rb * t];
        // Écart à la corde, cherché par moitiés du côté où la valeur change de signe.
        const start = value(ca, cb);
        const [na, nb] = [rb / length, -ra / length];
        const outward = value(ca + na * 0.01, cb + nb * 0.01) < start ? 1 : -1;
        const sense = start > 0 ? outward : -outward;
        let [low, high] = [0, 0.3];
        for (let n = 0; n < 12; n++) {
          const middle = (low + high) / 2;
          if (value(ca + na * sense * middle, cb + nb * sense * middle) > 0 === start > 0) low = middle;
          else high = middle;
        }
        put(px(ca + na * sense * low, cb + nb * sense * low), pz(ca + na * sense * low, cb + nb * sense * low), false, -1, true);
      }
      put(px(...to), pz(...to), false, -1, true);
    };
    const [cx, cz] = CORNERS[i]!;
    if (whole) {
      if (k > EPSILON) {
        if (m1 < -EPSILON) {
          const open: Spot = [0.5 * zero(own, m1), 0];
          put(px(...open), pz(...open), false, -1, true);
          arc(open, [0.5, 0.5 * zero(m1, k)]);
        } else if (m1 <= EPSILON) put(px(0.5, 0), pz(0.5, 0), false, before, true);
        put(cx, cz, true, before, false);
        if (m2 < -EPSILON) {
          const shut: Spot = [0.5 * zero(m2, k), 0.5];
          put(px(...shut), pz(...shut), false, i, false);
          arc(shut, [0, 0.5 * zero(own, m2)]);
        } else if (m2 <= EPSILON) put(px(0, 0.5), pz(0, 0.5), false, i, false);
      } else if (k >= -EPSILON) {
        const open: Spot = m1 < -EPSILON ? [0.5 * zero(own, m1), 0] : [0.5, 0];
        if (m1 <= EPSILON) put(px(...open), pz(...open), false, before, true);
        if (m1 < -EPSILON) arc(open, [0.5, 0.5]);
        else put(cx, cz, false, before, m1 <= EPSILON);
        if (m2 < -EPSILON) arc([0.5, 0.5], [0, 0.5 * zero(own, m2)]);
        else if (m2 <= EPSILON) put(px(0, 0.5), pz(0, 0.5), false, i, true);
      } else {
        put(px(...first), pz(...first), false, before, m1 <= EPSILON);
        arc(first, last);
      }
    } else if (k > EPSILON) {
      const hub: OutlinePoint = { x: cx, z: cz, corner: true };
      points.length = side.length = edge.length = 0;
      put(px(...last), pz(...last), false, i, false);
      arc(last, first);
      pieces.push({ hub, closed: false, points: [...points], side: [...side], edge: [...edge] });
    }
  }
  if (!whole) return pieces;
  // Le dernier point rejoint le premier.
  const [head, tail] = [points[0]!, points.at(-1)!];
  if (Math.abs(head.x - tail.x) < 1e-7 && Math.abs(head.z - tail.z) < 1e-7) points.pop();
  else {
    side.push(3);
    edge.push(false);
  }
  return [{ hub: { x: 0.5, z: 0.5, corner: false }, closed: true, points, side, edge }];
}
