/**
 * Canal plat : une source, ou un pied de chute, posée sur un bloc `canal` couvre à 16/16 toute la région de canal reliée à la même hauteur,
 * puis l'eau sort du bord : 7 cases dans l'axe de la source, 4 sur les côtés, 2 en diagonale aux coins (pour l'eau ; voir `SheetProfile`). Les obstacles posés sur le canal ne
 * changent rien à ces sorties. La forme ne dépend que du terrain et des sources : quand plus rien ne l'alimente, l'eau d'un canal ouvert se retire toute.
 * Le dessus des parois d'une cuve n'est pas du canal plat : l'eau y suit les règles du sol naturel.
 * Sur un canal relié de plus de `CANAL_MAX` cases, chaque source ou pied couvre les `CANAL_MAX` plus proches par le chemin de l'eau, puis l'eau
 * finit en pente sur 7 cases, comme une nappe.
 */
import { FLUID_LEVELS } from "../blocks";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import { WATER_PROFILE, type SheetCells } from "./sheet";

/** Cases qu'une source couvre au plus. */
export const CANAL_MAX = 16384;
/** Étendue d'un canal relié lue au plus, en multiple de `CANAL_MAX` : au-delà, le résultat peut dépendre de la case demandée. */
const SCAN_FACTOR = 8;
const TILE = 16;
/** Tuiles gardées en mémoire ; au-delà, la liste est refaite. */
const TILES_MAX = 4096;
/** Travail (cases lues) par pas : une grande région se calcule sur plusieurs pas. */
export const CANAL_STEP = 4096;
/** Régions neuves calculées en même temps au plus. */
const BUILDS_MAX = 8;
/**
 * Pas pendant lesquels les régions proches d'une tuile attendent au plus `CanalCells.ready` : un bloc changé efface les réponses déjà obtenues,
 * leurs listes ne finiraient sinon jamais.
 */
const POSTPONE_MAX = 16;

export interface CanalCells extends SheetCells {
  /** Vrai si le bloc de la case a la propriété `canal`. */
  canal(x: number, y: number, z: number): boolean;
  /** Vrai si la case est posée sur le dessus d'une paroi de cuve. */
  rim(x: number, y: number, z: number): boolean;
  /** Faux tant que `rim` coûterait trop pour ce pas. */
  ready?(x: number, y: number, z: number): boolean;
}

/** Vrai si la case (source ou pied) alimente le canal ; undefined tant qu'on ne sait pas si elle est dans un réservoir. */
export type Emits = (x: number, y: number, z: number) => boolean | undefined;

export interface CanalZone {
  y: number;
  /** Cases dont le sol est en canal, obstacles compris. */
  members: Set<number>;
  emitters: number[];
  /** Cases de la région que l'eau couvre. */
  wet: Set<number>;
  /** Niveau de chaque case alimentée : la région, puis les sorties. */
  levels: Map<number, number>;
}

export interface Budget {
  left: number;
}

/** Calcul en cours d'une région : ce qu'il a lu permet de savoir si un changement le concerne. */
interface Build {
  zone: CanalZone;
  /** Sorties envisagées. */
  offers: Map<number, number>;
  work: Generator<void, boolean>;
  /** Le terrain a changé pendant le calcul : à relire ensuite. */
  stale: boolean;
}

/** Case de la région : sol en canal, ni mur de canal, ni dessus d'une paroi de cuve. */
const isFloor = (cells: CanalCells, x: number, y: number, z: number): boolean => cells.canal(x, y - 1, z) && !cells.canal(x, y, z) && !cells.rim(x, y, z);

/** Niveau d'une case à la distance normalisée `t` de la région. */
const levelAt = (t: number): number => (t < 1 ? Math.round(FLUID_LEVELS * (1 - t)) : 0);

/**
 * Remplit `zone` avec la région de la case (x, y, z), qui doit être une case de canal, et ses sorties. Rend la main quand le budget est épuisé,
 * ou tant que `emits` ne sait pas répondre. Faux si `taken` signale qu'un autre calcul couvre déjà la région.
 */
function* build(cells: CanalCells, zone: CanalZone, offers: Map<number, number>, x: number, z: number, emits: Emits, budget: Budget, taken: (key: number) => boolean, max: number): Generator<void, boolean> {
  const { y, members } = zone;
  const { reach, side } = cells.profile ?? WATER_PROFILE;
  members.add(keyOf(x, y, z));
  const list: [number, number][] = [[x, z]];
  for (let i = 0; i < list.length; i++) {
    if (--budget.left < 0) yield;
    for (const [dx, dz] of HORIZONTAL) {
      const c = cells.canon(list[i]![0] + dx, list[i]![1] + dz);
      if (!c || members.size >= SCAN_FACTOR * max) continue;
      const key = keyOf(c.x, y, c.z);
      if (members.has(key) || !isFloor(cells, c.x, y, c.z)) continue;
      if (taken(key)) return false;
      members.add(key);
      list.push([c.x, c.z]);
    }
  }
  for (const [mx, mz] of list) {
    if (--budget.left < 0) yield;
    let emitting = emits(mx, y, mz);
    while (emitting === undefined) {
      yield;
      emitting = emits(mx, y, mz);
    }
    if (emitting) zone.emitters.push(keyOf(mx, y, mz));
  }
  if (zone.emitters.length === 0) return true;

  // Trop grand pour une seule source : chacune couvre sa part, et la région est leur réunion.
  const big = members.size > max;
  const past = new Set<number>(); // premières cases au-delà de la limite
  // Une seule propagation, partie de toutes les sources : chaque amas de sources voisines a sa part, et le travail reste borné par la région.
  const from = big ? [...zone.emitters].sort((a, b) => a - b) : zone.emitters;
  const groups = big ? clusters(cells, zone.y, from) : undefined;
  for (const key of (yield* spread(cells, zone, from, members, budget, big ? max : Infinity, past, groups)).keys()) {
    zone.wet.add(key);
    zone.levels.set(key, FLUID_LEVELS);
  }
  // L'eau sort des cases couvertes, et des obstacles naturels qu'elles touchent : ils ne changent rien aux sorties.
  const outlets = new Set<number>();
  for (const key of zone.wet) {
    if (--budget.left < 0) yield;
    outlets.add(key);
    const [wx, , wz] = decode(key);
    for (const [dx, dz] of HORIZONTAL) {
      const c = cells.canon(wx + dx, wz + dz);
      // Sur un canal trop grand, une case libre non couverte n'est pas une sortie.
      if (c && members.has(keyOf(c.x, y, c.z)) && (!big || cells.nature(c.x, y, c.z) === "sol")) outlets.add(keyOf(c.x, y, c.z));
    }
  }

  const member = (mx: number, mz: number): boolean => {
    const c = cells.canon(mx, mz);
    return !!c && members.has(keyOf(c.x, y, c.z));
  };
  const offer = (ox: number, oz: number, level: number): void => {
    const c = cells.canon(ox, oz);
    if (!c || level <= 0) return;
    const key = keyOf(c.x, y, c.z);
    if (!members.has(key) && level > (offers.get(key) ?? 0)) offers.set(key, level);
  };
  for (const key of outlets) {
    if (--budget.left < 0) yield;
    const [ox, , oz] = decode(key);
    for (let i = 0; i < HORIZONTAL.length; i++) {
      const [ax, az] = HORIZONTAL[i]!;
      if (member(ox + ax, oz + az)) continue;
      budget.left -= side;
      for (let d = 1; d <= side && !member(ox + d * ax, oz + d * az); d++) offer(ox + d * ax, oz + d * az, levelAt(d / (side + 1)));
      // Coin : la voisine du quart de tour suivant est libre aussi.
      const [bx, bz] = HORIZONTAL[(i + 1) % HORIZONTAL.length]!;
      if (member(ox + bx, oz + bz)) continue;
      budget.left -= side * side;
      for (let a = 1; a <= side; a++) {
        for (let b = 1; b <= side; b++) offer(ox + a * ax + b * bx, oz + a * az + b * bz, levelAt(Math.max(Math.max(a, b) / (side + 1), (a + b) / reach)));
      }
    }
  }
  // Axes : depuis la dernière case de canal dans chaque direction à partir de la source. Le bout d'une ligne n'est cherché et servi qu'une fois.
  const tips = HORIZONTAL.map(() => new Map<number, number>());
  const served = new Set<number>();
  for (const source of zone.emitters) {
    for (let i = 0; i < HORIZONTAL.length; i++) {
      if (--budget.left < 0) yield;
      const [ax, az] = HORIZONTAL[i]!;
      const known = tips[i]!;
      const path: number[] = [];
      let key = source;
      while (!known.has(key) && path.length < members.size) {
        const [px, , pz] = decode(key);
        const c = cells.canon(px + ax, pz + az);
        if (!c || !members.has(keyOf(c.x, y, c.z))) break;
        path.push(key);
        key = keyOf(c.x, y, c.z);
        if (--budget.left < 0) yield;
      }
      const tip = known.get(key) ?? key;
      for (const passed of path) known.set(passed, tip);
      // Le bout d'un canal que la source ne couvre pas n'a pas de sortie.
      if (big && !outlets.has(tip)) continue;
      known.set(key, tip);
      if (served.has(tip * HORIZONTAL.length + i)) continue;
      served.add(tip * HORIZONTAL.length + i);
      const [tx, , tz] = decode(tip);
      // Largeur du canal au bout de l'axe : au-delà, le débord latéral est limité à `SIDE`.
      const run = (sign: number): number => {
        let n = 0;
        while (n < reach && member(tx - (n + 1) * sign * az, tz + (n + 1) * sign * ax)) n++;
        return n;
      };
      const [low, high] = [run(-1), run(1)];
      budget.left -= reach * reach;
      for (let a = 1; a <= reach; a++) {
        for (let b = a - reach; b <= reach - a; b++) {
          const aside = Math.max(0, -low - b, b - high);
          offer(tx + a * ax - b * az, tz + a * az + b * ax, levelAt(Math.max((a + Math.abs(b)) / (reach + 1), aside / (side + 1))));
        }
      }
    }
  }
  yield* tail(cells, zone, past, budget);
  // Les sorties ne traversent pas un bloc, et ne s'étendent pas au-delà d'une case au-dessus du vide. Des plus hautes aux plus basses, chacune
  // reste sous la case qui l'alimente : le niveau visé est toujours atteignable, quel que soit l'ordre des changements.
  const fronts: number[][] = Array.from({ length: FLUID_LEVELS + 1 }, () => []);
  fronts[FLUID_LEVELS] = [...outlets];
  for (let level = FLUID_LEVELS; level > 1; level--) {
    for (const from of fronts[level]!) {
      if (level < FLUID_LEVELS && zone.levels.get(from) !== level) continue; // atteinte depuis plus haut
      if (--budget.left < 0) yield;
      const [qx, , qz] = decode(from);
      for (const [dx, dz] of HORIZONTAL) {
        const c = cells.canon(qx + dx, qz + dz);
        if (!c) continue;
        const key = keyOf(c.x, y, c.z);
        const offered = offers.get(key);
        if (offered === undefined || cells.nature(c.x, y, c.z) === "sol") continue;
        const reached = Math.min(offered, level - 1);
        if (reached <= (zone.levels.get(key) ?? 0)) continue;
        zone.levels.set(key, reached);
        if (cells.nature(c.x, y - 1, c.z) === "sol") fronts[reached]!.push(key);
      }
    }
  }
  return true;
}

/** Au-delà de la limite, l'eau descend d'une pente (2/16) par case, sur le canal puis dehors, sans s'étendre au-dessus du vide. */
function* tail(cells: CanalCells, zone: CanalZone, past: ReadonlySet<number>, budget: Budget): Generator<void, void> {
  const { y, members } = zone;
  const { slope } = cells.profile ?? WATER_PROFILE;
  let front = [...past].filter((key) => !zone.wet.has(key));
  const seen = new Set([...zone.wet, ...front]);
  for (const key of front) {
    zone.wet.add(key);
    zone.levels.set(key, FLUID_LEVELS - slope);
  }
  for (let level = FLUID_LEVELS - 2 * slope; level > 0; level -= slope) {
    const next: number[] = [];
    for (const from of front) {
      if (--budget.left < 0) yield;
      const [x, , z] = decode(from);
      if (cells.nature(x, y - 1, z) !== "sol") continue;
      for (const [dx, dz] of HORIZONTAL) {
        const c = cells.canon(x + dx, z + dz);
        if (!c) continue;
        const key = keyOf(c.x, y, c.z);
        if (seen.has(key) || cells.nature(c.x, y, c.z) === "sol") continue;
        seen.add(key);
        next.push(key);
        zone.levels.set(key, Math.max(level, zone.levels.get(key) ?? 0));
        if (members.has(key)) zone.wet.add(key);
      }
    }
    front = next;
  }
}

/** Numéro d'amas de chaque source : les sources voisines n'en font qu'un. */
function clusters(cells: CanalCells, y: number, sources: readonly number[]): number[] {
  const at = new Map(sources.map((key, i) => [key, i]));
  const out = new Array<number>(sources.length).fill(-1);
  sources.forEach((_, first) => {
    if (out[first] !== -1) return;
    out[first] = first;
    const list = [first];
    for (let i = 0; i < list.length; i++) {
      const [x, , z] = decode(sources[list[i]!]!);
      for (const [dx, dz] of HORIZONTAL) {
        const c = cells.canon(x + dx, z + dz);
        const other = c && at.get(keyOf(c.x, y, c.z));
        if (other === null || other === undefined || out[other] !== -1) continue;
        out[other] = first;
        list.push(other);
      }
    }
  });
  return out;
}

/**
 * Pas d'eau, depuis `from`, de chaque case de `within` qu'aucun bloc ne sépare d'elles. Chaque groupe de départ (`groups`, un seul sans lui) en
 * prend `most` au plus, les plus proches ; les suivantes vont dans `past`.
 */
function* spread(cells: CanalCells, zone: CanalZone, from: readonly number[], within: ReadonlySet<number>, budget: Budget, most = Infinity, past?: Set<number>, groups?: readonly number[]): Generator<void, Map<number, number>> {
  const out = new Map<number, number>(from.map((key) => [key, 0]));
  const queue = [...from];
  const group = [...(groups ?? from.map(() => 0))];
  const taken = new Map<number, number>();
  for (const g of group) taken.set(g, (taken.get(g) ?? 0) + 1);
  for (let i = 0; i < queue.length; i++) {
    if (--budget.left < 0) yield;
    const [x, , z] = decode(queue[i]!);
    for (const [dx, dz] of HORIZONTAL) {
      const c = cells.canon(x + dx, z + dz);
      if (!c) continue;
      const key = keyOf(c.x, zone.y, c.z);
      if (out.has(key) || !within.has(key) || cells.nature(c.x, zone.y, c.z) === "sol") continue;
      const count = taken.get(group[i]!)!;
      if (count >= most) {
        past?.add(key);
        continue;
      }
      taken.set(group[i]!, count + 1);
      group.push(group[i]!);
      out.set(key, out.get(queue[i]!)! + 1);
      queue.push(key);
    }
  }
  return out;
}

/**
 * Régions connues. Rien n'est enregistré : elles se relisent dans les blocs. Une région périmée reste servie telle quelle pendant que la
 * nouvelle se calcule ; seules les cases d'une région jamais calculée attendent.
 */
export class Canals {
  private readonly zones = new Set<CanalZone>();
  private readonly byCell = new Map<number, CanalZone>();
  /** Cases de canal par tuile. */
  private readonly floors = new Map<number, number[]>();
  /** Tuiles dont les régions proches sont remises à plus tard : dernier pas où elles l'ont été, et nombre de pas. */
  private readonly postponed = new Map<number, { step: number; count: number }>();
  private steps = 0;
  /** Régions qui peuvent alimenter les cases d'une tuile. */
  private readonly near = new Map<number, CanalZone[]>();
  private builds: Build[] = [];
  /** Régions à relire. */
  private readonly stale = new Set<CanalZone>();
  private renewal?: Generator<void, void>;
  /** Le terrain a changé sous la relecture en cours : elle sera refaite. */
  private renewalStale = false;
  private renewing: Build[] = [];
  /** Retrait en cours : battement à partir duquel une case de région peut baisser. */
  readonly holds = new Map<number, number>();
  private readonly budget: Budget = { left: CANAL_STEP };
  private beat = 0;
  private wake: (key: number) => void = () => {};

  constructor(private readonly cells: CanalCells, private readonly emits: Emits, private readonly max = CANAL_MAX) {}

  get pending(): number {
    return this.builds.length + this.stale.size + (this.renewal ? 1 : 0);
  }

  /** Niveau qu'un canal donne à la case ; undefined s'il faut attendre. */
  level(x: number, y: number, z: number): number | undefined {
    const zones = this.zonesNear(x, y, z);
    if (!zones) return undefined;
    const key = keyOf(x, y, z);
    let best = 0;
    for (const zone of zones) best = Math.max(best, zone.levels.get(key) ?? 0);
    return best;
  }

  /** Sources et pieds des régions qui mouillent la case. */
  emittersAt(x: number, y: number, z: number): number[] {
    const key = keyOf(x, y, z);
    return (this.zonesNear(x, y, z) ?? []).filter((zone) => (zone.levels.get(key) ?? 0) > 0).flatMap((zone) => zone.emitters);
  }

  /** Cases dont un changement en (x, y, z) peut concerner une région. */
  private around(x: number, y: number, z: number): number[] {
    const keys: number[] = [];
    for (const [dx, dz] of [[0, 0], ...HORIZONTAL] as const) {
      const c = this.cells.canon(x + dx, z + dz);
      if (c) keys.push(keyOf(c.x, y, c.z), keyOf(c.x, y + 1, c.z));
    }
    return keys;
  }

  /** Vrai si une région, connue ou en calcul, a lu la case ou ses voisines. */
  reads(x: number, y: number, z: number): boolean {
    const keys = this.around(x, y, z);
    const touches = (zone: CanalZone) => keys.some((key) => zone.members.has(key) || zone.levels.has(key));
    return [...this.zones].some(touches) || [...this.builds, ...this.renewing].some((b) => keys.some((key) => b.zone.members.has(key) || b.offers.has(key)));
  }

  /** Terrain, source ou pied changé en (x, y, z) : les régions qui le touchent sont à relire. */
  changed(x: number, y: number, z: number): void {
    const keys = this.around(x, y, z);
    // Un bloc peut ouvrir ou fermer une cuve dont les parois sont à plusieurs tuiles : toutes les listes sont relues.
    this.floors.clear();
    this.near.clear();
    for (const zone of this.zones) if (keys.some((key) => zone.members.has(key) || zone.levels.has(key))) this.stale.add(zone);
    const touches = (b: Build) => keys.some((key) => b.zone.members.has(key) || b.offers.has(key));
    for (const b of this.builds) b.stale ||= touches(b);
    if (this.renewal) this.renewalStale ||= this.renewing.some(touches);
  }

  /** Un pas : avance les calculs en cours. `wake` reçoit les cases dont le niveau change. */
  step(beat: number, wake: (key: number) => void): void {
    this.beat = beat;
    this.steps++;
    this.wake = wake;
    this.budget.left = CANAL_STEP;
    this.builds = this.builds.filter((b) => {
      const next = b.work.next();
      if (!next.done) return true;
      if (next.value) this.register(b);
      return false;
    });
    if (!this.renewal && this.stale.size > 0) {
      this.renewalStale = false;
      this.renewing = [];
      this.renewal = this.renew([...this.stale]);
      this.stale.clear();
    }
    if (this.renewal?.next().done) this.renewal = undefined;
  }

  private register(b: Build): void {
    this.zones.add(b.zone);
    for (const member of b.zone.members) this.byCell.set(member, b.zone);
    this.near.clear();
    if (b.stale) this.stale.add(b.zone);
  }

  private start(x: number, y: number, z: number, others: readonly Build[]): Build {
    const zone: CanalZone = { y, members: new Set(), emitters: [], wet: new Set(), levels: new Map() };
    const offers = new Map<number, number>();
    const taken = (key: number) => others.some((b) => b.zone.members.has(key));
    return { zone, offers, stale: false, work: build(this.cells, zone, offers, x, z, this.emits, this.budget, taken, this.max) };
  }

  /** Relit les régions périmées, puis les remplace d'un coup : réveille les cases dont le niveau change et ordonne le retrait depuis la source perdue. */
  private *renew(olds: CanalZone[]): Generator<void, void> {
    const after: CanalZone[] = [];
    for (const old of olds) {
      for (const key of old.members) {
        const [x, y, z] = decode(key);
        if (!isFloor(this.cells, x, y, z) || after.some((zone) => zone.members.has(key))) continue;
        const b = this.start(x, y, z, []);
        this.renewing.push(b);
        yield* b.work;
        after.push(b.zone);
      }
    }
    // Deux régions réunies : celles que les nouvelles recouvrent sont remplacées avec elles.
    const before = new Set(olds);
    for (const zone of after) for (const key of zone.members) if (this.byCell.has(key)) before.add(this.byCell.get(key)!);
    const level = (zones: Iterable<CanalZone>, key: number) => {
      let best = 0;
      for (const zone of zones) best = Math.max(best, zone.levels.get(key) ?? 0);
      return best;
    };
    const woken: number[] = [];
    const seen = new Set<number>();
    for (const zone of [...before, ...after]) {
      for (const key of zone.levels.keys()) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (--this.budget.left < 0) yield;
        if (level(before, key) !== level(after, key)) woken.push(key);
      }
    }
    const held: [number, number][] = [];
    for (const zone of before) {
      const lost = zone.emitters.filter((key) => !after.some((z) => z.emitters.includes(key)));
      if (lost.length === 0) continue;
      for (const [key, steps] of yield* spread(this.cells, zone, lost, zone.wet, this.budget)) {
        if (zone.wet.has(key) && !after.some((z) => z.wet.has(key))) held.push([key, steps]);
      }
    }
    for (const zone of before) {
      this.zones.delete(zone);
      this.stale.delete(zone);
      for (const key of zone.members) this.byCell.delete(key);
    }
    for (const zone of after) {
      this.zones.add(zone);
      for (const key of zone.members) this.byCell.set(key, zone);
      if (this.renewalStale) this.stale.add(zone);
    }
    this.near.clear();
    for (const [key, steps] of held) {
      this.holds.set(key, this.beat + steps);
      this.wake(key);
    }
    for (const key of woken) this.wake(key);
    this.renewing = [];
  }

  private tileOf(x: number, y: number, z: number): number {
    return keyOf(Math.floor(x / TILE), y, Math.floor(z / TILE));
  }

  /** Undefined : à reprendre au pas suivant (voir `CanalCells.ready`). */
  private floorsOf(tile: number, forced: boolean): number[] | undefined {
    let list = this.floors.get(tile);
    if (list) return list;
    if (this.floors.size > TILES_MAX) this.floors.clear();
    list = [];
    const [tx, y, tz] = decode(tile);
    for (let z = tz * TILE; z < (tz + 1) * TILE; z++) {
      for (let x = tx * TILE; x < (tx + 1) * TILE; x++) {
        const c = this.cells.canon(x, z);
        if (!c || c.x !== x || c.z !== z) continue;
        if (!forced && this.cells.ready?.(x, y, z) === false) return undefined;
        if (isFloor(this.cells, x, y, z)) list.push(keyOf(x, y, z));
      }
    }
    this.floors.set(tile, list);
    return list;
  }

  /** Région d'une case de canal ; undefined tant qu'elle n'est pas calculée. */
  private zoneOf(key: number): CanalZone | undefined {
    const known = this.byCell.get(key);
    if (known) return known;
    if (this.builds.length >= BUILDS_MAX || this.builds.some((b) => b.zone.members.has(key))) return undefined;
    const [x, y, z] = decode(key);
    const b = this.start(x, y, z, this.builds);
    const next = b.work.next();
    if (!next.done) {
      this.builds.push(b);
      return undefined;
    }
    if (!next.value) return undefined;
    this.register(b);
    return b.zone;
  }

  private zonesNear(x: number, y: number, z: number): CanalZone[] | undefined {
    const tile = this.tileOf(x, y, z);
    let zones = this.near.get(tile);
    if (zones) return zones;
    const tiles = new Set<number>();
    for (const dx of [-TILE, 0, TILE]) {
      for (const dz of [-TILE, 0, TILE]) {
        const c = this.cells.canon(x + dx, z + dz);
        if (c) tiles.add(this.tileOf(c.x, y, c.z));
      }
    }
    const found = new Set<CanalZone>();
    const late = this.postponed.get(tile) ?? { step: -1, count: 0 };
    for (const t of tiles) {
      const floors = this.floorsOf(t, late.count >= POSTPONE_MAX);
      if (!floors) {
        if (late.step !== this.steps) this.postponed.set(tile, { step: this.steps, count: late.count + 1 });
        return undefined;
      }
      for (const key of floors) {
        const zone = this.zoneOf(key);
        if (!zone) return undefined;
        found.add(zone);
      }
    }
    this.postponed.delete(tile);
    zones = [...found];
    this.near.set(tile, zones);
    return zones;
  }
}
