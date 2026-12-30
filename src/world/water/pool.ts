/**
 * Cuves (forme : voir `cuve.ts`), menées par un bilan de chacune, en volume : des seizièmes d'un seul bloc par battement, répartis sur toute la
 * cuve, qui se remplit et se vide d'autant plus lentement qu'elle est grande. +6 par source ou chute, et les fuites de
 * `leakRate` : par un trou 3, 6 quand la cuve qui fuit est pleine ; par un bloc naturel 1, puis 2. Vers le bas (par un plancher), 6 et 2 en tout
 * temps. Un seul bilan par cuve : sources et chutes, plus les faces qui entrent, moins celles qui sortent, sans minimum ni plafond : une cuve pleine
 * qui sort plus qu'elle ne reçoit redescend, et repasse au taux « pas pleine ». Ce qu'une cuve donne à sa voisine lui est retiré, et par une paroi
 * le flux s'arrête à niveaux égaux. Une pleine ne reçoit rien d'une autre par leur paroi, sauf à compenser ce qu'elle perd ; sans source, les cuves se répartissent l'eau. Des cases vides entre deux cuves superposées sont des
 * fuites vers l'extérieur : l'eau ne fait alors que tomber. La surface penche de 2/16 par case depuis l'arrivée de l'eau, ou vers l'ouverture, et
 * revient à plat au repos. Une hauteur d'eau est comptée en seizièmes depuis y = 0, et se relit dans les blocs.
 */
import { FLUID_LEVELS } from "../blocks";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import { FLUID_RANGE, type Viewer } from "../fluids";
import { nearest } from "../topology";
import { CUVE_DEPTH, CUVE_SIDE, findShape, SEARCH_SLICE, type Box, type Found, type Holes, type ShapeCells, type Throat } from "./cuve";
import { REACH } from "./sheet";

export const FILL_RATE = 6;
/** Fuites d'une cuve pleine ; pas encore pleine, la moitié, sauf vers le bas. */
export const HOLE_RATE = 6;
export const LEAK_RATE = 2;
/** Niveau du filet d'une fuite : 4 contre le bloc, puis 2. */
export const LEAK_LEVEL = 4;
/**
 * Vitesse des cuves : part des battements où leur bilan s'applique, de 0 à 1 (1 : à chaque battement). Les taux et les seuils restent ceux d'un
 * battement ; apports, transferts et pertes ralentissent ensemble. Les chutes, la nappe et le canal dehors gardent leur vitesse. Sous 0,25, plus
 * d'une seconde sépare deux bilans : le rendu (`glideFor`) ne lisse plus la surface.
 */
export const CUVE_SPEED = 1;
/** Pente de la surface en mouvement, par case. */
const SLOPE = 2;
/** Cases de recherche, et cases écrites, par pas. */
export const POOL_STEP = 768;
const WRITES_PER_STEP = 2048;
export const CUVES_MAX = 512;
const MISSES_MAX = 256;
/** Battements calculés d'affilée au plus pour les cuves loin des joueurs. */
const FAR_BEATS = 64;
/**
 * Coût (en cases lues) des bilans enchaînés au plus par battement. Sans cette borne, un grand réseau qui coule sans cesse (source et fuite)
 * enchaînait des bilans à chaque pas, sans jamais s'arrêter : le jeu tombait à quelques images par seconde. Un réseau dont un seul bilan dépasse
 * la borne suit donc la même cadence que près des joueurs.
 */
export const FAR_COST = 8192;
/** Coût minimal d'une cuve dans un bilan : relier et vidanger coûtent même quand sa mesure est gardée. */
const CUVE_COST = 64;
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
  /** Cases libérées d'un bloc et pas encore remplies ; `settled` en retire une. */
  gaps(): Iterable<number>;
  settled(key: number): void;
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
  drips: Drips;
}

/** Eau qui sort d'une cuve : la case d'où elle tombe, son taux, et vrai si c'est par un trou. */
type Pouring = [from: number, rate: number, hole: boolean];

/** Cases d'une chute dessinée entre deux cuves, et le niveau qu'elle y montre : un affichage, qui ne compte dans le volume d'aucune. */
type Drips = Map<number, number>;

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

interface Pour {
  volume: number;
  at: number;
  from: number;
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
  /** Cases par où son trop-plein est sorti la dernière fois. */
  ring?: number[];
  /** Fractions de seizième en attente. */
  carry: number;
  /** Volume (seizièmes de case) tombé d'une cuve du dessus et pas encore versé, la case où il arrive et le trou d'où il tombe. */
  pour?: Pour;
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
  /** Apport de ce qui est tombé d'une cuve du dessus. */
  poured: number;
  /** Part de `out` passée à d'autres cuves, et fuites vers l'extérieur avant la borne du bilan : par les côtés, et par le plancher. */
  sent: number;
  side: number;
  floor: number;
}

const leakRate = (hole: boolean, strong: boolean): number => (hole ? HOLE_RATE : LEAK_RATE) / (strong ? 1 : 2);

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
  side: Set<number>;
}

const column = (cuve: Cuve, x: number, z: number): number => cuve.columnOf.get(keyOf(x, 0, z)) ?? -1;
const clamp = (level: number): number => Math.max(0, Math.min(FLUID_LEVELS, level));

/**
 * Distance de chaque colonne aux plus proches de `from`, à vol d'oiseau et au pas de la pente : les fronts sont arrondis, sans les triangles d'une
 * distance en pas. Le parcours de colonne en colonne garde les obstacles contournés ; chacune retient sa colonne de départ. 0 si hors d'atteinte.
 */
export function distances(cuve: Pick<Cuve, "columns">, from: Iterable<number>, period = 0): number[] {
  const count = cuve.columns.length;
  const out = new Array<number>(count).fill(Infinity);
  const steps = new Array<number>(count).fill(Infinity);
  const origin = new Array<number>(count);
  const at = cuve.columns.map((col) => decode(col.keys[0]!));
  const queue = [...from];
  for (const c of queue) {
    out[c] = steps[c] = 0;
    origin[c] = c;
  }
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]!;
    const [ox, , oz] = at[origin[current]!]!;
    for (const next of cuve.columns[current]!.near) {
      if (next < 0 || steps[next]! <= steps[current]!) continue;
      if (steps[next] === Infinity) {
        steps[next] = steps[current]! + 1;
        queue.push(next);
      }
      const [x, , z] = at[next]!;
      const far = Math.round(SLOPE * Math.hypot(nearest(x - ox, period), nearest(z - oz, period))) / SLOPE;
      if (far < out[next]!) {
        out[next] = far;
        origin[next] = origin[current]!;
      }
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
  /** Coût du bilan en cours, et ce qu'il reste à enchaîner pendant ce battement. */
  private cost = 0;
  private farCost = 0;
  /** Le battement en cours a commencé avant la fin d'une recherche : il ne touche pas aux écoulements, pas tous connus. */
  private early = false;
  /** Un bloc a changé depuis le chargement : l'eau n'est plus forcément celle d'un monde au repos qu'on relit. */
  private edited = false;
  private out = new Map<number, Outflow>();
  /**
   * Source posée en hauteur → volume que sa chute a déjà versé, à retenir sur son débit. Comme l'eau tombée et pas encore versée (`pours`, sous la
   * case où elle arrive), il n'est pas gardé par la cuve, qu'un bloc changé fait relire.
   */
  private readonly debts = new Map<number, number>();
  private readonly pours = new Map<number, Pour>();
  private drips: Drips = new Map();
  /** Période du monde (tore), 0 sinon. */
  period = 0;

  /** Battements depuis le début, pour savoir depuis quand une cuve est au repos. */
  private tick = 0;
  /** Temps accumulé vers le prochain bilan appliqué ; au repos, le suivant part aussitôt. */
  private clock: number;
  /** Cases de couches non closes déjà parcourues. */
  private readonly sky = new Set<number>();

  /** Fraction de seizième que chaque transfert entre cuves n'a pas encore passée. */
  private readonly carried = new Map<number, number>();

  constructor(private readonly host: PoolHost, private readonly holesMode: Holes = "reunis", private readonly max = CUVES_MAX, private readonly speed = CUVE_SPEED) {
    this.clock = 1 - speed;
  }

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
    return this.byCell.has(key) || this.drips.has(key);
  }

  /** Vrai si la case montre une chute entre deux cuves : rien d'autre ne la change. */
  dripping(key: number): boolean {
    return this.drips.has(key);
  }

  /** Vrai si la case est celle d'une cuve sous une autre : ce qui en tombe est versé par le bilan, pas par la chute. */
  hung(key: number): boolean {
    const top = this.topOf(key);
    return !!top && this.cuveAbove(...top);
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
    if (cuve.pour) {
      const [x, y, z] = decode(cuve.pour.at);
      this.pours.set(keyOf(x, y - 1, z), cuve.pour);
    }
    for (const key of this.drips.keys()) if (cuve.cells.has(key)) this.undrip(key);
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
    // La case montre une chute : son contenu n'est pas l'eau de la cuve.
    if (this.drips.has(key)) return;
    const [x, y, z] = decode(key);
    const cuve = this.byCell.get(key);
    const old = cuve?.water.get(key);
    if (cuve && old !== undefined && old !== level) {
      // Une écriture du dehors sous une source de la cuve est sa chute : son eau est prise sur le débit de la source, pas en plus.
      const source = level > old ? this.sourceAbove(cuve, key) : undefined;
      if (source !== undefined) this.debts.set(source, (this.debts.get(source) ?? 0) + level - old);
      this.note(cuve, key, old, level);
    }
    if (cuve || this.throats.has(key) || (this.host.contains(y - 1) && this.byCell.has(keyOf(x, y - 1, z)))) this.moving = true;
  }

  /** Bloc changé : les cuves qui l'ont lu sont relues, et les recherches sans résultat oubliées. */
  changed(x: number, y: number, z: number): void {
    this.waiting = undefined;
    this.sky.clear();
    this.edited = true;
    for (const key of this.drips.keys()) this.undrip(key);
    const at = this.host.canon(x, z);
    if (at && this.debts.has(keyOf(at.x, y, at.z)) && !this.host.source(at.x, y, at.z)) {
      // Le battement en cours compte encore la source : il se termine d'abord.
      this.farBeats = 0;
      while (this.work) this.advance(Infinity);
      this.forfeit(keyOf(at.x, y, at.z));
    }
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

  /**
   * La source d'une chute pas entièrement remboursée est retirée : le reste est dû par une autre source de sa cuve, sinon repris, à la chute
   * d'abord, puis au plus haut de la cuve.
   */
  private forfeit(source: number): void {
    let owed = this.debts.get(source)!;
    this.debts.delete(source);
    const cuve = this.byCell.get(source);
    const other = cuve && [...cuve.sources].find((key) => key !== source && this.host.source(...decode(key)));
    if (other !== undefined) {
      this.debts.set(other, (this.debts.get(other) ?? 0) + owed);
      return;
    }
    const [x, y, z] = decode(source);
    const keys: number[] = [];
    for (let cy = y - 1; this.host.contains(cy) && !this.host.canal(x, cy, z) && this.host.nature(x, cy, z) === "vide"; cy--) keys.push(keyOf(x, cy, z));
    if (cuve) keys.push(...[...cuve.water.keys()].sort((a, b) => decode(b)[1] - decode(a)[1]));
    for (const key of keys) {
      if (owed <= 0) break;
      const now = cuve?.water.get(key) ?? this.writes.get(key) ?? this.host.level(...decode(key));
      const taken = Math.min(now, owed);
      if (taken === 0) continue;
      owed -= taken;
      if (cuve?.water.has(key)) this.set(cuve, key, now - taken);
      else this.writes.set(key, now - taken);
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
    } else if (!this.moving) {
      this.clock = 1 - this.speed;
      return;
    }
    this.clock += this.speed;
    if (this.clock < 1) return;
    this.clock -= 1;
    this.early = only !== undefined;
    this.far = viewers && !only ? this.remote(viewers) : new Set();
    this.farBeats = only ? 0 : FAR_BEATS;
    this.farCost = FAR_COST;
    this.cost = this.cuves.length * CUVE_COST;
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
        this.cost += next.value;
        continue;
      }
      const { moved, out, drips } = next.value;
      this.work = undefined;
      if (!this.early) {
        this.moving = moved.length > 0;
        this.publish(out);
        this.show(drips);
      }
      // Le suivant est supposé coûter autant que celui-ci : il n'est lancé que s'il tient dans ce qui reste du battement.
      if (--this.farBeats > 0 && budget > 0 && this.cost <= this.farCost && moved.some((cuve) => this.far.has(cuve))) {
        this.farCost -= this.cost;
        this.cost = this.cuves.length * CUVE_COST;
        this.work = this.balance(true, this.far);
      }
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
      this.host.write(key, Math.max(level, this.drips.get(key) ?? 0));
    }
  }

  /** Remplace les chutes montrées : les cases quittées reprennent l'eau de leur cuve, ou se vident. */
  private show(drips: Drips): void {
    for (const key of this.drips.keys()) if (!drips.has(key)) this.undrip(key);
    for (const [key, level] of drips) {
      if (this.drips.get(key) === level) continue;
      this.drips.set(key, level);
      this.writes.set(key, this.byCell.get(key)?.water.get(key) ?? 0);
    }
  }

  private undrip(key: number): void {
    this.drips.delete(key);
    const water = this.byCell.get(key)?.water.get(key);
    if (water !== undefined) this.writes.set(key, water);
    // Hors des cuves, l'eau dehors décide : sous de l'eau, la case reste pleine sans s'éteindre un instant.
    else this.host.wake(key);
  }

  /**
   * Ajoute la chute qui descend de la couche `top` jusqu'à l'eau, à travers le vide et la cuve du dessous.
   */
  private fall(drips: Drips, from: number, top: number, level: number): void {
    const [x, , z] = decode(from);
    for (let y = top; this.host.contains(y) && !this.host.canal(x, y, z) && this.host.nature(x, y, z) !== "sol"; y--) {
      const key = keyOf(x, y, z);
      const cuve = this.byCell.get(key);
      if (cuve) {
        const water = cuve.water.get(key);
        if (water === undefined || water >= (y === top ? FLUID_LEVELS : level)) return;
      }
      // La case de départ est pleine : un filet sans eau au-dessus ne serait dessiné qu'à plat, et la chute ne se verrait pas.
      drips.set(key, Math.max(y === top ? FLUID_LEVELS : level, drips.get(key) ?? 0));
    }
  }

  /** Eau passée par un plancher, de la cuve du haut à celle du bas : sa chute se voit. */
  private trickle(drips: Drips, up: State, s: State, link: Link): void {
    if (decode(up.cuve.id)[1] <= decode(s.cuve.id)[1]) return;
    const cell = link.cells.find((c) => c.dir < 0);
    if (cell) this.fall(drips, cell.key, decode(cell.key)[1] - (cell.hole ? 0 : 1), cell.hole ? FLUID_LEVELS : LEAK_LEVEL);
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
      } else beyond = keyOf(x, t.dir === -2 ? y + 1 : y - 1, z);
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
    for (const [key, pour] of this.pours) {
      if (!cuve.cells.has(key)) continue;
      this.pours.delete(key);
      cuve.pour = { ...pour, volume: pour.volume + (cuve.pour?.volume ?? 0) };
    }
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
          // Le trou d'un plancher commun n'est à aucune des deux : il changerait le fond de celle du dessus.
          if (!other || other === cuve || !cell.hole || cell.dir < 0) continue;
          const owner = cell.dir === 0 || cell.dir === 3 ? other : cuve;
          if (!this.byCell.has(cell.key)) this.addCell(owner, cell.key);
        }
      }
    }
  }

  /** Hauteur à partir de laquelle l'eau passe par une case d'ouverture à la couche y. Au fond, par le plancher ou une paroi, tout sort, sans reste. */
  private sill(cuve: Cuve, adjacent: ReadonlySet<number>, y: number): number {
    const floor = cuve.columns[adjacent.values().next().value!]!.floor;
    return FLUID_LEVELS * Math.max(y, floor);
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

  /** Sans `apply`, l'eau tombée d'une cuve du dessus reste à verser. */
  private read(cuve: Cuve, apply: boolean): State {
    const { wet, roof, sourced, top: measured } = this.measure(cuve);
    const top = [...measured];
    const feeders = new Set<number>();
    const falls = new Set<number>();
    let inflow = 0;
    cuve.columns.forEach((col, i) => {
      if (sourced[i]! > 0) {
        // La chute d'une source en hauteur n'est pas encore au fond : la cuve l'attend, comme une chute du dehors.
        if (this.pouring(cuve, col)) {
          falls.add(i);
          return;
        }
        inflow += FILL_RATE * sourced[i]!;
        feeders.add(i);
        return;
      }
      if ((cuve.water.get(col.keys.at(-1)!) ?? 0) === 0) return;
      const [x, y, z] = decode(col.keys.at(-1)!);
      // Par le plancher d'une cuve posée dessus, l'eau est déjà comptée par l'ouverture entre les deux.
      if (this.cuveAbove(x, y, z)) return;
      // Son trop-plein s'étale aussi au-dessus d'elle : il ne la remplit pas, ni ne s'entretient.
      if (cuve.ring?.some((key) => this.out.has(key))) return;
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
    // La chute d'une source posée en hauteur ne mesure pas la surface : sa colonne s'arrête à la hauteur des voisines.
    for (const i of feeders) {
      const col = cuve.columns[i]!;
      if (cuve.sources.size === 0 || !col.keys.some((key, n) => n > 0 && cuve.sources.has(key))) continue;
      const near = col.near.reduce((most, c) => (c >= 0 ? Math.max(most, top[c]!) : most), -Infinity);
      if (near > -Infinity) top[i] = Math.min(top[i]!, near);
    }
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
    let poured = 0;
    const pour = cuve.pour;
    if (pour) {
      const [x, y, z] = decode(pour.at);
      // Comme pour la chute d'une source, la cuve ne compte l'eau qu'à son arrivée ; la chute retirée, ce qui reste tombe quand même.
      if (this.host.level(x, y, z) > 0 || !this.out.has(pour.from)) {
        poured = pour.volume;
        if (apply) cuve.pour = undefined;
        entries.add(column(cuve, x, z));
      }
    }
    return { cuve, top, wet, highest, roof, feeders, falls, standing, inflow, linked: poured, entries, sinks: new Set(), drainTo: Infinity, out: 0, cap: cuve.limit, inlets, rank: Infinity, held: false, poured, sent: 0, side: 0, floor: 0 };
  }

  /** Vrai si une cuve est au-dessus de la case, sans rien de solide entre les deux que son fond : ce qui en tombe est compté à part. */
  private cuveAbove(x: number, y: number, z: number): boolean {
    for (let cy = y + 1; this.host.contains(cy) && !this.host.canal(x, cy, z); cy++) {
      const key = keyOf(x, cy, z);
      if (this.byCell.has(key)) return true;
      if (this.host.nature(x, cy, z) === "sol" && !this.throats.has(key)) return false;
    }
    return false;
  }

  /** La cuve où tombe l'eau sortie en `from`, et la case juste au-dessus d'elle. */
  private below(from: number): { cuve: Cuve; at: number } | undefined {
    const [x, y, z] = decode(from);
    for (let cy = y; this.host.contains(cy) && !this.host.canal(x, cy, z) && this.host.nature(x, cy, z) !== "sol"; cy--) {
      // Une recherche partie d'au-dessus de la cuve la trouve sans que la case en soit : une case plus bas la donnera.
      this.at(x, cy, z);
      const cuve = this.byCell.get(keyOf(x, cy, z));
      if (cuve) return { cuve, at: keyOf(x, cy + 1, z) };
    }
    return undefined;
  }

  /** Verse à la cuve du dessous ce qui est sorti de `s` pendant le battement, sans rien créer. */
  private spill(s: State, before: number, pours: Pouring[], drips: Drips): Cuve[] {
    const out: Cuve[] = [];
    if (pours.length === 0) return out;
    const supply = s.inflow + s.linked;
    const volume = supply >= s.out ? s.out - s.sent : Math.max(0, supply - s.sent) + Math.max(0, before - s.cuve.volume);
    // Ce que chaque ouverture aurait pris : les parts de ce qui est sorti dehors.
    const asked = s.side + s.floor;
    for (const [from, rate, hole] of pours) {
      const target = this.below(from);
      if (!target || target.cuve === s.cuve || volume <= 0) continue;
      // La chute se voit, à travers le vide et la cuve du dessous jusqu'à son eau, qu'elle en prenne ou non.
      this.fall(drips, from, decode(from)[1], hole ? FLUID_LEVELS : LEAK_LEVEL);
      // Pleine, elle n'en prend pas plus : le reste est perdu, et le réseau peut se reposer.
      if (target.cuve.volume >= volumeUnder(target.cuve, target.cuve.limit)) continue;
      const held = target.cuve.pour?.volume ?? 0;
      target.cuve.pour = { volume: held + Math.floor((volume * rate) / asked + 1e-6), at: target.at, from };
      out.push(target.cuve);
    }
    return out;
  }

  /**
   * Une cuve pleine coiffée d'un plancher, ouverte sur les côtés au-dessus de ses parois : ce qui arrive en trop sort par ces cases vides.
   * Chaque couche jusqu'au plancher porte au moins un bloc : séparée par une couche de vide, une cuve ne déborde pas.
   */
  private overflow(cuve: Cuve, out: Map<number, Outflow>): void {
    const y = cuve.rim;
    /** Colonnes sous un plancher de canal : la plupart, un trou n'en est pas une. */
    let covered = 0;
    let floor = Infinity;
    for (const col of cuve.columns) {
      const [x, , z] = decode(col.keys[0]!);
      let cy = y;
      while (this.host.contains(cy) && cy < y + CUVE_DEPTH && !this.host.canal(x, cy, z) && this.host.nature(x, cy, z) !== "sol") cy++;
      if (!this.host.contains(cy) || !this.host.canal(x, cy, z)) continue;
      covered++;
      floor = Math.min(floor, cy);
    }
    if (2 * covered <= cuve.columns.length) return;
    for (let cy = y; cy < floor; cy++) {
      const blocked = cuve.columns.some((col) => {
        const [x, , z] = decode(col.keys[0]!);
        return HORIZONTAL.some(([dx, dz]) => {
          const c = this.host.canon(x + dx, z + dz);
          return !!c && column(cuve, c.x, c.z) < 0 && (this.host.canal(c.x, cy, c.z) || this.host.nature(c.x, cy, c.z) === "sol");
        });
      });
      if (!blocked) return;
    }
    cuve.ring = [];
    for (const col of cuve.columns) {
      const [x, , z] = decode(col.keys[0]!);
      for (const [dx, dz] of HORIZONTAL) {
        const c = this.host.canon(x + dx, z + dz);
        if (!c || column(cuve, c.x, c.z) >= 0 || this.host.canal(c.x, y, c.z) || this.host.nature(c.x, y, c.z) === "sol" || !this.host.canal(c.x, y - 1, c.z)) continue;
        const key = keyOf(c.x, y, c.z);
        cuve.ring.push(key);
        out.set(key, { x: c.x, y, z: c.z, level: LEAK_LEVEL });
      }
    }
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
   * amont, et chaque bloc naturel. Une cuve pleine plus loin des sources alimente aussi les cuves plus proches, sauf si son eau ne lui vient que
   * de celle qu'elle alimenterait : son eau ne lui reviendrait pas en plus.
   */
  private feed(states: State[], links: Link[], drips: Drips): void {
    const around = new Map<State, [State, Link][]>();
    for (const link of links) {
      for (const [a, b] of [[link.from, link.to], [link.to, link.from]] as const) {
        const list = around.get(a);
        if (list) list.push([b, link]);
        else around.set(a, [[b, link]]);
      }
    }
    const order = states.filter((s) => s.inflow > 0 || s.poured > 0);
    for (const s of order) s.rank = 0;
    for (let i = 0; i < order.length; i++) {
      for (const [other] of around.get(order[i]!) ?? []) {
        if (other.rank !== Infinity) continue;
        other.rank = order[i]!.rank + 1;
        order.push(other);
      }
    }
    /** Cuves d'un réseau qu'une source alimente. */
    const supplied = new Set(states.filter((s) => s.inflow > 0));
    for (const s of supplied) for (const [other] of around.get(s) ?? []) supplied.add(other);
    /** Une cuve donne ce qu'elle reçoit, et, dans un réseau à source, ce qu'elle contient. */
    const gives = (up: State): boolean => up.inflow + up.linked > 0 || (supplied.has(up) && up.cuve.volume > 0);
    /** Par une paroi, ce que l'eau de `up` a de plus haut que celle de `s`. */
    const drop = (up: State, s: State, link: Link): number => {
      const [a, b] = link.from === up ? [link.near, link.far] : [link.far, link.near];
      return this.reach(up, a) - this.reach(s, b);
    };
    const lateral = (link: Link): boolean => link.cells.every((c) => c.dir >= 0);
    /** Nettement plus haute, elle donne quel que soit son rang. */
    const downhill = (up: State, s: State, link: Link): boolean => lateral(link) && supplied.has(up) && !this.full(s) && drop(up, s, link) > 0;
    // Connues avant tout calcul : une cuve pleine plus loin doit savoir qu'elle pourra faire suivre en remontant.
    const upstream = this.upstream(order, around, downhill);
    const back = new Set(upstream.map(([, , link]) => link));
    /** L'eau passe de `up` à `s` : d'un rang au suivant, en remontant par `back` ou, à rang égal, depuis une pleine ou de la plus haute. */
    const onto = (up: State, s: State, link: Link): boolean => {
      if (brimming(up, s, link) || downhill(up, s, link)) return true;
      if (s.rank !== up.rank) return s.rank > up.rank || back.has(link);
      const [upSide, side] = link.from === up ? [link.near, link.far] : [link.far, link.near];
      const [a, b] = [this.reach(up, upSide), this.reach(s, side)];
      // Deux cuves pleines s'alimentent encore : sinon celle qui perd de l'eau baisserait puis remonterait sans fin.
      return a > b || (this.full(up) && (a === b || rising(up, link) || !this.full(s)));
    };
    /** Une pleine donne par une paroi à toute voisine qui ne l'est pas. */
    const brimming = (up: State, s: State, link: Link): boolean => lateral(link) && this.full(up) && !this.full(s);
    /** Vrai si `up` est sous le plancher commun : son eau ne monte par là qu'une fois pleine. */
    const rising = (up: State, link: Link): boolean => link.cells.every((c) => c.dir < 0 && c.y >= up.cuve.rim);
    /** Vrai si `up` est posée sur le plancher commun : son eau y descend comme dehors, et lui est retirée. */
    const falling = (up: State, s: State, link: Link): boolean => link.cells.every((c) => c.dir < 0) && decode(up.cuve.id)[1] > decode(s.cuve.id)[1];
    /** Hauteur que l'eau de `up`, à `level`, permet d'atteindre dans `s` : par un plancher, elle peut la remplir. */
    const head = (up: State, s: State, link: Link, level: number): number => (rising(up, link) || falling(up, s, link) ? s.cuve.limit : level);
    /** Vrai si l'eau de `up`, à `level`, passe par une des cases, trous ou blocs naturels. Alimentée, elle passe dès le bas de l'ouverture. */
    const reaches = (up: State, s: State, link: Link, hole: boolean, level: number): boolean => {
      const sills = link.cells.filter((c) => c.hole === hole).map((c) => this.across(up, link, c));
      if (sills.length === 0) return false;
      // Par un plancher, l'eau tombe même d'une cuve encore vide.
      if (falling(up, s, link)) return hole || level >= Math.min(...sills);
      if (rising(up, link)) return this.full(up) && level >= Math.min(...sills);
      return level >= Math.min(...sills);
    };
    const room = (s: State, level: number) => s.top.some((height, i) => height < Math.min(level, s.roof[i]!));
    /**
     * `s` prend une fuite de `up` sans avoir la place de monter si, à la hauteur de l'amont et sans source, elle en perd elle-même : sans quoi
     * une voisine pleine ne laisse rien passer.
     */
    const relays = (up: State, s: State, link: Link, level: number): boolean =>
      s.inflow === 0 && level >= this.reach(s, link.from === up ? link.far : link.near) - SLOPE && need(up, s, link) > 0;
    /** Ce que `s` perd elle-même : dehors et, plus loin des sources, sans quoi la recherche tournerait en rond, vers d'autres cuves. */
    const need = (up: State, s: State, link: Link): number => {
      // Ce qu'elle rendrait à `up` n'est pas un besoin : deux cuves ne s'échangent pas la même eau.
      const beyond = s.rank > up.rank ? outlets(s, up) : undefined;
      return (s.rank > up.rank || back.has(link) || beyond ? outward(s).out : 0) + (beyond ? beyond.needy + beyond.passing : 0);
    };
    /** Ce que la liaison prendrait à `up` si rien ne la bornait : par trou et par bloc naturel. */
    const rates = (up: State, s: State, link: Link, level: number): { hole: number; leak: number } => {
      const down = falling(up, s, link);
      const strong = down || this.full(up) || relaying.has(up);
      return {
        hole: reaches(up, s, link, true, level) ? leakRate(true, strong) : 0,
        leak: reaches(up, s, link, false, level) ? leakRate(false, strong) : 0,
      };
    };
    /**
     * Fuites de `up` vers d'autres cuves : par un plancher (`down`), vers celles qui en manquent (place à remplir, ou perte dehors à compenser) et
     * vers celles qui ne font que la faire suivre.
     */
    const outlets = (up: State, except?: State): { down: number; needy: number; passing: number; sill: number } => {
      const found = { down: 0, needy: 0, passing: 0, sill: Infinity };
      for (const [other, link] of around.get(up) ?? []) {
        if (other === except || !onto(up, other, link)) continue;
        const level = this.reach(up, link.from === up ? link.near : link.far);
        const { hole, leak } = rates(up, other, link, level);
        if (hole + leak === 0) continue;
        const height = head(up, other, link, level);
        const open = room(other, height);
        if (!open && !relays(up, other, link, height)) continue;
        found.sill = Math.min(found.sill, ...link.cells.map((c) => this.across(up, link, c)));
        if (falling(up, other, link)) found.down += hole + leak;
        else if (open || outward(other).out > 0) found.needy += hole + leak;
        else found.passing += hole + leak;
      }
      return found;
    };
    const relaying = new Set<State>();
    /** Fractions de seizième des transferts, par ouverture et par sens : retenues après la dernière passe seulement. */
    const fractions = new Map<number, number>();
    const lost = new Map<State, { out: number; drainTo: number }>();
    /** Ce que la cuve perd vers l'extérieur, et jusqu'où. */
    const outward = (s: State): { out: number; drainTo: number } => {
      let known = lost.get(s);
      if (known === undefined) {
        const probe = { ...s, out: 0, side: 0, floor: 0, drainTo: Infinity, sinks: new Set<number>() };
        this.drains(probe, new Map());
        lost.set(s, (known = { out: probe.out, drainTo: probe.drainTo }));
      }
      return known;
    };
    /** Part de chaque demande que `up` peut servir : ce qui tombe d'abord, puis les voisines qui en manquent, puis celles qui font suivre. */
    const shares = (up: State): { down: number; needy: number; passing: number } => {
      const found = outlets(up);
      const beyond = outward(up);
      const supply = up.inflow + up.linked;
      const full = this.full(up);
      const sill = Math.min(found.sill, beyond.drainTo);
      // Ce qu'elle contient au-dessus de l'ouverture part aussi.
      const stored = sill === Infinity ? 0 : Math.max(0, up.cuve.volume - volumeUnder(up.cuve, sill));
      const down = found.down > 0 ? Math.min(1, (supply + up.cuve.volume) / found.down) : 0;
      let left = supply + stored - found.down * down;
      const wanted = found.needy + beyond.out;
      const needy = wanted > 0 ? Math.max(0, Math.min(1, left / wanted)) : 0;
      const passing = found.passing > 0 ? Math.max(0, Math.min(1, (left - wanted) / found.passing)) : 0;
      return { down, needy, passing };
    };
    /**
     * Ce que `up` peut passer à `s` sans que les surfaces se croisent, apports et pertes dehors du battement comptés, partagé entre les voisines
     * de l'une et de l'autre. Vers le haut, seul l'excédent monte : la cuve du dessous reste pleine. Vers le bas, rien ne le borne.
     */
    const equalizing = (up: State, s: State, link: Link): number => {
      const net = up.inflow + up.linked - outward(up).out;
      if (rising(up, link)) return Math.max(0, net);
      if (!lateral(link)) return Infinity;
      // Pleine, elle donne à plein vers plus loin des sources : la place de l'aval et ce qu'il fait suivre bornent seuls, et un seizième
      // manquant au bout de la chaîne est comblé dans le battement. Jamais en remontant : les deux se le renverraient sans fin.
      if (s.rank > up.rank && this.full(up)) return Infinity;
      const [from, to] = [this.surface(up.cuve).area, this.surface(s.cuve).area];
      // Hauteurs des surfaces, fraction de la couche entamée comprise ; le battement ajoute à chacune son bilan, réparti sur sa surface.
      const depth = ({ height, volume, under, area }: NonNullable<Cuve["surface"]>): number => height + (volume - under(height)) / area;
      const gap = depth(this.surface(up.cuve)) - depth(this.surface(s.cuve)) + net / from - (s.inflow + s.poured - outward(s).out) / to;
      const faces = (of: State, higher: boolean) =>
        (around.get(of) ?? []).filter(([o, l]) => lateral(l) && (higher ? drop(o, of, l) > 0 : drop(of, o, l) >= 0 && !this.full(o))).length;
      const n = Math.max(1, faces(up, false), faces(s, true));
      // À moins d'un seizième l'une de l'autre, les surfaces sont égales : sans ce seuil, des miettes circulent sans fin.
      return gap < 1 ? 0 : (gap * from * to) / (n * from + to);
    };
    /** Ce qu'une ouverture de `link` apporte de `up` à `s`, et ce qu'elle retire à l'amont ; null si l'eau ne l'atteint pas. */
    const passing = (up: State, s: State, link: Link): Passing | null => {
      const [upSide, side] = link.from === up ? [link.near, link.far] : [link.far, link.near];
      const level = this.reach(up, upSide);
      const height = head(up, s, link, level);
      const wanted = rates(up, s, link, level);
      if (wanted.hole + wanted.leak === 0) return null;
      const open = room(s, height);
      if (!open && !relays(up, s, link, height)) return null;
      const share = shares(up);
      const factor = falling(up, s, link) ? share.down : open || outward(s).out > 0 ? share.needy : share.passing;
      // Elle ne prend que la place qu'elle a, et ce qu'elle pourra faire suivre : le reste serait perdu.
      const space = Math.max(0, volumeUnder(s.cuve, s.inflow > 0 ? s.cuve.limit : Math.min(s.cuve.limit, height)) - s.cuve.volume) + need(up, s, link);
      const due = Math.min((wanted.hole + wanted.leak) * factor, Math.max(0, space - s.linked), equalizing(up, s, link));
      if (due <= 0) return null;
      // L'amont perd et l'aval reçoit les mêmes seizièmes entiers ; la fraction attend, sur l'ouverture.
      const way = link.cells[0]!.key * 2 + (link.from === up ? 1 : 0);
      const owed = (this.carried.get(way) ?? 0) + due;
      const taken = Math.floor(owed + 1e-6);
      // Moins d'un seizième ce battement : rien ne passe encore, mais l'eau coule (la chute se voit).
      fractions.set(way, owed - taken);
      if (!open) relaying.add(s);
      const hole = (taken * wanted.hole) / (wanted.hole + wanted.leak);
      return { hole, leak: taken - hole, loss: taken, side };
    };
    /** Ce qui passe d'une cuve à l'autre : ce que l'amont perd et ce que l'aval reçoit, chacun dans sa hauteur. */
    let moves: [State, State, number, number][] = [];
    const lose = (up: State, link: Link, loss: number): void => {
      if (loss <= 0) return;
      up.out += loss;
      up.sent += loss;
      const stones = link.cells.filter((c) => !c.hole);
      up.drainTo = Math.min(up.drainTo, ...(stones.length > 0 ? stones : link.cells).map((c) => this.across(up, link, c)));
      for (const c of link.from === up ? link.near : link.far) up.sinks.add(c);
    };
    const apply = (up: State, s: State, link: Link, through: Passing): void => {
      s.linked += through.hole + through.leak;
      moves.push([up, s, through.loss, through.hole + through.leak]);
      lose(up, link, through.loss);
      this.trickle(drips, up, s, link);
      for (const c of through.side) s.entries.add(c);
    };
    const gain = (up: State, s: State, link: Link): void => {
      if (!gives(up)) return;
      const through = passing(up, s, link);
      if (through) apply(up, s, link, through);
      // Sous une cuve pleine, le trou du plancher reste en eau, même avant que le front du haut le rejoigne.
      else if (falling(up, s, link) && this.full(s)) this.trickle(drips, up, s, link);
    };
    const forward = (): void => {
      // Dans l'ordre des rangs : l'apport d'un amont est connu avant qu'il n'alimente la suite.
      for (const s of order) {
        s.held = s.inflow === 0 && (around.get(s) ?? []).some(([up, link]) => {
          if (up.rank !== s.rank - 1 || !(up.held || up.inflow + up.linked > 0)) return false;
          const [upSide, side] = link.from === up ? [link.near, link.far] : [link.far, link.near];
          const level = this.reach(up, upSide);
          return level >= this.reach(s, side) - SLOPE && level > Math.min(...link.cells.map((c) => this.sill(link.from.cuve, link.near, c.y)));
        });
        for (const [up, link] of around.get(s) ?? []) if (up.rank === s.rank - 1) gain(up, s, link);
      }
      // Entre cuves de même rang : tout se calcule sur les apports d'avant, puis s'applique, pour que l'ordre des cuves ne change rien.
      const across: [State, State, Link, Passing][] = [];
      for (const link of links) {
        if (link.from.rank !== link.to.rank || link.from.rank === Infinity) continue;
        for (const [up, s] of [[link.from, link.to], [link.to, link.from]] as const) {
          const through = gives(up) && onto(up, s, link) ? passing(up, s, link) : null;
          if (through) across.push([up, s, link, through]);
        }
      }
      for (const [up, s, link, through] of across) apply(up, s, link, through);
    };
    const entries = new Map(order.map((s) => [s, new Set(s.entries)]));
    forward();
    if (upstream.length > 0) {
      // Ce que les cuves plus loin apportent, mesuré sur la première passe ; puis tout se recompte avec, pour que la suite en profite.
      const found: [State, State, Link, Passing][] = [];
      let pending = upstream;
      // Une cuve qui n'a son eau que d'une autre plus loin attend que celle-ci soit comptée.
      for (let more = true; more; ) {
        more = false;
        pending = pending.filter(([up, s, link]) => {
          if (!gives(up)) return true;
          const through = passing(up, s, link);
          if (through) {
            apply(up, s, link, through);
            found.push([up, s, link, through]);
            more = true;
          }
          return false;
        });
      }
      for (const s of order) {
        Object.assign(s, { linked: s.poured, out: 0, sent: 0, drainTo: Infinity, sinks: new Set<number>(), entries: new Set(entries.get(s)), held: false });
      }
      for (const memory of [lost, relaying, fractions]) memory.clear();
      moves = [];
      for (const [up, s, link, through] of found) apply(up, s, link, through);
      forward();
    }
    // Ce qu'une cuve ne peut ni garder ni faire suivre reste à ses amonts : rien ne se perd en route. Des plus loin vers les sources.
    for (let i = order.length - 1; i >= 0; i--) {
      const s = order[i]!;
      const into = moves.filter((move) => move[1] === s);
      if (s.inflow > 0 || into.length === 0) continue;
      const room = Math.max(0, volumeUnder(s.cuve, s.cuve.limit) - s.cuve.volume);
      const gained = into.reduce((sum, move) => sum + move[3], 0);
      const surplus = Math.min(gained, s.linked - s.out - room);
      if (surplus <= 1e-9) continue;
      for (const [up, , , gain] of into) {
        const back = Math.min(gain, Math.ceil((surplus * gain) / gained - 1e-6));
        up.out -= back;
        up.sent -= back;
        s.linked -= back;
      }
    }
    for (const [way, fraction] of fractions) this.carried.set(way, fraction);
  }

  /**
   * Les ouvertures par lesquelles une cuve pleine alimente une voisine plus proche des sources : seulement si les sources l'atteignent aussi par
   * un chemin qui évite cette voisine, là où l'eau passe, et en ne remontant que depuis des cuves pleines.
   */
  private upstream(order: State[], around: Map<State, [State, Link][]>, downhill: (up: State, s: State, link: Link) => boolean): [State, State, Link][] {
    const full = new Set(order.filter((s) => this.full(s)));
    const back = order.map((s) => [s, (around.get(s) ?? []).filter(([up, link]) => up.rank > s.rank && (full.has(up) || downhill(up, s, link)))] as const).filter(([, higher]) => higher.length > 0);
    if (back.length === 0) return [];
    const passes = (up: State, link: Link): boolean => {
      const level = this.reach(up, link.from === up ? link.near : link.far);
      return link.cells.some((c) => {
        const rising = c.dir < 0 && c.y >= up.cuve.rim;
        return (!rising || full.has(up)) && level >= this.across(up, link, c) + (c.hole && !rising ? 1 : 0);
      });
    };
    /** Cuves vers lesquelles l'eau de chacune peut aller. */
    const next = new Map(order.map((up) => [up, (around.get(up) ?? []).filter(([to, link]) => (to.rank >= up.rank || full.has(up)) && passes(up, link)).map(([to]) => to)]));
    const out: [State, State, Link][] = [];
    for (const [s, higher] of back) {
      // Pas pleine, elle reçoit de toute voisine pleine par une paroi, même si sa seule eau passe par elle.
      const open = !this.full(s);
      // Un `Set` visite aussi ce qu'on lui ajoute pendant le parcours.
      const reached = new Set(order.filter((o) => o !== s && (o.inflow > 0 || o.poured > 0)));
      for (const up of reached) for (const to of next.get(up) ?? []) if (to !== s) reached.add(to);
      for (const [up, link] of higher) if (reached.has(up) || (open && link.cells.every((c) => c.dir >= 0)) || downhill(up, s, link)) out.push([up, s, link]);
    }
    return out;
  }

  /** `sill` d'une case entre deux cuves, vue de `up` : par une paroi, mesurée du même côté pour les deux sens. */
  private across(up: State, link: Link, cell: Opening["cells"][number]): number {
    if (cell.dir >= 0) return this.sill(link.from.cuve, link.near, cell.y);
    return this.sill(up.cuve, link.from === up ? link.near : link.far, cell.y);
  }

  /** Ouvertures vers l'extérieur que l'eau atteint ; renvoie leurs écoulements. */
  private drains(s: State, out: Map<number, Outflow>, pours?: Pouring[]): void {
    const fed = s.inflow + s.linked > 0;
    for (const opening of s.cuve.openings) {
      if (s.inlets.has(opening)) continue;
      // Contre un bloc naturel qui ne mène à aucune case libre, rien ne passe.
      // Par un trou du dessus qui ne mène à aucune cuve, rien ne monte.
      let outside = opening.cells.filter((cell) => cell.dir !== -2 && !this.byCell.has(cell.beyond) && !this.behind.has(cell.beyond) && !this.walled(cell.key, cell.beyond));
      if (outside.some((cell) => cell.hole)) outside = outside.filter((cell) => !cell.stone);
      const water = this.reach(s, opening.adjacent);
      const passes = (cell: Opening["cells"][number]) => {
        const sill = this.sill(s.cuve, opening.adjacent, cell.y);
        if (fed) return opening.notch ? water > sill : water >= sill;
        // Sans alimentation : au fond, toute eau sort ; plus haut, seule compte la hauteur à plat, la pente vers un trou plus bas ne fait rien passer.
        return cell.y <= s.cuve.columns[opening.adjacent.values().next().value!]!.floor ? s.highest > sill : s.cuve.volume > volumeUnder(s.cuve, sill);
      };
      for (const hole of [true, false]) {
        // Un trou d'un plancher qui verse dans une cuve du dessous y verse même à sec.
        const above = hole && fed && outside.some((cell) => cell.hole && cell.dir === -1 && this.below(cell.key) !== undefined);
        const active = outside.filter((cell) => cell.hole === hole && (passes(cell) || (above && cell.dir === -1)));
        if (active.length === 0) continue;
        const sills = active.map((cell) => this.sill(s.cuve, opening.adjacent, cell.y));
        const lowest = Math.min(...sills);
        const down = active.some((cell) => cell.dir === -1);
        const rate = leakRate(hole, down || this.full(s));
        s.out += rate;
        if (down) s.floor += rate;
        else s.side += rate;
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
        // Une ouverture verse par une de ses cases, une seule fois.
        const first = active.find((_, i) => sills[i]! <= Math.max(water, lowest));
        if (first) pours?.push([hole ? first.key : first.beyond, rate, hole]);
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

  /** Vrai tant que l'eau n'est pas arrivée au pied de la chute qui part de la plus basse source de la colonne. */
  private pouring(cuve: Cuve, col: Column): boolean {
    const n = col.keys.findIndex((key) => cuve.sources.has(key));
    let foot = n;
    while (foot > 0 && col.ys[foot - 1] === col.ys[foot]! - 1) foot--;
    return foot < n && (cuve.water.get(col.keys[foot]!) ?? 0) === 0;
  }

  /** Première source de la cuve au-dessus de la case, dans sa colonne. */
  private sourceAbove(cuve: Cuve, key: number): number | undefined {
    if (cuve.sources.size === 0) return undefined;
    const [x, , z] = decode(key);
    return cuve.columns[column(cuve, x, z)]!.keys.find((k) => k > key && cuve.sources.has(k));
  }

  /** Vrai si la case est le filet qui tombe d'une source : sous elle, et sans eau autour à sa couche. La vidange ne le reprend pas. */
  private trickling(cuve: Cuve, key: number): boolean {
    if (this.sourceAbove(cuve, key) === undefined) return false;
    const [x, y, z] = decode(key);
    return !HORIZONTAL.some(([dx, dz]) => {
      const c = this.host.canon(x + dx, z + dz);
      return !!c && (cuve.water.get(keyOf(c.x, y, c.z)) ?? 0) > 0;
    });
  }

  private note(cuve: Cuve, key: number, old: number, level: number): void {
    cuve.water.set(key, level);
    cuve.volume += level - old;
    cuve.measure = undefined;
    cuve.surface = undefined;
    cuve.flat = false;
    cuve.touched = this.tick;
  }

  /** Part entière de ce que la cuve gagne (positif) ou perd ; la fraction, signée par ce compte, attend le battement suivant : rien ne se crée. */
  private whole(cuve: Cuve, amount: number): number {
    const total = cuve.carry + amount;
    // Les miettes de calcul ne décalent pas d'un seizième.
    const n = Math.floor(total + 1e-6);
    cuve.carry = total - n;
    return n;
  }

  /**
   * La cuve gagne `amount` seizièmes d'un bloc, et la surface penche depuis les arrivées d'eau : rien n'y est créé, et aucune case n'y baisse.
   * Vrai tant qu'elle peut encore monter.
   */
  private rise(s: State, amount: number): boolean {
    const { cuve, top, roof } = s;
    if (!top.some((height, i) => height < Math.min(s.cap, roof[i]!))) return false;
    const n = this.whole(cuve, amount);
    if (n === 0) return true;
    const d = distances(cuve, s.entries, this.period);
    // Le reste va aux cases les plus basses de la pente, donc les plus proches de l'arrivée d'abord.
    const cells = listOf(cuve)
      .map((c) => ({ key: c.key, base: FLUID_LEVELS * c.y + SLOPE * d[c.column]!, top: clamp(s.cap - FLUID_LEVELS * c.y), now: cuve.water.get(c.key)! }))
      .sort((a, b) => a.base - b.base);
    const at = (c: (typeof cells)[number], height: number) => Math.max(c.now, Math.min(c.top, clamp(height - c.base)));
    const under = (height: number) => cells.reduce((sum, c) => sum + at(c, height), 0);
    const goal = cuve.volume + n;
    const low = FLUID_LEVELS * Math.min(...cuve.columns.map((col) => col.floor));
    const high = FLUID_LEVELS * (cuve.rim + 1) + SLOPE * cuve.columns.length;
    const height = goal >= under(high) ? high : heightFor(under, goal, low, high);
    let rest = height === high ? 0 : goal - under(height);
    let changed = false;
    for (const c of cells) {
      let level = at(c, height);
      if (rest > 0 && at(c, height + 1) > level) {
        level++;
        rest--;
      }
      if (level > c.now) changed = this.set(cuve, c.key, level) || changed;
    }
    return changed;
  }

  /**
   * La cuve perd `amount` seizièmes d'un bloc, la surface penchant vers les ouvertures sans passer sous leur bas. Le volume, et non la seule
   * surface : l'eau qui arrive d'une voisine ne freine pas la vidange.
   */
  private drain(s: State, amount: number): boolean {
    const { cuve } = s;
    const d = distances(cuve, s.sinks, this.period);
    // La chute d'en dehors reste debout ; la colonne d'une source descend avec les autres.
    const sourced = this.measure(cuve).sourced;
    const n = -this.whole(cuve, -amount);
    // Le reste reste sur les cases les plus hautes de la pente, les plus loin des ouvertures : d'un battement à l'autre, aucune ne remonte.
    const cells = listOf(cuve)
      .filter((c) => !s.falls.has(c.column) && !(s.feeders.has(c.column) && sourced[c.column] === 0) && !this.trickling(cuve, c.key))
      .map((c) => {
        const now = cuve.water.get(c.key)!;
        return { key: c.key, base: FLUID_LEVELS * c.y + SLOPE * d[c.column]!, keep: Math.min(now, clamp(s.drainTo - FLUID_LEVELS * c.y)), now };
      })
      .sort((a, b) => b.base - a.base);
    if (n === 0) return cells.some((c) => c.now > c.keep);
    const at = (c: (typeof cells)[number], height: number) => Math.min(c.now, Math.max(c.keep, clamp(height - c.base)));
    const under = (height: number) => cells.reduce((sum, c) => sum + at(c, height), 0);
    const goal = cells.reduce((sum, c) => sum + c.now, 0) - n;
    const low = FLUID_LEVELS * Math.min(...cuve.columns.map((col) => col.floor));
    const done = goal <= under(low);
    const height = done ? low : heightFor(under, goal, low, FLUID_LEVELS * (cuve.rim + 1) + SLOPE * cuve.columns.length);
    let rest = done ? 0 : goal - under(height);
    let changed = false;
    for (const c of cells) {
      let level = at(c, height);
      if (rest > 0 && at(c, height + 1) > level) {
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

  /**
   * Cuves où un bloc retiré a laissé un creux : une case sous de l'eau, ou bien plus basse qu'une voisine. Les ouvertures suivent leurs propres
   * règles.
   */
  private holed(): Set<Cuve> {
    const out = new Set<Cuve>();
    for (const key of this.host.gaps()) {
      const cuve = this.byCell.get(key);
      const level = cuve?.water.get(key);
      if (!cuve || level === undefined || this.throats.has(key)) continue;
      const [x, y, z] = decode(key);
      const beside = HORIZONTAL.some(([dx, dz]) => {
        const c = this.host.canon(x + dx, z + dz);
        if (!c) return false;
        const next = keyOf(c.x, y, c.z);
        return (cuve.sources.has(next) ? FLUID_LEVELS : (cuve.water.get(next) ?? 0)) > level + SLOPE;
      });
      const above = cuve.columns[column(cuve, x, z)]!.keys.some((k) => k > key && (cuve.water.get(k) ?? 0) > 0);
      if (level < FLUID_LEVELS && (beside || above)) out.add(cuve);
      else this.host.settled(key);
    }
    return out;
  }

  /** Sans source : ce que chaque ouverture entre deux cuves fait passer de la plus haute à l'autre, jusqu'au même niveau. */
  private share(links: Link[], states: State[], drips: Drips): { volumes: Map<State, number>; offsets: Map<State, number[]>; sourced: Set<State> } {
    const volumes = new Map(states.map((s) => [s, s.cuve.volume]));
    /** Colonnes d'où l'eau de chaque cuve part, et par où elle arrive, toutes liaisons confondues. */
    const ways = new Map<State, [Set<number>, Set<number>]>();
    const way = (s: State, side: 0 | 1, columns: Iterable<number>): void => {
      let known = ways.get(s);
      if (!known) ways.set(s, (known = [new Set(), new Set()]));
      for (const c of columns) known[side].add(c);
    };
    // Un réseau qu'une source alimente ne se partage pas : ses cuves, servies par à-coups, iraient et viendraient.
    const sourced = new Set(states.filter((s) => s.inflow > 0));
    for (const s of sourced) {
      for (const link of links) {
        const other = link.from === s ? link.to : link.to === s ? link.from : undefined;
        if (other) sourced.add(other);
      }
    }
    for (const link of links) {
      if (sourced.has(link.from)) continue;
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
      // Une cuve alimentée ne prend rien par ce partage : ce que sa voisine lui donnerait serait perdu.
      if (u.inflow + u.linked > 0 || v.inflow + v.linked > 0) continue;
      const [from, to] = [volumes.get(u)!, volumes.get(v)!];
      const holes = link.cells.filter((c) => c.hole);
      // Par un bloc naturel, ce qu'une cuve tenue donnerait lui reviendrait aussitôt, pour repartir au battement suivant.
      if (u.held && holes.length === 0) continue;
      // D'une cuve à l'autre rien ne reste au fond : l'eau peut toute passer dans une cuve plus basse.
      const sill = FLUID_LEVELS * Math.min(...(holes.length > 0 ? holes : link.cells).map((c) => decode(c.key)[1]));
      const full = (s: State) => volumeUnder(s.cuve, s.cuve.limit);
      const kept = Math.max(u === a ? goal : total - goal, volumeUnder(u.cuve, sill), total - full(v));
      const rate = leakRate(holes.length > 0, from >= full(u) || link.cells.every((c) => c.dir === -1));
      const q = Math.min(from - kept, rate);
      if (q <= 0) continue;
      volumes.set(u, from - q);
      volumes.set(v, to + q);
      this.trickle(drips, u, v, link);
      // La surface penche vers le trou d'où l'eau part, et depuis celui où elle arrive.
      const [near, far] = u === link.from ? [link.near, link.far] : [link.far, link.near];
      way(u, 0, near);
      way(v, 1, far);
    }
    const offsets = new Map<State, number[]>();
    for (const [s, [from, to]] of ways) {
      const [away, into] = [distances(s.cuve, from, this.period), distances(s.cuve, to, this.period)];
      offsets.set(s, away.map((d, i) => SLOPE * ((to.size > 0 ? into[i]! : 0) - (from.size > 0 ? d : 0))));
    }
    return { volumes, offsets, sourced };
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
      // Une cuve que ce bilan ne change pas garde ce qui lui tombe dessus, pour le prochain qui la changera.
      byCuve.set(cuve, this.read(cuve, apply && (!only || only.has(cuve))));
      yield cost;
    }
    const states = [...byCuve.values()];
    const moved = new Set<Cuve>();
    if (apply && !this.early) {
      for (const s of states) {
        if ((!only || only.has(s.cuve)) && this.trim(s)) moved.add(s.cuve);
      }
    }
    // Rien ne passe d'une cuve que ce bilan change à une autre : ce qui est donné est reçu.
    const links = this.links(only ? new Map([...byCuve].filter(([cuve]) => only.has(cuve))) : byCuve);
    const drips: Drips = new Map();
    this.feed(states, links, drips);
    const out = new Map<number, Outflow>();
    const pours = new Map<State, Pouring[]>();
    for (const s of states) {
      const list: Pouring[] = [];
      this.drains(s, out, list);
      // Amortissement : pleine, elle perdrait plus qu'elle ne reçoit, et moins dès la case du dessous, au taux « pas pleine » : sa surface
      // battrait d'un battement à l'autre. Elle reste au bord et ne sort que ce qu'elle reçoit, soit la moyenne de ces deux bilans.
      const supply = s.inflow + s.linked;
      if (s.out > supply && (s.out - s.floor) / 2 + s.floor < supply && this.full(s)) s.out = Math.max(s.sent, supply);
      pours.set(s, list);
      // Ce qui tombe dans une cuve pleine ressort par ses côtés ouverts, tant que celle du haut verse.
      for (const [from] of list) {
        const target = this.below(from);
        if (target && target.cuve !== s.cuve && target.cuve.volume >= volumeUnder(target.cuve, target.cuve.limit)) this.overflow(target.cuve, out);
      }
      // Ce qui tombe d'une cuve du dessus est rendu à son arrivée (`spill`) : sa fin ne doit pas laisser de fuite derrière elle.
      if (this.full(s) && s.inflow + s.linked - s.poured > s.out) this.overflow(s.cuve, out);
    }
    if (!apply) return { moved: [], out, drips };
    const active = (s: State) => !only || only.has(s.cuve);
    const holed = this.early ? new Set<Cuve>() : this.holed();
    for (const s of states) {
      if (!active(s)) continue;
      const before = s.cuve.volume;
      // Les miettes de calcul ne tiennent pas le réseau éveillé.
      let net = s.inflow + s.linked - s.out;
      if (Math.abs(net) < 1e-6) net = 0;
      for (const source of s.cuve.sources) {
        const owed = this.debts.get(source);
        if (net <= 0 || owed === undefined) continue;
        const paid = Math.min(net, owed);
        net -= paid;
        if (paid < owed) this.debts.set(source, owed - paid);
        else this.debts.delete(source);
        // Le réseau reste éveillé tant que la chute se rembourse.
        moved.add(s.cuve);
      }
      // Sans rien à gagner, une cuve alimentée comble d'abord le creux laissé par un bloc retiré, avec sa propre eau.
      if (net <= 0 && s.inflow + s.linked > 0 && holed.has(s.cuve) && this.move(s.cuve, s.cuve.volume, [])) moved.add(s.cuve);
      else if (net > 0 && this.rise(s, net)) moved.add(s.cuve);
      else if (net < 0 && !this.early && this.drain(s, -net)) moved.add(s.cuve);
      if (!this.early) for (const cuve of this.spill(s, before, pours.get(s)!, drips)) moved.add(cuve);
      if (net !== 0) yield s.cuve.cells.size;
    }
    // Une cuve sans apport ni vidange se répartit avec ses voisines et revient à plat.
    const { volumes, offsets, sourced } = this.share(links, states, drips);
    for (const s of states) {
      if (!active(s) || s.inflow + s.linked > 0 || s.cuve.water.size === 0 || s.falls.size > 0) continue;
      const received = volumes.get(s)! - s.cuve.volume;
      // Servie à par-coups par un réseau à source, elle garde sa surface : la remettre à plat entre deux apports la ferait aller et venir.
      if (received === 0 && (s.out > 0 || s.held || s.cuve.flat || s.cuve.volume === 0 || (sourced.has(s) && !holed.has(s.cuve)))) continue;
      const slope = offsets.get(s);
      if (this.move(s.cuve, volumes.get(s)!, slope ?? [])) moved.add(s.cuve);
      else s.cuve.flat = !slope;
      yield s.cuve.cells.size;
    }
    return { moved: [...moved], out, drips };
  }

  /**
   * Les cuves loin des joueurs qu'aucune ouverture ne relie, de proche en proche, à une cuve proche : elles seules enchaînent des bilans, sinon
   * l'eau passée de l'une à l'autre ne serait comptée que d'un côté.
   */
  private remote(viewers: readonly Viewer[]): Set<Cuve> {
    const far = new Set(this.cuves.filter((cuve) => !this.isNear(cuve, viewers)));
    if (far.size === 0 || far.size === this.cuves.length) return far;
    const around = new Map<Cuve, Cuve[]>();
    for (const cuve of this.cuves) {
      for (const opening of cuve.openings) {
        for (const { beyond } of opening.cells) {
          const other = this.behind.get(beyond)?.cuve ?? this.byCell.get(beyond);
          if (!other || other === cuve) continue;
          for (const [a, b] of [[cuve, other], [other, cuve]] as const) {
            const list = around.get(a);
            if (list) list.push(b);
            else around.set(a, [b]);
          }
        }
      }
    }
    // Un `Set` visite aussi ce qu'on lui ajoute pendant le parcours.
    const reached = new Set(this.cuves.filter((cuve) => !far.has(cuve)));
    for (const cuve of reached) {
      for (const other of around.get(cuve) ?? []) {
        reached.add(other);
        far.delete(other);
      }
    }
    return far;
  }

  private isNear(cuve: Cuve, viewers: readonly Viewer[]): boolean {
    const [minX, maxX, minY, maxY, minZ, maxZ] = cuve.box;
    const axis = (v: number, min: number, max: number) => Math.max(0, Math.abs(nearest((min + max) / 2 - v, this.period)) - (max - min) / 2);
    return viewers.some((v) => axis(v[0], minX, maxX) <= FLUID_RANGE && axis(v[2], minZ, maxZ) <= FLUID_RANGE && v[1] >= minY - FLUID_RANGE && v[1] <= maxY + FLUID_RANGE);
  }
}
