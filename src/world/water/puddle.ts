/**
 * Bloc d'eau posé (16/16, sans source) : il tombe d'un bloc par battement, puis devient une flaque qui suit le terrain, de neuf cases au plus et de
 * 16/16 en tout. Sur un sol plat, quelle que soit sa forme, elle s'étale sur neuf cases (4, 2 et 1 dans un carré de 3 × 3). Si un bord est à sa
 * portée, elle le passe et descend, marche après marche, jusqu'au premier sol qui l'arrête, où elle s'étale sur neuf cases. C'est la même eau qui
 * se déplace : derrière le front, les cases les plus anciennes sèchent. Étalée, elle reste environ 1 s et disparaît, centre d'abord. Rien n'est
 * sauvegardé : au rechargement, ce qui reste se retire comme toute eau sans source.
 */
import { FLUID_LEVELS } from "../blocks";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import type { Nature } from "./terrain";

/** Cases d'une flaque. */
export const PUDDLE_CELLS = 9;
/** Battements entre la fin de l'étalement et le départ du centre. */
const STAY = 4;
/** Hauteur de chute au-delà de laquelle une eau qui passe un bord disparaît. */
const FALL_MAX = 64;
/** Niveau des cases les plus récentes d'une flaque en mouvement, et part qui entre à la fois dans une cuve. */
const THIN = 2;

/** Une case du plan de la flaque : (x, z) de proche en proche depuis le bloc posé, sans repli au bord d'un tore. */
interface Spot {
  x: number;
  z: number;
}

/** Colonne mouillée : une case, ou l'eau d'un bord et tout ce qui en est descendu. */
interface Column extends Spot {
  /** Ses cases, de haut en bas ; la dernière est sur un appui, ou descend encore (`falls`). */
  cells: number[];
  y: number;
  /** Battement de son arrivée, et colonne d'où l'eau est venue. */
  since: number;
  from?: Column;
  /** Sens dans lequel l'eau y est venue. */
  dx: number;
  dz: number;
  falls: boolean;
  /** Vrai si elle est arrivée d'en haut. */
  fell: boolean;
  /** Vrai tant que son eau n'a pas cherché où aller. */
  fresh: boolean;
  basin?: Basin;
  level: number;
  /** Vrai si une autre eau, dessous, absorbe la sienne. */
  absorbed: boolean;
  /** Vrai une fois sa case du bord sèche : le haut de la chute descend. */
  cut: boolean;
  /** Vrai une fois l'eau passée : elle sèche, de haut en bas. */
  dries: boolean;
}

/** Dernier étalement, sur un sol plat autour de (x, z). */
interface Basin extends Spot {
  y: number;
  /** Cases à couvrir, de la plus proche du centre à la plus lointaine. */
  targets: Spot[];
  /** Battement où elle est entièrement étalée. */
  done?: number;
}

interface Flow {
  beat: number;
  /** Colonnes, de la plus ancienne à la plus récente. */
  columns: Column[];
  /** Toutes les cases où l'eau est passée. */
  seen: Set<number>;
  basins: Basin[];
  /** Cases de cuve où elle est entrée, et ce qui lui reste d'eau. */
  sinks: number[];
  left: number;
}

const square = (a: Spot, b: Spot): number => (a.x - b.x) ** 2 + (a.z - b.z) ** 2;

/** Niveaux de `n` cases étalées, de la plus proche du centre à la plus lointaine : `total` en tout, une case en ayant au moins 1. */
export function puddleLevels(n: number, total = FLUID_LEVELS): number[] {
  const levels = Array.from({ length: n }, () => 1);
  let rest = Math.max(0, total - n);
  for (let i = 0; i < Math.min(5, n) && rest > 0; i++, rest--) levels[i]!++;
  if (n > 0) levels[0]! += rest;
  return levels;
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
  /** Blocs posés, par case où ils sont arrivés : l'eau qu'ils ont remplacée, la part qui n'était pas d'une flaque, et leur flaque une fois au sol. */
  private readonly drops = new Map<number, { replaced: number; real: number; flow?: Flow }>();
  /** Cases écrites par les flaques et leur niveau : le calcul des nappes n'y touche pas. */
  private readonly cells = new Map<number, number>();

  constructor(private readonly host: PuddleHost, private readonly max: number) {}

  get size(): number {
    return this.drops.size + this.cells.size;
  }

  /** Un bloc d'eau vient d'être posé, à la place d'une eau de niveau `replaced`. */
  add(key: number, replaced = 0): void {
    if (this.drops.size >= this.max && !this.drops.has(key)) return;
    this.drops.set(key, { replaced, real: this.cells.has(key) ? 0 : replaced });
    this.cells.set(key, FLUID_LEVELS);
  }

  /** Eau de source qu'un bloc posé vient de recouvrir, pas encore absorbé : ses voisines la voient encore. */
  covering(key: number): number {
    const drop = this.drops.get(key);
    return drop && !drop.flow ? drop.real : 0;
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
    for (const key of [...this.drops.keys()].sort((a, b) => decode(a)[1] - decode(b)[1])) {
      const drop = this.drops.get(key)!;
      if (!drop.flow) this.fall(key, wanted);
      if (drop.flow) this.run(key, drop.flow, wanted);
    }
    for (const key of new Set([...this.cells.keys(), ...wanted.keys()])) this.apply(key, wanted.get(key) ?? 0);
  }

  /** Fait tomber un bloc posé, ou commence sa flaque. */
  private fall(key: number, wanted: Map<number, number>): void {
    const host = this.host;
    const [x, y, z] = decode(key);
    const drop = this.drops.get(key)!;
    const { replaced, real } = drop;
    const mine = this.cells.get(key);
    const end = (): void => void this.drops.delete(key);
    // Cassé, remplacé, bouché ou repris par une source depuis : plus de bloc.
    if (host.nature(x, y, z) !== "vide" || (mine !== undefined ? host.level(x, y, z) !== mine : host.level(x, y, z) > 0)) return end();
    const inside = host.cuve(x, y, z);
    // Dans une cuve, le bloc s'ajoute en entier à son volume.
    if (inside) {
      this.cells.delete(key);
      host.write(key, 0);
      host.pour(key, FLUID_LEVELS + replaced);
      return end();
    }
    const fed = host.sourced(x, y, z);
    const reached = host.reached(x, y, z);
    if (inside === undefined || fed === undefined || reached === undefined) {
      if (mine !== undefined) wanted.set(key, mine);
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
    const under = host.nature(x, y - 1, z);
    if (under === "sol") {
      const first: Column = { x, z, y, cells: [key], since: 0, dx: 0, dz: 0, falls: false, fell: true, fresh: true, level: FLUID_LEVELS, absorbed: false, cut: false, dries: false };
      drop.flow = { beat: 0, columns: [first], seen: new Set([key]), basins: [], sinks: [], left: FLUID_LEVELS };
      return;
    }
    if (under === "source" || !host.contains(y - 1)) return end();
    const below = host.cuve(x, y - 1, z);
    if (below === undefined) return void wanted.set(key, FLUID_LEVELS);
    const next = keyOf(x, y - 1, z);
    if (below) host.pour(next, FLUID_LEVELS);
    // L'eau du bloc d'en dessous, qui vient de descendre, n'arrête pas celui-ci : ils tombent ensemble.
    const leaving = this.cells.has(next) && !this.drops.has(next) && !wanted.has(next);
    if (below || (host.level(x, y - 1, z) > 0 && !leaving)) return end();
    this.drops.delete(key);
    this.drops.set(next, { replaced: 0, real: 0 });
    wanted.set(next, FLUID_LEVELS);
  }

  /** Fait avancer une flaque d'un battement, et ajoute ses cases à `wanted`. */
  private run(key: number, flow: Flow, wanted: Map<number, number>): void {
    flow.beat++;
    const seed = flow.columns[0]!.since === 0 ? flow.columns[0]! : undefined;
    // Une case fermée, enfermée dans une cuve, sans appui ou reprise par une autre eau n'est plus à la flaque.
    flow.columns = flow.columns.filter((c) => this.kept(c));
    // Le centre cassé ou bouché emporte la flaque qu'il étalait.
    if (seed && !flow.columns.includes(seed) && (flow.basins.length === 0 || seed.basin)) return void this.drops.delete(key);

    const landed: Column[] = [];
    for (const c of [...flow.columns]) {
      if (c.dries) continue;
      if (c.falls) this.descend(flow, c);
      else if (c.fresh) {
        c.fresh = false;
        const way = this.survey([c], c.y, { x: c.x + c.dx, z: c.z + c.dz });
        if (!way) c.fresh = true; // une cuve encore cherchée : au battement suivant
        else if (way.next.length > 0) for (const [dx, dz] of c === seed ? HORIZONTAL : way.next) this.enter(flow, c, dx, dz);
        else if (c.fell) landed.push(c);
      }
    }
    for (const c of landed) this.settle(flow, c, landed);
    this.limit(flow);
    for (const basin of flow.basins) this.fill(flow, basin);
    this.dry(flow);
    if (flow.columns.length === 0) return void this.drops.delete(key);
    this.share(flow);
    for (const c of flow.columns)
      c.cells.forEach((at, i) => {
        // L'eau du bord est mince ; dessous, la chute remplit ses cases, son pied compris si elle a deux blocs ou plus, comme celle d'une source.
        const last = i === c.cells.length - 1;
        const thin = i === 0 ? last || !c.cut : last && !c.falls && i < 2;
        wanted.set(at, Math.max(thin ? c.level : FLUID_LEVELS, wanted.get(at) ?? 0));
      });
  }

  private kept(c: Column): boolean {
    const host = this.host;
    c.cells = c.cells.filter((at) => {
      const [x, y, z] = decode(at);
      const mine = this.cells.get(at);
      return mine !== undefined && host.nature(x, y, z) === "vide" && host.level(x, y, z) === mine && host.cuve(x, y, z) !== true;
    });
    const last = c.cells.at(-1);
    if (last === undefined) return false;
    const [x, y, z] = decode(last);
    if (y !== c.y) c.dries = true; // coupée en route : ce qui reste au-dessus sèche
    return c.falls || c.dries || c.absorbed || host.nature(x, y - 1, z) === "sol";
  }

  /** Ce qu'une case peut recevoir : `sol` fermée, `bord` sans appui (ou intérieur d'une cuve), `plat`. Undefined : pas encore connu. */
  private ground(x: number, y: number, z: number): "sol" | "bord" | "plat" | undefined {
    const host = this.host;
    const c = host.canon(x, z);
    if (!c || !host.contains(y) || !host.loaded(c.x, y, c.z) || host.nature(c.x, y, c.z) !== "vide") return "sol";
    const inside = host.cuve(c.x, y, c.z);
    if (inside === undefined) return undefined;
    return inside || host.nature(c.x, y - 1, c.z) !== "sol" ? "bord" : "plat";
  }

  /**
   * Les neuf cases les plus proches de `center` où l'eau de `from` peut aller, de proche en proche. S'il y a un bord parmi elles, `next` donne les
   * sens où avancer vers le plus proche.
   */
  private survey(from: readonly Spot[], y: number, center: Spot): { spots: Spot[]; next: (readonly [number, number])[] } | undefined {
    const id = (s: Spot): string => `${s.x},${s.z}`;
    const found = new Map<string, { spot: Spot; edge: boolean }>();
    const open = from.map(({ x, z }) => ({ spot: { x, z }, edge: false }));
    const known = new Set(open.map((o) => id(o.spot)));
    while (open.length > 0 && found.size < Math.max(PUDDLE_CELLS, from.length)) {
      // Ses cases de départ d'abord, puis la plus proche du centre ; à égalité, la première trouvée.
      const at = found.size < from.length ? 0 : open.reduce((best, o, i) => (square(o.spot, center) < square(open[best]!.spot, center) ? i : best), 0);
      const [here] = open.splice(at, 1) as [(typeof open)[number]];
      found.set(id(here.spot), here);
      if (here.edge) continue;
      for (const [dx, dz] of HORIZONTAL) {
        const spot = { x: here.spot.x + dx, z: here.spot.z + dz };
        if (known.has(id(spot))) continue;
        known.add(id(spot));
        const ground = this.ground(spot.x, y, spot.z);
        if (ground === undefined) return undefined;
        if (ground !== "sol") open.push({ spot, edge: ground === "bord" });
      }
    }
    // Distance de chaque case au bord le plus proche.
    const away = new Map<string, number>();
    const line = [...found.values()].filter((f) => f.edge).map((f) => f.spot);
    for (const s of line) away.set(id(s), 0);
    for (const s of line)
      for (const [dx, dz] of HORIZONTAL) {
        const n = { x: s.x + dx, z: s.z + dz };
        if (away.has(id(n)) || !found.has(id(n))) continue;
        away.set(id(n), away.get(id(s))! + 1);
        line.push(n);
      }
    const here = away.get(id(from[0]!));
    const next = here === undefined ? [] : HORIZONTAL.filter(([dx, dz]) => away.get(`${from[0]!.x + dx},${from[0]!.z + dz}`) === here - 1);
    return { spots: [...found.values()].filter((f) => !f.edge).map((f) => f.spot), next };
  }

  /** L'eau de la colonne `from` passe à la case voisine, à la même hauteur. */
  private enter(flow: Flow, from: Column, dx: number, dz: number, basin?: Basin): void {
    const host = this.host;
    const [x, z] = [from.x + dx, from.z + dz];
    const ground = this.ground(x, from.y, z);
    const c = host.canon(x, z);
    if (!c || ground === undefined || ground === "sol") return;
    const key = keyOf(c.x, from.y, c.z);
    if (flow.seen.has(key)) return;
    flow.seen.add(key);
    if (host.cuve(c.x, from.y, c.z)) return this.sink(flow, key);
    // Une eau déjà là l'absorbe ; celle d'une autre flaque, non.
    if (host.level(c.x, from.y, c.z) > 0 && !this.cells.has(key)) return;
    flow.columns.push({ x, z, y: from.y, cells: [key], since: flow.beat, from, dx, dz, falls: ground === "bord", fell: false, fresh: !basin, level: THIN, absorbed: false, cut: false, dries: false, ...(basin ? { basin } : {}) });
  }

  /** Une colonne qui a passé un bord descend d'un bloc. */
  private descend(flow: Flow, c: Column): void {
    const host = this.host;
    const at = host.canon(c.x, c.z)!;
    const y = c.y - 1;
    const absorbed = (): void => {
      c.falls = false;
      c.absorbed = true;
    };
    if (!host.contains(y) || !host.loaded(at.x, y, at.z) || c.cells.length > FALL_MAX || host.nature(at.x, y, at.z) === "source") return absorbed();
    const inside = host.cuve(at.x, y, at.z);
    if (inside === undefined) return;
    const key = keyOf(at.x, y, at.z);
    if (inside) {
      absorbed();
      return this.sink(flow, key);
    }
    if (flow.seen.has(key) || (host.level(at.x, y, at.z) > 0 && !this.cells.has(key))) return absorbed();
    flow.seen.add(key);
    c.cells.push(key);
    c.y = y;
    c.fell = true;
    if (host.nature(at.x, y - 1, at.z) === "sol") c.falls = false;
    c.fresh = !c.falls;
  }

  /** Une part de l'eau entre dans une cuve. */
  private sink(flow: Flow, key: number): void {
    flow.sinks.push(key);
    this.pour(flow, key, THIN);
  }

  private pour(flow: Flow, key: number, amount: number): void {
    const part = Math.min(flow.left, amount);
    flow.left -= part;
    if (part > 0) this.host.pour(key, part);
  }

  /** Une colonne arrivée sur un sol sans bord proche : elle commence le dernier étalement, avec celles qui arrivent à côté d'elle, ou le rejoint. */
  private settle(flow: Flow, c: Column, landed: readonly Column[]): void {
    if (c.basin) return;
    const near = flow.basins.find((b) => b.y === c.y && square(b, c) <= 9);
    if (near) {
      c.basin = near;
      if (!near.targets.some((t) => t.x === c.x && t.z === c.z)) near.targets.push({ x: c.x, z: c.z });
      return void near.targets.sort((a, b) => square(a, near) - square(b, near));
    }
    const group = landed.filter((o) => !o.basin && o.y === c.y && square(o, c) <= 9);
    const mean = (of: (o: Column) => number): number => group.reduce((sum, o) => sum + of(o), 0) / group.length;
    // Venue d'un seul côté, l'eau continue sur sa lancée ; de plusieurs, elle s'étale autour de leur milieu.
    const ahead = group.every((o) => o.dx === c.dx && o.dz === c.dz) && this.ground(c.x + c.dx, c.y, c.z + c.dz) === "plat" ? 1 : 0;
    const center = { x: mean((o) => o.x) + ahead * c.dx, z: mean((o) => o.z) + ahead * c.dz };
    const basin: Basin = { ...center, y: c.y, targets: this.survey(group, c.y, center)?.spots ?? group.map(({ x, z }) => ({ x, z })) };
    basin.targets.sort((a, b) => square(a, center) - square(b, center));
    for (const o of group) o.basin = basin;
    flow.basins.push(basin);
  }

  /**
   * Neuf cases pour tous les étalements d'une même eau, et pas plus que ce qu'il en reste : le plus grand cède ses plus lointaines, encore sèches
   * d'abord.
   */
  private limit(flow: Flow): void {
    const at = (basin: Basin, t: Spot): Column | undefined => flow.columns.find((c) => c.basin === basin && !c.dries && c.x === t.x && c.z === t.z);
    for (let over = flow.basins.reduce((sum, b) => sum + b.targets.length, 0) - Math.min(PUDDLE_CELLS, flow.left); over > 0; over--) {
      const basin = flow.basins.reduce((most, b) => (b.targets.length > most.targets.length ? b : most));
      const dry = basin.targets.map((t) => !at(basin, t)).lastIndexOf(true);
      const [gone] = basin.targets.splice(dry >= 0 ? dry : basin.targets.length - 1, 1);
      const wet = gone && at(basin, gone);
      if (wet) this.leave(wet);
    }
  }

  /** L'étalement gagne les cases voisines de celles qui sont mouillées. */
  private fill(flow: Flow, basin: Basin): void {
    if (basin.done !== undefined) return;
    const wet = flow.columns.filter((c) => c.basin === basin && !c.falls && !c.dries);
    const wanted = (x: number, z: number): boolean => basin.targets.some((t) => t.x === x && t.z === z);
    const before = flow.columns.length;
    for (const c of wet) for (const [dx, dz] of HORIZONTAL) if (wanted(c.x + dx, c.z + dz)) this.enter(flow, c, dx, dz, basin);
    const reached = flow.columns.filter((c) => c.basin === basin && !c.dries).length;
    // L'eau qui tombe encore d'un bord en fait partie.
    if ((reached >= basin.targets.length || flow.columns.length === before) && wet.every((c) => c.cells.length === 1)) basin.done = flow.beat;
  }

  /** Les cases que l'eau a quittées sèchent, les plus anciennes d'abord ; puis la flaque étalée, centre d'abord. */
  private dry(flow: Flow): void {
    // Rien ne passe plus le bord : le haut de la chute descend à son tour, sur toute sa largeur.
    const over = (c: Column): boolean => c.from !== undefined && (c.from.dries || !flow.columns.includes(c.from));
    const sinking = flow.columns.filter((c) => c.dries || (c.cells.length > 1 && this.row(flow.columns, c).every((o) => o.dries || over(o))));
    for (const c of sinking) c.cut = c.cells.shift() !== undefined;
    flow.columns = flow.columns.filter((c) => c.cells.length > 0);
    const body = flow.columns.filter((c) => !c.dries);
    const trail = body.filter((c) => !c.basin);
    const moving = trail.some((c) => c.falls || c.fresh);
    // Le front est arrêté : le reste de l'eau finit d'arriver.
    for (let wet = body.length, first = true; wet > Math.min(PUDDLE_CELLS, flow.left) || (first && !moving); first = false) {
      const oldest = trail.find((c) => !c.dries);
      if (!oldest) break;
      // Ce qui est passé par le même bord sèche d'un seul tenant : l'arrière de la flaque est droit, comme son front.
      const group = (partly: boolean): Column[] => [...new Set(trail.filter((c) => !c.dries && c.since === oldest.since).flatMap((c) => this.row(trail, c, partly)))].filter((c) => !c.dries);
      const busy = (c: Column): boolean => flow.beat <= c.since + 1 || c.falls || c.fresh;
      let row = group(true);
      // Une voisine arrive encore : ce qui est plus vieux qu'elle sèche sans l'attendre, sinon la flaque grossirait.
      if (row.some(busy)) row = group(false);
      if (row.some(busy)) break;
      for (const c of row) this.leave(c);
      wet -= row.length;
    }
    if (flow.basins.length === 0 && trail.every((c) => c.dries)) flow.sinks.splice(0).forEach((key, i, all) => this.pour(flow, key, Math.ceil(flow.left / (all.length - i))));
    for (const basin of flow.basins) {
      if (basin.done === undefined) continue;
      const age = flow.beat - basin.done - STAY;
      for (const c of flow.columns) if (c.basin === basin && age >= Math.min(2, Math.ceil(Math.sqrt(square(c, basin)) - 0.1))) this.leave(c);
    }
    flow.columns = flow.columns.filter((c) => c.cells.length > 0);
  }

  /** Les colonnes qui descendent du même bord que `c`, à côté d'elle, elle comprise ; pour la case du bloc posé, celles qu'elle a mouillées autour d'elle. `partly` : même si leur case du haut a déjà séché. */
  private row(columns: readonly Column[], c: Column, partly = true): Column[] {
    const top = (o: Column): number => decode(o.cells[0]!)[1];
    const drops = (o: Column): boolean => (partly && o.cut) || o.cells.length > 1;
    return columns.filter((o) => o === c || (drops(o) && drops(c) && top(o) === top(c) && square(o, c) <= 4) || (c.since === 0 && o.from === c && !drops(o) && o.y === c.y));
  }

  /** L'eau a quitté cette colonne : la case du haut sèche tout de suite, celles du dessous à sa suite. */
  private leave(c: Column): void {
    if (c.dries) return;
    c.dries = true;
    c.falls = c.fresh = false;
    c.cells.shift();
    c.cut = true;
  }

  /** Partage l'eau qui n'est pas entrée dans une cuve : 16 en tout, vu du dessus. La flaque qui s'éteint garde ses niveaux. */
  private share(flow: Flow): void {
    const body = flow.columns.filter((c) => !c.dries);
    if (body.length === 0 || flow.basins.some((b) => b.done !== undefined && flow.beat >= b.done + STAY)) return;
    // Ce qui finit de sécher n'a plus qu'un filet d'eau.
    const tail = flow.columns.filter((c) => c.dries);
    for (const c of tail) c.level = 1;
    let rest = Math.max(body.length, flow.left - tail.length);
    if (body.every((c) => c.basin && c.cells.length === 1)) {
      let count = body.length;
      for (const basin of flow.basins) {
        const near = body.filter((c) => c.basin === basin).sort((a, b) => square(a, basin) - square(b, basin));
        if (near.length === 0) continue;
        const part = Math.round((rest * near.length) / count);
        puddleLevels(near.length, part).forEach((level, i) => void (near[i]!.level = level));
        rest -= part;
        count -= near.length;
      }
      return;
    }
    // Une eau en mouvement est plus haute à l'avant ; les cases arrivées ensemble ont le même niveau : elle reste symétrique.
    rest -= body.length;
    for (const c of body) c.level = 1;
    for (const since of [...new Set(body.map((c) => c.since))].sort((a, b) => b - a)) {
      const row = body.filter((c) => c.since === since);
      if (row.length > rest) break;
      for (const c of row) c.level = THIN;
      rest -= row.length;
    }
    // Le reste est encore dans le bloc posé.
    if (body[0]!.since === 0) body[0]!.level += rest;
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
