/**
 * Cuves (forme : voir `cuve.ts`), menées par un bilan de chacune, en volume : des seizièmes d'un seul bloc par battement, répartis sur toute la
 * cuve, qui se remplit et se vide d'autant plus lentement qu'elle est grande. +96 par source, chute jusqu'à 96 selon son niveau d'arrivée. Entre
 * cuves, l'eau passe selon la pression (voir `pressure.ts`) : ce que l'une donne est ce que l'autre reçoit, et une cuve pleine pousse son surplus
 * plus loin ; sans issue il disparaît. Une cuve ne déborde que par les blocs manquants sous son bloc de paroi le plus haut. Vers l'extérieur, chaque case ouverte ou naturelle est une sortie qui suit la
 * même loi : plus l'eau est haute au-dessus, plus elle en passe. Une couche ouverte et sans plafond entre deux cuves superposées fuit dehors : l'eau ne fait
 * alors que tomber. Par un côté, l'eau jaillit selon sa hauteur au-dessus du trou (voir `JET_HEADS`) : une langue dessinée, puis la colonne d'où elle
 * tombe. Loin des joueurs ou très grand, un réseau ne fait qu'un bilan tous les 2 ou 4 battements, apports et débits multipliés. Une source posée au fond s'étale d'abord comme dehors (voir `front`) ; le fond couvert, la surface monte à plat. Sans
 * source, elle penche de 2/16 par case depuis l'arrivée de l'eau tant que le fond n'est pas couvert. Elle penche vers l'ouverture qui vide, et
 * revient à plat au repos. Une hauteur d'eau est comptée en seizièmes depuis y = 0, et se relit dans les blocs.
 */
import { FLUID_LEVELS } from "../blocks";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import { FLUID_RANGE, type Viewer } from "../fluids";
import { nearest } from "../topology";
import { CUVE_DEPTH, CUVE_SIDE, findShape, SEARCH_SLICE, type Box, type Found, type Holes, type ShapeCells, type Throat } from "./cuve";
import { HOLE_FLOW, LEAK_FLOW, pressureSteps, volumeAt, type Drain, type Pipe, type Vessel } from "./pressure";
import { sheet, WATER_PROFILE, type SheetProfile } from "./sheet";

/** Débit d'une source, et plus qu'une chute ou un trou d'arrivée ne tire d'une même source ou d'un même pied. */
export const FILL_RATE = 96;
/** Apport d'une colonne de chute ou d'un trou d'arrivée, par seizième du niveau qui y arrive. */
const ARRIVAL_RATE = FILL_RATE / FLUID_LEVELS;
/** Seizièmes dont une case change au plus quand la surface s'aplanit. */
const FLATTEN_RATE = 6;
/** Pression au plus, en blocs au-dessus du bord. */
const PRESSURE_MAX = 16;
/** Niveau du filet d'une fuite : 4 contre le bloc, puis 2. */
export const LEAK_LEVEL = 4;
/**
 * Jets d'une sortie latérale, par un trou ou un bloc naturel : hauteur d'eau (seizièmes au-dessus du bas de la sortie) à partir de laquelle l'eau
 * retombe à 2, 3 puis 4 cases de la paroi. En dessous, filet à la paroi. Un peu sous
 * 2 et 6 blocs : l'équilibre d'une cuve à 2 ou 6 sources s'établit juste en dessous. À régler en jeu.
 */
export const JET_HEADS = { hole: [8, 30, 92], stone: [30] };
/** La forme en place se garde jusqu'à cette hauteur sous son seuil : pas d'aller-retour. */
export const JET_HYSTERESIS = 4;
/** Niveaux de la langue, case par case depuis la paroi, pour une eau qui retombe à 2, 3 puis 4 cases, plafonnés par `beyondFilm`. */
export const JET_LEVELS = { hole: [[8], [14, 8], [14, 12, 6]], stone: [[LEAK_LEVEL]] };
/**
 * Vitesse des cuves : part des battements où leur bilan s'applique, de 0 à 1 (1 : à chaque battement). Les taux et les seuils restent ceux d'un
 * battement ; apports, transferts et pertes ralentissent ensemble. Les chutes, la nappe et le canal dehors gardent leur vitesse. Sous 0,25, plus
 * d'une seconde sépare deux bilans : le rendu (`glideFor`) ne lisse plus la surface.
 */
export const CUVE_SPEED = 1;
/** Cases de recherche, et cases écrites, par pas. */
export const POOL_STEP = 768;
const WRITES_PER_STEP = 2048;
export const CUVES_MAX = 512;
const MISSES_MAX = 256;
/** Battements d'un bilan au plus, loin des joueurs : au-delà d'une seconde, le rendu ne lisse plus la surface. */
const CADENCE_MAX = 4;
/**
 * Battements suspendus par des blocs changés sur des cuves, sans bilan entier entre-temps, après lesquels l'aperçu se termine d'un coup : des
 * changements répétés ne figent pas leur réseau.
 */
const RELINKS_MAX = 2;
/** Battements qu'une cuve attend au plus le canal dont elle reçoit de l'eau ; ensuite, elle suit son bilan sans lui. */
const STALL_MAX = 16;
/** Cases de cuve d'un réseau au-delà desquelles son bilan s'espace près des joueurs : un sur 2, sur 4 au double. */
const NETWORK_BIG = 8192;
/** Coût minimal d'une cuve dans un bilan : relier et vidanger coûtent même quand sa mesure est gardée. */
const CUVE_COST = 64;
/** Côté des tuiles où l'eau attend une recherche de cuve. */
const WAIT_TILE = 16;
/** Coût (en cases lues) d'un battement au moins par pas ; un plus grand bilan s'étale sur les pas du battement. */
const SLICE = 8192;
/** Coût par pas de l'aperçu des écoulements après un reliage. */
const PREVIEW_SLICE = 2048;

/**
 * Case où l'eau retombe (1 : filet à la paroi) avec `head` seizièmes au-dessus de la sortie, la forme en place retombant à `current`.
 * `thick` : épaisseur du fluide (voir `SheetProfile`).
 */
export function jetReach(head: number, kind: keyof typeof JET_HEADS, current: number, thick = 1): number {
  return JET_HEADS[kind].reduce((reach, threshold, i) => (head >= (current >= i + 2 ? thick * threshold - JET_HYSTERESIS : thick * threshold) ? i + 2 : reach), 1);
}

/** Eau qui arrive dans une case : la source ou le pied dont elle vient, et son niveau. */
export type Arrival = [from: number, level: number];

export interface PoolHost extends ShapeCells {
  /** Eau alimentée de la case, ou 0. */
  level(x: number, y: number, z: number): number;
  /** Vrai si la case est une source. */
  source(x: number, y: number, z: number): boolean;
  /** Ce qui tombe d'au-dessus de la case (le haut d'une colonne de cuve) depuis une source ou une nappe ; vide si rien. */
  falling(x: number, y: number, z: number): Arrival[] | undefined;
  /** L'eau du dehors qui arrive à la case d'un trou ; vide si rien. */
  inflow(x: number, y: number, z: number): Arrival[] | undefined;
  /** Sorties de cuve dont vient l'eau d'une arrivée (`Arrival`), même passée par le sol. */
  fedBy(from: number): Iterable<number>;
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
  /** Hauteur d'eau au-dessus du bas de la sortie, pression comprise, en seizièmes. */
  head: number;
  /** Colonne au bout d'un jet : dans une cuve, son eau est versée par le bilan, pas par la chute. */
  jet?: boolean;
  /** Hauteur de l'eau dans la case de l'ouverture, quand elle n'est pas pleine : au-delà, rien n'est plus haut (voir `beyondFilm`). */
  film?: number;
  /** D'où lire `film` après le bilan : la cuve, la case de l'ouverture et celle qui la touche. */
  mouth?: { cuve: Cuve; cell: number; inner: number | undefined };
}

/** Niveau au plus de la `n`-ième case après une ouverture montrant `film` seizièmes : l'eau descend, d'un au moins par case, sans s'arrêter. */
export function beyondFilm(film: number, n: number): number {
  return Math.max(1, film - n);
}

interface Result {
  moved: Cuve[];
  states: State[];
}

/** Sortie d'une cuve : la case où l'eau sort, sa couche, et l'ouverture dont elle fait partie. */
interface Exit extends Drain {
  key: number;
  /** Sens de sortie (`HORIZONTAL`) ; négatif par un plancher. */
  dir: number;
  hole: boolean;
  y: number;
  opening: Opening;
}

/** Eau qui sort d'une cuve : la case d'où elle tombe, son taux, vrai si c'est par un trou, et les écoulements qui la montrent. */
type Pouring = [from: number, rate: number, hole: boolean, outflows: number[]];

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
  /** Écoulements et chutes de son dernier bilan. */
  shown?: Map<number, Outflow>;
  drips?: Drips;
  /** Langues des jets : de l'eau dessinée aussi, sous laquelle rien ne tombe. */
  jets?: Drips;
  /** Trous qui donnent dehors : la case du trou, et celle de la cuve qui la touche, dont elle montre la hauteur. */
  gauges?: Map<number, number>;
  /** Battements depuis son dernier bilan. */
  beats?: number;
  /** Battements passés à attendre un canal. */
  stalls?: number;
  /** Le front d'une de ses sources court encore. */
  springing?: boolean;
  /** Fractions de seizième en attente. */
  carry: number;
  /** Pression du dernier bilan, d'où repart le suivant ; jamais enregistrée. */
  head?: number;
  /** Peut rendre son eau (voir `pressure`) : elle a été pleine, ou un bloc de son réseau a changé. Perdu quand elle remonte. */
  mayFall?: boolean;
  /** Volume (seizièmes de case) tombé d'une cuve du dessus et pas encore versé, la case où il arrive et le trou d'où il tombe. */
  pour?: Pour;
  /** Sortie d'une autre cuve → cases au-dessus de ses colonnes où son eau tombait à sa dernière lecture, après être passée par le sol. */
  catches?: Map<number, number[]>;
  /** Gardés d'un battement à l'autre : volume, cases vides par couche, leur liste de bas en haut, mesure des colonnes, et vrai si la surface est à plat. */
  volume: number;
  layers: Map<number, number>;
  list?: { key: number; y: number; column: number }[];
  /** Blocs naturels que l'eau de la cuve traverse. */
  stones: number[];
  /** Cases libres par couche, sans les trous vers d'autres cuves, et la surface à plat qui s'en déduit. */
  free?: Map<number, number>;
  narrow?: number[];
  surface?: { height: number; area: number };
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
  /** Hauteur que l'eau ne dépasse pas. */
  cap: number;
  inlets: Set<Opening>;
  /** Apport de ce qui est tombé d'une cuve du dessus. */
  poured: number;
  /** Ce que d'autres cuves lui ont versé pendant ce bilan. */
  given: number;
  /** Part de `out` passée à d'autres cuves. */
  sent: number;
  /** Sources qui mènent encore leur front : elles ne fournissent que ce qu'il écrit. */
  spreading: number;
  /** Battements que ce bilan couvre. */
  beats: number;
  /** Arrivées d'eau du dehors lues (le coût de la lecture), un canal pas encore calculé, et l'eau tombée qui vient d'arriver. */
  heard: number;
  unknown: boolean;
  landed: boolean;
  /** Sorties, et ce qu'elles passent d'après la pression, avec la hauteur de l'eau. */
  exits: Exit[];
  flows: number[];
  head: number;
  /** Réseau qu'un apport remplit ; réseau dont la sortie égale l'apport : rien ne s'écrit. */
  fed: boolean;
  steady: boolean;
  shown: Map<number, Outflow>;
  drips: Drips;
  jets: Drips;
  gauges: Map<number, number>;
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

const column = (cuve: Cuve, x: number, z: number): number => cuve.columnOf.get(keyOf(x, 0, z)) ?? -1;
const clamp = (level: number): number => Math.max(0, Math.min(FLUID_LEVELS, level));

/**
 * Distance de chaque colonne aux plus proches de `from`, à vol d'oiseau et au pas de la pente : les fronts sont arrondis, sans les triangles d'une
 * distance en pas. Le parcours de colonne en colonne garde les obstacles contournés ; chacune retient sa colonne de départ. 0 si hors d'atteinte.
 */
export function distances(cuve: Pick<Cuve, "columns">, from: Iterable<number>, period = 0, slope = WATER_PROFILE.slope): number[] {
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
      const far = Math.round(slope * Math.hypot(nearest(x - ox, period), nearest(z - oz, period))) / slope;
      if (far < out[next]!) {
        out[next] = far;
        origin[next] = origin[current]!;
      }
    }
  }
  return out.map((d) => (d === Infinity ? 0 : d));
}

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

/** Niveau de chaque case pour `total` seizièmes, à plat : les couches se remplissent l'une après l'autre. */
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
  /** Battement en cours de calcul, son coût, et la part à faire à chaque pas. */
  private work?: Generator<number, Result>;
  /** Aperçu des écoulements des cuves qui viennent d'être reliées, étalé sur les pas. */
  private preview?: Generator<number, Result> | undefined;
  private cost = 0;
  private slice = SLICE;
  /** Des réseaux attendent leur tour : le battement en cours ne les change pas. */
  private skipped = false;
  /** Cuves reliées entre elles, recalculées après un changement. */
  private networks?: Cuve[][] | undefined;
  /** Cases de cuves dont le réseau a vu un bloc changer : ses cuves peuvent baisser. */
  private readonly opened = new Set<number>();
  /** Cuves à source montées avant que leur réseau soit connu : ce battement ne touche pas à leurs écoulements, pas tous connus. */
  private early: ReadonlySet<Cuve> = new Set();
  /** Cuves des réseaux changés depuis le dernier aperçu : lui seul les traite, les autres réseaux suivent leurs bilans. */
  private readonly dirty = new Set<Cuve>();
  /** Battements que des blocs changés sur des cuves ont suspendus depuis le dernier bilan de tous les réseaux. */
  private relinks = 0;
  /** Un bloc a changé sur une cuve ou une sortie depuis le dernier battement. */
  private disturbed = false;
  /** Un bloc a changé depuis le chargement : l'eau n'est plus forcément celle d'un monde au repos qu'on relit. */
  private edited = false;
  private out = new Map<number, Outflow>();
  /** `out` rangé par hauteur, refait à la demande. */
  private rows?: Map<number, Outflow[]>;
  /**
   * Source posée en hauteur → volume que sa chute a déjà versé, à retenir sur son débit. Comme l'eau tombée et pas encore versée (`pours`, sous la
   * case où elle arrive), il n'est pas gardé par la cuve, qu'un bloc changé fait relire.
   */
  private readonly debts = new Map<number, number>();
  private readonly pours = new Map<number, Pour>();
  private drips: Drips = new Map();
  /** Cases de `drips` qui sont des langues de jet. */
  private tongues = new Set<number>();
  /** Cases de `drips` qui sont des trous montrant la hauteur de leur cuve. */
  private gauges = new Set<number>();
  /** Un bloc a changé sur le trajet d'un jet : un bilan de plus, même si celui en cours ne change rien. */
  private restir = false;
  /** Période du monde (tore), 0 sinon. */
  period = 0;

  /** Battements depuis le début, pour savoir depuis quand une cuve est au repos. */
  private tick = 0;
  /** Temps accumulé vers le prochain bilan appliqué ; au repos, le suivant part aussitôt. */
  private clock: number;
  /** Cases de couches non closes déjà parcourues. */
  private readonly sky = new Set<number>();

  constructor(private readonly host: PoolHost, private readonly holesMode: Holes = "reunis", private readonly max = CUVES_MAX, private readonly speed = CUVE_SPEED) {
    this.clock = 1 - speed;
  }

  /** Travail en attente. */
  get pending(): number {
    return this.queue.size + this.writes.size + (this.moving || this.unlinked || this.work || this.search || this.preview ? 1 : 0);
  }

  private get profile(): SheetProfile {
    return this.host.profile ?? WATER_PROFILE;
  }

  /** Vrai tant que des cuves restent à chercher ou à relier : leurs écoulements ne sont pas encore connus. */
  get detecting(): boolean {
    return this.queue.size > 0 || this.unlinked || this.search !== undefined || this.preview !== undefined;
  }

  get hasOutflows(): boolean {
    return this.out.size > 0;
  }

  /** Vrai si une cuve cherchée ou pas encore reliée peut changer l'eau de la case. */
  waits(x: number, z: number): boolean {
    if (!this.detecting) return false;
    if (!this.waiting) {
      const tiles = (this.waiting = new Set<number>());
      /** Marque les tuiles de la zone ; vrai si l'une ne l'était pas. Sans `add`, seulement la question. */
      const mark = (x0: number, x1: number, z0: number, z1: number, add = true): boolean => {
        let news = false;
        for (let tz = Math.floor(z0 / WAIT_TILE); tz <= Math.floor(z1 / WAIT_TILE); tz++) {
          for (let tx = Math.floor(x0 / WAIT_TILE); tx <= Math.floor(x1 / WAIT_TILE); tx++) {
            const c = this.host.canon(tx * WAIT_TILE, tz * WAIT_TILE);
            if (!c) continue;
            const tile = keyOf(Math.floor(c.x / WAIT_TILE), 0, Math.floor(c.z / WAIT_TILE));
            news ||= !tiles.has(tile);
            if (add) tiles.add(tile);
          }
        }
        return news;
      };
      const { reach } = this.profile;
      const around = CUVE_SIDE + reach;
      for (const key of this.search ? [this.search.key, ...this.queue] : this.queue) {
        const [kx, ky, kz] = decode(key);
        // La lecture de la colonne n'est faite que si la case peut marquer une tuile de plus.
        const area = [kx - around, kx + around, kz - around, kz + around] as const;
        if (!this.byCell.has(key) && mark(...area, false) && this.canalUnder(kx, ky, kz)) mark(...area);
      }
      for (const [x0, x1, , , z0, z1] of this.fresh) mark(x0 - reach - 1, x1 + reach + 1, z0 - reach - 1, z1 + reach + 1);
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

  /** Eau propre d'une case de cuve qui montre autre chose (trou, chute, langue) : c'est elle qu'on enregistre. */
  hiddenLevel(key: number): number | undefined {
    return this.drips.has(key) ? this.byCell.get(key)?.water.get(key) : undefined;
  }

  /**
   * Un bloc d'eau recouvre une case qui montrait autre chose que son eau : elle n'est plus montrée, ni récrite par-dessus le bloc. Renvoie l'eau
   * propre de la case de cuve, undefined sinon.
   */
  cover(key: number): number | undefined {
    const own = this.hiddenLevel(key);
    if (!this.drips.delete(key)) return undefined;
    this.tongues.delete(key);
    this.gauges.delete(key);
    this.writes.delete(key);
    return own;
  }

  /** Vrai si la case est un trou dont la cuve n'est pas encore décidée. */
  unsettled(key: number): boolean {
    return this.detecting && this.throats.has(key);
  }

  /** Vrai si la case est un trou dont le niveau montré suit la cuve : ce qui en sort est celui de son écoulement, pas le sien. */
  gauged(key: number): boolean {
    return this.gauges.has(key);
  }

  /** Vrai si la case est la langue d'un jet : son eau passe, rien n'en tombe. */
  hanging(key: number): boolean {
    return this.tongues.has(key);
  }

  /** Vrai si la case est le haut de la colonne d'un jet. */
  landing(key: number): boolean {
    return this.out.get(key)?.jet === true;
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

  /** Écoulements des ouvertures à la hauteur y que `near` retient, lu avant le bloc, plus coûteux. */
  holes(y: number, near: (o: Outflow) => boolean): Outflow[] {
    let rows = this.rows;
    if (!rows) {
      rows = this.rows = new Map();
      for (const o of this.out.values()) {
        const row = rows.get(o.y);
        if (row) row.push(o);
        else rows.set(o.y, [o]);
      }
    }
    return rows.get(y)?.filter((o) => near(o) && this.host.nature(o.x, o.y, o.z) !== "sol") ?? [];
  }

  /** Niveau de l'écoulement qui part de la case, ou 0. */
  outflow(key: number): number {
    const o = this.out.get(key);
    return o && this.host.nature(o.x, o.y, o.z) !== "sol" ? o.level : 0;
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
      if (cuve.sources.size > 0 || cuve.touched >= this.tick - CADENCE_MAX || (oldest && cuve.touched >= oldest.touched)) continue;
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
    this.networks = undefined;
    this.dirty.delete(cuve);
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

  /** Ajoute de l'eau à la cuve de la case, par le bas ; ce qui ne tient plus disparaît. */
  pour(key: number, amount: number): void {
    const cuve = this.byCell.get(key);
    if (!cuve) return;
    // Le battement en cours se termine d'abord : il écraserait l'ajout.
    while (this.work) this.advance(Infinity);
    // L'aperçu aussi : relancé à chaque bloc d'eau posé, il ne finirait jamais.
    this.relink(Infinity);
    // Réparti à plat sur les cases les plus basses : une colonne debout sans source serait rognée, et son eau perdue.
    const cells = [...cuve.water]
      .filter(([at]) => !this.drips.has(at))
      .map(([at, now]) => ({ key: at, base: FLUID_LEVELS * decode(at)[1], top: clamp(cuve.limit - FLUID_LEVELS * decode(at)[1]), now }));
    const level = (c: (typeof cells)[number], height: number) => Math.max(c.now, Math.min(c.top, clamp(height - c.base)));
    const under = (height: number) => cells.reduce((sum, c) => sum + level(c, height), 0);
    const goal = cells.reduce((sum, c) => sum + c.now, amount);
    const low = FLUID_LEVELS * Math.min(...cuve.columns.map((col) => col.floor));
    const high = FLUID_LEVELS * (cuve.rim + 1);
    const height = goal >= under(high) ? high : heightFor(under, goal, low, high);
    const rest = height === high ? 0 : goal - under(height);
    const more = new Set(cells.filter((c) => level(c, height + 1) > level(c, height)).slice(0, Math.max(0, rest)));
    for (const c of cells) this.set(cuve, c.key, level(c, height) + (more.has(c) ? 1 : 0));
    this.moving = true;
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

  /** Vrai si la case est dans la boîte, ou à 2 cases au plus. */
  private inBox(box: Box, x: number, y: number, z: number): boolean {
    return (
      y >= box[2] - 2 && y <= box[3] + 2 &&
      Math.abs(nearest(x - (box[0] + box[1]) / 2, this.period)) <= (box[1] - box[0]) / 2 + 2 &&
      Math.abs(nearest(z - (box[4] + box[5]) / 2, this.period)) <= (box[5] - box[4]) / 2 + 2
    );
  }

  /**
   * Vrai si un bloc changé en (x, y, z) peut toucher ce que les cuves ont lu (cuves, recherches), un jet, ou la nappe d'un écoulement, qui lit
   * sa couche et les deux d'en dessous.
   */
  reads(x: number, y: number, z: number): boolean {
    const inside = (box: Box) => this.inBox(box, x, y, z);
    const { reach } = this.profile;
    return (
      this.cuves.some((cuve) => inside(cuve.box)) ||
      this.misses.some((miss) => inside(miss.box)) ||
      (!!this.search && inside(this.search.box)) ||
      this.nearExit(x, y, z) ||
      [...this.out.values()].some((o) => o.y >= y && o.y <= y + 2 && Math.abs(nearest(x - o.x, this.period)) + Math.abs(nearest(z - o.z, this.period)) <= reach)
    );
  }

  /** Les couches lues sans plafond sont oubliées : un bloc a changé à l'écart des cuves. */
  forgetSky(): void {
    this.sky.clear();
  }

  /**
   * Bloc changé : les cuves qui l'ont lu sont relues, et les recherches sans résultat oubliées. `terrain` : un bloc de canal ou naturel, pas une
   * source.
   */
  changed(x: number, y: number, z: number, terrain = false): void {
    this.waiting = undefined;
    this.sky.clear();
    this.edited = true;
    // Les langues restent : le bilan les refait, et une cuve au repos n'en ferait pas.
    let undone = false;
    for (const key of this.drips.keys()) {
      if (this.tongues.has(key)) continue;
      this.undrip(key);
      undone = true;
    }
    const exit = this.nearExit(x, y, z);
    // Un bilan de plus refait les chutes retirées, et voit si une sortie au repos trouve un autre chemin.
    if (exit || undone || this.out.size > 0) this.moving = this.restir = true;
    const at = this.host.canon(x, z);
    if (at && this.debts.has(keyOf(at.x, y, at.z)) && !this.host.source(at.x, y, at.z)) {
      // Le battement en cours compte encore la source : il se termine d'abord.
      while (this.work) this.advance(Infinity);
      this.forfeit(keyOf(at.x, y, at.z));
    }
    const near = (box: Box) => this.inBox(box, x, y, z);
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
    // L'aperçu en cours a lu les blocs d'avant, s'ils touchent une cuve ou une sortie : il n'a rien écrit, il repart.
    if (dropped.length > 0 || exit) {
      this.disturbed = true;
      if (this.preview) {
        this.preview = undefined;
        this.unlinked = true;
      }
    }
    if (dropped.length > 0) {
      // Le battement en cours se termine d'abord : ce qu'il a retiré d'une cuve doit arriver dans l'autre.
      while (this.work) this.advance(Infinity);
      for (const network of this.connected()) if (network.some((cuve) => dropped.includes(cuve))) for (const cuve of network) this.dirty.add(cuve);
      this.cuves = this.cuves.filter((cuve) => !dropped.includes(cuve));
      // Elles se cherchent avant le reste d'un réseau en cours de découverte.
      const later = [...this.queue];
      this.queue.clear();
      for (const cuve of dropped) {
        this.drop(cuve);
        for (const col of cuve.columns) {
          this.queue.add(col.keys[0]!);
          if (terrain) this.opened.add(col.keys[0]!);
        }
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

  /** Vrai si la case est à portée d'un jet : posée ou retirée, elle peut le raccourcir ou l'allonger. */
  private nearExit(x: number, y: number, z: number): boolean {
    const far = JET_HEADS.hole.length + 2;
    return this.cuves.some((cuve) =>
      cuve.openings.some((opening) =>
        opening.cells.some((cell) => {
          if (cell.dir < 0 || this.byCell.has(cell.beyond)) return false;
          const [cx, cy, cz] = decode(cell.key);
          return y >= cy - 2 && y <= cy + 1 && Math.abs(nearest(x - cx, this.period)) + Math.abs(nearest(z - cz, this.period)) <= far;
        }),
      ),
    );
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
    if (this.search) this.resume();
    for (const key of this.queue) {
      if (this.budget <= 0 || this.search) break;
      this.queue.delete(key);
      const [x, y, z] = decode(key);
      this.at(x, y, z);
    }
    // Une cuve trouvée ou oubliée pendant l'aperçu : il repart une fois les recherches finies. Une recherche sans cuve ne change rien.
    if (this.preview && this.unlinked) this.preview = undefined;
    // Le bilan en cours se termine avant l'aperçu : les deux ne se mêlent pas.
    if (this.unlinked && this.queue.size === 0 && !this.search && !this.work) {
      this.unlinked = false;
      this.adopt();
      this.release();
      // Les écoulements d'un monde rechargé doivent être connus avant que l'eau dehors ne soit recalculée.
      this.preview = this.balance(false, new Set(this.connected().filter((network) => network.some((cuve) => this.dirty.has(cuve))).flat()));
    }
    this.relink();
    if (this.work) this.advance(this.slice);
    this.flush();
  }

  private relink(most = PREVIEW_SLICE): void {
    for (let budget = most; this.preview && budget > 0;) {
      const next = this.preview.next();
      if (!next.done) {
        budget -= next.value;
        continue;
      }
      this.preview = undefined;
      this.dirty.clear();
      this.fresh = [];
      this.waiting = undefined;
      for (const s of next.value.states) {
        s.cuve.shown = s.shown;
        s.cuve.jets = s.jets;
        s.cuve.gauges = s.gauges;
      }
      this.publish();
      this.show(true);
      this.moving = this.cuves.length > 0;
    }
  }

  /**
   * Un battement : chaque cuve dont le réseau est dû (voir `due`) suit son bilan. Pendant une recherche, les réseaux qu'elle ne change pas et
   * dont toutes les voisines sont connues gardent le leur, et les cuves à source des autres montent déjà : ni la découverte d'un grand réseau ni
   * des blocs posés ailleurs ne les retiennent. Pas avant qu'un bloc ait changé : au chargement, un bilan incomplet dérangerait une eau au repos.
   */
  beat(viewers: readonly Viewer[] | undefined): void {
    if (this.disturbed) this.relinks++;
    this.disturbed = false;
    if (this.preview && this.relinks >= RELINKS_MAX) {
      this.relink(Infinity);
      this.flush();
    }
    // Un bloc d'eau versé juste avant (voir `pour`) ne suspend pas le bilan.
    this.flush();
    if (this.writes.size > 0 || this.work) return;
    const early = new Set<Cuve>();
    let known: Cuve[] | undefined;
    if (this.detecting) {
      if (!this.edited) return;
      this.adopt();
      known = this.connected().filter((network) => network.every((cuve) => !this.dirty.has(cuve) && this.surrounded(cuve))).flat();
      const whole = new Set(known);
      for (const cuve of this.cuves) if (!whole.has(cuve) && cuve.sources.size > 0 && this.surrounded(cuve)) early.add(cuve);
      if (known.length === 0 && early.size === 0) return;
    } else {
      this.relinks = 0;
      if (!this.moving) {
        this.clock = 1 - this.speed;
        return;
      }
    }
    this.clock += this.speed;
    if (this.clock < 1) return;
    this.clock -= 1;
    this.early = early;
    this.tick++;
    for (const cuve of this.cuves) cuve.beats = (cuve.beats ?? 0) + 1;
    const due = this.due(viewers);
    const only = known ? new Set([...known.filter((cuve) => due.has(cuve)), ...early]) : due;
    this.skipped = only.size < this.cuves.length;
    if (only.size === 0) return;
    // Le coût du bilan précédent, réparti sur les pas qui restent jusqu'au suivant.
    this.slice = Math.max(SLICE, Math.ceil(this.cost / 4));
    this.cost = 0;
    this.restir = false;
    this.work = this.balance(true, this.skipped ? only : undefined);
    this.advance(this.slice);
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
      const { moved, states } = next.value;
      this.work = undefined;
      const settled = states.filter((s) => !this.early.has(s.cuve));
      if (this.early.size > 0 && settled.length === 0) continue;
      this.moving = moved.length > 0 || this.skipped || this.restir;
      for (const s of settled) {
        s.cuve.shown = s.shown;
        s.cuve.drips = s.drips;
        s.cuve.jets = s.jets;
        s.cuve.gauges = s.gauges;
      }
      this.publish();
      this.show();
    }
  }

  /** Cuves reliées entre elles par leurs ouvertures, de proche en proche. */
  private connected(): Cuve[][] {
    if (this.networks) return this.networks;
    const around = new Map<Cuve, Cuve[]>(this.cuves.map((cuve) => [cuve, []]));
    for (const cuve of this.cuves) {
      for (const opening of cuve.openings) {
        for (const { beyond } of opening.cells) {
          const other = this.behind.get(beyond)?.cuve ?? this.byCell.get(beyond);
          if (!other || other === cuve) continue;
          around.get(cuve)!.push(other);
          around.get(other)?.push(cuve);
        }
      }
    }
    const seen = new Set<Cuve>();
    this.networks = [];
    for (const cuve of this.cuves) {
      if (seen.has(cuve)) continue;
      // Un `Set` visite aussi ce qu'on lui ajoute pendant le parcours.
      const network = new Set([cuve]);
      for (const member of network) for (const other of around.get(member) ?? []) network.add(other);
      for (const member of network) seen.add(member);
      this.networks.push([...network]);
    }
    return this.networks;
  }

  /** Après un bloc changé, les cuves des réseaux touchés, relues, peuvent baisser. */
  private release(): void {
    if (this.opened.size === 0) return;
    const touched = new Set([...this.opened].map((key) => this.byCell.get(key)));
    this.opened.clear();
    for (const network of this.connected()) if (network.some((cuve) => touched.has(cuve))) for (const cuve of network) cuve.mayFall = true;
  }

  /**
   * Cuves dont le bilan est dû à ce battement, réseau par réseau : loin des joueurs un sur `CADENCE_MAX`, très grand un sur 2 ou 4. Le front d'une
   * source garde sa vitesse.
   */
  private due(viewers: readonly Viewer[] | undefined): Set<Cuve> {
    const out = new Set<Cuve>();
    for (const network of this.connected()) {
      let every = 1;
      if (!network.some((cuve) => cuve.springing ?? cuve.sources.size > 0)) {
        if (viewers && !network.some((cuve) => this.isNear(cuve, viewers))) every = CADENCE_MAX;
        else {
          const size = network.reduce((sum, cuve) => sum + cuve.cells.size, 0);
          every = size > 2 * NETWORK_BIG ? CADENCE_MAX : size > NETWORK_BIG ? 2 : 1;
        }
      }
      if (this.tick % every === 0) for (const cuve of network) out.add(cuve);
    }
    return out;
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

  private publish(): void {
    const before = this.out;
    this.out = new Map(this.cuves.flatMap((cuve) => [...(cuve.shown ?? [])].map(([key, out]): [number, Outflow] => [key, { ...out, film: out.mouth && this.filmAt(out.mouth) }])));
    this.rows = undefined;
    for (const key of before.keys()) if (!this.out.has(key)) this.host.wake(key);
    // Une hauteur qui change à l'ouverture refait la nappe qui en part.
    for (const [key, out] of this.out) if (!before.has(key) || before.get(key)!.film !== out.film) this.host.wake(key);
  }

  private flush(): void {
    let n = 0;
    for (const [key, level] of this.writes) {
      if (n++ >= WRITES_PER_STEP) break;
      this.writes.delete(key);
      this.host.write(key, Math.max(level, this.drips.get(key) ?? 0));
    }
  }

  /**
   * Remplace les chutes et les langues montrées : les cases quittées reprennent l'eau de leur cuve, ou se vident. `preview` (cuves reliées, avant
   * leur bilan) : seules les langues sont connues, les chutes restent.
   */
  private show(preview = false): void {
    const drips: Drips = new Map();
    const add = (key: number, level: number): void => void drips.set(key, Math.max(level, drips.get(key) ?? 0));
    // Une case d'où tombe un autre jet n'est pas une langue.
    for (const cuve of this.cuves) for (const [key, level] of cuve.jets ?? []) if (!this.out.has(key)) add(key, level);
    const tongues = new Set(drips.keys());
    // La case d'un trou montre la hauteur de la case de cuve qui la touche ; sous un jet, rien ne tombe d'elle-même.
    const gauges = new Set<number>();
    for (const cuve of this.cuves) {
      for (const [key, inner] of cuve.gauges ?? []) {
        const level = cuve.sources.has(inner) ? FLUID_LEVELS : (cuve.water.get(inner) ?? FLUID_LEVELS);
        // La case d'un trou entre cuves a sa propre eau : à un seizième près, elle suffit.
        const own = this.byCell.get(key)?.water.get(key);
        if (level === 0 || (own !== undefined && level <= own + 1)) continue;
        add(key, level);
        gauges.add(key);
        if (!this.out.has(key)) tongues.add(key);
      }
    }
    if (preview) {
      for (const [key, level] of this.drips) if (!this.tongues.has(key) && !this.gauges.has(key)) add(key, level);
    } else for (const cuve of this.cuves) for (const [key, level] of cuve.drips ?? []) add(key, level);
    for (const key of this.drips.keys()) if (!drips.has(key)) this.undrip(key);
    this.tongues = tongues;
    this.gauges = gauges;
    for (const [key, level] of drips) {
      if (this.drips.get(key) === level) continue;
      this.drips.set(key, level);
      this.writes.set(key, Math.max(level, this.byCell.get(key)?.water.get(key) ?? 0));
    }
  }

  private undrip(key: number): void {
    const gauge = this.gauges.delete(key);
    const tongue = this.tongues.delete(key) || gauge;
    this.drips.delete(key);
    const water = this.byCell.get(key)?.water.get(key);
    if (water !== undefined) this.writes.set(key, water);
    // Hors des cuves, l'eau dehors décide : sous de l'eau, la case reste pleine sans s'éteindre un instant. Une langue quittée se vide d'abord :
    // en retrait, elle laisserait tomber de l'eau sous elle.
    else {
      if (tongue && !this.out.has(key)) this.writes.set(key, 0);
      this.host.wake(key);
    }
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
    this.networks = undefined;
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
      if (!opening) groups.set(group, (opening = { adjacent: new Set(), cells: [] }));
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
    for (const [key, pour] of this.pours) {
      if (!cuve.cells.has(key)) continue;
      this.pours.delete(key);
      cuve.pour = { ...pour, volume: pour.volume + (cuve.pour?.volume ?? 0) };
    }
    this.cuves.push(cuve);
    this.dirty.add(cuve);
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

  private addCell(cuve: Cuve, key: number): void {
    const [x, y, z] = decode(key);
    cuve.cells.add(key);
    cuve.id = Math.min(cuve.id, key);
    this.byCell.set(key, cuve);
    if (this.host.source(x, y, z)) cuve.sources.add(key);
    else if (this.host.nature(x, y, z) === "vide") {
      // La langue d'un jet qui passe là n'est pas l'eau de la cuve.
      const level = this.tongues.has(key) || this.gauges.has(key) ? 0 : (this.writes.get(key) ?? this.host.level(x, y, z));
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
    this.networks = undefined;
    for (const cuve of this.cuves) {
      for (const opening of cuve.openings) {
        for (const cell of opening.cells) {
          const other = this.byCell.get(cell.beyond);
          // Le trou d'un plancher commun n'est à aucune des deux : il changerait le fond de celle du dessus.
          if (!other || other === cuve || !cell.hole || cell.dir < 0 || this.byCell.has(cell.key)) continue;
          this.addCell(cell.dir === 0 || cell.dir === 3 ? other : cuve, cell.key);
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
  private read(cuve: Cuve, beats = 1): State {
    const { wet, roof, sourced, top: measured } = this.measure(cuve);
    const top = [...measured];
    const feeders = new Set<number>();
    const falls = new Set<number>();
    const drawn: Drips = new Map();
    let inflow = 0;
    let heard = 0;
    let unknown = false;
    const catches = new Map<number, number[]>();
    /** Apport des chutes et des trous, par source ou pied dont l'eau vient. */
    const arrived = new Map<number, number>();
    const arrive = (from: number, level: number): void => {
      arrived.set(from, (arrived.get(from) ?? 0) + ARRIVAL_RATE * level);
    };
    cuve.columns.forEach((col, i) => {
      if (sourced[i]! > 0) {
        // La chute d'une source en hauteur n'est pas encore au fond : la cuve l'attend, comme une chute du dehors.
        if (this.pouring(cuve, col)) {
          falls.add(i);
          return;
        }
        inflow += FILL_RATE * sourced[i]! * beats;
        feeders.add(i);
        return;
      }
      const [x, y, z] = decode(col.keys.at(-1)!);
      // Une case du haut sèche sous de l'eau : celle d'une cuve, qui n'y est pas écrite.
      const dry = (cuve.water.get(col.keys.at(-1)!) ?? 0) === 0;
      if (dry && !(this.host.contains(y + 1) && this.host.level(x, y + 1, z) > 0)) return;
      const falling = this.host.falling(x, y, z);
      if (!falling) {
        unknown = true;
        return;
      }
      heard += falling.length;
      // Par le plancher d'une cuve posée dessus, l'eau est déjà comptée par l'ouverture entre les deux. Cherchée en dernier : elle lit toute la hauteur.
      if (falling.length === 0 || this.cuveAbove(x, y, z)) return;
      const at = keyOf(x, y + 1, z);
      for (const [from] of falling) {
        for (const outflow of this.host.fedBy(from)) {
          heard++;
          const cells = catches.get(outflow);
          if (!cells) catches.set(outflow, [at]);
          else if (!cells.includes(at)) cells.push(at);
        }
      }
      // Elle tombe à l'écran seulement : ce qui en est reçu est versé par la cuve d'où elle sort.
      if (falling.every(([, level]) => level === 0)) this.fall(drawn, col.keys.at(-1)!, y, FLUID_LEVELS);
      else if (dry) return;
      else if ((cuve.water.get(col.keys[0]!) ?? 0) > 0) {
        for (const [from, level] of falling) arrive(from, level);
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
      standing.set(i, Math.min(base + this.profile.slope, Math.max(cuve.limit, FLUID_LEVELS * col.floor)));
    });
    for (const [i, height] of standing) top[i] = height;
    // La chute d'une source posée en hauteur ne mesure pas la surface : sa colonne s'arrête à la hauteur des voisines.
    for (const i of feeders) {
      const col = cuve.columns[i]!;
      if (cuve.sources.size === 0 || !col.keys.some((key, n) => n > 0 && cuve.sources.has(key))) continue;
      const near = col.near.reduce((most, c) => (c >= 0 ? Math.max(most, top[c]!) : most), -Infinity);
      if (near > -Infinity) top[i] = Math.min(top[i]!, near);
    }
    const entries = new Set(feeders);
    const inlets = new Set<Opening>();
    for (const opening of cuve.openings) {
      // Un trou compte une fois par source : la plus haute de ses arrivées.
      const levels = new Map<number, number>();
      for (const cell of opening.cells) {
        if (!cell.hole || this.byCell.has(cell.beyond) || this.behind.has(cell.beyond)) continue;
        const [x, y, z] = decode(cell.key);
        const near = this.host.inflow(x, y, z);
        if (!near) {
          unknown = true;
          continue;
        }
        heard += near.length;
        for (const [from, level] of near) levels.set(from, Math.max(level, levels.get(from) ?? 0));
      }
      if (levels.size === 0) continue;
      inlets.add(opening);
      for (const [from, level] of levels) arrive(from, level);
      for (const c of opening.adjacent) entries.add(c);
    }
    for (const rate of arrived.values()) inflow += Math.min(FILL_RATE, rate) * beats;
    cuve.catches = catches.size > 0 ? catches : undefined;
    let poured = 0;
    let landed = false;
    const pour = cuve.pour;
    if (pour) {
      const [x, y, z] = decode(pour.at);
      // Comme pour la chute d'une source, la cuve ne compte l'eau qu'à son arrivée ; la chute retirée, ce qui reste tombe quand même.
      if (this.host.level(x, y, z) > 0 || !this.out.has(pour.from)) {
        poured = pour.volume;
        landed = true;
        entries.add(column(cuve, x, z));
      }
    }
    return { cuve, top, wet, roof, feeders, falls, standing, inflow, linked: poured, entries, sinks: new Set(), drainTo: Infinity, out: 0, cap: cuve.limit, inlets, poured, given: 0, landed, heard, unknown, sent: 0, spreading: 0, beats, exits: [], flows: [], head: 0, fed: false, steady: false, shown: new Map(), drips: drawn, jets: new Map(), gauges: new Map() };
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
      // La colonne d'un jet peut partir dans la cuve même : l'eau y arrive dès sa case.
      if (cuve) return { cuve, at: keyOf(x, Math.min(y, cy + 1), z) };
    }
    return undefined;
  }

  /**
   * Verse ce qui est sorti de `s` pendant le battement, sans rien créer : à la cuve du dessous, ou, quand l'eau tombe sur le sol, aux cuves où
   * sa nappe la mène.
   */
  private spill(s: State, before: number, most: number, pours: Pouring[], states: ReadonlyMap<Cuve, State>): Cuve[] {
    const out: Cuve[] = [];
    if (pours.length === 0) return out;
    // Ce que chaque ouverture passe ; en tout, ce que la cuve a réellement perdu dehors.
    const asked = pours.reduce((sum, [, rate]) => sum + rate, 0);
    const supply = s.inflow + s.linked - s.sent;
    const volume = Math.min(most, Math.ceil(asked - 1e-6), s.steady ? supply : supply + before - s.cuve.volume);
    const give = (cuve: Cuve, at: number, from: number, amount: number): void => {
      cuve.pour = { volume: (cuve.pour?.volume ?? 0) + amount, at, from };
      const receiver = states.get(cuve);
      if (receiver) receiver.given += amount;
      // Les deux à l'équilibre : elle ne se réveille que si le total versé change (voir `balance`).
      if (!(s.steady && receiver?.steady)) out.push(cuve);
    };
    for (const [from, rate, hole, outflows] of pours) {
      const target = this.below(from);
      if (target?.cuve === s.cuve || volume <= 0) continue;
      const amount = Math.floor((volume * rate) / asked + 1e-6);
      if (target) {
        // La chute se voit, à travers le vide et la cuve du dessous jusqu'à son eau, qu'elle en prenne ou non.
        if (outflows.length > 0) this.fall(s.drips, from, decode(from)[1], hole ? FLUID_LEVELS : LEAK_LEVEL);
        // Pleine, elle n'en prend pas plus : le reste est perdu, et le réseau peut se reposer.
        if (!this.brimming(target.cuve)) give(target.cuve, target.at, from, amount);
        continue;
      }
      if (amount === 0) continue;
      // Selon le nombre de colonnes d'arrivée ; le reste d'un partage change de cuve d'un battement à l'autre.
      const reached = this.reached(outflows, s.cuve);
      const total = reached.reduce((sum, r) => sum + r.columns, 0);
      const offset = total > 0 ? this.tick % total : 0;
      let seen = 0;
      for (const r of reached) {
        const share = Math.floor((offset + amount * (seen + r.columns)) / total) - Math.floor((offset + amount * seen) / total);
        seen += r.columns;
        if (share > 0) give(r.cuve, r.at, r.from, share);
      }
    }
    return out;
  }

  private brimming(cuve: Cuve): boolean {
    return cuve.volume >= volumeAt(cuve.layers, cuve.limit);
  }

  /** Cuves pas pleines, hors `own`, où l'eau de ces écoulements tombe encore : colonnes d'arrivée, et l'une d'elles. */
  private reached(outflows: readonly number[], own: Cuve): { cuve: Cuve; columns: number; at: number; from: number }[] {
    const out: { cuve: Cuve; columns: number; at: number; from: number }[] = [];
    for (const cuve of this.cuves) {
      if (!cuve.catches || cuve === own || this.brimming(cuve)) continue;
      const wet = new Set<number>();
      let from: number | undefined;
      for (const outflow of outflows) {
        for (const at of cuve.catches.get(outflow) ?? []) {
          // La nappe retirée, plus rien n'arrive.
          if (this.host.level(...decode(at)) === 0) continue;
          wet.add(at);
          from ??= outflow;
        }
      }
      if (from !== undefined) out.push({ cuve, columns: wet.size, at: wet.values().next().value!, from });
    }
    return out.sort((a, b) => a.cuve.id - b.cuve.id);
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
   * La hauteur qu'aurait l'eau de la cuve à plat, et les cases libres à sa surface, d'après les cases libres réelles de chaque couche (les blocs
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
    let volume = cuve.volume;
    for (const key of cuve.narrow!) volume -= cuve.water.get(key)!;
    const height = heightFor((h) => volumeAt(free, h), volume, FLUID_LEVELS * Math.min(...cuve.columns.map((col) => col.floor)), FLUID_LEVELS * cuve.rim);
    // Cases libres de la couche où arrive l'eau ; celle du dessous quand la cuve est pleine.
    const layer = Math.floor(height / FLUID_LEVELS);
    const area = free.get(layer) ?? free.get(layer - 1) ?? 1;
    return (cuve.surface = { height, area });
  }

  /**
   * Ce qui passe d'une cuve à l'autre et dehors pendant le battement : voir `pressure`. Ce que l'une donne (`out`, `sent`), l'autre le reçoit
   * (`linked`). Une source qui mène encore son front garde son eau et la sienne.
   */
  private *press(states: State[], links: Link[]): Generator<number, void> {
    const linked = new Set(links.flatMap((link) => [link.from, link.to]));
    const nodes = states.filter((s) => linked.has(s) || s.exits.length > 0).sort((a, b) => a.cuve.id - b.cuve.id);
    if (nodes.length === 0) return;
    const index = new Map(nodes.map((s, i) => [s, i]));
    const vessels: Vessel[] = nodes.map((s) => {
      let supply = s.inflow + s.linked;
      // Une chute déjà versée se rembourse d'abord sur le débit de sa source.
      for (const source of s.cuve.sources) supply -= Math.min(supply, this.debts.get(source) ?? 0);
      const inflow = s.spreading > 0 ? 0 : supply;
      // Les sorties de même bas n'en font qu'une : une large ouverture ne coûte pas plus, et ne prend pas plus que l'eau qu'il y a.
      const bySill = new Map<number, number>();
      for (const exit of s.exits) bySill.set(exit.sill, (bySill.get(exit.sill) ?? 0) + exit.g * s.beats);
      const drains = [...bySill].map(([sill, g]) => ({ g, sill }));
      const mayFall = (s.cuve.mayFall ||= this.full(s));
      return { layers: s.cuve.layers, volume: s.cuve.volume, limit: s.cuve.limit, max: FLUID_LEVELS * (s.cuve.rim + PRESSURE_MAX), inflow, drains, beats: s.beats, head: s.cuve.head, mayFall };
    });
    const pipes: Pipe[] = [];
    /** Liaison de chaque ouverture, et vrai si `from` est au-dessus. */
    const through: [Link, boolean | undefined][] = [];
    for (const link of links) {
      for (const cell of link.cells) {
        // Par un plancher, l'eau passe au niveau du fond de la cuve du haut, et ne monte que d'une cuve pleine.
        const above = cell.dir < 0 ? decode(link.from.cuve.id)[1] > decode(link.to.cuve.id)[1] : undefined;
        const sill = above === undefined ? this.sill(link.from.cuve, link.near, cell.y) : FLUID_LEVELS * (cell.y + 1);
        // Par le plancher d'une cuve que rien n'alimente, le dernier film passe même resté à côté du trou.
        const from = (s: State, near: Set<number>, upward: boolean): boolean =>
          s.spreading === 0 && (upward ? this.full(s) : this.reach(s, near) > sill || (above !== undefined && s.inflow + s.linked === 0 && s.cuve.volume > 0));
        pipes.push({
          a: index.get(link.from)!,
          b: index.get(link.to)!,
          g: (cell.hole ? HOLE_FLOW : LEAK_FLOW) * link.from.beats,
          sill,
          fromA: from(link.from, link.near, above === false),
          fromB: from(link.to, link.far, above === true),
        });
        through.push([link, above]);
      }
    }
    const { net, flows, exits, heads, filling, steady } = yield* pressureSteps(vessels, pipes);
    nodes.forEach((s, i) => {
      s.cuve.head = s.head = heads[i]!;
      const sills = vessels[i]!.drains!;
      s.flows = s.exits.map((exit) => {
        const n = sills.findIndex((drain) => drain.sill === exit.sill);
        return (exits[i]![n]! * exit.g * s.beats) / sills[n]!.g;
      });
      s.fed = filling[i]!;
      s.steady = steady[i]! && s.spreading === 0;
      if (net[i]! > 0) s.linked += net[i]!;
      else {
        s.out -= net[i]!;
        s.sent -= net[i]!;
      }
    });
    pipes.forEach((pipe, i) => {
      const [link, above] = through[i]!;
      const forward = flows[i]! >= 0;
      const [up, s, near, far] = forward ? [link.from, link.to, link.near, link.far] : [link.to, link.from, link.far, link.near];
      // Sous une cuve pleine, le trou du plancher reste en eau tant que celle du haut en a.
      if (above !== undefined && (above ? pipe.fromA && (flows[i]! > 0 || this.full(link.to)) : pipe.fromB && (flows[i]! < 0 || this.full(link.from)))) {
        const [high, low] = above ? [link.from, link.to] : [link.to, link.from];
        this.trickle(high.drips, high, low, link);
      }
      if (Math.abs(flows[i]!) < 1e-6) return;
      for (const c of far) s.entries.add(c);
      // La surface qui baisse penche vers l'ouverture : le dernier film reste devant elle, et passe.
      for (const c of near) up.sinks.add(c);
      up.drainTo = Math.min(up.drainTo, pipe.sill);
    });
  }

  /**
   * Le trou entre deux cuves montre aussi l'eau de celle à qui la case ne revient pas, dès qu'elle l'atteint, à sa hauteur. Affichage seul :
   * rien n'est ajouté à leur volume.
   */
  private gaugeLinks(links: readonly Link[]): void {
    for (const link of links) {
      for (const cell of link.cells) {
        if (!cell.hole || cell.dir < 0) continue;
        const [x, y, z] = decode(cell.key);
        for (const [dx, dz] of HORIZONTAL) {
          const c = this.host.canon(x + dx, z + dz);
          const key = c ? keyOf(c.x, y, c.z) : undefined;
          if (key === undefined || this.throats.has(key)) continue;
          for (const s of [link.from, link.to]) if (s.cuve.cells.has(key) && !s.cuve.cells.has(cell.key)) s.gauges.set(cell.key, key);
        }
      }
    }
  }

  /** Cases d'une ouverture qui donnent dehors. */
  private outside(opening: Opening): Opening["cells"] {
    // Contre un bloc naturel qui ne mène à aucune case libre, rien ne passe.
    // Par un trou du dessus qui ne mène à aucune cuve, rien ne monte.
    const cells = opening.cells.filter((cell) => cell.dir !== -2 && !this.byCell.has(cell.beyond) && !this.behind.has(cell.beyond) && !this.walled(cell.key, cell.beyond));
    return cells.some((cell) => cell.hole) ? cells.filter((cell) => !cell.stone) : cells;
  }

  /** Sorties de la cuve vers l'extérieur, une par case ; dehors, l'eau sort dans la case du trou, ou au pied de la face extérieure du bloc. */
  private exits(s: State): Exit[] {
    return s.cuve.openings.flatMap((opening) => {
      if (s.inlets.has(opening)) return [];
      return this.outside(opening).map((cell) => {
        const sill = this.sill(s.cuve, opening.adjacent, cell.y);
        return { g: cell.hole ? HOLE_FLOW : LEAK_FLOW, sill, key: cell.hole ? cell.key : cell.beyond, dir: cell.dir, hole: cell.hole, y: cell.y, opening };
      });
    });
  }

  /** Ce qui sort dehors d'après la pression : retiré de la cuve, montré, et renvoyé par ouverture pour ce qui tombe dans une cuve du dessous. */
  private drains(s: State): Pouring[] {
    const pours: Pouring[] = [];
    for (const opening of s.cuve.openings) {
      for (const hole of [true, false]) {
        const active = s.exits.flatMap((exit, i) => (exit.opening === opening && exit.hole === hole && (s.flows[i] ?? 0) > 1e-6 ? [{ ...exit, flow: s.flows[i]! }] : []));
        if (active.length === 0) continue;
        const lowest = Math.min(...active.map((exit) => exit.sill));
        const rate = active.reduce((sum, exit) => sum + exit.flow, 0);
        s.out += rate;
        s.drainTo = Math.min(s.drainTo, lowest);
        for (const c of opening.adjacent) s.sinks.add(c);
        const outflows: number[] = [];
        for (const exit of active) {
          // Rien dans le trou ni au-delà tant que la case de cuve qui le touche est sèche à sa couche.
          const inner = this.inner(s.cuve, exit);
          if (inner !== undefined && !s.cuve.sources.has(inner) && s.cuve.water.get(inner) === 0) continue;
          // Un bloc naturel qui fuit ne montre qu'un filet, à son pied.
          if (!hole && exit.sill !== lowest) continue;
          const [ex, ey, ez] = decode(exit.key);
          if (this.host.nature(ex, ey, ez) === "sol") continue;
          if (hole && inner !== undefined && !this.byCell.has(exit.key)) s.gauges.set(exit.key, inner);
          const mouth = hole ? { cuve: s.cuve, cell: exit.key, inner } : undefined;
          const { at, tongue } = this.jet(exit, s.head - exit.sill, mouth ? this.filmAt(mouth) : FLUID_LEVELS);
          for (const [key, level] of tongue) s.jets.set(key, Math.max(level, s.jets.get(key) ?? 0));
          const [x, y, z] = decode(at);
          const head = Math.max(s.head - exit.sill, s.shown.get(at)?.head ?? 0);
          const out: Outflow = { x, y, z, level: Math.max(hole ? FLUID_LEVELS : LEAK_LEVEL, s.shown.get(at)?.level ?? 0), head, jet: at !== exit.key };
          // Au bout d'un jet, la colonne tombe d'une couche plus bas : rien à plafonner.
          if (at === exit.key && mouth) out.mouth = mouth;
          s.shown.set(at, out);
          outflows.push(at);
        }
        pours.push([outflows[0] ?? active[0]!.key, rate, hole, outflows]);
      }
    }
    return pours;
  }

  /** Hauteur montrée dans la case d'une ouverture : sa propre eau, sinon celle de la case de cuve qui la touche. */
  private filmAt({ cuve, cell, inner }: NonNullable<Outflow["mouth"]>): number {
    const own = this.byCell.get(cell)?.water.get(cell);
    return own || (inner === undefined || cuve.sources.has(inner) ? FLUID_LEVELS : cuve.water.get(inner) || FLUID_LEVELS);
  }

  /** La case de la cuve qui touche une sortie latérale, du côté d'où l'eau vient. */
  private inner(cuve: Cuve, exit: Exit): number | undefined {
    if (exit.dir < 0) return undefined;
    const [x, y, z] = decode(exit.key);
    const [dx, dz] = HORIZONTAL[exit.dir]!;
    const c = this.host.canon(x - dx, z - dz);
    const key = c ? keyOf(c.x, y, c.z) : undefined;
    return key !== undefined && cuve.cells.has(key) ? key : undefined;
  }

  /**
   * Forme de l'eau qui sort avec `head` seizièmes au-dessus d'elle : la case d'où elle tombe et les cases de sa langue. Un filet, ou une sortie
   * par un plancher, tombe de la sortie même. Le jet s'arrête à la dernière case libre, et il faut du vide sous la sortie pour qu'il y en ait un.
   */
  private jet(exit: Exit, head: number, film: number): { at: number; tongue: [number, number][] } {
    const none = { at: exit.key, tongue: [] };
    if (exit.dir < 0) return none;
    const kind = exit.hole ? "hole" : "stone";
    const forms = JET_LEVELS[kind];
    const [x, y, z] = decode(exit.key);
    if (!this.host.contains(y - 1)) return none;
    const [dx, dz] = HORIZONTAL[exit.dir]!;
    /** Case `n` à partir de la paroi (1 : contre sa face extérieure), à la couche `cy`. */
    const cell = (n: number, cy: number): number | undefined => {
      const step = exit.hole ? n : n - 1;
      const c = this.host.canon(x + step * dx, z + step * dz);
      return c ? keyOf(c.x, cy, c.z) : undefined;
    };
    const level = (key: number | undefined): number => (key === undefined ? 0 : (this.writes.get(key) ?? this.host.level(...decode(key))));
    const free = (key: number | undefined): boolean => {
      if (key === undefined) return false;
      const [cx, cy, cz] = decode(key);
      return this.host.nature(cx, cy, cz) === "vide" && !this.host.canal(cx, cy, cz);
    };
    let room = 0;
    while (room <= forms.length) {
      const top = cell(room + 1, y);
      // Dans l'eau d'une autre cuve, plus de jet.
      if (!free(top) || !free(cell(room + 1, y - 1)) || (this.byCell.get(top!)?.water.get(top!) ?? 0) > 0) break;
      room++;
    }
    if (room < 2) return none;
    // La forme en place : d'après les cases mouillées (les niveaux suivent la cuve), à la langue d'avant comme au chargement.
    let current = forms.length + 1;
    while (current > 1 && !(forms[current - 2]!.every((_, i) => level(cell(i + 1, y)) > 0) && level(cell(current, y - 1)) > 0)) current--;
    const n = Math.min(jetReach(head, kind, current, this.profile.thick), room);
    if (n < 2) return none;
    const tongue: [number, number][] = forms[n - 2]!.map((l, i) => [cell(i + 1, y)!, Math.min(l, beyondFilm(film, i + 1))]);
    return { at: cell(n, y - 1)!, tongue };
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

  /** Part entière de ce que la cuve gagne (positif) ou perd ; la fraction, signée par ce compte, attend le battement suivant. */
  private whole(cuve: Cuve, amount: number): number {
    const total = cuve.carry + amount;
    // Vers zéro : d'un bilan à l'autre, l'arrondi des apports ne fait pas descendre puis remonter. Les miettes de calcul ne décalent pas d'un seizième.
    const n = Math.trunc(total + Math.sign(total) * 1e-6) || 0;
    cuve.carry = total - n;
    return n;
  }

  /** Vrai si l'eau n'est pas partout sur la couche `y` de la cuve. */
  private dry(cuve: Cuve, y: number): boolean {
    return listOf(cuve).some((c) => c.y === y && cuve.water.get(c.key) === 0);
  }

  /** Ce que les sorties au ras de la couche `y` (ou plus bas) prendraient sous un bloc d'eau pendant le bilan. */
  private leaking(s: State, y: number): number {
    return s.exits.reduce((sum, exit) => sum + (exit.y <= y ? exit.g * FLUID_LEVELS * s.beats : 0), 0);
  }

  /**
   * Front des sources posées au fond : comme dehors, une case de plus par battement et les mêmes niveaux (`sheet`), puis un film d'une pente
   * jusqu'aux parois. Renvoie les cases à écrire et le nombre de sources qui s'étalent encore.
   *
   * Il ne court que tant qu'une case de sa couche est sèche, et que les fuites au ras du fond ne l'emportent pas sur l'apport : sous un bloc d'eau,
   * elles prendraient plus qu'il n'arrive, et il remplirait ce qu'elles vident, sans fin. Les deux se relisent dans les blocs.
   */
  private front(s: State): { writes: Map<number, number>; springs: number } {
    const { cuve } = s;
    const writes = new Map<number, number>();
    let springs = 0;
    const { sourced } = this.measure(cuve);
    const has = (key: number) => cuve.water.has(key) || cuve.sources.has(key);
    const { slope, reach } = this.profile;
    cuve.columns.forEach((col, i) => {
      if (sourced[i] === 0 || s.falls.has(i)) return;
      const foot = col.keys[0]!;
      const [x, y, z] = decode(foot);
      // Le fond couvert, ou vidé aussi vite qu'il se remplit : rien à étaler.
      if (!this.dry(cuve, y) || this.leaking(s, y) > s.inflow) return;
      // Un creux pas encore plein se comble d'abord.
      const low = listOf(cuve).find((c) => c.y >= y || cuve.water.get(c.key)! < FLUID_LEVELS);
      if (low && low.y < y) return;
      const most = clamp(cuve.limit - FLUID_LEVELS * y);
      const beside = (key: number): number[] => {
        const [cx, , cz] = decode(key);
        return HORIZONTAL.flatMap(([dx, dz]) => {
          const c = this.host.canon(cx + dx, cz + dz);
          const next = c ? keyOf(c.x, y, c.z) : undefined;
          return next !== undefined && has(next) ? [next] : [];
        });
      };
      /** Cases de la couche : leur pas depuis le pied et le niveau visé. */
      const cells = new Map([[foot, { step: 0, level: FLUID_LEVELS }]]);
      for (const [key, level] of sheet(this.host, x, y, z, FLUID_LEVELS)) if (has(key)) cells.set(key, { step: (FLUID_LEVELS - level) / slope, level });
      // Un `Set` de parcours : les cases du film s'ajoutent derrière celles de la nappe, rangées par pas.
      const queue = [...cells.keys()].sort((a, b) => cells.get(a)!.step - cells.get(b)!.step);
      for (let n = 0; n < queue.length; n++) {
        for (const next of beside(queue[n]!)) {
          if (cells.has(next)) continue;
          cells.set(next, { step: Math.max(cells.get(queue[n]!)!.step, reach) + 1, level: slope });
          queue.push(next);
        }
      }
      /** Cases à ouvrir ce battement : celles du film attendent que la nappe soit complète. */
      let next: [number, number, number][] = [];
      for (const [key, { step, level }] of cells) {
        const now = cuve.water.get(key);
        const goal = Math.min(level, most);
        if (now === undefined || now >= goal) continue;
        // Une case s'ouvre quand le front a rempli une voisine plus près du pied.
        const reached = beside(key).some((n) => {
          const from = cells.get(n);
          return !!from && from.step < step && (from.step === 0 || cuve.sources.has(n) || cuve.water.get(n)! >= Math.min(from.level, most));
        });
        if (reached) next.push([key, goal, step]);
      }
      if (next.some(([, , step]) => step <= reach)) next = next.filter(([, , step]) => step <= reach);
      for (const [key, goal] of next) writes.set(key, Math.max(goal, writes.get(key) ?? 0));
      if (next.length > 0) springs += sourced[i]!;
    });
    return { writes, springs };
  }

  /**
   * La cuve gagne `amount` seizièmes d'un bloc : rien n'y est créé, et aucune case n'y baisse. L'eau va aux cases les plus basses, ce qui efface
   * la pente sans rien reprendre ; sans source et le fond pas couvert, la surface penche depuis les arrivées. Vrai tant qu'elle peut encore monter.
   */
  private rise(s: State, amount: number): boolean {
    const { cuve, top, roof } = s;
    if (!top.some((height, i) => height < Math.min(s.cap, roof[i]!))) return false;
    const n = this.whole(cuve, amount);
    if (n === 0) return true;
    const flat = cuve.sources.size > 0 || cuve.columns.every((col) => (cuve.water.get(col.keys[0]!) ?? FLUID_LEVELS) > 0);
    const d = flat ? [] : distances(cuve, s.entries, this.period, this.profile.slope);
    // Les cases déjà au plus haut ne bougent plus : elles ne sont pas parcourues.
    let fixed = 0;
    const cells: { key: number; base: number; top: number; now: number }[] = [];
    for (const c of listOf(cuve)) {
      const top = clamp(s.cap - FLUID_LEVELS * c.y);
      const now = cuve.water.get(c.key)!;
      if (now >= top) fixed += now;
      else cells.push({ key: c.key, base: FLUID_LEVELS * c.y + this.profile.slope * (d[c.column] ?? 0), top, now });
    }
    const at = (c: (typeof cells)[number], height: number) => Math.max(c.now, Math.min(c.top, clamp(height - c.base)));
    const under = (height: number) => cells.reduce((sum, c) => sum + at(c, height), 0);
    const goal = cuve.volume + n - fixed;
    const low = FLUID_LEVELS * Math.min(...cuve.columns.map((col) => col.floor));
    const high = FLUID_LEVELS * (cuve.rim + 1) + this.profile.slope * cuve.columns.length;
    const height = goal >= under(high) ? high : heightFor(under, goal, low, high);
    const rest = height === high ? 0 : goal - under(height);
    // Le reste va aux cases les plus basses de la pente : une par colonne au plus, seules à ranger.
    const more = new Set(cells.filter((c) => at(c, height + 1) > at(c, height)).sort((a, b) => a.base - b.base).slice(0, Math.max(0, rest)));
    let changed = false;
    for (const c of cells) {
      const level = at(c, height) + (more.has(c) ? 1 : 0);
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
    const d = distances(cuve, s.sinks, this.period, this.profile.slope);
    // La chute d'en dehors reste debout ; la colonne d'une source descend avec les autres.
    const sourced = this.measure(cuve).sourced;
    const n = -this.whole(cuve, -amount);
    // Le reste reste sur les cases les plus hautes de la pente, les plus loin des ouvertures : d'un battement à l'autre, aucune ne remonte.
    const cells = listOf(cuve)
      .filter((c) => !s.falls.has(c.column) && !(s.feeders.has(c.column) && sourced[c.column] === 0) && !(sourced[c.column]! > 0 && this.trickling(cuve, c.key)))
      .map((c) => {
        const now = cuve.water.get(c.key)!;
        return { key: c.key, base: FLUID_LEVELS * c.y + this.profile.slope * d[c.column]!, keep: Math.min(now, clamp(s.drainTo - FLUID_LEVELS * c.y)), now };
      })
      .filter((c) => c.now > c.keep);
    if (n === 0) return cells.length > 0;
    const at = (c: (typeof cells)[number], height: number) => Math.min(c.now, Math.max(c.keep, clamp(height - c.base)));
    const under = (height: number) => cells.reduce((sum, c) => sum + at(c, height), 0);
    const goal = cells.reduce((sum, c) => sum + c.now, 0) - n;
    const low = FLUID_LEVELS * Math.min(...cuve.columns.map((col) => col.floor));
    const done = goal <= under(low);
    const height = done ? low : heightFor(under, goal, low, FLUID_LEVELS * (cuve.rim + 1) + this.profile.slope * cuve.columns.length);
    const rest = done ? 0 : goal - under(height);
    const more = new Set(cells.filter((c) => at(c, height + 1) > at(c, height)).sort((a, b) => b.base - a.base).slice(0, Math.max(0, rest)));
    let changed = false;
    for (const c of cells) {
      const level = at(c, height) + (more.has(c) ? 1 : 0);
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
        return (cuve.sources.has(next) ? FLUID_LEVELS : (cuve.water.get(next) ?? 0)) > level + this.profile.slope;
      });
      const above = cuve.columns[column(cuve, x, z)]!.keys.some((k) => k > key && (cuve.water.get(k) ?? 0) > 0);
      if (level < FLUID_LEVELS && (beside || above)) out.add(cuve);
      else this.host.settled(key);
    }
    return out;
  }

  /** Ramène la surface à plat, `FLATTEN_RATE` seizièmes par case et par battement, sans rien perdre ni créer. */
  private move(cuve: Cuve, beats: number): boolean {
    const most = FLATTEN_RATE * beats;
    const target = flatLayout(cuve, cuve.volume);
    const room = (rate: number, sign: 1 | -1) => [...target].reduce((sum, [key, level]) => sum + Math.max(0, Math.min(rate, sign * (level - cuve.water.get(key)!))), 0);
    let into = Math.min(room(most, 1), room(most, -1));
    let away = into;
    const order = [...target.keys()].sort((a, b) => a - b);
    const changes: [number, number][] = [];
    for (const key of order) {
      const now = cuve.water.get(key)!;
      const n = Math.min(into, most, target.get(key)! - now);
      if (n <= 0) continue;
      into -= n;
      changes.push([key, now + n]);
    }
    for (const key of order.reverse()) {
      const now = cuve.water.get(key)!;
      const n = Math.min(away, most, now - target.get(key)!);
      if (n <= 0) continue;
      away -= n;
      changes.push([key, now - n]);
    }
    for (const [key, level] of changes) this.set(cuve, key, level);
    return changes.length > 0;
  }

  /** Un bilan ; sans `apply`, seuls les écoulements sont relevés. `only` : les seules cuves lues et changées. */
  private *balance(apply: boolean, only?: ReadonlySet<Cuve>): Generator<number, Result> {
    // Battements à couvrir, réseau par réseau.
    const beats = new Map<Cuve, number>();
    if (apply) {
      for (const network of this.connected()) {
        if (network.some((cuve) => this.early.has(cuve))) continue;
        const n = Math.min(CADENCE_MAX, Math.max(1, ...network.map((cuve) => cuve.beats ?? 1)));
        for (const cuve of network) beats.set(cuve, n);
      }
    }
    const byCuve = new Map<Cuve, State>();
    for (const cuve of this.cuves) {
      // Une cuve que ce bilan ne change pas garde ce qui lui tombe dessus, pour le prochain qui la changera.
      if (only && !only.has(cuve)) continue;
      // Une mesure gardée ne coûte presque rien.
      const cost = cuve.measure ? cuve.columns.length : cuve.cells.size;
      const state = this.read(cuve, beats.get(cuve) ?? 1);
      byCuve.set(cuve, state);
      // Un grand canal donne autant d'arrivées à chaque trou qu'il a de sources : ce travail se répartit aussi.
      yield cost + state.heard;
    }
    if (apply) {
      this.wait(byCuve);
      for (const s of byCuve.values()) {
        s.cuve.beats = 0;
        if (s.landed) s.cuve.pour = undefined;
      }
    }
    const states = [...byCuve.values()];
    const moved = new Set<Cuve>();
    if (apply) {
      for (const s of states) if (!this.early.has(s.cuve) && this.trim(s)) moved.add(s.cuve);
    }
    for (const s of states) {
      s.exits = this.exits(s);
      yield CUVE_COST;
    }
    const fronts = new Map<State, Map<number, number>>();
    for (const s of states) {
      if (!apply || s.cuve.sources.size === 0) continue;
      const { writes, springs } = this.front(s);
      s.cuve.springing = springs > 0;
      yield springs > 0 ? s.cuve.cells.size : s.cuve.columns.length;
      if (springs === 0) continue;
      s.spreading = springs;
      fronts.set(s, writes);
    }
    // Rien ne passe d'une cuve que ce bilan change à une autre : ce qui est donné est reçu.
    const links = this.links(byCuve);
    yield states.length * CUVE_COST;
    yield* this.press(states, links);
    this.gaugeLinks(links);
    const pours = new Map<State, Pouring[]>();
    for (const s of states) pours.set(s, this.drains(s));
    if (!apply) return { moved: [], states };
    const holed = states.every((s) => this.early.has(s.cuve)) ? new Set<Cuve>() : this.holed();
    for (const s of states) {
      const before = s.cuve.volume;
      // Tant que son front court, une source ne fournit que ce qu'il écrit, et les fuites ne reprennent rien.
      const spread = fronts.get(s);
      let written = 0;
      for (const [key, level] of spread ?? []) {
        written += level - s.cuve.water.get(key)!;
        if (this.set(s.cuve, key, level)) moved.add(s.cuve);
      }
      let net = s.inflow - (spread ? FILL_RATE * s.spreading * s.beats : 0) + s.linked - s.out;
      if (spread) net = Math.max(0, net);
      // La surface monte d'un bloc par battement au plus ; ce que les autres cuves donnent n'est pas borné, pour ne rien perdre.
      if (net > 0) net = Math.min(net, Math.max(FLUID_LEVELS * this.surface(s.cuve).area * s.beats, s.linked - s.out));
      // Les miettes de calcul ne tiennent pas le réseau éveillé, ni l'écart d'un réseau à l'équilibre ; une chute, elle, se rembourse encore.
      if (Math.abs(net) < 1e-6 || (s.steady && ![...s.cuve.sources].some((source) => this.debts.has(source)))) net = 0;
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
      if (net <= 0 && s.inflow + s.linked > 0 && holed.has(s.cuve) && this.move(s.cuve, s.beats)) moved.add(s.cuve);
      else if (net > 0 && this.rise(s, net)) moved.add(s.cuve);
      else if (net < 0 && !this.early.has(s.cuve) && this.drain(s, -net)) moved.add(s.cuve);
      // Dans un réseau qui se remplit, une cuve qui remonte a fini de baisser.
      if (s.fed && s.cuve.volume > before) s.cuve.mayFall = false;
      // Pendant l'étalement, ne tombe que ce que le front et la montée n'ont pas pris.
      const left = spread ? Math.max(0, s.inflow + s.linked - written - net - s.sent) : Infinity;
      if (!this.early.has(s.cuve)) for (const cuve of this.spill(s, before, left, pours.get(s)!, byCuve)) moved.add(cuve);
      if (net !== 0) yield s.cuve.cells.size;
    }
    // Plusieurs chutes dans la même cuve : c'est leur somme qui se compare à celle du battement précédent.
    for (const s of states) if (s.given > 0 && s.given !== s.poured) moved.add(s.cuve);
    // Un réseau qu'une source alimente garde ses surfaces : les remettre à plat entre deux apports les ferait aller et venir.
    const sourced = new Set(states.filter((s) => s.inflow > 0));
    for (const s of sourced) {
      for (const link of links) {
        const other = link.from === s ? link.to : link.to === s ? link.from : undefined;
        if (other) sourced.add(other);
      }
    }
    // Une cuve sans apport ni vidange revient à plat.
    for (const s of states) {
      if (s.inflow + s.linked > 0 || s.cuve.water.size === 0 || s.falls.size > 0) continue;
      if (s.out > 0 || s.cuve.flat || s.cuve.volume === 0 || (sourced.has(s) && !holed.has(s.cuve))) continue;
      if (this.move(s.cuve, s.beats)) moved.add(s.cuve);
      else s.cuve.flat = true;
      yield s.cuve.cells.size;
    }
    return { moved: [...moved], states };
  }

  /** Retire les réseaux d'une cuve qui ne sait pas encore ce qu'elle reçoit : ils attendent le battement suivant, sans retenir les autres. */
  private wait(states: Map<Cuve, State>): void {
    const waiting = new Set<Cuve>();
    for (const s of states.values()) {
      s.cuve.stalls = s.unknown ? (s.cuve.stalls ?? 0) + 1 : 0;
      if (s.unknown && s.cuve.stalls <= STALL_MAX) waiting.add(s.cuve);
    }
    if (waiting.size === 0) return;
    for (const network of this.connected()) if (network.some((cuve) => waiting.has(cuve))) for (const cuve of network) states.delete(cuve);
    this.skipped = true;
  }

  private isNear(cuve: Cuve, viewers: readonly Viewer[]): boolean {
    const [minX, maxX, minY, maxY, minZ, maxZ] = cuve.box;
    const axis = (v: number, min: number, max: number) => Math.max(0, Math.abs(nearest((min + max) / 2 - v, this.period)) - (max - min) / 2);
    return viewers.some((v) => axis(v[0], minX, maxX) <= FLUID_RANGE && axis(v[2], minZ, maxZ) <= FLUID_RANGE && v[1] >= minY - FLUID_RANGE && v[1] <= maxY + FLUID_RANGE);
  }
}
