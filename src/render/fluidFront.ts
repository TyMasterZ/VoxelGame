/**
 * Animation de la surface des fluides, sans DOM ni three.js : hauteur et glissement de chaque coin, et front continu d'une nappe. Une case
 * nouvellement mouillée s'étend depuis les coins déjà affichés ; une case qui se vide replie son bord arrière vers l'eau qui reste. Le calcul de
 * l'eau n'y change rien.
 */
import { DRAIN_KEY, HELD_KEY, type MeshData } from "../world/mesher";

/** État d'animation d'un coin de surface : on glisse de `prev` à `cur` depuis `birth` (secondes). */
export interface FluidTop {
  prev: number;
  cur: number;
  birth: number;
  /** Allure du fluide : 1 pour l'eau, moins pour un fluide visqueux. */
  pace: number;
  /** Fluide en nappe : glissement linéaire, sur un battement ou sur `seconds`. */
  sheet: boolean;
  /** Durée du glissement d'une nappe qui change moins souvent qu'à chaque battement (cuve) ; absente : un battement. */
  seconds?: number;
  /** Décalage horizontal (x, z) au départ et à l'arrivée, par rapport à la place du sommet dans le maillage ; absents : nul. */
  from?: readonly [number, number];
  to?: readonly [number, number];
}

const MORPH_SECONDS = 0.12;
/** Eau en nappe : la surface glisse pendant tout le battement, pour un mouvement continu. */
export const SHEET_MORPH_SECONDS = 0.25;
export const SHADER_SECONDS = { other: MORPH_SECONDS.toFixed(2) };
/** Au-delà de cet écart entre deux changements, la surface était au repos. */
const GLIDE_MAX = 1;

/**
 * Durée du glissement d'une surface en nappe : le temps écoulé depuis son changement précédent (`birth`), pour qu'elle bouge sans arrêt jusqu'au
 * suivant ; un battement si elle était au repos.
 */
export const glideFor = (birth: number, now: number): number => {
  const since = now - birth;
  return birth > 0 && since <= GLIDE_MAX ? Math.max(SHEET_MORPH_SECONDS, since) : SHEET_MORPH_SECONDS;
};

const progress = (t: FluidTop, now: number): number => {
  const u = Math.min(1, Math.max(0, ((now - t.birth) * t.pace) / (t.sheet ? (t.seconds ?? SHEET_MORPH_SECONDS) : MORPH_SECONDS)));
  return t.sheet ? u : u * u * (3 - 2 * u);
};
/** Hauteur affichée à l'instant `now` (secondes) ; le shader fait le même calcul. */
export const morphed = (t: FluidTop, now: number): number => t.prev + (t.cur - t.prev) * progress(t, now);
/** Décalage horizontal affiché à l'instant `now` ; le shader fait le même calcul. */
export const slid = (t: FluidTop, now: number): [number, number] => {
  const u = progress(t, now);
  const [ax, az] = t.from ?? [0, 0];
  const [bx, bz] = t.to ?? [0, 0];
  return [ax + (bx - ax) * u, az + (bz - az) * u];
};

type Fluid = NonNullable<MeshData["fluid"]>;

/** Position d'un coin d'après sa clé. */
const cornerX = (corner: number): number => corner % 17;
const cornerZ = (corner: number): number => Math.floor(corner / 17) % 17;

/**
 * Coins mouillés à l'instant : chacun part des coins déjà affichés qui lui sont reliés par une surface, puis glisse jusqu'à sa place. Dans un
 * angle rentrant (les trois autres coins de sa case sont affichés), il part du coin opposé : rien de la case n'apparaît d'un bloc.
 * `fresh` : clés (coin × 2 + chaud) des coins nouveaux ; `shown` : ce que l'écran affiche déjà d'un coin. Modifie les états de `tops` et la
 * découpe en triangles des cases en angle.
 */
export function spread(fluid: Fluid, tops: Map<number, FluidTop>, fresh: ReadonlySet<number>, shown: (corner: number, hot: number) => FluidTop | undefined, now: number): void {
  if (fresh.size === 0) return;
  /** Pour chaque coin nouveau, les coins affichés d'où il peut partir : ceux des angles rentrants, au bout d'un bord, en diagonale. */
  const sources = new Map<number, [Set<number>, Set<number>, Set<number>]>();
  const corners: { quad: number; vertex: number; id: number; from: number }[] = [];
  for (let i = 0; i < fluid.tops.length; i += 4) {
    if (fluid.normals[i * 3 + 1] !== 1) continue;
    const hot = fluid.traits[i]! < 0 ? 1 : 0;
    const keys = [0, 1, 2, 3].map((v) => fluid.tops[i + v]!);
    if (keys.some((k) => k < 0 || k >= DRAIN_KEY)) continue;
    const old = keys.map((k) => !fresh.has(k * 2 + hot) && shown(k, hot) !== undefined);
    for (let v = 0; v < 4; v++) {
      const id = keys[v]! * 2 + hot;
      if (!fresh.has(id)) continue;
      let known = sources.get(id);
      if (!known) sources.set(id, (known = [new Set(), new Set(), new Set()]));
      const sides = [(v + 1) % 4, (v + 3) % 4].filter((o) => old[o]);
      const across = (v + 2) % 4;
      if (sides.length === 2 && old[across]) {
        known[0].add(keys[across]!);
        corners.push({ quad: i / 4, vertex: v, id, from: keys[across]! });
      }
      for (const o of sides) known[1].add(keys[o]!);
      if (old[across]) known[2].add(keys[across]!);
    }
  }
  const chosen = new Map<number, number>();
  for (const [id, [inner, sides, across]] of sources) {
    const from = inner.size > 0 ? [Math.min(...inner)] : [...(sides.size > 0 ? sides : across)];
    if (from.length === 0) continue;
    const hot = id % 2;
    const corner = (id - hot) / 2;
    let x = 0;
    let z = 0;
    let height = 0;
    for (const other of from) {
      const old = shown(other, hot)!;
      const [dx, dz] = slid(old, now);
      x += cornerX(other) + dx - cornerX(corner);
      z += cornerZ(other) + dz - cornerZ(corner);
      height += morphed(old, now);
    }
    if (inner.size > 0) chosen.set(id, from[0]!);
    const top = tops.get(id)!;
    top.from = [x / from.length, z / from.length];
    top.prev = height / from.length;
    top.birth = now;
    // Le front avance au rythme de l'eau dont il part.
    if (top.sheet) top.seconds = Math.max(...from.map((other) => glideFor(shown(other, hot)!.birth, now)));
  }
  // La case en angle se coupe le long de la diagonale que suit son coin nouveau.
  for (const { quad, vertex, id, from } of corners) {
    if (chosen.get(id) !== from) continue;
    const base = quad * 4;
    const order = vertex % 2 === 0 ? [0, 1, 2, 0, 2, 3] : [0, 1, 3, 1, 2, 3];
    fluid.indices.set(order.map((v) => base + v), quad * 6);
  }
}

/**
 * Cases d'eau descendues d'un bloc (`falling`, coordonnées locales) : tous leurs sommets glissent ensemble depuis un bloc plus haut, sans que le
 * volume change de forme. `known` garde le départ d'une case déjà en route. Renvoie le départ de chacune et écrit les attributs de ses sommets.
 */
export function fall(
  fluid: Fluid,
  falling: (x: number, y: number, z: number) => boolean,
  known: ReadonlyMap<number, number> | undefined,
  tops: Map<number, FluidTop>,
  now: number,
  out: { aPrev: Float32Array; aBirth: Float32Array; aTop: Float32Array; aSlide: Float32Array; aSheet: Float32Array },
): Map<number, number> {
  const cells = new Map<number, number>();
  const { positions, normals } = fluid;
  for (let i = 0; i < fluid.tops.length; i += 4) {
    const along = (axis: number): number[] => [0, 1, 2, 3].map((v) => positions[(i + v) * 3 + axis]!);
    const [nx, ny, nz] = [normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!];
    const x = Math.min(...along(0)) - (nx > 0 ? 1 : 0);
    const z = Math.min(...along(2)) - (nz > 0 ? 1 : 0);
    const y = ny > 0 ? Math.ceil(Math.max(...along(1))) - 1 : Math.floor(Math.min(...along(1)));
    if (!falling(x, y, z)) continue;
    const cell = (y * 17 + z) * 17 + x;
    const birth = cells.get(cell) ?? known?.get(cell) ?? now;
    cells.set(cell, birth);
    for (let v = i; v < i + 4; v++) {
      const height = positions[v * 3 + 1]!;
      out.aPrev[v] = height + 1;
      out.aBirth[v] = birth;
      out.aTop[v] = 1;
      out.aSheet[v] = SHEET_MORPH_SECONDS;
      out.aSlide.fill(0, v * 4, v * 4 + 4);
      const k = fluid.tops[v]!;
      if (ny > 0 && k >= 0) tops.set(k * 2 + (fluid.traits[v]! < 0 ? 1 : 0), { prev: height + 1, cur: height, birth, pace: Math.abs(fluid.traits[v]!), sheet: true });
    }
  }
  return cells;
}

/** États des quatre coins d'une case qui se vide, dans l'ordre (x, z), (x + 1, z), (x, z + 1), (x + 1, z + 1). */
export type Drain = readonly FluidTop[];

/**
 * Cases qui se vident : les coins qui touchent l'eau restante y restent joints ; les autres (le bord arrière) glissent vers eux. Sans eau à côté,
 * la case descend sur place. Une case déjà connue (`previous`) garde son mouvement. Renvoie les états par case et écrit les attributs de ses
 * sommets (la hauteur d'arrivée va dans `fluid.positions`).
 */
export function drain(
  fluid: Fluid,
  previous: ReadonlyMap<number, Drain> | undefined,
  shown: (corner: number, hot: number) => FluidTop | undefined,
  now: number,
  animate: boolean,
  out: { aPrev: Float32Array; aBirth: Float32Array; aTop: Float32Array; aSlide: Float32Array },
): Map<number, Drain> {
  const cells = new Map<number, Drain>();
  const n = fluid.tops.length;
  if (!fluid.tops.some((k) => k >= DRAIN_KEY)) return cells;
  /** Vrai si la face commençant au sommet `i` est celle d'une case qui se vide. */
  const drained = (i: number): boolean => [0, 1, 2, 3].some((v) => fluid.tops[i + v]! >= DRAIN_KEY);
  /** Case d'une face : la clé de son coin de plus petites coordonnées, × 2 + chaud. */
  const cellOf = (i: number): number => {
    let x = Infinity;
    let z = Infinity;
    for (let v = i; v < i + 4; v++) {
      x = Math.min(x, fluid.positions[v * 3]!);
      z = Math.min(z, fluid.positions[v * 3 + 2]!);
    }
    if (fluid.normals[i * 3]! > 0) x--;
    if (fluid.normals[i * 3 + 2]! > 0) z--;
    // La hauteur d'un sommet de dessus est écrite par l'animation : l'étage vient de la clé.
    const key = [0, 1, 2, 3].map((v) => fluid.tops[i + v]!).find((k) => k >= DRAIN_KEY)!;
    const y = Math.floor(((key - DRAIN_KEY) % HELD_KEY) / (17 * 17));
    return ((y * 17 + z) * 17 + x) * 2 + (fluid.traits[i]! < 0 ? 1 : 0);
  };
  const slot = (i: number, cell: number): number => fluid.positions[i * 3]! - cornerX(cell >> 1) + 2 * (fluid.positions[i * 3 + 2]! - cornerZ(cell >> 1));

  // Le dessus de chaque case donne ses quatre coins.
  for (let i = 0; i < n; i += 4) {
    if (fluid.normals[i * 3 + 1] !== 1 || !drained(i)) continue;
    const cell = cellOf(i);
    const known = previous?.get(cell);
    if (known) {
      cells.set(cell, known);
      continue;
    }
    const states: FluidTop[] = [];
    for (let v = i; v < i + 4; v++) {
      const raw = fluid.tops[v]! - DRAIN_KEY;
      const old = shown(raw % HELD_KEY, cell % 2);
      const y = fluid.positions[v * 3 + 1]!;
      // Le mailleur donne, à la place du courant, vers où ce coin se replie (nul s'il reste joint à l'eau, ou descend sur place).
      const [dx, dz, height] = [fluid.flows[v * 3]!, fluid.flows[v * 3 + 1]!, fluid.flows[v * 3 + 2]!];
      states[slot(v, cell)] = {
        prev: old ? morphed(old, now) : y,
        cur: y + height,
        birth: animate ? now : 0,
        pace: Math.abs(fluid.traits[i]!),
        sheet: true,
        from: old ? slid(old, now) : [0, 0],
        to: [dx, dz],
      };
    }
    cells.set(cell, states);
  }

  for (let i = 0; i < n; i += 4) {
    if (!drained(i)) continue;
    const cell = cellOf(i);
    const states = cells.get(cell);
    if (!states) continue;
    for (let v = i; v < i + 4; v++) {
      const state = states[slot(v, cell)]!;
      // Les sommets du bas restent au sol ; ils suivent seulement le glissement.
      const top = fluid.tops[v]! >= DRAIN_KEY;
      if (top) {
        fluid.positions[v * 3 + 1] = state.cur;
        fluid.flows.fill(0, v * 3, v * 3 + 3);
      }
      out.aPrev[v] = top ? state.prev : fluid.positions[v * 3 + 1]!;
      out.aBirth[v] = state.birth;
      out.aTop[v] = 1;
      out.aSlide.set([...(state.from ?? [0, 0]), ...(state.to ?? [0, 0])], v * 4);
    }
  }
  return cells;
}
