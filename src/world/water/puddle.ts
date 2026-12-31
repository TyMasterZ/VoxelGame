/**
 * Bloc d'eau posé (16/16, sans source) : il tombe d'un bloc par battement, s'étale en flaque sur son appui (16, puis 8 et 2, puis 4, 2 et 1),
 * reste environ 1 s et disparaît, centre d'abord. Une case de la flaque sans appui s'en détache : elle tombe avec son niveau, d'un bloc par
 * battement, jusqu'au premier appui, y reste environ 1 s et disparaît. Rien n'est sauvegardé : au rechargement, ce qui reste se retire comme toute
 * eau sans source.
 */
import { FLUID_LEVELS } from "../blocks";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import type { Nature } from "./terrain";

/** Niveaux du centre, des côtés et des coins. */
export type Shape = readonly [center: number, side: number, corner: number];

/** Forme par âge, en battements depuis l'arrivée au sol. */
const SHAPES: readonly Shape[] = [
  [FLUID_LEVELS, 0, 0],
  [8, 2, 0],
  [4, 2, 1],
  [4, 2, 1],
  [4, 2, 1],
  [4, 2, 1],
  [0, 2, 1],
  [0, 0, 1],
];

export const puddleShape = (age: number): Shape | undefined => SHAPES[age];

/** Battements qu'une part tombée reste sur son appui, et blocs qu'elle peut tomber au plus. */
export const PART_STAY = 4;
export const PART_FALL_MAX = 64;

/**
 * Cases d'une flaque et leur niveau. `open` : la case peut recevoir la flaque. Une case fermée tronque la forme, sans report ; un coin n'est
 * atteint que par l'un de ses deux côtés ouverts.
 */
export function spread(x: number, z: number, [center, side, corner]: Shape, open: (x: number, z: number) => boolean): [number, number, number][] {
  const out: [number, number, number][] = [];
  if (center > 0) out.push([x, z, center]);
  if (side === 0 && corner === 0) return out;
  const sides = HORIZONTAL.map(([dx, dz]) => ({ dx, dz, open: open(x + dx, z + dz) }));
  for (const s of sides) if (s.open && side > 0) out.push([x + s.dx, z + s.dz, side]);
  if (corner === 0) return out;
  for (const a of sides) {
    for (const b of sides) {
      if (a.dx !== 0 && b.dz !== 0 && (a.open || b.open) && open(x + a.dx, z + b.dz)) out.push([x + a.dx, z + b.dz, corner]);
    }
  }
  return out;
}

/** Ce que la flaque lit et écrit du monde. `cuve` et `sourced` : undefined tant que la réponse n'est pas connue. */
export interface PuddleHost {
  canon(x: number, z: number): { x: number; z: number } | null;
  contains(y: number): boolean;
  /** Vrai si le chunk de la case est chargé. */
  loaded(x: number, y: number, z: number): boolean;
  nature(x: number, y: number, z: number): Nature;
  /** Niveau d'eau alimentée, ou 0. */
  level(x: number, y: number, z: number): number;
  cuve(x: number, y: number, z: number): boolean | undefined;
  /** Vrai si la case est à portée d'une source, d'un canal ou d'une chute, que leur eau y soit déjà ou non. */
  reached(x: number, y: number, z: number): boolean | undefined;
  /** Vrai si leur eau y est arrivée. */
  sourced(x: number, y: number, z: number): boolean | undefined;
  write(key: number, level: number): void;
  /** Ajoute de l'eau à la cuve de la case. */
  pour(key: number, amount: number): void;
  /** La case revient au calcul ordinaire. */
  wake(key: number): void;
}

export class Puddles {
  /**
   * Blocs posés, par case de leur centre : âge de la flaque, eau que le bloc a remplacée, la part qui n'était pas d'une flaque, et les cases
   * (bits des 3 × 3) qui s'en sont détachées.
   */
  private readonly drops = new Map<number, { age: number; replaced: number; real: number; gone: number }>();
  /** Parts détachées d'une flaque : leur niveau, les blocs tombés et les battements passés sur un appui. */
  private readonly parts = new Map<number, { level: number; fell: number; rest: number }>();
  /** Cases écrites par les flaques et leur niveau : le calcul des nappes n'y touche pas. */
  private readonly cells = new Map<number, number>();

  constructor(private readonly host: PuddleHost, private readonly max: number) {}

  get size(): number {
    return this.drops.size + this.parts.size + this.cells.size;
  }

  /** Un bloc d'eau vient d'être posé, à la place d'une eau de niveau `replaced`. */
  add(key: number, replaced = 0): void {
    if (this.drops.size >= this.max && !this.drops.has(key)) return;
    this.drops.set(key, { age: 0, replaced, real: this.cells.has(key) ? 0 : replaced, gone: 0 });
    this.parts.delete(key);
    this.cells.set(key, FLUID_LEVELS);
  }

  /** Eau de source qu'un bloc posé vient de recouvrir, pas encore absorbé : ses voisines la voient encore. */
  covering(key: number): number {
    const drop = this.drops.get(key);
    return drop?.age === 0 ? drop.real : 0;
  }

  holds(key: number): boolean {
    return this.cells.has(key);
  }

  /** Vrai pour une eau de flaque en train de tomber : elle n'est pas enregistrée, rien ne doit en couler au rechargement. */
  airborne(key: number): boolean {
    if (!this.cells.has(key)) return false;
    const [x, y, z] = decode(key);
    return this.host.nature(x, y - 1, z) !== "sol";
  }

  release(key: number): void {
    this.cells.delete(key);
  }

  beat(): void {
    if (this.size === 0) return;
    const wanted = new Map<number, number>();
    // Du plus bas au plus haut : des blocs empilés descendent ensemble.
    for (const key of [...this.drops.keys(), ...this.parts.keys()].sort((a, b) => decode(a)[1] - decode(b)[1])) {
      if (this.drops.has(key)) this.advance(key, wanted);
      else if (this.parts.has(key)) this.sink(key, wanted);
    }
    for (const key of new Set([...this.cells.keys(), ...wanted.keys()])) this.apply(key, wanted.get(key) ?? 0);
  }

  /** Fait tomber ou vieillir un bloc posé, et ajoute à `wanted` les cases de sa flaque. */
  private advance(key: number, wanted: Map<number, number>): void {
    const host = this.host;
    const [x, y, z] = decode(key);
    const drop = this.drops.get(key)!;
    const { age, replaced, real } = drop;
    let { gone } = drop;
    const mine = this.cells.get(key);
    const keep = (at: number, level: number): void => void wanted.set(at, Math.max(level, wanted.get(at) ?? 0));
    const end = (): void => void this.drops.delete(key);
    // Cassé, remplacé, bouché ou repris par une source depuis : plus de flaque.
    if (host.nature(x, y, z) !== "vide" || (mine !== undefined ? host.level(x, y, z) !== mine : host.level(x, y, z) > 0)) return end();
    const inside = host.cuve(x, y, z);
    // Dans une cuve, le bloc s'ajoute en entier à son volume ; une flaque déjà étalée qu'on enferme se retire, sans être versée une seconde fois.
    if (inside && age > 0) return end();
    if (inside) {
      this.cells.delete(key);
      host.write(key, 0);
      host.pour(key, FLUID_LEVELS + replaced);
      return end();
    }
    const fed = host.sourced(x, y, z);
    const reached = host.reached(x, y, z);
    const under = host.nature(x, y - 1, z);
    if (inside === undefined || fed === undefined || reached === undefined) {
      if (mine !== undefined) keep(key, mine);
      return;
    }
    // Posé sur de l'eau d'une source : il est absorbé, elle reprend son niveau.
    if (real > 0 && reached) {
      this.cells.delete(key);
      host.write(key, real);
      host.wake(key);
      return end();
    }
    // L'eau d'une source arrive : le calcul ordinaire reprend la case.
    if (fed) host.wake(key);
    if (under !== "sol") {
      // Une flaque déjà étalée qui perd son appui disparaît.
      if (age > 0 || under === "source" || !host.contains(y - 1)) return end();
      const below = host.cuve(x, y - 1, z);
      if (below === undefined) return keep(key, FLUID_LEVELS);
      const next = keyOf(x, y - 1, z);
      if (below) host.pour(next, FLUID_LEVELS);
      // L'eau du bloc d'en dessous, qui vient de descendre, n'arrête pas celui-ci : ils tombent ensemble.
      const leaving = this.cells.has(next) && !this.drops.has(next) && !wanted.has(next);
      if (below || (host.level(x, y - 1, z) > 0 && !leaving)) return end();
      this.drops.delete(key);
      this.drops.set(next, { age: 0, replaced: 0, real: 0, gone: 0 });
      return keep(next, FLUID_LEVELS);
    }
    const shape = puddleShape(age + 1);
    if (!shape) return end();
    // Un côté au-dessus du vide est ouvert : la flaque y va, et en tombe. Seul un mur la tronque.
    const open = (ax: number, az: number): boolean => {
      const c = host.canon(ax, az);
      return !!c && host.nature(c.x, y, c.z) === "vide" && host.cuve(c.x, y, c.z) !== undefined;
    };
    for (const [ax, az, level] of spread(x, z, shape, open)) {
      const c = host.canon(ax, az);
      const bit = 1 << ((az - z + 1) * 3 + ax - x + 1);
      if (!c || gone & bit) continue;
      const at = keyOf(c.x, y, c.z);
      if (host.cuve(c.x, y, c.z)) {
        // Sa part entre dans la cuve à son volume ; une case déjà mouillée qu'on enferme se retire, sans être versée deux fois.
        if (!this.cells.has(at)) {
          host.pour(at, level);
          gone |= bit;
        }
      } else if (host.nature(c.x, y - 1, c.z) === "sol") keep(at, level);
      else if (this.drops.size + this.parts.size < this.max) {
        this.put(at, { level, fell: 0, rest: 0 });
        gone |= bit;
        keep(at, level);
      }
    }
    this.drops.set(key, { age: age + 1, replaced, real, gone });
  }

  /** Fait tomber une part d'un bloc, ou la laisse sur son appui. */
  private sink(key: number, wanted: Map<number, number>): void {
    const host = this.host;
    const [x, y, z] = decode(key);
    const part = this.parts.get(key)!;
    const mine = this.cells.get(key);
    const keep = (at: number): void => void wanted.set(at, Math.max(part.level, wanted.get(at) ?? 0));
    const end = (): void => void this.parts.delete(key);
    if (host.nature(x, y, z) !== "vide" || (mine !== undefined ? host.level(x, y, z) !== mine : host.level(x, y, z) > 0)) return end();
    const inside = host.cuve(x, y, z);
    const fed = host.sourced(x, y, z);
    if (inside === undefined || fed === undefined) return keep(key);
    if (inside) {
      this.cells.delete(key);
      host.write(key, 0);
      host.pour(key, part.level);
      return end();
    }
    // L'eau d'une source arrive : le calcul ordinaire reprend la case.
    if (fed) {
      this.cells.delete(key);
      host.wake(key);
      return end();
    }
    if (!host.contains(y - 1) || !host.loaded(x, y - 1, z)) return end();
    const under = host.nature(x, y - 1, z);
    if (under === "sol") {
      if (++part.rest <= PART_STAY) keep(key);
      else end();
      return;
    }
    // Un appui perdu après l'arrivée, une source dessous ou une chute trop longue : elle disparaît.
    if (part.rest > 0 || under === "source" || part.fell >= PART_FALL_MAX) return end();
    const below = host.cuve(x, y - 1, z);
    if (below === undefined) return keep(key);
    const next = keyOf(x, y - 1, z);
    if (below) {
      host.pour(next, part.level);
      return end();
    }
    const leaving = this.cells.has(next) && !this.drops.has(next) && !this.parts.has(next) && !wanted.has(next);
    // Sur une eau déjà là : absorbée.
    if (host.level(x, y - 1, z) > 0 && !leaving) return end();
    this.parts.delete(key);
    this.put(next, { level: part.level, fell: part.fell + 1, rest: 0 });
    keep(next);
  }

  /** Pose une part ; deux parts dans une case n'en font qu'une, la plus haute. */
  private put(key: number, part: { level: number; fell: number; rest: number }): void {
    if ((this.parts.get(key)?.level ?? 0) < part.level) this.parts.set(key, part);
  }

  private apply(key: number, level: number): void {
    const host = this.host;
    const [x, y, z] = decode(key);
    const mine = this.cells.get(key);
    const now = host.level(x, y, z);
    // Changée d'ailleurs : elle n'est plus à la flaque.
    if (host.nature(x, y, z) !== "vide" || (mine !== undefined && now !== mine)) return void this.cells.delete(key);
    // Une case qui a l'eau d'une source la garde.
    if (mine === undefined && now > 0) {
      const reached = host.reached(x, y, z);
      if (reached !== false) return void (reached && host.wake(key));
    }
    const fed = host.sourced(x, y, z);
    if (fed === undefined) return;
    // L'eau d'une source remplacera la flaque.
    if (fed) host.wake(key);
    // Une eau déjà plus haute n'est ni baissée ni coupée.
    if (mine === undefined && now >= level) return;
    if (now !== level) host.write(key, level);
    if (level > 0) this.cells.set(key, level);
    else this.cells.delete(key);
  }
}
