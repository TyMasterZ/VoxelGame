import { FLUID_LEVELS } from "./blocks";
import { HORIZONTAL, keyOf } from "./cellKey";
import { nearest } from "./topology";

/**
 * Cours d'eau : au pied d'une chute alimentée, l'eau cherche la sortie la plus proche (lac, bassin ou bord) et la rejoint par un lit, au lieu
 * de s'étaler dans toutes les directions. Sans DOM ni accès direct au monde : tout passe par `Water`.
 */

/**
 * Ce que l'eau rencontre dans une case de sa couche : un mur, du sol où elle peut couler, ou une sortie : de l'eau inépuisable à la même
 * hauteur (`level`), de l'eau pleine juste en dessous (`lake`), un vide ou un bassin pas encore plein (`drop`).
 */
export type Ground = "wall" | "floor" | "level" | "lake" | "drop";

/** Accès au monde de la simulation. */
export interface Water {
  /** Période du monde (tore), ou 0. */
  readonly period: number;
  canon(x: number, z: number): { x: number; z: number } | null;
  ground(x: number, y: number, z: number, fluid: string): Ground;
  /** Volume (0..1) d'une case qui peut recevoir ce fluide, vide comprise ; null sinon (mur, source, autre fluide). */
  volume(x: number, y: number, z: number, fluid: string): number | null;
  setVolume(x: number, y: number, z: number, fluid: string, v: number): void;
}

/** Case d'un lit. `d` : distance au pied de la chute, en suivant l'eau ; `goal` : volume visé. */
export interface BedCell {
  x: number;
  z: number;
  d: number;
  goal: number;
}

export interface Route {
  /** `basin` : terrain fermé sans sortie, l'eau le remplit à plat. */
  kind: "level" | "lake" | "drop" | "basin";
  /** Terrain ouvert : le lit est étroit et l'eau n'en sort pas. Sinon c'est tout le terrain creusé qui se remplit. */
  open: boolean;
  /** Distance du pied à la dernière case avant la sortie. */
  length: number;
  outlet: { x: number; z: number } | null;
  /** Direction générale (vecteur unitaire, ou nul). */
  dir: Dir;
  /** Du pied vers la sortie. */
  cells: BedCell[];
}

export interface Dir {
  x: number;
  z: number;
}

/** Distance maximale (en cases) à laquelle l'eau cherche une sortie. */
export const ROUTE_RANGE = 32;
/** Rayon toujours exploré en entier : il sert à juger si le terrain est ouvert, et à comparer les sorties proches. */
const SURVEY = 10;
/** Au-delà de ce nombre de cases libres dans ce rayon, ou de ce nombre de bords, le terrain est ouvert. */
const OPEN_CELLS = 80;
const OPEN_EDGES = 8;
/** Au-delà de ce nombre de cases en tout, aussi : une tranchée étroite peut déboucher sur une plaine. */
const OPEN_TOTAL = 200;
/** Niveaux (sur 16) du lit au pied de la chute et à la sortie. */
const OPEN_LEVELS = [10, 4] as const;
const DUG_LEVELS = [16, 6] as const;
/** L'élan de la chute : une sortie de côté compte pour 2,5 fois sa distance, une sortie en arrière pour 7 fois. */
const TURN_COST = 1.5;
/** Un cours d'eau établi garde sa sortie tant qu'une autre n'est pas une fois et demie plus proche. */
const KEEP_COST = 2 / 3;

/**
 * Cherche la sortie depuis `start` (pied de la chute). `push` : sens d'arrivée de l'eau, vecteur unitaire ou nul. Renvoie null s'il n'y a pas
 * de sortie à portée sur un terrain qui, lui, continue : les règles ordinaires d'étalement s'appliquent. `breach` : l'eau sort d'un lac ou d'une
 * rivière par une brèche ; l'eau inépuisable à la même hauteur n'est alors pas une sortie, c'est d'elle que vient le courant.
 * `kept` : sortie actuelle du cours d'eau ; il n'en change que pour une sortie nettement meilleure.
 */
export function findRoute(water: Water, y: number, fluid: string, start: Dir, push: Dir, breach = false, kept: Dir | null = null): Route | null {
  /** Position relative au pied : le chemin peut traverser la jonction du tore. */
  type Node = { dx: number; dz: number; d: number };
  const origin: Node = { dx: 0, dz: 0, d: 0 };
  const seen = new Map<number, Node>([[keyOf(start.x, y, start.z), origin]]);
  const at = (dx: number, dz: number) => water.canon(start.x + dx, start.z + dz);
  const queue = [origin];
  let best: { node: Node; dx: number; dz: number; kind: "level" | "lake" | "drop"; cost: number } | null = null;
  let near = 0;
  let edges = 0;
  let whole = true;
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]!;
    if (node.d >= ROUTE_RANGE || (best && node.d > SURVEY && node.d > best.cost)) {
      whole = false;
      break;
    }
    if (node.d <= SURVEY) near++;
    for (const [sx, sz] of HORIZONTAL) {
      const dx = node.dx + sx;
      const dz = node.dz + sz;
      const c = at(dx, dz);
      if (!c) continue;
      const key = keyOf(c.x, y, c.z);
      if (seen.has(key)) continue;
      const kind = water.ground(c.x, y, c.z, fluid);
      if (kind === "wall" || (breach && kind === "level")) continue;
      if (kind === "floor") {
        const next = { dx, dz, d: node.d + 1 };
        seen.set(key, next);
        queue.push(next);
        continue;
      }
      edges++;
      const away = Math.hypot(dx, dz) || 1;
      const turn = push.x || push.z ? 1 - (dx * push.x + dz * push.z) / away : 0; // 0 : tout droit, 1 : de côté, 2 : demi-tour
      const cost = ((node.d + 1) * (1 + TURN_COST * turn * turn) + away / 1000) * (kept && c.x === kept.x && c.z === kept.z ? KEEP_COST : 1);
      if (!best || cost < best.cost) best = { node, dx, dz, kind, cost };
    }
  }
  if (!best) {
    if (!whole || breach) return null; // un canal fermé alimenté par une source garde la portée ordinaire
    return { kind: "basin", open: false, length: queue[queue.length - 1]!.d, outlet: null, dir: { x: 0, z: 0 }, cells: queue.map((n) => ({ ...at(n.dx, n.dz)!, d: n.d, goal: 1 })) };
  }

  const open = near > OPEN_CELLS || edges > OPEN_EDGES || queue.length > OPEN_TOTAL;
  const end = best.node;
  const length = end.d;
  const [high, low] = open ? OPEN_LEVELS : DUG_LEVELS;
  const last = best.kind === "level" ? high : low; // l'eau d'un lac à la même hauteur remonte jusqu'au pied de la chute
  const cells = new Map<number, BedCell>();
  const add = (n: Node, d: number, lower: number) => {
    const c = at(n.dx, n.dz)!;
    const goal = Math.max(2, high + ((last - high) * Math.min(d, length)) / Math.max(1, length) - lower) / FLUID_LEVELS;
    const key = keyOf(c.x, y, c.z);
    const old = cells.get(key);
    if (!old || old.goal < goal) cells.set(key, { ...c, d, goal });
  };
  const nodeAt = (dx: number, dz: number): Node | undefined => {
    const c = at(dx, dz);
    return c ? seen.get(keyOf(c.x, y, c.z)) : undefined;
  };
  if (!open) for (const n of queue) add(n, n.d, 0);
  else {
    // De la sortie au pied par un plus court chemin, en restant au plus près de la ligne droite ; une case de chaque côté, moins profonde.
    for (let n: Node | null = end; n; ) {
      add(n, n.d, 0);
      let up: Node | null = null;
      let off = Infinity;
      for (const [sx, sz] of HORIZONTAL) {
        const m = nodeAt(n.dx + sx, n.dz + sz);
        if (!m) continue;
        add(m, n.d, 2);
        if (m.d !== n.d - 1) continue;
        const e = Math.abs(m.dx * end.dz - m.dz * end.dx);
        if (e < off) {
          off = e;
          up = m;
        }
      }
      n = up;
    }
    // Petite vasque au pied de la chute.
    for (const n of queue) {
      if (n.d > 2) break;
      if (n.d > 0 && Math.abs(n.dx) <= 1 && Math.abs(n.dz) <= 1) add(n, n.d, 2 * n.d - 1);
    }
  }
  const away = Math.hypot(best.dx, best.dz) || 1;
  return {
    kind: best.kind,
    open,
    length,
    outlet: at(best.dx, best.dz),
    dir: length < 3 && (push.x || push.z) ? push : { x: best.dx / away, z: best.dz / away },
    cells: [...cells.values()].sort((a, b) => a.d - b.d || b.goal - a.goal),
  };
}

/** Pas entre deux recherches de sortie. */
const PLAN_EVERY = 10;
/** Un pied de chute sans une goutte depuis ce nombre de pas est arrêté : un rideau a des trous. */
const FOOT_TICKS = 60;
/** Le courant avance d'une case tous les 3 pas : on le voit progresser. */
export const FRONT_TICKS = 3;
/** Une case ne gagne pas plus que ça par pas : elle se remplit au lieu d'apparaître pleine. */
export const GAIN_MAX = 2 / FLUID_LEVELS;
/** Volume pris au plus à chaque pas au pied de la chute : autant que ce qu'elle peut apporter. */
const CARRY_MAX = 6 / FLUID_LEVELS;
/** Des chutes à moins de cette distance (en cases, sur la même couche) alimentent un seul cours d'eau. */
const JOIN_RANGE = 3;
/** Un lit abandonné perd un seizième tous les 4 pas, de l'amont vers l'aval. */
const DRAIN_TICKS = 4;
/** Passé ce délai, le pied principal d'un cours d'eau ne change plus tant qu'il est alimenté : le cours ne saute pas d'un côté à l'autre. */
const SETTLE_TICKS = 40;
/** Taille maximale du bassin où l'on cherche de la place pour l'eau en trop. */
const POND_MAX = 1024;

interface Foot {
  x: number;
  y: number;
  z: number;
  fluid: string;
  last: number;
  /** Couche d'où tombe l'eau, relevée quand elle touche le sol (ensuite, le rideau peut avoir des trous). */
  top: number;
  /** Sens d'arrivée de l'eau ; calculé au premier tracé, une fois connus les cours d'eau du dessus. */
  push: Dir | null;
  /** Brèche dans une eau inépuisable : elle coule tant qu'elle est ouverte, même si l'eau y est au repos. */
  breach: boolean;
}

interface Bed {
  y: number;
  fluid: string;
  /** Pied principal : le plus en aval. */
  x: number;
  z: number;
  feet: Foot[];
  route: Route;
  /** Distance atteinte par le courant. */
  front: number;
  since: number;
}

export class Currents {
  private feet = new Map<number, Foot>();
  private beds: Bed[] = [];
  /** Cases des lits. Au-delà de `until`, un lit ouvert se vide (`fluid` y est retiré peu à peu). */
  private cells = new Map<number, { x: number; y: number; z: number; fluid: string; open: boolean; until: number; plan: number }>();
  private tick = 0;
  private nextPlan = 0;
  /** Numéro du dernier tracé. */
  private planned = 0;

  constructor(private water: Water) {}

  /** La case fait partie d'un lit : `open` (l'eau n'en sort pas) ou `dug` (terrain creusé). */
  bedAt(key: number): "open" | "dug" | null {
    const c = this.cells.get(key);
    return c ? (c.open ? "open" : "dug") : null;
  }

  /** De l'eau alimentée tombe dans la case (x, y, z), posée sur le sol. */
  land(x: number, y: number, z: number, fluid: string, breach = false): void {
    const key = keyOf(x, y, z);
    const known = this.feet.get(key);
    if (known && known.fluid === fluid) {
      known.last = this.tick;
      if (!breach) known.breach = false;
      return;
    }
    let top = y;
    while (top - y < 64 && (this.water.volume(x, top + 1, z, fluid) ?? 0) > 0) top++;
    this.feet.set(key, { x, y, z, fluid, last: this.tick, top, push: null, breach });
    this.nextPlan = 0; // sans attendre : l'eau s'étalerait hors du lit
  }

  /** Un bloc a changé : les sorties aussi, peut-être. */
  invalidate(): void {
    this.nextPlan = 0;
  }

  /** Sens d'arrivée de l'eau : celui du cours d'eau d'où tombe la chute, sinon celui de l'eau qui la verse. */
  private pushAt({ x, y, z, top, fluid }: Foot): Dir {
    for (const b of this.beds) {
      if (b.y !== top || b.fluid !== fluid || top === y) continue;
      const out = b.route.outlet;
      if ((out && out.x === x && out.z === z) || (b.route.length < 3 && this.apart(b, x, z) < JOIN_RANGE)) return b.route.dir;
    }
    let push: Dir = { x: 0, z: 0 };
    let most = 0;
    for (const [dx, dz] of HORIZONTAL) {
      const c = this.water.canon(x - dx, z - dz);
      const v = c && this.water.volume(c.x, top, c.z, fluid);
      if (!c || !v || v <= most || this.water.ground(c.x, top, c.z, fluid) !== "floor") {
        if (c && top === y && this.water.ground(c.x, y, c.z, fluid) === "level") return { x: dx, z: dz };
        continue;
      }
      most = v;
      push = { x: dx, z: dz };
    }
    return push;
  }

  private besideSource(f: Foot): boolean {
    return HORIZONTAL.some(([dx, dz]) => {
      const c = this.water.canon(f.x + dx, f.z + dz);
      return c !== null && this.water.ground(c.x, f.y, c.z, f.fluid) === "level";
    });
  }

  private apart(a: Dir, x: number, z: number): number {
    return Math.abs(nearest(a.x - x, this.water.period)) + Math.abs(nearest(a.z - z, this.water.period));
  }

  /**
   * Un pas. `asleep` : pied trop loin des joueurs, dont la chute est figée ; son lit l'est aussi.
   */
  step(tick: number, asleep?: (x: number, y: number, z: number) => boolean): void {
    this.tick = tick;
    if (this.feet.size === 0 && this.cells.size === 0) return;
    if (tick >= this.nextPlan) this.plan(asleep);
    for (const bed of this.beds) {
      if (bed.front < bed.route.length && tick % FRONT_TICKS === 0) bed.front++;
      if (bed.route.open) for (const foot of bed.feet) this.carry(bed, foot);
      else {
        // Tranchée ouverte dans un lac ou une rivière : l'eau, inépuisable, y coule jusqu'au bout, jamais plus haut qu'à la brèche.
        const spring = bed.feet.find((f) => f.breach);
        const height = spring && this.water.volume(spring.x, bed.y, spring.z, bed.fluid);
        if (height) this.pour(bed, GAIN_MAX, height);
      }
    }
    if (tick % DRAIN_TICKS === 0) this.drain();
  }

  private plan(asleep?: (x: number, y: number, z: number) => boolean): void {
    this.nextPlan = this.tick + PLAN_EVERY;
    this.planned++;
    const groups: Foot[][] = [];
    for (const [key, foot] of this.feet) {
      if (asleep?.(foot.x, foot.y, foot.z)) foot.last = this.tick;
      else if (foot.breach) foot.last = this.water.volume(foot.x, foot.y, foot.z, foot.fluid) && this.besideSource(foot) ? this.tick : -Infinity; // source coupée : aussitôt
      if (this.tick - foot.last > FOOT_TICKS) {
        this.feet.delete(key);
        continue;
      }
      const near = groups.find((g) => g.some((f) => f.y === foot.y && f.fluid === foot.fluid && this.apart(f, foot.x, foot.z) <= JOIN_RANGE));
      if (near) near.push(foot);
      else groups.push([foot]);
    }
    const before = this.beds;
    this.beds = [];
    groups.sort((a, b) => b[0]!.y - a[0]!.y); // de haut en bas : une chute garde l'élan du cours d'eau qui la verse
    for (const feet of groups) {
      // Le pied le plus en avant dans le sens de l'eau : une chute coupée en trois par un obstacle reprend un cours centré derrière lui.
      const { y, fluid } = feet[0]!;
      const pushes = feet.map((f) => (f.push ??= this.pushAt(f)));
      const push = pushes.find((p) => p.x || p.z) ?? pushes[0]!;
      const ahead = (f: Foot) => nearest(f.x - feet[0]!.x, this.water.period) * push.x + nearest(f.z - feet[0]!.z, this.water.period) * push.z;
      const old = before.find((b) => b.y === y && b.fluid === fluid && feet.some((f) => this.apart(b, f.x, f.z) <= JOIN_RANGE));
      const settled = old && this.tick - old.since > SETTLE_TICKS ? feet.find((f) => f.x === old.x && f.z === old.z) : undefined;
      const main = settled ?? feet.reduce((a, b) => (ahead(b) > ahead(a) + 1e-9 || (Math.abs(ahead(b) - ahead(a)) <= 1e-9 && keyOf(b.x, y, b.z) < keyOf(a.x, y, a.z)) ? b : a));
      const route = findRoute(this.water, y, fluid, main, push, feet.every((f) => f.breach), old?.route.outlet);
      if (!route) continue;
      const had = new Set(route.cells.map((c) => keyOf(c.x, y, c.z)));
      if (route.open) for (const f of feet) if (!had.has(keyOf(f.x, y, f.z))) route.cells.unshift({ x: f.x, z: f.z, d: 0, goal: (OPEN_LEVELS[0] - 2) / FLUID_LEVELS });
      this.beds.push({ y, fluid, x: main.x, z: main.z, feet, route, front: Math.min(old?.front ?? 0, route.length), since: old?.since ?? this.tick });
      const until = this.tick + 2 * PLAN_EVERY;
      for (const c of route.cells) this.claim(c.x, y, c.z, fluid, route.open, until + FRONT_TICKS * c.d);
      if (route.outlet && route.kind !== "level") this.claim(route.outlet.x, y, route.outlet.z, fluid, route.open, until + FRONT_TICKS * route.length);
    }
    // Un terrain creusé que rien n'alimente plus retrouve aussitôt les règles de l'eau finie : elle s'y aplanit. Un lit ouvert, lui, se vide.
    for (const [key, c] of this.cells) if (!c.open && c.plan !== this.planned) this.cells.delete(key);
    for (const bed of this.beds) if (bed.route.open) this.gather(bed);
  }

  /** L'eau égarée au contact d'un lit ouvert (partie rechargée, berge modifiée) le rejoint : elle se vide au lieu de rester en flaque. */
  private gather(bed: Bed): void {
    const { y, fluid } = bed;
    const queue: Dir[] = [...bed.route.cells];
    for (let i = 0; i < queue.length && queue.length < POND_MAX; i++) {
      for (const [dx, dz] of HORIZONTAL) {
        const c = this.water.canon(queue[i]!.x + dx, queue[i]!.z + dz);
        if (!c || this.cells.has(keyOf(c.x, y, c.z)) || !this.water.volume(c.x, y, c.z, fluid) || this.water.ground(c.x, y, c.z, fluid) !== "floor") continue;
        this.claim(c.x, y, c.z, fluid, true, this.tick);
        queue.push(c);
      }
    }
  }

  private claim(x: number, y: number, z: number, fluid: string, open: boolean, until: number): void {
    const key = keyOf(x, y, z);
    const old = this.cells.get(key);
    // Un lit déjà établi garde son échéance la plus lointaine ; deux lits qui se croisent : le terrain creusé l'emporte (il se remplit).
    if (old && old.fluid === fluid) {
      if (old.until <= this.tick) old.open = open;
      else old.open &&= open;
      old.until = Math.max(old.until, until);
      old.plan = this.planned;
    } else this.cells.set(key, { x, y, z, fluid, open, until, plan: this.planned });
  }

  /** Emporte vers l'aval ce qui dépasse au pied de la chute. */
  private carry(bed: Bed, foot: Foot): void {
    const { y, fluid, route } = bed;
    const v = this.water.volume(foot.x, y, foot.z, fluid);
    const goal = route.cells.find((c) => c.x === foot.x && c.z === foot.z)?.goal ?? 0;
    if (v === null || v <= goal) return;
    const taken = Math.min(v - goal, CARRY_MAX);
    const rest = this.pour(bed, taken);
    this.water.setVolume(foot.x, y, foot.z, fluid, v - (taken - rest));
  }

  /** Verse `rest` le long du lit, puis dans la sortie ; renvoie ce qui n'a pas trouvé de place. */
  private pour(bed: Bed, rest: number, height = 1): number {
    const { y, fluid, route } = bed;
    for (const c of route.cells) {
      if (rest <= 1e-9) return 0;
      if (c.d > bed.front) break;
      const v = this.water.volume(c.x, y, c.z, fluid);
      if (v === null) continue;
      const give = Math.min(Math.min(c.goal, height) - v, rest, GAIN_MAX);
      if (give <= 1e-9) continue;
      this.water.setVolume(c.x, y, c.z, fluid, v + give);
      rest -= give;
    }
    if (rest <= 1e-9 || bed.front < route.length || !route.outlet) return rest;
    if (route.kind !== "drop") {
      this.fillPond(route.outlet.x, y - 1, route.outlet.z, fluid, rest);
      return 0; // l'eau en trop se perd dans le lac ou le bassin, sans déborder
    }
    const v = this.water.volume(route.outlet.x, y, route.outlet.z, fluid);
    if (v === null) return rest;
    const give = Math.min(1 - v, rest);
    this.water.setVolume(route.outlet.x, y, route.outlet.z, fluid, v + give);
    return rest - give;
  }

  /**
   * De l'eau arrive en trop sur la case pleine (x, y, z) d'un bassin : elle remplit d'abord les cases qui ne le sont pas, puis se perd.
   */
  overflow(x: number, y: number, z: number, fluid: string, rest: number): void {
    const bed = this.beds.find((b) => b.y === y && b.fluid === fluid && !b.route.open && b.feet.some((f) => f.x === x && f.z === z));
    if (bed) {
      this.land(x, y, z, fluid);
      this.pour(bed, rest);
    } else this.fillPond(x, y, z, fluid, rest);
  }

  private fillPond(x: number, y: number, z: number, fluid: string, rest: number): void {
    if (this.water.ground(x, y, z, fluid) === "floor") this.land(x, y, z, fluid); // la chute ne tombe plus dans cette case pleine, mais le bassin reste alimenté
    const seen = new Set<number>([keyOf(x, y, z)]);
    const queue: Dir[] = [{ x, z }];
    for (let i = 0; i < queue.length && queue.length < POND_MAX; i++) {
      for (const [dx, dz] of HORIZONTAL) {
        const c = this.water.canon(queue[i]!.x + dx, queue[i]!.z + dz);
        if (!c) continue;
        const key = keyOf(c.x, y, c.z);
        if (seen.has(key)) continue;
        seen.add(key);
        const v = this.water.volume(c.x, y, c.z, fluid);
        if (!v) continue;
        queue.push(c);
        if (v >= 1) continue;
        const give = Math.min(1 - v, rest);
        this.water.setVolume(c.x, y, c.z, fluid, v + give);
        rest -= give;
        if (rest <= 1e-9) return;
      }
    }
  }

  /** Vide les lits que plus aucune chute n'alimente ; l'eau d'un terrain creusé y reste. */
  private drain(): void {
    for (const [key, c] of this.cells) {
      if (c.until > this.tick) continue;
      const v = c.open ? this.water.volume(c.x, c.y, c.z, c.fluid) : 0;
      if (!v) this.cells.delete(key);
      else this.water.setVolume(c.x, c.y, c.z, c.fluid, Math.max(0, v - 1 / FLUID_LEVELS));
    }
  }
}
