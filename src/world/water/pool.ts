/**
 * Réservoir : fond et bords en canal. Il se remplit jusqu'à son bord le plus bas et garde son eau sans source. Tout se relit dans les blocs :
 * une recherche monte couche par couche depuis une case, ne traverse jamais le canal, et traverse au plus `POOL_NATURAL` blocs naturels (un bloc
 * posé dedans ne le vide pas). Une couche est fermée si la recherche s'y termine. Un terrain ordinaire dépasse vite la limite : pas un réservoir.
 * La recherche est étalée sur plusieurs pas.
 */
import { FLUID_LEVELS } from "../blocks";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import { FLUID_RANGE, type Viewer } from "../fluids";
import { nearest } from "../topology";
import { RESIDUE, type CanalCells } from "./canal";

/** Cases d'un réservoir au plus ; au-delà, seule la première couche se remplit. */
export const POOL_MAX = 131072;
/** Cases de recherche, et cases écrites, par pas. */
export const POOL_STEP = 4096;
const WRITES_PER_STEP = 2048;
/** Blocs naturels que la recherche traverse au plus. */
const POOL_NATURAL = 256;
/** Montée ou descente d'une couche par battement : un bloc par seconde. */
export const POOL_RATE = 4;
/** Recherches en cours au plus, brèches comprises ; et brèches en attente au plus. */
const JOBS_MAX = 8;
/** Résultats « pas de réservoir » gardés en mémoire. */
const OPEN_MAX = 64;
/** Blocs pleins traversés au plus sous une case avant de renoncer à y chercher un réservoir. */
const UNDER = 4;
/** Le dessous en dernier : c'est par lui que la recherche plonge. */
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]] as const;

export interface PoolHost extends CanalCells {
  contains(y: number): boolean;
  /** Eau alimentée de la case, ou 0. */
  level(x: number, y: number, z: number): number;
  /** Vrai si la case alimente le réservoir : source, ou pied d'une chute venue d'en dehors, posée sur du canal. */
  feeds(pool: Pool, key: number): boolean;
  /** Vrai si la case tient de l'eau venue d'en dehors du réservoir, ou d'une source. */
  falling(pool: Pool, key: number): boolean;
  write(key: number, level: number, drained: boolean): void;
  /** Un réservoir vient de percer : l'eau sort par `hole`. */
  opened(hole: number): void;
  /** Vrai si une case libérée du réservoir n'a pas encore été remplie. */
  settling(pool: Pool): boolean;
  /** Des cases rendues par un partage ou une vidange : à recalculer, une chute a pu attendre qu'il finisse. */
  freed(cells: Iterable<number>): void;
}

export interface Pool {
  /** Cases remplissables, par hauteur. */
  layers: Map<number, number[]>;
  cells: Set<number>;
  bottom: number;
  /** Première hauteur au-dessus du bord. */
  rim: number;
  box: [number, number, number, number];
  emitters: Set<number>;
  /** Plus basse couche qui peut ne pas être pleine. */
  next: number;
  /** Dernières cases atteintes au fond ; undefined avant la première avancée. */
  front?: number[];
  /** Plein : plus rien à faire tant que rien ne change. */
  full: boolean;
}

/** Eau qui quitte un réservoir, de la couche du haut vers le bas, `rate` seizièmes par battement, jusqu'au niveau voulu de chaque case. */
interface Drain {
  layers: Map<number, number[]>;
  /** Case → niveau où elle s'arrête. */
  cells: Map<number, number>;
  rate: number;
  /** Trou d'un réservoir percé : il alimente l'écoulement dehors pendant la vidange. */
  hole?: number;
}

/** Partage en cours entre réservoirs réunis : chaque case va à son niveau final, sans perte ni gain. */
interface Transfer {
  pool: Pool;
  /** Ouvertures qui l'ont demandé. */
  holes: number[];
  /** Bas de l'ouverture la plus basse : au-dessous, chaque réservoir garde son eau. */
  sill: number;
  /** Case → niveau final. */
  cells: Map<number, number>;
  /** Cases au-dessus, puis au-dessous de leur niveau final, par hauteur. */
  give: Map<number, number[]>;
  take: Map<number, number[]>;
}

interface Budget {
  left: number;
}

/** Cases qu'une recherche a trouvées sans réservoir : celles de `visited` à la hauteur `layer` (toute hauteur si le réservoir est trop grand), et la graine. */
interface Open {
  seed: number;
  visited: Set<number>;
  layer: number | null;
}

interface Search {
  pool: Pool | null;
  /** Cases du réservoir qui ont du canal dessous : elles seules peuvent l'alimenter. */
  floors: number[];
  open: Open | null;
}

interface Job {
  /** Vrai à la fin d'une brèche : les parois ont changé pendant sa recherche, elle est à refaire. */
  work: Generator<void, boolean | void>;
  visited: Set<number>;
  /** Case de départ d'une recherche ordinaire. */
  seed?: number;
  /** Une brèche : elle survit aux changements du terrain, jusqu'au rebouchage de son trou. */
  hole?: number;
  /** Ce qu'une brèche a lu, et vrai si une paroi y a changé depuis. */
  seen?: Set<number>[];
  stale?: boolean;
}

function addCell(host: PoolHost, pool: Pool, floors: number[], key: number): void {
  const [x, y, z] = decode(key);
  const list = pool.layers.get(y);
  if (list) list.push(key);
  else pool.layers.set(y, [key]);
  pool.cells.add(key);
  pool.bottom = Math.min(pool.bottom, y);
  const box = pool.box;
  box[0] = Math.min(box[0], x);
  box[1] = Math.max(box[1], x);
  box[2] = Math.min(box[2], z);
  box[3] = Math.max(box[3], z);
  if (host.canal(x, y - 1, z)) floors.push(key);
}

/**
 * Recherche du réservoir de la case `seed` ; `wall` compte comme du canal (le mur qu'on vient de retirer). Rend la main quand le budget est
 * épuisé. `visited` reçoit les cases lues. Couches et cases se construisent au fil de la recherche.
 */
function* search(host: PoolHost, seed: number, limit: number, budget: Budget, visited: Set<number>, wall = -1): Generator<void, Search> {
  visited.add(seed);
  let layer = decode(seed)[1];
  let current = [seed];
  let next: number[] = [];
  const pool: Pool = { layers: new Map(), cells: new Set(), bottom: Infinity, rim: 0, box: [Infinity, -Infinity, Infinity, -Infinity], emitters: new Set(), next: 0, full: false };
  const floors: number[] = [];
  let natural = 0;
  let tooBig = false;
  while (current.length > 0) {
    const found: number[] = [];
    let open = false;
    let head = 0;
    for (let turn = 0; head < current.length && !open; turn++) {
      if (--budget.left < 0) yield;
      // Une fois sur deux la plus ancienne, une fois sur deux la plus récente : en largeur et en profondeur à la fois, la recherche
      // atteint vite le terrain quand rien ne la retient, qu'il soit tout autour ou loin dessous.
      const at = turn % 2 === 0 ? current[head++]! : current.pop()!;
      const [x, y, z] = decode(at);
      if (host.nature(x, y, z) === "sol") natural++;
      else found.push(at);
      tooBig = pool.cells.size + found.length > limit;
      if (tooBig || natural > POOL_NATURAL) {
        open = true;
        break;
      }
      for (const [dx, dy, dz] of SIX) {
        const ny = y + dy;
        if (!host.contains(ny)) {
          if (dy > 0) open = true; // le plafond du monde
          continue;
        }
        const c = host.canon(x + dx, z + dz);
        if (!c) continue;
        const key = keyOf(c.x, ny, c.z);
        if (visited.has(key) || key === wall || host.canal(c.x, ny, c.z)) continue;
        visited.add(key);
        (ny > layer ? next : current).push(key);
      }
    }
    if (open) break;
    for (const key of found) {
      if (--budget.left < 0) yield;
      addCell(host, pool, floors, key);
    }
    current = next;
    next = [];
    layer++;
  }
  const failed: Open | null = current.length > 0 || pool.cells.size === 0 ? { seed, visited, layer: tooBig ? null : layer } : null;
  if (pool.cells.size === 0) return { pool: null, floors, open: failed };
  pool.rim = layer;
  if (tooBig) {
    // Seule la première couche : les autres cases sont oubliées.
    const bottom = pool.layers.get(pool.bottom)!;
    pool.layers = new Map([[pool.bottom, bottom]]);
    pool.cells = new Set();
    for (const key of bottom) {
      if (--budget.left < 0) yield;
      pool.cells.add(key);
    }
    pool.rim = pool.bottom + 1;
  }
  pool.next = pool.bottom;
  return { pool, floors, open: failed };
}

export class Pools {
  private readonly pools = new Set<Pool>();
  private open: Open[] = [];
  private jobs: Job[] = [];
  /** Sources et pieds posés sur du canal, dont le réservoir est à chercher. */
  private readonly probes = new Set<number>();
  private drains: Drain[] = [];
  private transfers: Transfer[] = [];
  /** Ouvertures entre réservoirs dont le partage est à refaire : interrompu par un changement, ou suspendu tant qu'une source alimente. */
  private readonly held = new Map<number, number[]>();
  private readonly writes = new Map<number, { level: number; drained: boolean }>();
  private readonly budget: Budget = { left: POOL_STEP };
  /** Période du monde (tore), 0 sinon. */
  period = 0;

  constructor(private readonly host: PoolHost, private readonly limit = POOL_MAX) {}

  /** Travail en attente. */
  get pending(): number {
    let n = this.jobs.length + this.probes.size + this.drains.length + this.transfers.length + this.writes.size;
    for (const pool of this.pools) if (!pool.full && pool.emitters.size > 0) n++;
    for (const hole of this.held.keys()) if (!this.find(hole)?.emitters.size) n++;
    return n;
  }

  /** Vrai si la case est en train de se vider ou d'être partagée : rien d'autre ne la change. */
  draining(key: number): boolean {
    return this.drains.some((d) => d.cells.has(key)) || this.transfers.some((t) => t.cells.has(key));
  }

  /** Trous qui alimentent un écoulement à la hauteur y : [x, z]. */
  holes(y: number): [number, number][] {
    const out: [number, number][] = [];
    for (const d of this.drains) {
      if (d.hole === undefined) continue;
      const [x, hy, z] = decode(d.hole);
      if (hy === y && this.host.nature(x, hy, z) !== "sol") out.push([x, z]);
    }
    return out;
  }

  /** Réservoir de la case, null s'il n'y en a pas, undefined tant que la recherche n'est pas finie. */
  at(x: number, y: number, z: number): Pool | null | undefined {
    const key = keyOf(x, y, z);
    const known = this.find(key);
    if (known) return known;
    // Une recherche ne part pas d'un bloc : elle passerait des deux côtés d'un mur.
    if (this.host.nature(x, y, z) === "sol") return null;
    if (this.open.some((o) => o.seed === key || ((o.layer === null || o.layer === y) && o.visited.has(key)))) return null;
    if (!this.canalUnder(x, y, z)) return null;
    if (this.jobs.length >= JOBS_MAX || this.jobs.some((job) => job.visited.has(key))) return undefined;
    let out: Pool | null | undefined;
    const visited = new Set<number>();
    const host = this.host;
    const limit = this.limit;
    const budget = this.budget;
    const register = (pool: Pool) => this.add(pool);
    // Une brèche en cours passe par là : on ne sait pas encore ce qui restera, et ce qui dépasse n'est pas une chute qui alimente.
    const breached = () => this.jobs.some((job) => job.hole !== undefined && visited.has(job.hole));
    const settle = (found: Search, pool: Pool | null) => {
      out = pool?.cells.has(key) ? pool : null;
      if (found.open) {
        this.open.push(found.open);
        if (this.open.length > OPEN_MAX) this.open.shift();
      }
    };
    const work = (function* () {
      const found = yield* search(host, key, limit, budget, visited);
      if (breached()) return;
      let pool = found.pool;
      if (pool) {
        for (const cell of found.floors) {
          if (--budget.left < 0) yield;
          if (host.feeds(pool, cell)) pool.emitters.add(cell);
        }
        if (breached()) return;
        pool = register(pool);
      }
      settle(found, pool);
    })();
    if (!work.next().done) this.jobs.push({ work, visited, seed: key });
    return out;
  }

  /** Une source ou un pied vient d'apparaître ou de disparaître sur du canal. */
  probe(key: number): void {
    this.probes.add(key);
    const pool = this.find(key);
    if (!pool) return;
    pool.full = false;
    pool.next = pool.bottom;
  }

  /**
   * Trou d'une vidange rebouché par un bloc ordinaire : plus rien ne sort (`holes`). Renvoie les trous dont la nappe est à relire. Question
   * ouverte : la cuve doit-elle garder son eau ? Aujourd'hui la vidange continue. Pour la garder, il faudrait abandonner ici la vidange, et que
   * la recherche du réservoir tienne ce bloc pour une paroi.
   */
  plugged(key: number): number[] {
    return this.drains.some((d) => d.hole === key) ? [key] : [];
  }

  /** Terrain changé : les réservoirs et les recherches qui le touchent sont à relire. `walls` : un bloc de canal a été posé ou retiré. */
  changed(x: number, y: number, z: number, walls = false): void {
    const around: number[] = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const c = this.host.canon(x + dx, z + dz);
          if (c && this.host.contains(y + dy)) around.push(keyOf(c.x, y + dy, c.z));
        }
      }
    }
    const touches = (set: Set<number>) => around.some((key) => set.has(key));
    this.open = this.open.filter((o) => !touches(o.visited));
    this.jobs = this.jobs.filter((job) => job.hole !== undefined || !touches(job.visited));
    if (walls) for (const job of this.jobs) job.stale ||= job.hole !== undefined && (around.includes(job.hole) || job.seen!.some(touches));
    for (const pool of this.pools) {
      if (!touches(pool.cells)) continue;
      this.pools.delete(pool);
      // Seul le remplissage est abandonné : une vidange en attente reste due.
      for (const [key, write] of this.writes) if (!write.drained && pool.cells.has(key)) this.writes.delete(key);
      for (const key of pool.emitters) this.probes.add(key);
    }
    this.restart((t) => around.some((key) => t.cells.has(key)));
  }

  /** Abandonne les partages désignés et les recalcule depuis les blocs, à partir de leurs ouvertures encore là. */
  private restart(which: (t: Transfer) => boolean): void {
    const dropped = this.transfers.filter(which);
    if (dropped.length === 0) return;
    this.transfers = this.transfers.filter((t) => !dropped.includes(t));
    for (const t of dropped) this.hold(t.holes, [...t.cells.keys()]);
  }

  /** `cells` : les cases que le partage abandonné remplissait ou vidait ; celles qui dépasseraient d'un bord abaissé restent à retirer. */
  private hold(holes: readonly number[], cells: number[] = []): void {
    for (const hole of holes) {
      this.held.set(hole, cells);
      if (this.held.size > OPEN_MAX) this.held.delete(this.held.keys().next().value!);
    }
  }

  /** Reprend les partages en attente dès que leur réservoir, relu, n'a plus de source. Un trou rebouché les abandonne. */
  private resume(): void {
    for (const [hole, cells] of this.held) {
      const [x, y, z] = decode(hole);
      if (this.host.nature(x, y, z) !== "vide") {
        this.held.delete(hole);
        continue;
      }
      const pool = this.at(x, y, z);
      if (pool === undefined) continue;
      // Ce qui dépasse d'un bord abaissé n'est pas une chute venue d'ailleurs : il n'alimente rien.
      if (pool && pool.emitters.size > 0) {
        const whole: Pool = { ...pool, cells: new Set([...pool.cells, ...cells]) };
        for (const cell of pool.emitters) if (!this.host.feeds(whole, cell)) pool.emitters.delete(cell);
      }
      // Une case libérée dans le réservoir reprend d'abord le niveau de ses voisines.
      if (pool && (pool.emitters.size > 0 || this.host.settling(pool))) continue;
      this.held.delete(hole);
      // Le réservoir réuni fuit désormais : la brèche se refait, et le vide.
      if (!pool) {
        this.breach(x, y, z);
        continue;
      }
      const lost = cells.filter((key) => !pool.cells.has(key) && decode(key)[1] >= pool.rim);
      this.share(pool, hole, lost, [...pool.layers].sort((a, b) => a[0] - b[0]).map(([level, list]) => [level, [...list].sort((a, b) => a - b)]));
    }
  }

  /** Un bloc de canal vient d'être posé : s'il bouche un trou, ce qui restait à vider reste. Renvoie les trous bouchés. */
  repaired(key: number): number[] {
    this.jobs = this.jobs.filter((job) => job.hole !== key);
    this.held.delete(key);
    this.restart((t) => t.holes.includes(key));
    const n = this.drains.length;
    this.drains = this.drains.filter((d) => d.hole !== key);
    return this.drains.length < n ? [key] : [];
  }

  /**
   * Un bloc de canal vient d'être retiré en (x, y, z). Ouverture sur un autre réservoir : l'eau se partage. Ouverture vers l'extérieur : l'eau
   * au-dessus du nouveau bord s'en va, avec un écoulement par le trou.
   */
  breach(x: number, y: number, z: number): void {
    const own = this.host.canon(x, z);
    if (!own) return;
    const hole = keyOf(own.x, y, own.z);
    // Une seule brèche en attente par trou, et une file bornée.
    if (this.jobs.some((job) => job.hole === hole) || this.jobs.filter((job) => job.hole !== undefined).length >= JOBS_MAX) return;
    const seeds: number[] = [];
    for (const [dx, dy, dz] of SIX) {
      const c = this.host.canon(x + dx, z + dz);
      if (dy >= 0 && c && this.host.contains(y + dy) && this.host.level(c.x, y + dy, c.z) > 0) seeds.push(keyOf(c.x, y + dy, c.z));
    }
    if (seeds.length === 0) return;
    const host = this.host;
    const limit = this.limit;
    const budget = this.budget;
    const draining = (key: number) => this.drains.some((d) => d.cells.has(key));
    const cancel = (pool: Pool) => this.restart((t) => [...t.cells.keys()].some((key) => pool.cells.has(key)));
    const start = (drain: Drain) => {
      this.drains.push(drain);
      host.opened(hole);
    };
    const share = (pool: Pool, lost: number[], layers: [number, number[]][]) => this.share(pool, hole, lost, layers);
    const visited = new Set<number>();
    const seen = [visited];
    const read = () => {
      const set = new Set<number>();
      seen.push(set);
      return set;
    };
    const job: Job = { work: undefined as never, visited, hole, seen };
    const hold = () => this.hold([hole]);
    const work = (function* () {
      const befores: Pool[] = [];
      for (const seed of seeds) {
        if (befores.some((pool) => pool.cells.has(seed))) continue;
        const before = (yield* search(host, seed, limit, budget, read(), hole)).pool;
        if (before) befores.push(before);
      }
      const shared: Pool[] = [];
      for (const before of befores) {
        // Ce qui reste se cherche depuis le fond : au-dessus du trou, il n'y a plus de réservoir.
        const bottom = before.layers.get(before.bottom)![0]!;
        if (shared.some((pool) => pool.cells.has(bottom))) continue;
        const found = yield* search(host, bottom, limit, budget, shared.length === 0 ? visited : read());
        if (job.stale) return true;
        const after = found.pool;
        // Des cases de plus, ne serait-ce que le trou : l'eau se partage avec elles.
        let joined = false;
        for (const key of after?.cells ?? []) {
          if (--budget.left < 0) yield;
          if (!before.cells.has(key)) {
            joined = true;
            break;
          }
        }
        if (after && joined) {
          shared.push(after);
          const lost: number[] = [];
          for (const pool of befores) {
            if (!after.cells.has(pool.layers.get(pool.bottom)![0]!)) continue;
            for (const key of pool.cells) {
              if (--budget.left < 0) yield;
              if (!after.cells.has(key)) lost.push(key);
            }
          }
          // Ce qui dépasse du nouveau bord n'est pas une chute venue d'ailleurs : il n'alimente rien.
          const whole: Pool = { ...after, cells: new Set([...after.cells, ...lost]) };
          for (const cell of found.floors) {
            if (--budget.left < 0) yield;
            if (host.feeds(whole, cell)) after.emitters.add(cell);
          }
          // Alimenté : le remplissage ordinaire s'applique à l'ensemble.
          if (after.emitters.size > 0) {
            hold();
            continue;
          }
          const layers: [number, number[]][] = [];
          for (const [y, list] of [...after.layers].sort((a, b) => a[0] - b[0])) {
            budget.left -= list.length;
            if (budget.left < 0) yield;
            layers.push([y, [...list].sort((a, b) => a - b)]);
          }
          if (job.stale) return true;
          share(after, lost, layers);
          continue;
        }
        // Une fuite l'emporte sur un partage en cours.
        cancel(before);
        const drain: Drain = { layers: new Map(), cells: new Map(), rate: POOL_RATE, hole };
        for (const [layer, list] of before.layers) {
          for (const key of list) {
            if (--budget.left < 0) yield;
            if (after?.cells.has(key) || draining(key)) continue;
            const [x, , z] = decode(key);
            const lost = drain.layers.get(layer);
            if (lost) lost.push(key);
            else drain.layers.set(layer, [key]);
            drain.cells.set(key, host.canal(x, layer - 1, z) ? RESIDUE : 0);
          }
        }
        if (drain.cells.size > 0) start(drain);
      }
    })();
    job.work = work;
    this.jobs.push(job);
  }

  /**
   * Niveaux finaux d'un réservoir réuni : l'eau au-dessus du bas de l'ouverture, et celle des cases qui n'en font plus partie (`lost`), le remplit
   * de bas en haut ; ce qui ne tient pas déborde. D'un seul tenant : les niveaux lus restent ceux de l'instant.
   */
  private share(pool: Pool, hole: number, lost: readonly number[], layers: readonly [number, number[]][]): void {
    this.add(pool);
    const holes = [hole];
    let sill = decode(hole)[1];
    // Un partage déjà en cours sur les mêmes cases est remplacé.
    this.transfers = this.transfers.filter((t) => {
      if (![...t.cells.keys()].some((key) => pool.cells.has(key))) return true;
      for (const other of t.holes) if (!holes.includes(other)) holes.push(other);
      sill = Math.min(sill, t.sill);
      return false;
    });
    const transfer: Transfer = { pool, holes, sill, cells: new Map(), give: new Map(), take: new Map() };
    let volume = 0;
    for (const [y, list] of layers) if (y >= sill) for (const key of list) volume += this.water(key);
    for (const key of lost) volume += this.water(key);
    const set = (key: number, y: number, target: number) => {
      const level = this.water(key);
      transfer.cells.set(key, target);
      if (level === target) return;
      const side = level > target ? transfer.give : transfer.take;
      const list = side.get(y);
      if (list) list.push(key);
      else side.set(y, [key]);
    };
    for (const [y, list] of layers) {
      const cells = list.filter((key) => {
        const [x, , z] = decode(key);
        return this.host.nature(x, y, z) === "vide";
      });
      const held = cells.map((key) => (y < sill ? this.water(key) : 0));
      // Plus haut niveau commun que le volume restant permet, puis un seizième à autant de cases, dans l'ordre des clés.
      const needed = (level: number) => held.reduce((sum, now) => sum + Math.max(0, level - now), 0);
      let level = 0;
      while (level < FLUID_LEVELS && needed(level + 1) <= volume) level++;
      volume -= needed(level);
      cells.forEach((key, i) => {
        let target = Math.max(held[i]!, level);
        if (level < FLUID_LEVELS && held[i]! <= level && volume > 0) {
          target++;
          volume--;
        }
        set(key, y, target);
      });
    }
    for (const key of lost) if (this.water(key) > 0) set(key, decode(key)[1], 0);
    if (transfer.give.size > 0) this.transfers.push(transfer);
  }

  /**
   * Un battement de partage. Loin des joueurs, les mêmes échanges s'enchaînent, à plein débit, dans la limite des écritures d'un battement.
   * Faux quand c'est fini.
   */
  private pour(transfer: Transfer, viewers?: readonly Viewer[]): boolean {
    const far = !!viewers && !this.isNear(transfer.pool, viewers, this.period);
    let left = 2 * WRITES_PER_STEP;
    do {
      const written = this.exchange(transfer, far ? FLUID_LEVELS : POOL_RATE);
      if (written === 0) return false;
      left -= written;
    } while (far && left > 0);
    return true;
  }

  /** Autant sort des cases les plus hautes qu'il en entre dans les plus basses. Renvoie le nombre de cases traitées. */
  private exchange(transfer: Transfer, rate: number): number {
    /** La première hauteur qui a encore des cases à changer, et de combien chacune peut le faire. */
    const next = (side: Map<number, number[]>, sign: 1 | -1): [number[], number[]] => {
      for (const y of [...side.keys()].sort((a, b) => sign * (b - a))) {
        // Une case où un bloc ou une source vient d'être posé n'attend plus rien.
        const left = (key: number) => {
          const [x, , z] = decode(key);
          return this.host.nature(x, y, z) === "vide" ? sign * (this.host.level(x, y, z) - transfer.cells.get(key)!) : 0;
        };
        const list = side.get(y)!.filter((key) => left(key) > 0);
        if (list.length === 0) {
          side.delete(y);
          continue;
        }
        side.set(y, list);
        const now = list.slice(0, WRITES_PER_STEP);
        return [now, now.map((key) => Math.min(rate, left(key)))];
      }
      return [[], []];
    };
    const [from, out] = next(transfer.give, 1);
    if (from.length === 0) return 0;
    const [to, room] = next(transfer.take, -1);
    const total = (list: number[]) => list.reduce((sum, n) => sum + n, 0);
    const amount = to.length === 0 ? total(out) : Math.min(total(out), total(room));
    // Réparti sur toute la couche, à proportion : la surface reste plane.
    const move = (list: number[], most: number[], sign: 1 | -1) => {
      const whole = total(most);
      const parts = most.map((n) => Math.floor((n * amount) / whole));
      let rest = amount - total(parts);
      for (let i = 0; rest > 0; i++) {
        if (parts[i]! >= most[i]!) continue;
        parts[i]!++;
        rest--;
      }
      list.forEach((key, i) => {
        if (parts[i]! > 0) this.host.write(key, this.water(key) + sign * parts[i]!, true);
      });
    };
    move(from, out, -1);
    if (to.length > 0) move(to, room, 1);
    return from.length + to.length;
  }

  /** Un pas : recherches, sources à rattacher et écritures en attente. Rien n'attend ici : `at` dit qui doit attendre. */
  step(): void {
    this.budget.left = POOL_STEP;
    // Chacune a sa part : une petite recherche ne reste pas derrière une grande.
    const jobs = [...this.jobs];
    for (let i = 0; i < jobs.length; i++) {
      if (!this.jobs.includes(jobs[i]!)) continue;
      const rest = this.budget.left;
      const share = Math.ceil(rest / (jobs.length - i));
      this.budget.left = share;
      const job = jobs[i]!;
      const step = job.work.next();
      if (step.done) {
        this.jobs.splice(this.jobs.indexOf(job), 1);
        if (step.value) {
          const [x, y, z] = decode(job.hole!);
          this.breach(x, y, z);
        }
      }
      // Parties de cases voisines, des recherches peuvent parcourir le même bassin : une seule continue.
      else this.jobs = this.jobs.filter((other) => other === job || other.seed === undefined || !job.visited.has(other.seed));
      this.budget.left = rest - share + Math.max(0, this.budget.left);
    }
    for (const key of this.probes) {
      const [x, y, z] = decode(key);
      const pool = this.at(x, y, z);
      if (pool === undefined) continue;
      this.probes.delete(key);
      if (!pool) continue;
      if (this.host.feeds(pool, key)) {
        pool.emitters.add(key);
        pool.full = false;
      } else {
        pool.emitters.delete(key);
        this.trim(pool, key);
      }
    }
    this.resume();
    this.flush();
  }

  /** Un battement : chaque réservoir alimenté monte, chaque vidange descend. `done` : trous dont l'écoulement s'arrête. */
  beat(viewers: readonly Viewer[] | undefined, done: (hole: number) => void): void {
    if (this.writes.size > 0) return;
    for (const pool of this.pools) if (!pool.full && pool.emitters.size > 0) this.fill(pool, viewers);
    this.transfers = this.transfers.filter((transfer) => {
      // Une source est arrivée : le remplissage ordinaire prend la suite, le partage reprendra après.
      if (!this.find(transfer.holes[0]!)?.emitters.size) {
        if (this.pour(transfer, viewers)) return true;
        this.host.freed(transfer.cells.keys());
        return false;
      }
      this.hold(transfer.holes);
      return false;
    });
    this.drains = this.drains.filter((drain) => {
      if (this.empty(drain)) return true;
      this.host.freed(drain.cells.keys());
      if (drain.hole !== undefined) done(drain.hole);
      return false;
    });
    this.flush();
  }

  private find(key: number): Pool | undefined {
    for (const pool of this.pools) if (pool.cells.has(key)) return pool;
    return undefined;
  }

  private flush(): void {
    let n = 0;
    for (const [key, { level, drained }] of this.writes) {
      if (n++ >= WRITES_PER_STEP) break;
      this.writes.delete(key);
      this.host.write(key, level, drained);
    }
  }

  /** Enregistre un réservoir trouvé, sauf s'il est déjà connu. */
  private add(pool: Pool): Pool {
    const known = this.find(pool.layers.get(pool.bottom)![0]!);
    if (known) return known;
    this.pools.add(pool);
    // Alimenté de nouveau : ce qui restait d'une colonne coupée n'a plus à partir.
    if (pool.emitters.size > 0) this.drains = this.drains.filter((d) => d.hole !== undefined || ![...d.cells.keys()].some((key) => pool.cells.has(key)));
    return pool;
  }

  /**
   * La case n'alimente plus le réservoir : ce qui reste debout dans sa colonne (source ou chute coupée) revient au niveau de la couche, donc à 0
   * au-dessus de la surface. La couche du fond, couverte case par case, ne change pas.
   */
  private trim(pool: Pool, emitter: number): void {
    const [x, from, z] = decode(emitter);
    const drain: Drain = { layers: new Map(), cells: new Map(), rate: FLUID_LEVELS };
    for (let y = Math.max(from, pool.bottom + 1); y < pool.rim; y++) {
      const key = keyOf(x, y, z);
      if (!pool.cells.has(key) || this.draining(key) || this.host.falling(pool, key)) continue;
      let goal: number | undefined;
      for (const [dx, dz] of HORIZONTAL) {
        const c = this.host.canon(x + dx, z + dz);
        const side = c && keyOf(c.x, y, c.z);
        if (side !== null && pool.cells.has(side)) goal = Math.max(goal ?? 0, this.shown(side));
      }
      // Un seizième d'écart n'est pas une colonne : c'est le reste d'un partage.
      if (goal === undefined || this.shown(key) <= goal + 1) continue;
      drain.layers.set(y, [key]);
      drain.cells.set(key, goal);
    }
    if (drain.cells.size > 0) this.drains.push(drain);
  }

  private canalUnder(x: number, y: number, z: number): boolean {
    let solids = 0;
    for (let cy = y - 1; cy >= y - 64 && this.host.contains(cy); cy--) {
      if (this.host.canal(x, cy, z)) return true;
      if (this.host.nature(x, cy, z) === "sol" && ++solids > UNDER) return false;
    }
    return false;
  }

  /** Eau qu'une case tient vraiment, écriture en attente comprise : ni bloc ni source n'en comptent. */
  private water(key: number): number {
    const [x, y, z] = decode(key);
    if (this.host.nature(x, y, z) !== "vide") return 0;
    return this.writes.get(key)?.level ?? this.host.level(x, y, z);
  }

  /** Eau d'une case de réservoir ; une source la remplit, un bloc posé dedans n'en attend pas. */
  private shown(key: number): number {
    const [x, y, z] = decode(key);
    return this.host.nature(x, y, z) === "vide" ? this.host.level(x, y, z) : FLUID_LEVELS;
  }

  private isNear(pool: Pool, viewers: readonly Viewer[], period: number): boolean {
    const [minX, maxX, minZ, maxZ] = pool.box;
    const axis = (v: number, min: number, max: number) => Math.max(0, Math.abs(nearest((min + max) / 2 - v, period)) - (max - min) / 2);
    return viewers.some((v) => axis(v[0], minX, maxX) <= FLUID_RANGE && axis(v[2], minZ, maxZ) <= FLUID_RANGE && v[1] >= pool.bottom - FLUID_RANGE && v[1] <= pool.rim + FLUID_RANGE);
  }

  /**
   * Le fond s'avance d'une case par battement depuis les sources, puis chaque couche monte d'un coup, `POOL_RATE` seizièmes par battement.
   * Loin des joueurs, tout est rempli directement.
   */
  private fill(pool: Pool, viewers?: readonly Viewer[]): void {
    for (const key of pool.emitters) {
      if (this.host.feeds(pool, key)) continue;
      pool.emitters.delete(key);
      this.trim(pool, key);
    }
    if (pool.emitters.size === 0) return;
    const set = (key: number, level: number) => this.writes.set(key, { level, drained: false });
    if (viewers && !this.isNear(pool, viewers, this.period)) {
      // Couche par couche, sans tout lire d'un coup.
      for (; pool.next < pool.rim && this.writes.size < 4 * WRITES_PER_STEP; pool.next++) {
        for (const key of pool.layers.get(pool.next) ?? []) if (this.shown(key) < FLUID_LEVELS) set(key, FLUID_LEVELS);
      }
      pool.full = pool.next >= pool.rim;
      return;
    }
    for (; pool.next < pool.rim; pool.next++) {
      const y = pool.next;
      const list = pool.layers.get(y) ?? [];
      if (y === pool.bottom) {
        const front = pool.front ?? list.filter((key) => this.shown(key) === FLUID_LEVELS);
        const ring = new Set<number>();
        for (const key of front) {
          const [x, , z] = decode(key);
          for (const [dx, dz] of HORIZONTAL) {
            const c = this.host.canon(x + dx, z + dz);
            if (!c) continue;
            const side = keyOf(c.x, y, c.z);
            if (pool.cells.has(side) && this.shown(side) < FLUID_LEVELS) ring.add(side);
          }
        }
        pool.front = [...ring];
        if (ring.size > 0) {
          for (const key of ring) set(key, FLUID_LEVELS);
          return;
        }
      }
      const low = list.filter((key) => this.shown(key) < FLUID_LEVELS);
      if (low.length === 0) continue;
      const level = Math.min(FLUID_LEVELS, low.reduce((min, key) => Math.min(min, this.shown(key)), FLUID_LEVELS) + POOL_RATE);
      for (const key of low) if (this.shown(key) < level) set(key, level);
      return;
    }
    pool.full = true;
  }

  /** Baisse la plus haute couche qui n'est pas à son niveau ; les couches finies sont oubliées. Faux quand il n'y a plus rien à retirer. */
  private empty(drain: Drain): boolean {
    for (const y of [...drain.layers.keys()].sort((a, b) => b - a)) {
      let any = false;
      for (const key of drain.layers.get(y)!) {
        const [x, , z] = decode(key);
        const level = this.host.nature(x, y, z) === "vide" ? this.host.level(x, y, z) : 0;
        const floor = drain.cells.get(key)!;
        if (level <= floor) continue;
        this.writes.set(key, { level: Math.max(floor, level - drain.rate), drained: true });
        any = true;
      }
      if (any) return true;
      drain.layers.delete(y);
    }
    return false;
  }
}
