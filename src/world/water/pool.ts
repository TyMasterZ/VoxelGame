/**
 * Cuves (forme : voir `cuve.ts`), menées par un bilan de chacune, en seizièmes de couche par battement : +6 par source ou chute, -6 par trou
 * ouvert vers l'extérieur que l'eau atteint, -4 par bloc naturel dans une paroi. Entre deux cuves, l'aval prend la moitié de la vitesse de
 * l'amont (6 quand il est plein) sans rien lui retirer ; par un bloc naturel, il prend ce que l'amont perd ; sans source, elles se répartissent
 * l'eau. La surface penche de 2/16 par case depuis l'arrivée de l'eau, ou vers l'ouverture, et revient à plat au repos. Une hauteur d'eau est
 * comptée en seizièmes depuis y = 0, et se relit dans les blocs.
 */
import { FLUID_LEVELS } from "../blocks";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import { FLUID_RANGE, type Viewer } from "../fluids";
import { nearest } from "../topology";
import { RESIDUE } from "./canal";
import { CUVE_DEPTH, CUVE_SIDE, findShape, SEARCH_SLICE, type Box, type Found, type Holes, type ShapeCells, type Throat } from "./cuve";
import { REACH } from "./sheet";

export const FILL_RATE = 6;
export const HOLE_RATE = 6;
export const LEAK_RATE = 4;
/** Niveau du filet d'une fuite : 4 contre le bloc, puis 2. */
export const LEAK_LEVEL = 4;
/** Rangs de cuves en mouvement à la fois : le rang n + 5 attend que le rang n soit plein. */
export const RANKS = 5;
/** Pente de la surface en mouvement, par case. */
const SLOPE = 2;
/** La nappe d'une source dans une cuve s'arrête là, comme dehors. */
const SHEET_REACH = 7;
/** Cases de recherche, et cases écrites, par pas. */
export const POOL_STEP = 768;
const WRITES_PER_STEP = 2048;
export const CUVES_MAX = 512;
const MISSES_MAX = 256;
/** Battements calculés d'affilée au plus pour les cuves loin des joueurs. */
const FAR_BEATS = 64;
/** Côté des tuiles où l'eau attend une recherche de cuve. */
const WAIT_TILE = 16;
/** Cases de cuve parcourues par pas : un battement de grandes cuves s'étale sur plusieurs pas. */
const SLICE = 16384;

export interface PoolHost extends ShapeCells {
  /** Eau alimentée de la case, ou 0. */
  level(x: number, y: number, z: number): number;
  /** Vrai si la case est une source. */
  source(x: number, y: number, z: number): boolean;
  /** Vrai si de l'eau tombe d'au-dessus de la case (le haut d'une colonne de cuve) depuis une source ou une nappe. */
  falling(x: number, y: number, z: number): boolean;
  /** Vrai si l'eau du dehors arrive à la case d'un trou. */
  inflow(x: number, y: number, z: number): boolean;
  write(key: number, level: number): void;
  /** Un écoulement commence ou cesse en (x, y, z). */
  wake(key: number): void;
  /** Cases d'une cuve qui n'en est peut-être plus une : à recalculer. */
  freed(cells: Iterable<number>): void;
}

/** Écoulement qu'une cuve alimente dehors. */
export interface Outflow {
  x: number;
  y: number;
  z: number;
  level: number;
}

interface Result {
  moved: Cuve[];
  out: Map<number, Outflow>;
}

interface Column {
  /** Cases de bas en haut, et leur couche. */
  keys: number[];
  ys: number[];
  floor: number;
  near: number[];
}

interface Opening {
  /** Colonnes de la cuve qui la touchent. */
  adjacent: Set<number>;
  /** Cases de l'ouverture : clé, case au-delà, et vrai si elle est vide (sinon un bloc naturel). */
  /** `y` : couche que l'eau doit atteindre pour passer. `stone` : l'eau traverse des blocs naturels posés dans la cuve. */
  cells: { key: number; beyond: number; dir: number; hole: boolean; y: number; stone: boolean }[];
  /** Ouverte jusqu'au bord : l'eau ne monte pas au-dessus, et n'y passe que si elle dépasse. */
  notch: boolean;
}

export interface Cuve {
  id: number;
  cells: Set<number>;
  /** Niveau de chaque case vide : l'eau voulue, écritures en attente comprises. Sources et blocs n'y sont pas. */
  water: Map<number, number>;
  sources: Set<number>;
  columns: Column[];
  columnOf: Map<number, number>;
  rim: number;
  /** Hauteur que l'eau ne dépasse pas. */
  limit: number;
  openings: Opening[];
  box: Box;
  /** Fractions de seizième en attente. */
  carry: number;
  /** Gardés d'un battement à l'autre : volume, cases vides par couche, leur liste de bas en haut, mesure des colonnes, et vrai si la surface est à plat. */
  volume: number;
  layers: Map<number, number>;
  list?: { key: number; y: number; column: number }[];
  /** Blocs naturels que l'eau de la cuve traverse. */
  stones: number[];
  /** Cases libres par couche, sans les trous vers d'autres cuves, et la surface à plat qui s'en déduit. */
  free?: Map<number, number>;
  narrow?: number[];
  surface?: { height: number; volume: number; under: (height: number) => number; area: number };
  measure?: Measure;
  flat: boolean;
  /** Dernier battement qui l'a changée. */
  touched: number;
}

/** Ce que les blocs d'une cuve disent de ses colonnes : hauteur de la surface, présence d'eau, colonne pleine et sources. */
interface Measure {
  top: number[];
  wet: boolean[];
  roof: number[];
  sourced: number[];
}

/** État d'une cuve pendant un battement. */
interface State {
  cuve: Cuve;
  /** Hauteur de la surface de chaque colonne, et si elle a de l'eau. */
  top: number[];
  wet: boolean[];
  highest: number;
  /** Hauteur de chaque colonne pleine : celle d'un trou ne monte pas plus haut que lui. */
  roof: number[];
  /** Colonnes d'une source ou d'une chute. */
  feeders: Set<number>;
  /** Colonnes d'une chute pas encore arrivée au fond : la cuve n'y touche pas. */
  falls: Set<number>;
  /** Colonnes debout, et la hauteur à laquelle elles reviennent. */
  standing: Map<number, number>;
  /** Apport des sources, chutes et trous d'arrivée ; puis des cuves amont. */
  inflow: number;
  linked: number;
  /** Colonnes par où l'eau arrive, et vers où elle part. */
  entries: Set<number>;
  sinks: Set<number>;
  /** Plus basse hauteur que les vidanges atteignent. */
  drainTo: number;
  out: number;
  /** Hauteur que l'amont permet d'atteindre. */
  cap: number;
  inlets: Set<Opening>;
  rank: number;
  /** Tenue à son niveau par un amont alimenté au moins aussi haut. */
  held: boolean;
}

/** Ouverture entre deux cuves, `from` d'un côté et `to` de l'autre. */
interface Link {
  from: State;
  to: State;
  near: Set<number>;
  far: Set<number>;
  cells: Opening["cells"];
}

/** Cases à côté de la cuve où un trajet dans la pierre peut passer ; cases parcourues au plus pour trouver une cuve derrière. */
const STONE_REACH = 3;
const SEEK_MAX = 64;
const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]] as const;

/** Ce qu'une ouverture fait passer d'une cuve à l'autre : apports par trou et par bloc naturel, perte de l'amont, hauteur et entrées. */
interface Passing {
  hole: number;
  leak: number;
  loss: number;
  water: number;
  side: Set<number>;
}

const column = (cuve: Cuve, x: number, z: number): number => cuve.columnOf.get(keyOf(x, 0, z)) ?? -1;
const clamp = (level: number): number => Math.max(0, Math.min(FLUID_LEVELS, level));

/** Pas de chaque colonne depuis les plus proches de `from`. */
function distances(cuve: Cuve, from: Iterable<number>): number[] {
  const out = new Array<number>(cuve.columns.length).fill(Infinity);
  const queue = [...from];
  for (const c of queue) out[c] = 0;
  for (let i = 0; i < queue.length; i++) {
    for (const next of cuve.columns[queue[i]!]!.near) {
      if (next < 0 || out[next] !== Infinity) continue;
      out[next] = out[queue[i]!]! + 1;
      queue.push(next);
    }
  }
  return out.map((d) => (d === Infinity ? 0 : d));
}

/** Volume des cases de la cuve sous la hauteur `height`. */
const volumeUnder = (cuve: Cuve, height: number): number => {
  let sum = 0;
  for (const [y, count] of cuve.layers) sum += count * clamp(height - FLUID_LEVELS * y);
  return sum;
};

/** Cases vides de la cuve, de bas en haut. */
function listOf(cuve: Cuve): NonNullable<Cuve["list"]> {
  return (cuve.list ??= [...cuve.water.keys()].sort((a, b) => a - b).map((key) => {
    const [x, y, z] = decode(key);
    return { key, y, column: column(cuve, x, z) };
  }));
}

/** Plus grande hauteur (entière) dont le volume tient dans `volume`, entre `low` et `high`. */
function heightFor(volume: (height: number) => number, total: number, low: number, high: number): number {
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (volume(mid) <= total) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Comme `layout`, à plat : les couches se remplissent l'une après l'autre. */
function flatLayout(cuve: Cuve, total: number): Map<number, number> {
  const out = new Map<number, number>();
  let y = NaN;
  let level = 0;
  let extra = 0;
  let rest = total;
  for (const c of listOf(cuve)) {
    if (c.y !== y) {
      y = c.y;
      const count = cuve.layers.get(y)!;
      level = Math.min(FLUID_LEVELS, Math.floor(rest / count));
      extra = level < FLUID_LEVELS ? rest - level * count : 0;
      rest -= level * count + extra;
    }
    out.set(c.key, extra > 0 ? level + 1 : level);
    extra--;
  }
  return out;
}

/** Niveau de chaque case pour `total` seizièmes, la surface décalée de `offset[colonne]` ; le reste par seizièmes, de bas en haut. */
function layout(cuve: Cuve, total: number, offset: number[]): Map<number, number> {
  if (offset.length === 0) return flatLayout(cuve, total);
  const cells = listOf(cuve).map((c) => ({ key: c.key, base: FLUID_LEVELS * c.y + (offset[c.column] ?? 0) }));
  const under = (height: number) => cells.reduce((sum, c) => sum + clamp(height - c.base), 0);
  const low = cells.reduce((min, c) => Math.min(min, c.base), Infinity);
  const high = cells.reduce((max, c) => Math.max(max, c.base + FLUID_LEVELS), low);
  const height = heightFor(under, total, low, high);
  let rest = total - under(height);
  const out = new Map<number, number>();
  for (const c of cells) {
    let level = clamp(height - c.base);
    if (rest > 0 && clamp(height + 1 - c.base) > level) {
      level++;
      rest--;
    }
    out.set(c.key, level);
  }
  return out;
}

export class Pools {
  private cuves: Cuve[] = [];
  private readonly byCell = new Map<number, Cuve>();
  /** Cases d'ouverture : de l'eau qui y passe réveille les cuves. */
  private readonly throats = new Set<number>();
  /** Blocs naturels dans les cuves → la cuve, et la couche et la colonne de la case libre la plus proche. */
  private readonly behind = new Map<number, { cuve: Cuve; y: number; column: number }>();
  /** Recherches sans cuve, avec ce qu'elles ont lu. */
  private misses: { box: Box; keys: number[] }[] = [];
  private readonly missed = new Set<number>();
  private readonly queue = new Set<number>();
  private readonly writes = new Map<number, number>();
  private budget = POOL_STEP;
  /** Des cuves sont à relier et à évaluer. */
  private unlinked = false;
  private moving = false;
  /** Recherche en cours, étalée sur les pas. */
  private search?: { key: number; work: Generator<Box, Found>; box: Box };
  /** Cuves trouvées et pas encore reliées : l'eau autour attend leurs écoulements. */
  private fresh: Box[] = [];
  private waiting?: Set<number>;
  /** Battement en cours de calcul, et ce qu'il reste à enchaîner loin des joueurs. */
  private work?: Generator<number, Result>;
  private far = new Set<Cuve>();
  private farBeats = 0;
  /** Le battement en cours a commencé avant la fin d'une recherche : il ne touche pas aux écoulements, pas tous connus. */
  private early = false;
  /** Un bloc a changé depuis le chargement : l'eau n'est plus forcément celle d'un monde au repos qu'on relit. */
  private edited = false;
  private out = new Map<number, Outflow>();
  /** Période du monde (tore), 0 sinon. */
  period = 0;

  /** Battements depuis le début, pour savoir depuis quand une cuve est au repos. */
  private tick = 0;
  /** Cases de couches non closes déjà parcourues. */
  private readonly sky = new Set<number>();

  constructor(private readonly host: PoolHost, private readonly holesMode: Holes = "reunis", private readonly max = CUVES_MAX) {}

  /** Travail en attente. */
  get pending(): number {
    return this.queue.size + this.writes.size + (this.moving || this.unlinked || this.work || this.search ? 1 : 0);
  }

  /** Vrai tant que des cuves restent à chercher ou à relier : leurs écoulements ne sont pas encore connus. */
  get detecting(): boolean {
    return this.queue.size > 0 || this.unlinked || this.search !== undefined;
  }

  get hasOutflows(): boolean {
    return this.out.size > 0;
  }

  /** Vrai si une cuve cherchée ou pas encore reliée peut changer l'eau de la case. */
  waits(x: number, z: number): boolean {
    if (!this.detecting) return false;
    if (!this.waiting) {
      const tiles = (this.waiting = new Set<number>());
      const mark = (x0: number, x1: number, z0: number, z1: number): void => {
        for (let tz = Math.floor(z0 / WAIT_TILE); tz <= Math.floor(z1 / WAIT_TILE); tz++) {
          for (let tx = Math.floor(x0 / WAIT_TILE); tx <= Math.floor(x1 / WAIT_TILE); tx++) {
            const c = this.host.canon(tx * WAIT_TILE, tz * WAIT_TILE);
            if (c) tiles.add(keyOf(Math.floor(c.x / WAIT_TILE), 0, Math.floor(c.z / WAIT_TILE)));
          }
        }
      };
      const around = CUVE_SIDE + REACH;
      for (const key of this.search ? [this.search.key, ...this.queue] : this.queue) {
        const [kx, ky, kz] = decode(key);
        if (!this.byCell.has(key) && this.canalUnder(kx, ky, kz)) mark(kx - around, kx + around, kz - around, kz + around);
      }
      for (const [x0, x1, , , z0, z1] of this.fresh) mark(x0 - REACH - 1, x1 + REACH + 1, z0 - REACH - 1, z1 + REACH + 1);
    }
    return this.waiting.has(keyOf(Math.floor(x / WAIT_TILE), 0, Math.floor(z / WAIT_TILE)));
  }

  /** Vrai si la case est celle d'une cuve : rien d'autre ne la change. */
  owns(key: number): boolean {
    return this.byCell.has(key);
  }

  /** Haut de la colonne de cuve qui passe par la case. */
  topOf(key: number): [number, number, number] | undefined {
    const cuve = this.byCell.get(key);
    if (!cuve) return undefined;
    const [x, , z] = decode(key);
    return decode(cuve.columns[column(cuve, x, z)]!.keys.at(-1)!);
  }

  /** Écoulements des ouvertures à la hauteur y. */
  holes(y: number): Outflow[] {
    return [...this.out.values()].filter((o) => o.y === y && this.host.nature(o.x, o.y, o.z) !== "sol");
  }

  /** Cuve de la case, null s'il n'y en a pas, undefined tant que la recherche attend son tour. */
  at(x: number, y: number, z: number): Cuve | null | undefined {
    const key = keyOf(x, y, z);
    const known = this.byCell.get(key);
    if (known) return known;
    // Une case d'ouverture connue n'est à aucune cuve : la chercher ne ferait que retrouver sa voisine.
    if (this.throats.has(key) || this.missed.has(key) || this.host.nature(x, y, z) === "sol" || !this.canalUnder(x, y, z)) return null;
    // Plein : la cuve isolée au repos la plus ancienne s'oublie (elle se retrouvera par ses blocs), sinon celle-ci attend.
    if (this.cuves.length >= this.max && (this.work || !this.forget())) return null;
    if (this.search || this.budget <= 0) {
      if (this.search?.key !== key) this.queue.add(key);
      return undefined;
    }
    this.search = { key, work: findShape(this.host, x, y, z, this.holesMode, this.sky), box: [x, x, y, y, z, z] };
    this.resume();
    return this.search ? undefined : (this.byCell.get(key) ?? null);
  }

  /**
   * Oublie la cuve sans source ni voisine restée le plus longtemps sans changer ; faux s'il n'y en a pas. Une cuve d'un réseau ne s'oublie pas :
   * ses voisines la rechercheraient aussitôt.
   */
  private forget(): boolean {
    let oldest: Cuve | undefined;
    for (const cuve of this.cuves) {
      if (cuve.sources.size > 0 || cuve.touched >= this.tick - 1 || (oldest && cuve.touched >= oldest.touched)) continue;
      if (cuve.openings.some((opening) => opening.cells.some((cell) => this.byCell.has(cell.beyond) || this.behind.has(cell.beyond)))) continue;
      oldest = cuve;
    }
    if (!oldest) return false;
    this.cuves.splice(this.cuves.indexOf(oldest), 1);
    this.drop(oldest);
    this.unlinked = true;
    return true;
  }

  private drop(cuve: Cuve): void {
    for (const key of cuve.cells) this.byCell.delete(key);
    for (const opening of cuve.openings) for (const cell of opening.cells) this.throats.delete(cell.key);
    for (const key of cuve.stones) this.behind.delete(key);
  }

  /** Avance la recherche en cours, dans la limite du pas. */
  private resume(): void {
    const search = this.search;
    while (search && this.budget > 0) {
      const next = search.work.next();
      if (!next.done) {
        search.box = next.value;
        this.budget -= SEARCH_SLICE;
        continue;
      }
      const { shape, seen, box } = next.value;
      this.search = undefined;
      this.budget -= (seen.size % SEARCH_SLICE) + 16;
      if (shape && ![...shape.cells].some((cell) => this.byCell.has(cell))) this.add(shape.cells, shape.rim, shape.throats, box);
      // Seul est prouvé sans cuve ce qui est à la hauteur de départ ou au-dessus : parti d'une paroi, l'eau redescend dans des cuves valides.
      const from = decode(search.key)[1];
      if (!this.byCell.has(search.key)) this.miss(box, shape ? [search.key] : [search.key, ...[...seen].filter((key) => decode(key)[1] >= from)]);
      return;
    }
  }

  /** La case est peut-être dans une cuve à découvrir, ou une source y a changé. */
  touch(key: number): void {
    if (this.byCell.has(key)) this.moving = true;
    else this.queue.add(key);
  }

  /** De l'eau a changé en dehors des cuves, ou dans une colonne que la chute remplit. */
  stir(key: number, level: number): void {
    const [x, y, z] = decode(key);
    const cuve = this.byCell.get(key);
    const old = cuve?.water.get(key);
    if (cuve && old !== undefined && old !== level) this.note(cuve, key, old, level);
    if (cuve || this.throats.has(key) || (this.host.contains(y - 1) && this.byCell.has(keyOf(x, y - 1, z)))) this.moving = true;
  }

  /** Bloc changé : les cuves qui l'ont lu sont relues, et les recherches sans résultat oubliées. */
  changed(x: number, y: number, z: number): void {
    this.waiting = undefined;
    this.sky.clear();
    this.edited = true;
    const near = (box: Box) =>
      y >= box[2] - 2 && y <= box[3] + 2 &&
      Math.abs(nearest(x - (box[0] + box[1]) / 2, this.period)) <= (box[1] - box[0]) / 2 + 2 &&
      Math.abs(nearest(z - (box[4] + box[5]) / 2, this.period)) <= (box[5] - box[4]) / 2 + 2;
    this.misses = this.misses.filter((m) => {
      if (!near(m.box)) return true;
      for (const key of m.keys) this.missed.delete(key);
      return false;
    });
    if (this.search && near(this.search.box)) {
      this.queue.add(this.search.key);
      this.search = undefined;
    }
    const dropped = this.cuves.filter((cuve) => near(cuve.box));
    if (dropped.length > 0) {
      // Le battement en cours se termine d'abord : ce qu'il a retiré d'une cuve doit arriver dans l'autre.
      this.farBeats = 0;
      while (this.work) this.advance(Infinity);
      this.cuves = this.cuves.filter((cuve) => !dropped.includes(cuve));
      // Elles se cherchent avant le reste d'un réseau en cours de découverte.
      const later = [...this.queue];
      this.queue.clear();
      for (const cuve of dropped) {
        this.drop(cuve);
        for (const col of cuve.columns) this.queue.add(col.keys[0]!);
        this.host.freed(cuve.cells);
      }
      for (const key of later) this.queue.add(key);
      this.unlinked = true;
    }
    // Un bloc posé ou retiré peut clore une cuve, ou en ouvrir une vers une autre : les sources reliées, même lointaines, se retrouvent de cuve en cuve.
    for (const [dx, dy, dz] of [[0, 0, 0], [0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const) {
      const c = this.host.canon(x + dx, z + dz);
      // Sans canal dessous, la case n'est d'aucune cuve.
      if (c && this.host.contains(y + dy) && this.host.nature(c.x, y + dy, c.z) !== "sol" && this.canalUnder(c.x, y + dy, c.z)) this.queue.add(keyOf(c.x, y + dy, c.z));
    }
  }

  /** Un pas : cherche les cuves en attente, les relie, et écrit ce qui attend. */
  step(): void {
    this.budget = POOL_STEP;
    this.waiting = undefined;
    if (this.search) {
      this.resume();
      this.unlinked = true;
    }
    for (const key of this.queue) {
      if (this.budget <= 0 || this.search) break;
      this.queue.delete(key);
      const [x, y, z] = decode(key);
      this.at(x, y, z);
      this.unlinked = true;
    }
    if (this.unlinked && this.queue.size === 0 && !this.search) {
      this.unlinked = false;
      this.fresh = [];
      this.adopt();
      // Les écoulements d'un monde rechargé doivent être connus avant que l'eau dehors ne soit recalculée.
      const preview = this.balance(false);
      let result = preview.next();
      while (!result.done) result = preview.next();
      this.publish(result.value.out);
      this.moving = this.cuves.length > 0;
    }
    if (this.work) this.advance(SLICE);
    this.flush();
  }

  /**
   * Un battement : chaque cuve suit son bilan. Loin des joueurs, les battements s'enchaînent. Pendant une recherche, les cuves à source dont
   * toutes les voisines sont connues montent déjà : la découverte d'un grand réseau ne les retient pas. Pas avant qu'un bloc ait changé : au
   * chargement, un bilan incomplet dérangerait une eau au repos.
   */
  beat(viewers: readonly Viewer[] | undefined): void {
    if (this.writes.size > 0 || this.work) return;
    let only: Set<Cuve> | undefined;
    if (this.detecting) {
      if (!this.edited) return;
      this.adopt();
      only = new Set(this.cuves.filter((cuve) => cuve.sources.size > 0 && this.surrounded(cuve)));
      if (only.size === 0) return;
    } else if (!this.moving) return;
    this.early = only !== undefined;
    this.far = new Set(viewers && !only ? this.cuves.filter((cuve) => !this.isNear(cuve, viewers)) : []);
    this.farBeats = only ? 0 : FAR_BEATS;
    this.tick++;
    this.work = this.balance(true, only);
    this.advance(SLICE);
    this.flush();
  }

  private advance(budget: number): void {
    while (this.work && budget > 0) {
      const next = this.work.next();
      if (!next.done) {
        budget -= next.value;
        continue;
      }
      const { moved, out } = next.value;
      this.work = undefined;
      if (!this.early) {
        this.moving = moved.length > 0;
        this.publish(out);
      }
      if (--this.farBeats > 0 && budget > 0 && moved.some((cuve) => this.far.has(cuve))) this.work = this.balance(true, this.far);
    }
  }

  /** Vrai si ce que chaque ouverture de la cuve touche est connu : une autre cuve, ou le dehors. */
  private surrounded(cuve: Cuve): boolean {
    return cuve.openings.every((opening) =>
      opening.cells.every(({ beyond }) => {
        if (this.byCell.has(beyond) || this.behind.has(beyond) || this.missed.has(beyond)) return true;
        const [x, y, z] = decode(beyond);
        return this.host.nature(x, y, z) !== "sol" && !this.canalUnder(x, y, z);
      }),
    );
  }

  private miss(box: Box, keys: number[]): void {
    this.misses.push({ box, keys });
    for (const key of keys) this.missed.add(key);
    if (this.misses.length > MISSES_MAX) for (const key of this.misses.shift()!.keys) this.missed.delete(key);
  }

  private publish(out: Map<number, Outflow>): void {
    const before = this.out;
    this.out = out;
    for (const key of before.keys()) if (!out.has(key)) this.host.wake(key);
    for (const key of out.keys()) if (!before.has(key)) this.host.wake(key);
  }

  private flush(): void {
    let n = 0;
    for (const [key, level] of this.writes) {
      if (n++ >= WRITES_PER_STEP) break;
      this.writes.delete(key);
      this.host.write(key, level);
    }
  }

  private canalUnder(x: number, y: number, z: number): boolean {
    let solids = 0;
    for (let cy = y - 1; cy >= y - CUVE_DEPTH - 1 && this.host.contains(cy); cy--) {
      if (this.host.canal(x, cy, z)) return true;
      if (this.host.nature(x, cy, z) === "sol" && ++solids > 4) return false;
    }
    return false;
  }

  private add(cells: Set<number>, rim: number, throats: Throat[], box: Box): void {
    const cuve: Cuve = { id: Infinity, cells: new Set(), water: new Map(), sources: new Set(), columns: [], columnOf: new Map(), rim, limit: FLUID_LEVELS * rim, openings: [], stones: [], box: [...box], carry: 0, volume: 0, layers: new Map(), flat: false, touched: this.tick };
    for (const key of [...cells].sort((a, b) => a - b)) this.addCell(cuve, key);
    const passages = [...throats, ...this.throughStone(cuve, throats)];
    // Un trou d'un seul tenant compte une fois, sur toute sa hauteur ; deux trous l'un au-dessus de l'autre, séparés, comptent deux fois.
    const layers = new Map<string, Set<number>>();
    for (const t of passages) layers.set(t.group, (layers.get(t.group) ?? new Set()).add(decode(t.key)[1]));
    const groups = new Map<string, Opening>();
    for (const t of passages) {
      const [x, y, z] = decode(t.key);
      const [fx, fy, fz] = decode(t.from);
      let base = y;
      while (layers.get(t.group)!.has(base - 1)) base--;
      const group = `${t.group},${base}`;
      let opening = groups.get(group);
      if (!opening) groups.set(group, (opening = { adjacent: new Set(), cells: [], notch: false }));
      opening.adjacent.add(column(cuve, fx, fz));
      let beyond = t.key;
      if (t.dir >= 0) {
        const [dx, dz] = HORIZONTAL[t.dir]!;
        const c = this.host.canon(x + dx, z + dz)!;
        beyond = keyOf(c.x, y, c.z);
      } else beyond = keyOf(x, y - 1, z);
      const stone = this.behind.get(t.from)?.cuve === cuve || this.host.nature(fx, fy, fz) === "sol";
      const hole = !stone && this.host.nature(x, y, z) !== "sol";
      if (!opening.cells.some((cell) => cell.key === t.key)) opening.cells.push({ key: t.key, beyond, dir: t.dir, hole, y: stone && t.dir >= 0 ? Math.max(y, fy) : y, stone });
      this.throats.add(t.key);
      // Recherche de la cuve au-delà.
      this.queue.add(beyond);
      this.seek(beyond);
    }
    cuve.openings = [...groups.values()];
    for (const opening of cuve.openings) this.notch(cuve, opening);
    this.cuves.push(cuve);
    this.fresh.push(box);
    this.waiting = undefined;
    this.unlinked = true;
  }

  /**
   * L'eau traverse les blocs naturels posés dans la cuve, au plus court depuis ses cases libres (à égalité, la plus petite case) : renvoie les
   * cases de paroi ainsi atteintes. Le canal l'arrête, et elle ne franchit pas une paroi.
   */
  private throughStone(cuve: Cuve, throats: readonly Throat[]): Throat[] {
    const out: Throat[] = [];
    const known = new Set(throats.map((t) => t.key));
    // Sans bloc naturel parmi ses cases ni sous ses colonnes, rien à parcourir.
    const solidUnder = (col: Column) => {
      const [x, y, z] = decode(col.keys[0]!);
      return !this.host.canal(x, y - 1, z);
    };
    if (cuve.cells.size === cuve.water.size + cuve.sources.size && !cuve.columns.some(solidUnder)) return out;
    const origin = new Map<number, number>();
    const queue = [...cuve.water.keys(), ...cuve.sources].sort((a, b) => a - b);
    for (const key of queue) origin.set(key, key);
    const [x0, x1, , , z0, z1] = cuve.box;
    const off = (v: number, min: number, max: number) => Math.abs(nearest(v - (min + max) / 2, this.period)) > (max - min) / 2 + STONE_REACH;
    for (let i = 0; i < queue.length; i++) {
      const [x, y, z] = decode(queue[i]!);
      const free = cuve.water.has(queue[i]!) || this.host.nature(x, y, z) !== "sol";
      for (const [dx, dy, dz] of SIDES) {
        const c = this.host.canon(x + dx, z + dz);
        const ny = y + dy;
        if (!c) continue;
        const next = keyOf(c.x, ny, c.z);
        // Entre deux cases libres de la cuve, rien à chercher : la plupart des cas, écartés au moindre coût.
        if (free && cuve.water.has(next)) continue;
        if (!this.host.contains(ny) || this.host.canal(c.x, ny, c.z) || off(c.x, x0, x1) || off(c.z, z0, z1)) continue;
        const solid = this.host.nature(c.x, ny, c.z) === "sol";
        if (origin.has(next) || known.has(next) || (!solid && free)) continue;
        // En paroi : du canal des deux côtés du passage, et pas la cuve au-delà.
        const dir = HORIZONTAL.findIndex(([ax, az]) => ax === dx && az === dz);
        const shut = (ax: number, az: number) => {
          const at = this.host.canon(c.x + ax, c.z + az);
          return !!at && this.host.canal(at.x, ny, at.z);
        };
        const beyond = this.host.canon(c.x + dx, c.z + dz);
        const wall =
          dy <= 0 &&
          !cuve.cells.has(next) &&
          !!beyond &&
          !cuve.cells.has(keyOf(beyond.x, dy < 0 ? ny - 1 : ny, beyond.z)) &&
          (dy < 0 ? HORIZONTAL.every(([ax, az]) => shut(ax, az)) : (dx === 0 && shut(1, 0) && shut(-1, 0)) || (dz === 0 && shut(0, 1) && shut(0, -1)));
        if (wall) {
          if (!free) out.push({ key: next, from: origin.get(queue[i]!)!, dir: dy < 0 ? -1 : dir, group: `${dy < 0 ? -1 : dir},${c.x},${c.z}` });
          known.add(next);
          continue;
        }
        if (!solid) continue;
        origin.set(next, origin.get(queue[i]!)!);
        queue.push(next);
      }
    }
    for (const key of queue) {
      const [x, y, z] = decode(key);
      if (this.host.nature(x, y, z) !== "sol") continue;
      const [ox, oy, oz] = decode(origin.get(key)!);
      this.behind.set(key, { cuve, y: oy, column: column(cuve, ox, oz) });
      cuve.stones.push(key);
      // Poser ou retirer un bloc sur le trajet remet la cuve en cause.
      cuve.box = [Math.min(cuve.box[0], x), Math.max(cuve.box[1], x), Math.min(cuve.box[2], y), Math.max(cuve.box[3], y), Math.min(cuve.box[4], z), Math.max(cuve.box[5], z)];
    }
    return out;
  }

  /** Vrai pour un bloc naturel enfermé dans le canal, sans case libre atteignable autre que `from` : contre lui, rien ne passe. */
  private walled(from: number, key: number): boolean {
    const [x, y, z] = decode(key);
    if (this.host.nature(x, y, z) !== "sol") return false;
    const list = [key];
    const seen = new Set([from, key]);
    for (let i = 0; i < list.length; i++) {
      if (i >= SEEK_MAX) return false;
      const [cx, cy, cz] = decode(list[i]!);
      for (const [dx, dy, dz] of SIDES) {
        const c = this.host.canon(cx + dx, cz + dz);
        if (!c || !this.host.contains(cy + dy) || this.host.canal(c.x, cy + dy, c.z)) continue;
        const next = keyOf(c.x, cy + dy, c.z);
        if (seen.has(next)) continue;
        if (this.host.nature(c.x, cy + dy, c.z) !== "sol") return false;
        seen.add(next);
        list.push(next);
      }
    }
    return true;
  }

  /** Une cuve qu'on n'atteint qu'à travers des blocs naturels se découvre par la première case libre derrière eux. */
  private seek(from: number): void {
    const [fx, fy, fz] = decode(from);
    if (this.host.nature(fx, fy, fz) !== "sol") return;
    const list = [from];
    const seen = new Set(list);
    for (let i = 0; i < list.length && i < SEEK_MAX; i++) {
      const [x, y, z] = decode(list[i]!);
      for (const [dx, dy, dz] of SIDES) {
        const c = this.host.canon(x + dx, z + dz);
        if (!c || !this.host.contains(y + dy) || this.host.canal(c.x, y + dy, c.z)) continue;
        const next = keyOf(c.x, y + dy, c.z);
        if (seen.has(next)) continue;
        seen.add(next);
        if (this.host.nature(c.x, y + dy, c.z) === "sol") list.push(next);
        else if (dy > 0 && this.canalUnder(c.x, y + dy, c.z)) this.queue.add(next);
      }
    }
  }

  /** Une ouverture sans rien au-dessus jusqu'au bord est une échancrure du bord. */
  private notch(cuve: Cuve, opening: Opening): void {
    const holes = opening.cells.filter((cell) => cell.hole && cell.dir >= 0);
    if (holes.length === 0 || holes.length < opening.cells.length) return;
    let lowest = Infinity;
    for (const cell of holes) {
      const [x, y, z] = decode(cell.key);
      lowest = Math.min(lowest, this.sill(cuve, opening.adjacent, y));
      // La case du dessus au moins est lue : le bord de cette cuve peut être plus bas que le mur commun.
      for (let cy = y + 1; cy <= Math.max(y + 1, cuve.rim - 1); cy++) if (this.host.canal(x, cy, z) || this.host.nature(x, cy, z) === "sol") return;
    }
    opening.notch = true;
    cuve.limit = Math.min(cuve.limit, lowest);
  }

  private addCell(cuve: Cuve, key: number): void {
    const [x, y, z] = decode(key);
    cuve.cells.add(key);
    cuve.id = Math.min(cuve.id, key);
    this.byCell.set(key, cuve);
    if (this.host.source(x, y, z)) cuve.sources.add(key);
    else if (this.host.nature(x, y, z) === "vide") {
      const level = this.writes.get(key) ?? this.host.level(x, y, z);
      cuve.water.set(key, level);
      cuve.volume += level;
      cuve.layers.set(y, (cuve.layers.get(y) ?? 0) + 1);
    }
    cuve.list = undefined;
    cuve.free = undefined;
    cuve.surface = undefined;
    cuve.measure = undefined;
    cuve.flat = false;
    let index = column(cuve, x, z);
    if (index < 0) {
      index = cuve.columns.length;
      cuve.columnOf.set(keyOf(x, 0, z), index);
      const near = HORIZONTAL.map(([dx, dz]) => {
        const c = this.host.canon(x + dx, z + dz);
        return c ? column(cuve, c.x, c.z) : -1;
      });
      near.forEach((other, dir) => {
        if (other >= 0) cuve.columns[other]!.near[(dir + 2) % 4] = index;
      });
      cuve.columns.push({ keys: [], ys: [], floor: y, near });
    }
    const col = cuve.columns[index]!;
    col.keys.push(key);
    col.keys.sort((a, b) => a - b);
    col.ys = col.keys.map((cell) => decode(cell)[1]);
    col.floor = Math.min(col.floor, y);
  }

  /** La case d'un trou entre deux cuves revient à celle d'avant (-x, -z) ou du dessus : son eau compte avec la sienne. */
  private adopt(): void {
    for (const cuve of this.cuves) {
      for (const opening of cuve.openings) {
        for (const cell of opening.cells) {
          const other = this.byCell.get(cell.beyond);
          if (!other || other === cuve || !cell.hole) continue;
          const owner = cell.dir === 0 || cell.dir === 3 ? other : cuve;
          if (!this.byCell.has(cell.key)) this.addCell(owner, cell.key);
        }
      }
    }
  }

  /** Hauteur à partir de laquelle l'eau passe par une case d'ouverture à la couche y. */
  private sill(cuve: Cuve, adjacent: ReadonlySet<number>, y: number): number {
    const floor = cuve.columns[adjacent.values().next().value!]!.floor;
    return y <= floor ? FLUID_LEVELS * floor + RESIDUE : FLUID_LEVELS * y;
  }

  private measure(cuve: Cuve): Measure {
    if (cuve.measure) return cuve.measure;
    const out: Measure = { top: [], wet: [], roof: [], sourced: [] };
    for (const col of cuve.columns) {
      let height = FLUID_LEVELS * col.floor;
      let full = true;
      let any = false;
      let sources = 0;
      for (let n = 0; n < col.keys.length; n++) {
        const key = col.keys[n]!;
        const source = cuve.sources.size > 0 && cuve.sources.has(key);
        const water = source ? FLUID_LEVELS : cuve.water.get(key);
        const level = water ?? FLUID_LEVELS;
        if (source) sources++;
        any ||= water !== undefined && water > 0;
        // La hauteur de la case, et non un compte : un bloc de canal au milieu de la colonne ne l'abaisse pas.
        if (full) height = FLUID_LEVELS * col.ys[n]! + level;
        full &&= level === FLUID_LEVELS;
      }
      out.sourced.push(sources);
      out.top.push(height);
      out.wet.push(any);
      out.roof.push(FLUID_LEVELS * (col.ys.at(-1)! + 1));
    }
    return (cuve.measure = out);
  }

  private read(cuve: Cuve): State {
    const { wet, roof, sourced, top: measured } = this.measure(cuve);
    const top = [...measured];
    const feeders = new Set<number>();
    const falls = new Set<number>();
    let inflow = 0;
    cuve.columns.forEach((col, i) => {
      if (sourced[i]! > 0) {
        inflow += FILL_RATE * sourced[i]!;
        feeders.add(i);
        return;
      }
      if ((cuve.water.get(col.keys.at(-1)!) ?? 0) === 0) return;
      const [x, y, z] = decode(col.keys.at(-1)!);
      if (!this.host.falling(x, y, z)) return;
      if ((cuve.water.get(col.keys[0]!) ?? 0) > 0) {
        inflow += FILL_RATE;
        feeders.add(i);
      } else falls.add(i);
    });
    // Une colonne debout, restée d'une chute ou d'une source coupée (un bloc ou plus au-dessus de ses voisines), revient à leur niveau.
    const standing = new Map<number, number>();
    cuve.columns.forEach((col, i) => {
      // Sous un bloc de canal au milieu d'une colonne, l'eau n'est pas debout.
      if (feeders.has(i) || falls.has(i) || col.keys.length < 2 || col.ys.at(-1)! - col.floor >= col.keys.length) return;
      let near = -Infinity;
      // Une voisine pleine jusqu'à un surplomb est noyée : c'est la surface de la cuve qui compte.
      for (const c of col.near) if (c >= 0) near = Math.max(near, top[c]!, top[c]! < roof[c]! ? -Infinity : this.surface(cuve).height);
      const base = Math.max(FLUID_LEVELS * col.floor, near);
      if (near === -Infinity || top[i]! < base + FLUID_LEVELS) return;
      standing.set(i, Math.min(base + SLOPE, Math.max(cuve.limit, FLUID_LEVELS * col.floor)));
    });
    for (const [i, height] of standing) top[i] = height;
    // La colonne d'une chute monte au-dessus de la surface : elle ne la mesure pas.
    const highest = top.reduce((most, height, i) => (wet[i] && !feeders.has(i) ? Math.max(most, height) : most), -Infinity);
    const entries = new Set(feeders);
    const inlets = new Set<Opening>();
    for (const opening of cuve.openings) {
      const fed = opening.cells.some((cell) => {
        if (!cell.hole || this.byCell.has(cell.beyond) || this.behind.has(cell.beyond)) return false;
        const [x, y, z] = decode(cell.key);
        return this.host.inflow(x, y, z);
      });
      if (!fed) continue;
      inlets.add(opening);
      inflow += FILL_RATE;
      for (const c of opening.adjacent) entries.add(c);
    }
    return { cuve, top, wet, highest, roof, feeders, falls, standing, inflow, linked: 0, entries, sinks: new Set(), drainTo: Infinity, out: 0, cap: cuve.limit, inlets, rank: Infinity, held: false };
  }

  /** Vrai si la colonne n'est faite que d'un trou vers une autre cuve : deux cuves semblables n'en ont pas forcément autant. */
  private inThroat(cuve: Cuve, column: number): boolean {
    return cuve.columns[column]!.keys.every((key) => this.throats.has(key));
  }

  private full(s: State): boolean {
    return s.top.every((height, i) => height >= Math.min(s.cuve.limit, s.roof[i]!) || this.inThroat(s.cuve, i));
  }

  /** Surface la plus haute devant des colonnes. Une colonne pleine jusqu'à un surplomb est noyée : la surface est celle de la cuve. */
  private reach(s: State, columns: Iterable<number>): number {
    let best = -Infinity;
    for (const c of columns) if (s.wet[c]) best = Math.max(best, s.top[c]! < s.roof[c]! ? s.top[c]! : this.surface(s.cuve).height);
    return best;
  }

  private links(states: Map<Cuve, State>): Link[] {
    const out: Link[] = [];
    const seen = new Set<number>();
    for (const cuve of [...this.cuves].sort((a, b) => a.id - b.id)) {
      // Une liaison par ouverture : les vitesses de plusieurs trous s'additionnent.
      for (const opening of cuve.openings) {
        const across = new Map<Cuve, Link>();
        for (const cell of opening.cells) {
          const stone = this.behind.get(cell.beyond);
          const other = stone?.cuve ?? this.byCell.get(cell.beyond);
          // Une cuve trouvée pendant le battement attend le suivant.
          if (!other || other === cuve || !states.has(other) || !states.has(cuve) || seen.has(cell.key)) continue;
          seen.add(cell.key);
          let link = across.get(other);
          if (!link) across.set(other, (link = { from: states.get(cuve)!, to: states.get(other)!, near: opening.adjacent, far: new Set(), cells: [] }));
          const [x, , z] = decode(cell.beyond);
          link.far.add(stone?.column ?? column(other, x, z));
          link.cells.push(stone ? { ...cell, hole: false, stone: true, y: Math.max(cell.y, stone.y) } : cell);
        }
        for (const link of across.values()) {
          // Une ouverture d'un seul tenant : avec un passage libre des deux côtés, elle ne fuit pas en plus à travers la pierre.
          if (link.cells.some((cell) => cell.hole)) link.cells = link.cells.filter((cell) => !cell.stone);
          out.push(link);
        }
      }
    }
    return out;
  }

  /**
   * La hauteur qu'aurait l'eau de la cuve à plat, et le volume sous une hauteur, d'après les cases libres réelles de chaque couche (les blocs
   * posés dedans en prennent), sans les trous vers d'autres cuves.
   */
  private surface(cuve: Cuve): NonNullable<Cuve["surface"]> {
    if (cuve.surface) return cuve.surface;
    if (!cuve.free) {
      cuve.free = new Map();
      cuve.narrow = [];
      for (const c of listOf(cuve)) {
        if (this.throats.has(c.key)) cuve.narrow.push(c.key);
        else cuve.free.set(c.y, (cuve.free.get(c.y) ?? 0) + 1);
      }
    }
    const free = cuve.free;
    const under = (height: number): number => {
      let sum = 0;
      for (const [y, count] of free) sum += count * clamp(height - FLUID_LEVELS * y);
      return sum;
    };
    let volume = cuve.volume;
    for (const key of cuve.narrow!) volume -= cuve.water.get(key)!;
    const height = heightFor(under, volume, FLUID_LEVELS * Math.min(...cuve.columns.map((col) => col.floor)), FLUID_LEVELS * cuve.rim);
    // Cases libres de la couche où arrive l'eau ; celle du dessous quand la cuve est pleine.
    const layer = Math.floor(height / FLUID_LEVELS);
    const area = free.get(layer) ?? free.get(layer - 1) ?? 1;
    return (cuve.surface = { height, volume, under, area });
  }

  /**
   * Apports des cuves amont, rang par rang depuis celles qui ont une source. Tous s'additionnent, comme toutes les pertes : chaque trou de chaque
   * amont, et chaque bloc naturel.
   */
  private feed(states: State[], links: Link[]): void {
    const around = new Map<State, [State, Link][]>();
    for (const link of links) {
      for (const [a, b] of [[link.from, link.to], [link.to, link.from]] as const) {
        const list = around.get(a);
        if (list) list.push([b, link]);
        else around.set(a, [[b, link]]);
      }
    }
    const order = states.filter((s) => s.inflow > 0);
    for (const s of order) s.rank = 0;
    for (let i = 0; i < order.length; i++) {
      for (const [other] of around.get(order[i]!) ?? []) {
        if (other.rank !== Infinity) continue;
        other.rank = order[i]!.rank + 1;
        order.push(other);
      }
    }
    const water = new Map<State, number>();
    /** L'eau passe de `up` à `s` : d'un rang au suivant ou, à rang égal, de la plus haute à la plus basse. */
    const onto = (up: State, s: State, link: Link): boolean => {
      if (s.rank !== up.rank) return s.rank === up.rank + 1;
      const [upSide, side] = link.from === up ? [link.near, link.far] : [link.far, link.near];
      const [a, b] = [this.reach(up, upSide), this.reach(s, side)];
      // Deux cuves pleines s'alimentent encore : sinon celle qui perd de l'eau baisserait puis remonterait sans fin.
      return a > b || (a === b && this.full(up) && this.full(s));
    };
    const room = (s: State, level: number) => s.top.some((height, i) => height < Math.min(level, s.roof[i]!));
    /**
     * `s` prend l'eau d'un bloc naturel si elle a la place de monter ou, à la hauteur de l'amont et sans source, si elle la fait suivre : à défaut
     * elle la redonnerait par le partage, pour la reprendre au battement suivant.
     */
    const relays = (up: State, s: State, link: Link, level: number): boolean =>
      s.inflow === 0 && s.rank > up.rank && level >= this.reach(s, link.from === up ? link.far : link.near) - SLOPE && leaks(s) > 0;
    /** Nombre de blocs naturels par lesquels la cuve fuit vers d'autres. */
    const leaks = (up: State): number =>
      around.get(up)!.filter(([other, link]) => {
        const stone = link.cells.filter((c) => !c.hole);
        if (stone.length === 0 || !onto(up, other, link)) return false;
        const level = this.reach(up, link.from === up ? link.near : link.far);
        return level >= Math.min(...stone.map((c) => this.sill(link.from.cuve, link.near, c.y))) && (room(other, level) || relays(up, other, link, level));
      }).length;
    const relaying = new Set<State>();
    const lost = new Map<State, number>();
    /** Ce que la cuve perd vers l'extérieur. */
    const outward = (s: State): number => {
      let known = lost.get(s);
      if (known === undefined) {
        const probe = { ...s, out: 0, drainTo: Infinity, sinks: new Set<number>() };
        this.drains(probe, new Map());
        lost.set(s, (known = probe.out));
      }
      return known;
    };
    /** Ce qu'une ouverture de `link` apporte de `up` à `s`, et ce qu'elle retire à l'amont ; null si l'eau ne l'atteint pas. */
    const passing = (up: State, s: State, link: Link): Passing | null => {
      const [upSide, side] = link.from === up ? [link.near, link.far] : [link.far, link.near];
      const level = this.reach(up, upSide);
      const sills = (hole: boolean) => link.cells.filter((c) => c.hole === hole).map((c) => this.sill(link.from.cuve, link.near, c.y));
      const full = this.full(up);
      const open = sills(true);
      const leak = sills(false);
      const hole = open.length > 0 && level > Math.min(...open) ? (full ? FILL_RATE : (up.inflow + up.linked) / 2) : 0;
      // Par un bloc naturel : jusqu'à l'égalité des niveaux, et l'amont descend vers la fuite. Il se cumule avec le trou.
      let rate = 0;
      const relay = leak.length > 0 && !room(s, level) && relays(up, s, link, level);
      if (leak.length > 0 && level >= Math.min(...leak) && (relay || room(s, level))) {
        // Pleine et alimentée, elle partage ce qui lui reste entre ses fuites, sans quoi elle se viderait puis se remplirait sans fin.
        const onward = Math.max(1, leaks(up));
        const all = (full || relaying.has(up)) && up.inflow + up.linked > 0;
        const share = all ? (up.inflow + up.linked - outward(up)) / onward : -Infinity;
        if (!all) rate = LEAK_RATE / 2;
        // Sans source à elle, une cuve qui fait suivre ne donne pas plus qu'elle ne reçoit.
        else rate = Math.min(LEAK_RATE, up.inflow > 0 ? Math.max(LEAK_RATE / 2, share) : Math.max(0, share));
        // Sans source à elle, une cuve pas encore pleine ne perd que la moitié de ce qu'elle reçoit : sinon elle ne se remplirait jamais.
        if (!all && up.inflow === 0) rate = Math.min(rate, up.linked / (2 * onward));
        if (relay) {
          // Elle n'en prend que ce qu'elle pourra faire suivre : le reste serait perdu.
          rate = Math.min(rate, Math.max(0, (LEAK_RATE * leaks(s) * this.surface(s.cuve).area) / this.surface(up.cuve).area - s.linked));
          if (rate > 0) relaying.add(s);
        }
      }
      if (hole === 0 && rate === 0) return null;
      // Par un bloc naturel, le volume est conservé : compté sur les cases libres réelles des deux cuves.
      return { hole, leak: rate > 0 ? (rate * this.surface(up.cuve).area) / this.surface(s.cuve).area : 0, loss: rate, water: level, side };
    };
    const lose = (up: State, link: Link, loss: number): void => {
      if (loss <= 0) return;
      up.out += loss;
      up.drainTo = Math.min(up.drainTo, ...link.cells.filter((c) => !c.hole).map((c) => this.sill(link.from.cuve, link.near, c.y)));
      for (const c of link.from === up ? link.near : link.far) up.sinks.add(c);
    };
    /** Vrai si, en remontant sa chaîne de `steps` rangs, une cuve amont pleine se trouve. */
    const ready = new Map<string, boolean>();
    const fullUpstream = (s: State, steps: number): boolean => {
      if (steps === 0) return this.full(s);
      const id = `${s.cuve.id},${steps}`;
      let known = ready.get(id);
      if (known === undefined) ready.set(id, (known = (around.get(s) ?? []).some(([up]) => up.rank === s.rank - 1 && fullUpstream(up, steps - 1))));
      return known;
    };
    const apply = (up: State, s: State, link: Link, through: Passing): void => {
      s.linked += through.hole + through.leak;
      lose(up, link, through.loss);
      water.set(s, Math.max(water.get(s) ?? -Infinity, through.water));
      for (const c of through.side) s.entries.add(c);
    };
    const gain = (up: State, s: State, link: Link): void => {
      const through = up.inflow + up.linked > 0 ? passing(up, s, link) : null;
      if (through) apply(up, s, link, through);
    };
    // Dans l'ordre des rangs : l'apport d'un amont est connu avant qu'il n'alimente la suite.
    for (const s of order) {
      s.held = s.inflow === 0 && around.get(s)!.some(([up, link]) => {
        if (up.rank !== s.rank - 1 || !(up.held || up.inflow + up.linked > 0)) return false;
        const [upSide, side] = link.from === up ? [link.near, link.far] : [link.far, link.near];
        const level = this.reach(up, upSide);
        return level >= this.reach(s, side) - SLOPE && level > Math.min(...link.cells.map((c) => this.sill(link.from.cuve, link.near, c.y)));
      });
      // Le rang n + 5 démarre dès qu'une cuve de rang n de sa chaîne est pleine ; les autres ne le retiennent pas.
      if (s.rank === 0 || (s.rank >= RANKS && !fullUpstream(s, RANKS))) continue;
      for (const [up, link] of around.get(s) ?? []) if (up.rank === s.rank - 1) gain(up, s, link);
    }
    // Entre cuves de même rang : tout se calcule sur les apports d'avant, puis s'applique, pour que l'ordre des cuves ne change rien.
    const across: [State, State, Link, Passing][] = [];
    for (const link of links) {
      if (link.from.rank !== link.to.rank || link.from.rank === Infinity) continue;
      for (const [up, s] of [[link.from, link.to], [link.to, link.from]] as const) {
        const through = up.inflow + up.linked > 0 && onto(up, s, link) ? passing(up, s, link) : null;
        if (through) across.push([up, s, link, through]);
      }
    }
    for (const [up, s, link, through] of across) apply(up, s, link, through);
    // Un amont à un rien du bord ne plafonne pas : la pente vers une fuite l'y laisse, et l'aval ne serait jamais plein.
    for (const [s, height] of water) if (s.inflow === 0 && height > -Infinity && height < s.cuve.limit - SLOPE) s.cap = Math.min(s.cap, height);
  }

  /** Ouvertures vers l'extérieur que l'eau atteint ; renvoie leurs écoulements. */
  private drains(s: State, out: Map<number, Outflow>): void {
    const fed = s.inflow + s.linked > 0;
    for (const opening of s.cuve.openings) {
      if (s.inlets.has(opening)) continue;
      // Contre un bloc naturel qui ne mène à aucune case libre, rien ne passe.
      let outside = opening.cells.filter((cell) => !this.byCell.has(cell.beyond) && !this.behind.has(cell.beyond) && !this.walled(cell.key, cell.beyond));
      if (outside.some((cell) => cell.hole)) outside = outside.filter((cell) => !cell.stone);
      const water = this.reach(s, opening.adjacent);
      const passes = (cell: Opening["cells"][number]) => {
        const sill = this.sill(s.cuve, opening.adjacent, cell.y);
        if (fed) return opening.notch ? water > sill : water >= sill;
        // Sans alimentation : au fond, toute eau sort ; plus haut, seule compte la hauteur à plat, la pente vers un trou plus bas ne fait rien passer.
        return cell.y <= s.cuve.columns[opening.adjacent.values().next().value!]!.floor ? s.highest > sill : s.cuve.volume > volumeUnder(s.cuve, sill);
      };
      for (const hole of [true, false]) {
        const active = outside.filter((cell) => cell.hole === hole && passes(cell));
        if (active.length === 0) continue;
        const sills = active.map((cell) => this.sill(s.cuve, opening.adjacent, cell.y));
        const lowest = Math.min(...sills);
        s.out += hole ? HOLE_RATE : LEAK_RATE;
        s.drainTo = Math.min(s.drainTo, lowest);
        for (const c of opening.adjacent) s.sinks.add(c);
        // Dehors : les cases du trou noyées, ou le pied de la face extérieure du bloc qui fuit.
        active.forEach((cell, i) => {
          if (sills[i]! > Math.max(water, lowest)) return;
          const at = hole || cell.dir < 0 ? (hole ? cell.key : cell.beyond) : cell.beyond;
          if (!hole && sills[i] !== lowest) return;
          const [x, y, z] = decode(at);
          if (this.host.nature(x, y, z) !== "sol") out.set(at, { x, y, z, level: hole ? FLUID_LEVELS : LEAK_LEVEL });
        });
      }
    }
  }

  private set(cuve: Cuve, key: number, level: number): boolean {
    const old = cuve.water.get(key)!;
    if (old === level) return false;
    this.note(cuve, key, old, level);
    this.writes.set(key, level);
    return true;
  }

  private note(cuve: Cuve, key: number, old: number, level: number): void {
    cuve.water.set(key, level);
    cuve.volume += level - old;
    cuve.measure = undefined;
    cuve.surface = undefined;
    cuve.flat = false;
    cuve.touched = this.tick;
  }

  /** Part entière de ce que la cuve gagne ou perd ce battement. */
  private whole(cuve: Cuve, amount: number): number {
    const total = cuve.carry + amount;
    const n = Math.floor(total);
    cuve.carry = total - n;
    return n;
  }

  /** La surface monte de 6 par apport, depuis les arrivées d'eau. Vrai tant qu'elle peut encore monter. */
  private rise(s: State, amount: number): boolean {
    const { cuve, top, wet, roof } = s;
    const room = (height: number, i: number) => height < Math.min(s.cap, roof[i]!);
    if (!top.some(room)) return false;
    const d = distances(cuve, s.entries);
    if (s.inflow === 0) return this.fill(s, amount, d);
    const nappe = this.sheet(s, d);
    let target: (i: number) => number;
    if (nappe !== null) target = (i) => (d[i]! <= nappe.reach ? nappe.height - SLOPE * d[i]! : -Infinity);
    else {
      const n = this.whole(cuve, amount);
      if (n === 0) return true;
      let low = Infinity;
      let high = -Infinity;
      top.forEach((height, i) => {
        if (!wet[i] || s.feeders.has(i)) return;
        if (room(height, i)) low = Math.min(low, height + SLOPE * d[i]!);
        high = Math.max(high, height + SLOPE * d[i]!);
      });
      if (high === -Infinity) high = Math.max(...[...s.entries].map((i) => top[i]!));
      const height = (low === Infinity ? high : low) + n;
      target = (i) => height - SLOPE * d[i]!;
    }
    let changed = false;
    cuve.columns.forEach((col, i) => {
      const height = Math.min(s.cap, target(i));
      // Sous la surface actuelle, tout est plein : rien à y ajouter.
      if (height <= top[i]!) return;
      col.keys.forEach((key, n) => {
        const level = clamp(height - FLUID_LEVELS * col.ys[n]!);
        const now = level > 0 ? cuve.water.get(key) : undefined;
        if (now !== undefined && level > now) changed = this.set(cuve, key, level) || changed;
      });
    });
    return changed;
  }

  /** Cuve remplie par d'autres cuves : elle gagne le volume de `amount` seizièmes de hauteur, et la surface penche depuis les entrées. */
  private fill(s: State, amount: number, d: number[]): boolean {
    const { cuve } = s;
    const n = this.whole(cuve, amount);
    if (n === 0) return true;
    const cells = listOf(cuve).map((c) => ({
      key: c.key,
      base: FLUID_LEVELS * c.y + SLOPE * d[c.column]!,
      top: clamp(s.cap - FLUID_LEVELS * c.y),
      now: cuve.water.get(c.key)!,
      inside: !this.throats.has(c.key),
    }));
    const at = (c: (typeof cells)[number], height: number) => Math.max(c.now, Math.min(c.top, clamp(height - c.base)));
    const under = (height: number) => cells.reduce((sum, c) => sum + (c.inside ? at(c, height) : 0), 0);
    const flat = this.surface(cuve);
    const goal = flat.volume + flat.under(flat.height + n) - flat.under(flat.height);
    const high = FLUID_LEVELS * (cuve.rim + 1) + SLOPE * cuve.columns.length;
    const height = goal >= under(high) ? high : heightFor(under, goal, FLUID_LEVELS * Math.min(...cuve.columns.map((col) => col.floor)), high);
    let rest = height === high ? 0 : goal - under(height);
    let changed = false;
    for (const c of cells) {
      let level = at(c, height);
      if (rest > 0 && c.inside && at(c, height + 1) > level) {
        level++;
        rest--;
      }
      if (level > c.now) changed = this.set(cuve, c.key, level) || changed;
    }
    return changed;
  }

  /** Tant que le front de la source n'a touché aucun mur dans un axe, l'eau s'étale en nappe, d'une case par battement ; sinon null. */
  private sheet(s: State, d: number[]): { height: number; reach: number } | null {
    if (s.feeders.size === 0 || s.linked > 0 || s.inlets.size > 0) return null;
    let front = SHEET_REACH;
    for (const feeder of s.feeders) {
      for (let dir = 0; dir < 4; dir++) {
        let n = 0;
        for (let c = s.cuve.columns[feeder]!.near[dir]!; c >= 0 && n < front; c = s.cuve.columns[c]!.near[dir]!) n++;
        front = Math.min(front, n);
      }
    }
    const height = FLUID_LEVELS * (s.cuve.columns[s.feeders.values().next().value!]!.floor + 1);
    let reach = 0;
    for (let i = 0; i < d.length; i++) {
      if (!s.wet[i] || s.feeders.has(i)) continue;
      if (s.top[i]! > height - SLOPE * d[i]!) return null;
      reach = Math.max(reach, d[i]!);
    }
    return reach < front ? { height, reach: reach + 1 } : null;
  }

  /**
   * La cuve perd le volume de `amount` seizièmes de hauteur, la surface penchant vers les ouvertures sans passer sous leur bas. Le volume, et non la seule
   * surface : l'eau qui arrive d'une voisine ne freine pas la vidange.
   */
  private drain(s: State, amount: number): boolean {
    const { cuve } = s;
    const d = distances(cuve, s.sinks);
    // La chute d'en dehors reste debout ; la colonne d'une source descend avec les autres.
    const sourced = this.measure(cuve).sourced;
    const n = this.whole(cuve, amount);
    const cells = listOf(cuve)
      .filter((c) => !s.falls.has(c.column) && !(s.feeders.has(c.column) && sourced[c.column] === 0))
      .map((c) => {
        const now = cuve.water.get(c.key)!;
        return { key: c.key, base: FLUID_LEVELS * c.y + SLOPE * d[c.column]!, keep: Math.min(now, clamp(s.drainTo - FLUID_LEVELS * c.y)), now, inside: !this.throats.has(c.key) };
      });
    if (n === 0) return cells.some((c) => c.now > c.keep);
    const at = (c: (typeof cells)[number], height: number) => Math.min(c.now, Math.max(c.keep, clamp(height - c.base)));
    const under = (height: number) => cells.reduce((sum, c) => sum + (c.inside ? at(c, height) : 0), 0);
    const flat = this.surface(cuve);
    // Depuis la hauteur arrondie au-dessus : un reste d'un seizième sur une couche entamée sort aussi.
    const goal = flat.under(flat.height + (flat.under(flat.height) < flat.volume ? 1 : 0) - n);
    const low = FLUID_LEVELS * Math.min(...cuve.columns.map((col) => col.floor));
    const done = goal <= under(low);
    const height = done ? low : heightFor(under, goal, low, FLUID_LEVELS * (cuve.rim + 1) + SLOPE * cuve.columns.length);
    let rest = done ? 0 : goal - under(height);
    let changed = false;
    for (const c of cells) {
      let level = at(c, height);
      if (rest > 0 && c.inside && at(c, height + 1) > level) {
        level++;
        rest--;
      }
      if (level < c.now) changed = this.set(cuve, c.key, level) || changed;
    }
    return changed;
  }

  /** Écrit les colonnes debout à leur nouvelle hauteur. */
  private trim(s: State): boolean {
    let changed = false;
    for (const [i, height] of s.standing) {
      for (const key of s.cuve.columns[i]!.keys) {
        const now = s.cuve.water.get(key);
        const most = clamp(height - FLUID_LEVELS * decode(key)[1]);
        if (now !== undefined && now > most) changed = this.set(s.cuve, key, most) || changed;
      }
    }
    return changed;
  }

  /** Sans source : ce que chaque ouverture entre deux cuves fait passer de la plus haute à l'autre, jusqu'au même niveau. */
  private share(links: Link[], states: State[]): { volumes: Map<State, number>; offsets: Map<State, number[]> } {
    const volumes = new Map(states.map((s) => [s, s.cuve.volume]));
    /** Colonnes d'où l'eau de chaque cuve part, et par où elle arrive, toutes liaisons confondues. */
    const ways = new Map<State, [Set<number>, Set<number>]>();
    const way = (s: State, side: 0 | 1, columns: Iterable<number>): void => {
      let known = ways.get(s);
      if (!known) ways.set(s, (known = [new Set(), new Set()]));
      for (const c of columns) known[side].add(c);
    };
    for (const link of links) {
      // Partage visé, toujours calculé dans le même ordre : le reste en seizièmes ne revient jamais en arrière.
      const [a, b] = [link.from, link.to].sort((u, v) => u.cuve.id - v.cuve.id) as [State, State];
      const total = volumes.get(a)! + volumes.get(b)!;
      const under = (h: number) => volumeUnder(a.cuve, h) + volumeUnder(b.cuve, h);
      const low = FLUID_LEVELS * Math.min(decode(a.cuve.id)[1], decode(b.cuve.id)[1]);
      const height = heightFor(under, total, low, FLUID_LEVELS * Math.max(a.cuve.rim, b.cuve.rim));
      const [va, vb] = [volumeUnder(a.cuve, height), volumeUnder(b.cuve, height)];
      const [da, db] = [volumeUnder(a.cuve, height + 1) - va, volumeUnder(b.cuve, height + 1) - vb];
      const goal = va + (da + db > 0 ? Math.floor(((total - va - vb) * da) / (da + db)) : 0);
      const [u, v] = volumes.get(a)! > goal ? [a, b] : [b, a];
      if (u.inflow + u.linked > 0) continue;
      const [from, to] = [volumes.get(u)!, volumes.get(v)!];
      const holes = link.cells.filter((c) => c.hole);
      // Par un bloc naturel, ce qu'une cuve tenue donnerait lui reviendrait aussitôt, pour repartir au battement suivant.
      if (u.held && holes.length === 0) continue;
      // D'une cuve à l'autre rien ne reste au fond : l'eau peut toute passer dans une cuve plus basse.
      const sill = FLUID_LEVELS * Math.min(...(holes.length > 0 ? holes : link.cells).map((c) => decode(c.key)[1]));
      const full = (s: State) => volumeUnder(s.cuve, s.cuve.limit);
      const kept = Math.max(u === a ? goal : total - goal, volumeUnder(u.cuve, sill), total - full(v));
      const rate = holes.length > 0 ? HOLE_RATE : from >= full(u) ? LEAK_RATE : LEAK_RATE / 2;
      const q = Math.min(from - kept, Math.round(rate * this.surface(u.cuve).area));
      if (q <= 0) continue;
      volumes.set(u, from - q);
      volumes.set(v, to + q);
      // La surface penche vers le trou d'où l'eau part, et depuis celui où elle arrive.
      const [near, far] = u === link.from ? [link.near, link.far] : [link.far, link.near];
      way(u, 0, near);
      way(v, 1, far);
    }
    const offsets = new Map<State, number[]>();
    for (const [s, [from, to]] of ways) {
      const [away, into] = [distances(s.cuve, from), distances(s.cuve, to)];
      offsets.set(s, away.map((d, i) => SLOPE * ((to.size > 0 ? into[i]! : 0) - (from.size > 0 ? d : 0))));
    }
    return { volumes, offsets };
  }

  /** Amène chaque case vers son niveau pour ce volume, 6 seizièmes à la fois, sans rien perdre ni créer. */
  private move(cuve: Cuve, total: number, offset: number[]): boolean {
    const target = layout(cuve, total, offset);
    const net = total - cuve.volume;
    const room = (rate: number, sign: 1 | -1) => [...target].reduce((sum, [key, level]) => sum + Math.max(0, Math.min(rate, sign * (level - cuve.water.get(key)!))), 0);
    let rate = FILL_RATE;
    if (room(rate, 1) < net || room(rate, -1) < -net) rate = FLUID_LEVELS;
    let into = Math.min(room(rate, 1), room(rate, -1) + net);
    let away = into - net;
    const order = [...target.keys()].sort((a, b) => a - b);
    const changes: [number, number][] = [];
    for (const key of order) {
      const now = cuve.water.get(key)!;
      const n = Math.min(into, rate, target.get(key)! - now);
      if (n <= 0) continue;
      into -= n;
      changes.push([key, now + n]);
    }
    for (const key of order.reverse()) {
      const now = cuve.water.get(key)!;
      const n = Math.min(away, rate, now - target.get(key)!);
      if (n <= 0) continue;
      away -= n;
      changes.push([key, now - n]);
    }
    for (const [key, level] of changes) this.set(cuve, key, level);
    return changes.length > 0;
  }

  /** Un battement de bilan ; sans `apply`, seuls les écoulements sont relevés. `only` : les cuves à changer. */
  private *balance(apply: boolean, only?: ReadonlySet<Cuve>): Generator<number, Result> {
    const byCuve = new Map<Cuve, State>();
    for (const cuve of this.cuves) {
      // Une mesure gardée ne coûte presque rien.
      const cost = cuve.measure ? cuve.columns.length : cuve.cells.size;
      byCuve.set(cuve, this.read(cuve));
      yield cost;
    }
    const states = [...byCuve.values()];
    const moved = new Set<Cuve>();
    if (apply && !this.early) {
      for (const s of states) {
        if ((!only || only.has(s.cuve)) && this.trim(s)) moved.add(s.cuve);
      }
    }
    const links = this.links(byCuve);
    this.feed(states, links);
    const out = new Map<number, Outflow>();
    for (const s of states) this.drains(s, out);
    if (!apply) return { moved: [], out };
    const active = (s: State) => !only || only.has(s.cuve);
    for (const s of states) {
      if (!active(s)) continue;
      const net = s.inflow + s.linked - s.out;
      if (net > 0 && this.rise(s, net)) moved.add(s.cuve);
      else if (net < 0 && !this.early && this.drain(s, -net)) moved.add(s.cuve);
      if (net !== 0) yield s.cuve.cells.size;
    }
    // Une cuve sans apport ni vidange se répartit avec ses voisines et revient à plat.
    const { volumes, offsets } = this.share(links, states);
    for (const s of states) {
      if (!active(s) || s.inflow + s.linked > 0 || s.cuve.water.size === 0 || s.falls.size > 0) continue;
      const received = volumes.get(s)! - s.cuve.volume;
      if (received === 0 && (s.out > 0 || s.held || s.cuve.flat || s.cuve.volume === 0)) continue;
      const slope = offsets.get(s);
      if (this.move(s.cuve, volumes.get(s)!, slope ?? [])) moved.add(s.cuve);
      else s.cuve.flat = !slope;
      yield s.cuve.cells.size;
    }
    return { moved: [...moved], out };
  }

  private isNear(cuve: Cuve, viewers: readonly Viewer[]): boolean {
    const [minX, maxX, minY, maxY, minZ, maxZ] = cuve.box;
    const axis = (v: number, min: number, max: number) => Math.max(0, Math.abs(nearest((min + max) / 2 - v, this.period)) - (max - min) / 2);
    return viewers.some((v) => axis(v[0], minX, maxX) <= FLUID_RANGE && axis(v[2], minZ, maxZ) <= FLUID_RANGE && v[1] >= minY - FLUID_RANGE && v[1] <= maxY + FLUID_RANGE);
  }
}
