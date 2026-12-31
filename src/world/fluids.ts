import { FLUID_LEVELS } from "./blocks";
import { decode, HORIZONTAL, keyOf } from "./cellKey";
import { CHUNK_SIZE } from "./chunk";
import { Currents, GAIN_MAX } from "./current";
import { nearest } from "./topology";
import type { World } from "./world";
import { FED_REACH, flowOf, type FlowProfile } from "./viscosity";
import { SEA_LEVEL } from "./worldgen";

/** Cellule vue par la simulation : vide, fluide (nom + volume, 1 = cellule pleine) ou obstacle. Partagée (mémo de lecture) : jamais modifiée. */
interface Cell {
  readonly kind: "empty" | "fluid" | "blocked";
  readonly fluid: string;
  /** Volume en fraction de la cellule (0..1). */
  readonly v: number;
  /** Source naturelle : inépuisable, jamais écrasée. Pleine, ou moins haute (`v` < 1) dans le lit d'une rivière. */
  readonly source: boolean;
}
const BLOCKED: Cell = { kind: "blocked", fluid: "", v: 0, source: false };
/** Cases du mémo de lecture (puissance de 2). */
const MEMO_SIZE = 1 << 14;
const memoSlot = (x: number, y: number, z: number): number => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & (MEMO_SIZE - 1);
const EMPTY: Cell = { kind: "empty", fluid: "", v: 0, source: false };

/** Position d'un joueur (x, y, z) : la simulation n'avance qu'autour d'eux. */
export type Viewer = readonly [number, number, number];

/** Rayon d'activité autour d'un joueur, en blocs. */
export const FLUID_RANGE = 96;
/** Pas entre deux mises à jour des cellules dormantes et des chunks réveillés. */
const REFRESH_EVERY = 10;

/** Vrai si la case est à `FLUID_RANGE` au plus d'un joueur, sur chaque axe. */
export const nearViewers = (x: number, y: number, z: number, viewers: readonly Viewer[], period: number): boolean =>
  viewers.some((v) => Math.abs(y - v[1]) <= FLUID_RANGE && Math.abs(nearest(x - v[0], period)) <= FLUID_RANGE && Math.abs(nearest(z - v[2], period)) <= FLUID_RANGE);

export interface FluidChange {
  x: number;
  y: number;
  z: number;
  id: number;
}

/** Distance maximale (en cases) à laquelle une cellule bloquée cherche un trou. */
const DROP_RADIUS = 8;
/** Au plus de combien la case où un cours d'eau tombe dans un bassin dépasse ses voisines. */
const POND_RISE = 6 / FLUID_LEVELS;
/** Volume gardé au pied d'une chute qui arrive sur la mer ou un lac : le rideau reste continu au lieu de clignoter. */
const SPLASH = 1 / FLUID_LEVELS;
/** Volume gardé par la case où une chute alimentée frappe un bloc avant de repartir par ses bords : la colonne va jusqu'au bloc, sans vide. */
const STRIKE_FILM = 2 / FLUID_LEVELS;
/** Volume que garde une case qui se vide vers un trou tant que l'amont l'alimente : sans lui, elle partirait d'un coup et couperait la nappe en deux. */
const TRAIL = 1 / FLUID_LEVELS;
/** Un filet qui n'a pas voulu tomber depuis plus de STREAM_GAP pas est considéré comme arrêté. */
const STREAM_GAP = 4;
/** Le débit reste stable s'il ne dépasse pas 1/(voisines libres + soi) : au-delà, l'eau en terrain ouvert oscille en damier (cases pleines et vides alternées). */
const stableK = (k: number, openSides: number): number => Math.min(k, 1 / (openSides + 1));
/** Différence de charge sous laquelle la remontée par vases communicants s'arrête (deux seizièmes) ; c'est aussi la pente de repos de l'eau. */
const EPS = 2 / FLUID_LEVELS;
/** Dépassement de `EPS` sous lequel l'eau alimentée se met au repos : un seizième de niveau, invisible. */
const EPS_REST = 1 / 256;
/** Un film plus mince que ça (en fraction de cellule) se dirige vers le trou le plus proche au lieu de caler. */
const FILM = 1 / 8;
/** Écart de charge sous lequel l'eau finie s'arrête : presque nul, sa surface devient plane. */
const EPS_FINITE = 1 / 1024;
export { FED_REACH };
/** Taille maximale d'une nappe explorée ; au-delà elle est traitée comme naturelle (elle ne remonte pas). Borne le coût de l'exploration. */
const NAPPE_MAX = 16384;
/** Durée de validité d'une nappe mémorisée, en pas. */
const NAPPE_TTL = 10;
/** Le pied d'une chute alimentée reste « alimenté » pendant ce nombre de pas (× viscosité) après la dernière goutte : un rideau a des trous. */
const IMPACT_TICKS = 30;
/** Volume à partir duquel une cellule est considérée comme pleine pour transmettre la pression (affichée 16/16). */
const PRESSURE_FULL = 1 - 1 / (2 * FLUID_LEVELS);
/** Volume minimal d'une couche d'eau (un demi-niveau : en dessous le bloc serait de l'air) : une couche plus mince qui n'avance plus s'évapore. */
const MIN_VOLUME = 1 / (2 * FLUID_LEVELS);
/** Nombre de pas d'immobilité avant qu'une case du front s'évapore : l'évaporation recule d'une case au rythme dont l'eau avance. */
const EVAPORATE_AFTER = 2;
/**
 * Passes d'étalement horizontal par pas, au plus (l'eau alimentée : 8). Chaque passe reste stable (débit ≤ 1/(voisines + 1)) : en milieu
 * ouvert comme en canal, plusieurs passes multiplient le débit sans l'oscillation en damier qu'un coefficient plus fort provoquerait.
 */
const SPREAD_PASSES = flowOf(1).passes;
/** Niveau affiché d'un fluide visqueux : il ne change que si le volume s'en écarte d'autant (sinon il hésite entre deux niveaux). */
const HOLD = 0.75;
/** Reste de calcul d'un fluide visqueux, ramené à zéro : sinon la case d'une chute coupée resterait active sans fin. */
const TRACE = 1e-8;
/** De même pour l'eau, avec une marge plus fine : un volume qui tremble juste à la limite d'arrondi ferait clignoter la case. */
const HOLD_WATER = 0.55;
/** Pas sans contact avec un fluide froid au bout desquels une case brûlante cesse de se figer. */
const COOL_PATIENCE = 10;
/** Cases en train de se figer traitées par pas ; les suivantes attendent, comme le reste des fluides. */
const COOL_MAX = 2048;
/** Niveaux à partir desquels une case de lave laisse de la pierre en se figeant : tout film visible, sinon le front fondrait et reviendrait sans fin. */
const STONE_LEVELS = 1;
const FULL = 1 - 1e-9;
/** Une case que l'eau alimentée vient d'atteindre se remplit doucement (`GAIN_MAX` par pas) pendant ce nombre de pas. */
const YOUNG_TICKS = 8;
/** Dans une zone qui se réveille (partie chargée, joueur qui approche), l'eau ne gagne pas de terrain sec pendant ce temps : les chutes et leurs cours se reforment d'abord. */
const CALM_TICKS = 30;

/** Ce que la simulation sait de l'eau d'une cellule : est-elle alimentée par une source, et jusqu'où peut-elle encore aller ? */
interface Flow {
  /** Cases horizontales que cette eau peut encore parcourir (0..FED_REACH), ou -1 : eau finie, hors de portée de toute source. */
  reach: number;
  /** La nappe touche une source : elle ne remonte jamais. */
  natural: boolean;
  /** Cette eau vient de franchir un bord ou tombe : le pied de sa chute repart avec toute la portée. */
  falling: boolean;
  until: number;
}
const SOURCE_FLOW: Flow = { reach: FED_REACH, natural: true, falling: false, until: Infinity };
/** Les 6 voisines (dessus, dessous, puis les 4 horizontales), dans l'ordre où la réaction lave/eau les examine. */
const AROUND: readonly (readonly [number, number, number])[] = [[0, 1, 0], [0, -1, 0], ...HORIZONTAL.map(([dx, dz]) => [dx, 0, dz] as const)];

/**
 * Simulation de fluides à volume conservé (déterministe, pas fixe) selon un modèle hydraulique simplifié : chaque cellule contient
 * un volume fractionnaire d'un seul fluide ; la charge est « altitude + volume » (une cellule pleine sous du fluide prend la charge
 * de la colonne au-dessus : vases communicants) ; le débit entre deux cellules voisines est proportionnel à la différence de charge ;
 * tous les transferts d'un pas sont calculés sur un instantané, bornés par le volume disponible et la place restante, puis appliqués
 * ensemble. Le monde ne garde que 16 niveaux par bloc (réseau, sauvegarde) : le volume précis reste ici, le bloc en est l'arrondi.
 *
 * Une seule règle, en milieu clos comme ouvert, selon l'origine de l'eau :
 * - alimentée (reliée à une source du monde, à moins de `FED_REACH` cases) : elle suit une pente et ne dépasse jamais cette portée ;
 * - finie (versée par un joueur) : elle s'aplanit, garde son volume et, si sa nappe ne touche aucune source, remonte par vases communicants.
 * Le volume fini ne se perd que par la réaction lave/eau, l'absorption par la mer, un bloc posé dedans et les traces de moins d'un demi-niveau.
 * Le monde reste la source de vérité (murs, tore et journal inclus).
 */
export class FluidSim {
  private active = new Set<number>();
  /** Cellules actives mais trop loin de tout joueur : en attente de leur approche. */
  private dormant = new Set<number>();
  /** Chunks modifiés dont les fluides ont déjà été réveillés (et qui sont encore proches). */
  private awake = new Set<string>();
  private changes = new Map<number, number>();
  /**
   * Mémo des lectures : chaque cellule est lue par elle-même, ses voisines, les charges des colonnes et chaque passe d'étalement.
   * Table à adressage direct (une case par empreinte de x, y, z, la dernière lue l'emporte) : ni clé de 46 bits à hacher, ni allocation.
   * Une case ne vaut que pour le pas en cours (`memoTick`) et elle est effacée dès que sa cellule change (simulation, joueur ou mod).
   */
  private readonly memoX = new Int32Array(MEMO_SIZE);
  private readonly memoY = new Int32Array(MEMO_SIZE);
  private readonly memoZ = new Int32Array(MEMO_SIZE);
  private readonly memoTick = new Int32Array(MEMO_SIZE).fill(-1);
  private readonly memoCell: Cell[] = new Array<Cell>(MEMO_SIZE).fill(BLOCKED);
  /**
   * Cellules écrites dont les voisines sont déjà dans l'ensemble actif courant (même adressage direct) : une cellule écrite à chaque passe
   * n'y réinscrit pas ses 7 voisines (un ajout en double ne change rien à l'ensemble, ni à son ordre). Vaut pour un ensemble (`activeEpoch`).
   */
  private readonly wroteX = new Int32Array(MEMO_SIZE);
  private readonly wroteY = new Int32Array(MEMO_SIZE);
  private readonly wroteZ = new Int32Array(MEMO_SIZE);
  private readonly wroteEpoch = new Int32Array(MEMO_SIZE).fill(-1);
  private activeEpoch = 0;
  /** Volume précis des cellules dont le volume n'est pas exactement niveau/16 (y compris les films trop minces pour un bloc). */
  private precise = new Map<number, { fluid: string; v: number }>();
  private applying = false;
  /** Cellules visqueuses en attente de leur tour, par cadence. */
  private later = new Map<number, Set<number>>();
  /** Cases brûlantes au contact d'un fluide froid, en train de se figer : premier pas et dernier contact. Non sauvegardé. */
  /** Cases en train de se figer ; `v` : leur plus grand volume depuis le contact (la nappe de lave, elle, continue de couler). */
  private cooling = new Map<number, { since: number; last: number; v: number }>();
  /** Cellules trop minces et immobiles : nombre de pas consécutifs. */
  private thinTicks = new Map<number, { n: number; v: number }>();
  /** Nappes explorées (clé de cellule → origine de son eau) ; vidé dès qu'un bloc change de l'extérieur. */
  private flows = new Map<number, Flow>();
  /** Pieds des chutes alimentées : le rideau peut s'interrompre un instant sans que le bassin d'arrivée perde sa source. */
  private impacts = new Map<number, Flow>();
  private tickCount = 0;
  /** Eau tombée de la sortie d'un cours d'eau dans un bassin pendant le pas en cours. */
  private readonly splashes = new Map<number, { fx: number; fz: number; x: number; y: number; z: number; fluid: string; v: number }>();
  /** Chutes en cours : pas où elles peuvent franchir un bloc, et dernier pas où elles ont voulu tomber. */
  private streams = new Map<number, { readyAt: number; last: number }>();
  /** Cours d'eau : lits qui mènent les chutes alimentées jusqu'à un lac, un bassin ou un bord. */
  private readonly currents: Currents;
  private calmUntil = 0;
  /** Cases que l'eau vient d'atteindre : pas de leur première goutte. */
  private born = new Map<number, number>();
  /** Bord de l'eau alimentée : pas où cette case peut mouiller ses voisines sèches, et dernier pas où elle l'a voulu. */
  private fronts = new Map<number, { readyAt: number; last: number }>();
  /**
   * Cellules canoniques réutilisées (`World.canonInto`), une par usage pour qu'un appel imbriqué n'écrase pas celle de l'appelant :
   * la simulation résout des coordonnées des centaines de milliers de fois par seconde, sans allouer.
   */
  private readonly atRead = { x: 0, z: 0 };
  private readonly atWrite = { x: 0, z: 0 };
  private readonly atActivate = { x: 0, z: 0 };
  private readonly atFlow = { x: 0, z: 0 };
  private readonly atSide = { x: 0, z: 0 };
  private readonly atDrop = { x: 0, z: 0 };
  private readonly atReact = { x: 0, z: 0 };

  /**
   * `seaLevel` : hauteur (y) de la surface de la mer et des lacs. L'eau d'une case juste au-dessus (y = niveau + 1) qui repose sur de l'eau pleine
   * (source ou case pleine) est absorbée : les rivières et cascades se jettent dans le lac ou la mer sans les faire monter ni déborder.
   */
  constructor(private world: World, private seaLevel: number = SEA_LEVEL) {
    const canAccept = (cell: Cell, fluid: string) => cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === fluid && !cell.source);
    this.currents = new Currents({
      get period() {
        return world.topology?.period ?? 0;
      },
      canon: (x, z) => world.canon(x, z),
      ground: (x, y, z, fluid) => {
        const cell = this.read(x, y, z);
        if (cell.kind === "blocked" || (cell.kind === "fluid" && cell.fluid !== fluid)) return "wall";
        if (cell.source) return "level";
        const below = this.read(x, y - 1, z);
        if (below.kind === "blocked" || (below.kind === "fluid" && below.fluid !== fluid)) return "floor";
        return below.kind === "fluid" && (below.source || below.v >= FULL) ? "lake" : "drop";
      },
      volume: (x, y, z, fluid) => {
        const cell = this.read(x, y, z);
        return canAccept(cell, fluid) ? cell.v : null;
      },
      setVolume: (x, y, z, fluid, v) => this.write(x, y, z, fluid, v),
      fall: (fx, fz, x, y, z, fluid, v) => this.fallFrom(fx, fz, x, y, z, fluid, v),
    });
    world.addChangeListener((x, y, z, previous, next) => {
      this.forget(x, y, z);
      if (this.applying) return;
      const key = keyOf(x, y, z);
      // Une nappe qui change loin de nos fluides ne nous concerne pas : sinon chacune de ses cases relancerait les cours d'eau.
      if (this.isSheetOrAir(previous) && this.isSheetOrAir(next) && !this.oldFluidAround(x, y, z)) {
        this.precise.delete(key);
        return;
      }
      this.flows.clear();
      this.currents.invalidate();
      const old = this.volumeOf(key, previous);
      this.precise.delete(key); // modifié de l'extérieur (joueur, mod) : le bloc fait foi
      this.activateAround(x, y, z);
      if (old) this.merge(x, y, z, next, old);
    });
  }

  /** Vrai pour un bloc que ce moteur ne gère pas : fluide calculé en nappe. */
  private isSheet(id: number): boolean {
    const f = this.world.registry.get(id).fluid;
    return f !== undefined && this.world.registry.fluidDef(f.fluid)!.sheet === true;
  }

  private isSheetOrAir(id: number): boolean {
    return id === 0 || this.isSheet(id);
  }

  /** Vrai si l'une des 6 voisines contient un fluide de ce moteur. */
  private oldFluidAround(x: number, y: number, z: number): boolean {
    return AROUND.some(([dx, dy, dz]) => {
      const id = this.world.getBlock(x + dx, y + dy, z + dz);
      return this.world.registry.get(id).fluid !== undefined && !this.isSheet(id);
    });
  }

  /** Volume (0..1) et fluide de l'eau finie que contenait la cellule avant la modification, ou null. */
  private volumeOf(key: number, previous: number): { fluid: string; v: number } | null {
    const precise = this.precise.get(key);
    const f = this.world.registry.get(previous).fluid;
    if (f && !f.source && !this.isSheet(previous)) return { fluid: f.fluid, v: precise && precise.fluid === f.fluid ? precise.v : f.level / FLUID_LEVELS };
    if (previous === 0 && precise && precise.v > 0) return { fluid: precise.fluid, v: precise.v };
    return null;
  }

  /**
   * Un bloc de fluide posé sur le même fluide s'y ajoute au lieu de le remplacer : la cellule se remplit (au plus 1) et le surplus
   * va aux cases voisines de la couche qui ont de la place (puis, à défaut, à la case du dessus).
   */
  private merge(x: number, y: number, z: number, next: number, old: { fluid: string; v: number }): void {
    const f = this.world.registry.get(next).fluid;
    if (!f || f.source || f.fluid !== old.fluid) return;
    const total = old.v + f.level / FLUID_LEVELS;
    this.applying = true;
    try {
      this.write(x, y, z, f.fluid, Math.min(1, total));
      let rest = total - 1;
      const seen = new Set<number>([keyOf(x, y, z)]);
      const queue: { x: number; z: number }[] = [{ x, z }];
      for (let i = 0; i < queue.length && rest > 1e-12 && queue.length < NAPPE_MAX; i++) {
        const node = queue[i]!;
        for (const [dx, dz] of HORIZONTAL) {
          const c = this.world.canon(node.x + dx, node.z + dz);
          if (!c) continue;
          const k = keyOf(c.x, y, c.z);
          if (seen.has(k)) continue;
          seen.add(k);
          const cell = this.read(c.x, y, c.z);
          if (!(cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === f.fluid && !cell.source))) continue;
          queue.push(c);
          const give = Math.min(1 - cell.v, rest);
          if (give > 1e-12) {
            this.write(c.x, y, c.z, f.fluid, cell.v + give);
            rest -= give;
            if (rest <= 1e-12) break;
          }
        }
      }
      if (rest > 1e-12) {
        const above = this.read(x, y + 1, z);
        if (this.world.contains(y + 1) && this.accepts(above, f.fluid)) this.write(x, y + 1, z, f.fluid, above.v + Math.min(1 - above.v, rest));
      }
    } finally {
      this.applying = false;
    }
  }

  /** Nombre de cellules en attente d'un traitement. */
  get activeCount(): number {
    let n = this.active.size + this.cooling.size;
    for (const set of this.later.values()) n += set.size;
    return n;
  }

  private profile(fluid: string): FlowProfile {
    return flowOf(this.world.registry.fluidDef(fluid)!.viscosity);
  }

  /** Active la cellule et ses 6 voisines (le fluide peut devoir bouger). */
  activateAround(x: number, y: number, z: number): void {
    this.activate(x, y, z);
    this.activate(x, y + 1, z);
    this.activate(x, y - 1, z);
    for (const [dx, dz] of HORIZONTAL) this.activate(x + dx, y, z + dz);
  }

  activate(x: number, y: number, z: number): void {
    if (!this.world.contains(y)) return;
    const c = this.atActivate;
    if (this.world.canonInto(x, z, c)) this.active.add(keyOf(c.x, y, c.z));
  }

  /** Modifications faites par la simulation depuis le dernier appel (dernier état de chaque cellule), à diffuser. */
  drainChanges(): FluidChange[] {
    const out: FluidChange[] = [];
    for (const [key, id] of this.changes) {
      const [x, y, z] = decode(key);
      out.push({ x, y, z, id });
    }
    this.changes.clear();
    return out;
  }

  /** Cellules dormantes (loin des joueurs). */
  get dormantCount(): number {
    return this.dormant.size;
  }

  /** Volume précis d'une cellule, en niveaux (0..16, fractionnaire). */
  volumeAt(x: number, y: number, z: number): number {
    const cell = this.read(x, y, z);
    return cell.kind === "fluid" ? cell.v * FLUID_LEVELS : 0;
  }

  /** Volume total d'un fluide (ou de tous) dans une boîte, en niveaux ; les sources ne comptent pas. */
  totalVolume(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, fluid = ""): number {
    let total = 0;
    for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
      const cell = this.read(x, y, z);
      if (cell.kind === "fluid" && !cell.source && (fluid === "" || cell.fluid === fluid)) total += cell.v * FLUID_LEVELS;
    }
    return total;
  }

  private isNear(x: number, y: number, z: number, viewers: readonly Viewer[]): boolean {
    return nearViewers(x, y, z, viewers, this.world.topology?.period ?? 0);
  }

  /** Réveille les cellules dormantes qui sont devenues proches et les fluides des chunks modifiés entrés dans la zone. */
  private refresh(viewers: readonly Viewer[]): void {
    for (const key of [...this.dormant]) {
      const [x, y, z] = decode(key);
      if (this.isNear(x, y, z, viewers)) {
        this.dormant.delete(key);
        this.active.add(key);
      }
    }
    const world = this.world;
    for (const key of world.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      const near = this.isNear(cx * CHUNK_SIZE + CHUNK_SIZE / 2, cy * CHUNK_SIZE + CHUNK_SIZE / 2, cz * CHUNK_SIZE + CHUNK_SIZE / 2, viewers);
      if (!near) {
        this.awake.delete(key);
        continue;
      }
      if (this.awake.has(key)) continue;
      this.awake.add(key);
      for (const [index, id] of world.chunkEdits(key)) {
        if (!world.registry.get(id).fluid || this.isSheet(id)) continue;
        this.calmUntil = this.tickCount + CALM_TICKS;
        this.activateAround(cx * CHUNK_SIZE + (index % CHUNK_SIZE), cy * CHUNK_SIZE + Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE)), cz * CHUNK_SIZE + (Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE));
      }
    }
  }

  /**
   * Un pas : traite au plus `maxCells` cellules actives (celles qui attendent depuis le plus longtemps, dans l'ordre de bas en haut) ; renvoie le nombre traité.
   * Avec `viewers`, seules les cellules proches d'un joueur avancent ; les autres dorment jusqu'à son approche.
   * Chaque pas a trois phases : chute verticale (cellule par cellule, de bas en haut), puis étalement horizontal
   * calculé sur un instantané pour que tous les voisins reçoivent en même temps (pas de direction privilégiée), et enfin
   * la remontée par vases communicants des nappes finies.
   */
  step(maxCells = 2048, viewers?: readonly Viewer[]): number {
    this.tickCount++;
    if (this.tickCount % 200 === 0) {
      for (const [k, f] of this.flows) if (f.until <= this.tickCount) this.flows.delete(k);
      for (const [k, s] of this.streams) if (this.tickCount - s.last > STREAM_GAP * 8) this.streams.delete(k);
      for (const [k, s] of this.fronts) if (this.tickCount - s.last > STREAM_GAP * 8) this.fronts.delete(k);
      for (const [k, at] of this.born) if (this.tickCount - at >= YOUNG_TICKS) this.born.delete(k);
    }
    this.settle(viewers);
    // Les cellules visqueuses dont c'est le tour passent devant.
    for (const [every, set] of this.later) {
      if (this.tickCount % every !== 0 || set.size === 0) continue;
      this.active = new Set([...set, ...this.active]);
      set.clear();
    }
    let keys = [...this.active];
    if (viewers) {
      if (this.tickCount % REFRESH_EVERY === 1) this.refresh(viewers);
      keys = [...this.active].filter((key) => {
        const [x, y, z] = decode(key);
        if (this.isNear(x, y, z, viewers)) return true;
        this.dormant.add(key);
        return false;
      });
    }
    // `active` garde l'ordre d'arrivée : les cellules reportées au pas précédent passent avant celles qui viennent d'être réactivées
    // (sinon les plus basses, réactivées sans cesse, prendraient toujours la place des plus hautes). Le lot est ensuite trié de bas en haut.
    const deferred = keys.slice(maxCells);
    this.active = new Set(deferred);
    this.activeEpoch++;
    // Une chute reportée faute de budget n'est pas arrêtée : sans cela son délai repartirait de zéro à chaque tour et elle ne tomberait jamais.
    for (const key of deferred) {
      const stream = this.streams.get(key);
      if (stream) stream.last = this.tickCount;
    }
    const batch = this.due(keys.length > maxCells ? keys.slice(0, maxCells) : keys);
    batch.sort((a, b) => a - b);
    // Coordonnées du lot, décodées une fois pour la chute et toutes les passes d'étalement.
    const at = new Int32Array(batch.length * 3);
    for (let i = 0; i < batch.length; i++) {
      const [x, y, z] = decode(batch[i]!);
      at[i * 3] = x;
      at[i * 3 + 1] = y;
      at[i * 3 + 2] = z;
    }
    this.applying = true;
    try {
      this.cool(viewers);
      for (let i = 0; i < batch.length; i++) this.fall(at[i * 3]!, at[i * 3 + 1]!, at[i * 3 + 2]!, batch[i]!);
      this.currents.step(this.tickCount, viewers && ((x, y, z) => !this.isNear(x, y, z, viewers)));
      this.splash();
      // Une passe sans aucun effet laisse l'état intact : les suivantes, qui ne font qu'étaler, n'en auraient pas davantage.
      for (let pass = 0; pass < SPREAD_PASSES; pass++) if (!this.spread(batch, at, pass)) break;
      this.rise(batch);
    } finally {
      this.applying = false;
    }
    return batch.length;
  }

  /** Les cellules du lot qui agissent à ce pas ; les visqueuses attendent leur tour. Les cases brûlantes au contact de l'eau se figent. */
  private due(keys: number[]): number[] {
    return keys.filter((key) => {
      const [x, y, z] = decode(key);
      const hot = this.hotAt(x, y, z);
      if (hot && !this.cooling.has(key) && this.coldAround(x, y, z, hot.fluid)) this.cooling.set(key, { since: this.tickCount, last: this.tickCount, v: hot.v });
      const cell = this.read(x, y, z);
      if (cell.kind !== "fluid") return true;
      const { every } = this.profile(cell.fluid);
      if (this.tickCount % every === 0) return true;
      let set = this.later.get(every);
      if (!set) this.later.set(every, (set = new Set()));
      set.add(key);
      return false;
    });
  }

  private read(x: number, y: number, z: number): Cell {
    const world = this.world;
    if (!world.contains(y)) return BLOCKED;
    const c = this.atRead;
    if (!world.canonInto(x, z, c)) return BLOCKED;
    const slot = memoSlot(c.x, y, c.z);
    if (this.memoTick[slot] === this.tickCount && this.memoX[slot] === c.x && this.memoY[slot] === y && this.memoZ[slot] === c.z) return this.memoCell[slot]!;
    const cell = this.readWorld(c.x, y, c.z, keyOf(c.x, y, c.z));
    this.memoTick[slot] = this.tickCount;
    this.memoX[slot] = c.x;
    this.memoY[slot] = y;
    this.memoZ[slot] = c.z;
    this.memoCell[slot] = cell;
    return cell;
  }

  /** Retire du mémo une cellule qui change (coordonnées canoniques). */
  private forget(x: number, y: number, z: number): void {
    const slot = memoSlot(x, y, z);
    if (this.memoX[slot] === x && this.memoY[slot] === y && this.memoZ[slot] === z) this.memoTick[slot] = -1;
  }

  /** Lecture du monde, sans mémo (coordonnées canoniques). */
  private readWorld(x: number, y: number, z: number, key: number): Cell {
    const id = this.world.getBlock(x, y, z);
    const precise = this.precise.get(key);
    if (id === 0) return precise && precise.v > 0 ? { kind: "fluid", fluid: precise.fluid, v: precise.v, source: false } : EMPTY;
    const fluid = this.world.registry.get(id).fluid;
    if (fluid) {
      // Une nappe est un obstacle (voir `hotAt` pour la lave).
      if (this.isSheet(id)) return BLOCKED;
      if (fluid.source === true) return { kind: "fluid", fluid: fluid.fluid, v: fluid.level / FLUID_LEVELS, source: true };
      const v = precise && precise.fluid === fluid.fluid ? precise.v : fluid.level / FLUID_LEVELS;
      return { kind: "fluid", fluid: fluid.fluid, v, source: false };
    }
    return BLOCKED;
  }

  /** Écrit le volume d'une cellule : le bloc en est l'arrondi à 16 niveaux, le volume précis est gardé à part. */
  private write(x: number, y: number, z: number, fluid: string, v: number): void {
    const c = this.atWrite;
    this.world.canonInto(x, z, c);
    const key = keyOf(c.x, y, c.z);
    this.forget(c.x, y, c.z);
    const viscous = this.world.registry.fluidDef(fluid)!.viscosity > 1;
    v = v <= (viscous ? TRACE : 0) ? 0 : Math.min(1, v);
    let level = Math.round(v * FLUID_LEVELS);
    if (viscous ? v > 0 : level > 0) {
      const shown = this.world.registry.get(this.world.getBlock(c.x, y, c.z)).fluid;
      if (shown && !shown.source && shown.fluid === fluid && Math.abs(v * FLUID_LEVELS - shown.level) < (viscous ? HOLD : HOLD_WATER)) level = shown.level;
    }
    if (v === 0 || (level > 0 && Math.abs(v - level / FLUID_LEVELS) < 1e-12)) this.precise.delete(key);
    else this.precise.set(key, { fluid, v });
    const id = level <= 0 ? 0 : this.world.registry.fluidBlock(fluid, level);
    if (this.world.getBlock(c.x, y, c.z) !== id && this.world.setBlock(c.x, y, c.z, id)) {
      this.changes.set(key, id);
      this.awake.add(`${Math.floor(c.x / CHUNK_SIZE)},${Math.floor(y / CHUNK_SIZE)},${Math.floor(c.z / CHUNK_SIZE)}`); // déjà en mouvement : rien à réveiller
    }
    const slot = memoSlot(c.x, y, c.z);
    if (this.wroteEpoch[slot] === this.activeEpoch && this.wroteX[slot] === c.x && this.wroteY[slot] === y && this.wroteZ[slot] === c.z) return;
    this.wroteEpoch[slot] = this.activeEpoch;
    this.wroteX[slot] = c.x;
    this.wroteY[slot] = y;
    this.wroteZ[slot] = c.z;
    this.activateAround(c.x, y, c.z);
  }

  /** Vrai si la cellule peut recevoir ce fluide (vide, ou même fluide pas encore plein ; jamais une source). */
  private accepts(cell: Cell, fluid: string): boolean {
    return cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === fluid && !cell.source && cell.v < FULL);
  }

  /** Charge hydraulique : altitude + volume ; une cellule pleine sous du même fluide prend la charge de la colonne au-dessus. */
  private head(x: number, y: number, z: number, cell: Cell, depth = 0): number {
    if (cell.kind !== "fluid") return y;
    if (cell.source) return y + cell.v;
    if (cell.v >= FULL && depth < 64) {
      const above = this.read(x, y + 1, z);
      if (above.kind === "fluid" && above.fluid === cell.fluid) {
        // L'épaisseur propre à une chute visqueuse ne pèse pas : sinon son pied, à peine plein, chasserait deux niveaux d'un coup, puis se remplirait, sans fin.
        const { column } = flowOf(this.world.registry.fluidDef(cell.fluid)!.viscosity);
        if (column > 0 && !above.source && above.v < FULL) return y + 1 + Math.max(0, above.v - column);
        return this.head(x, y + 1, z, above, depth + 1);
      }
    }
    return y + cell.v;
  }

  /** Origine de l'eau d'une cellule de fluide, mémorisée `NAPPE_TTL` pas pour toute la nappe. */
  private flowAt(x: number, y: number, z: number): Flow {
    const c = this.atFlow;
    this.world.canonInto(x, z, c);
    const cached = this.flows.get(keyOf(c.x, y, c.z));
    if (cached && cached.until > this.tickCount) return cached;
    const start = this.read(c.x, y, c.z);
    if (start.source) {
      const { range } = this.profile(start.fluid);
      return range === FED_REACH ? SOURCE_FLOW : { ...SOURCE_FLOW, reach: range };
    }
    return this.exploreNappe(c.x, y, c.z, start.fluid);
  }

  /** Les 6 voisines d'une cellule (4 horizontales d'abord, puis dessous et dessus), en coordonnées canoniques. */
  private neighbors(x: number, y: number, z: number): [number, number, number][] {
    const out: [number, number, number][] = [];
    const c = this.atSide;
    for (const [dx, dz] of HORIZONTAL) if (this.world.canonInto(x + dx, z + dz, c)) out.push([c.x, y, c.z]);
    out.push([x, y - 1, z], [x, y + 1, z]);
    return out;
  }

  /**
   * Explore la nappe (cellules du même fluide qui se touchent) et calcule la portée restante de chaque cellule. À partir des sources et des
   * pieds de chute, la portée baisse d'une case à chaque pas horizontal ; passer un bord (sol dessous, puis vide) la remet au maximum.
   * De l'eau qui redescend sur sa propre nappe garde sa portée : sinon un bassin plein s'élargirait sans fin.
   */
  private exploreNappe(x: number, y: number, z: number, fluid: string): Flow {
    const until = this.tickCount + NAPPE_TTL;
    const nappe = new Map<number, Flow>();
    const cells: [number, number, number][] = [[x, y, z]];
    nappe.set(keyOf(x, y, z), { reach: -1, natural: false, falling: false, until });
    const queue: [number, number, number][] = [];
    const { range } = this.profile(fluid);
    const feed = (px: number, py: number, pz: number, reach: number, falling: boolean) => {
      const flow = nappe.get(keyOf(px, py, pz));
      if (!flow || reach < flow.reach || (reach === flow.reach && (flow.falling || !falling))) return;
      flow.reach = reach;
      flow.falling = falling;
      queue.push([px, py, pz]);
    };
    const onGround = (px: number, py: number, pz: number) => this.read(px, py - 1, pz).kind === "blocked";
    let natural = false;
    for (let i = 0; i < cells.length; i++) {
      const [cx, cy, cz] = cells[i]!;
      const impact = this.impacts.get(keyOf(cx, cy, cz));
      if (impact && impact.until > this.tickCount) {
        natural = true;
        feed(cx, cy, cz, impact.reach, impact.falling);
      }
      for (const [nx, ny, nz] of this.neighbors(cx, cy, cz)) {
        const k = keyOf(nx, ny, nz);
        if (nappe.has(k)) continue;
        const cell = this.read(nx, ny, nz);
        if (cell.kind !== "fluid" || cell.fluid !== fluid) continue;
        if (cell.source) {
          natural = true;
          if (ny === cy) feed(cx, cy, cz, range - 1, onGround(nx, ny, nz));
          else if (ny > cy) feed(cx, cy, cz, range, true);
          continue;
        }
        if (cells.length >= NAPPE_MAX) {
          natural = true;
          continue;
        }
        nappe.set(k, { reach: -1, natural: false, falling: false, until });
        cells.push([nx, ny, nz]);
      }
    }
    for (let i = 0; i < queue.length; i++) {
      const [cx, cy, cz] = queue[i]!;
      const { reach, falling } = nappe.get(keyOf(cx, cy, cz))!;
      feed(cx, cy - 1, cz, falling ? range : reach, falling);
      // Une couche posée sur un bassin alimenté va aussi loin que lui (jamais plus) : sa surface plane couvre tout le bassin, sans marche au milieu.
      feed(cx, cy + 1, cz, reach, false);
      if (reach === 0) continue;
      const edge = onGround(cx, cy, cz);
      const c = this.atSide;
      for (const [dx, dz] of HORIZONTAL) if (this.world.canonInto(cx + dx, cz + dz, c)) feed(c.x, cy, c.z, reach - 1, edge);
    }
    for (const [k, flow] of nappe) {
      flow.natural = natural;
      this.flows.set(k, flow);
    }
    return nappe.get(keyOf(x, y, z))!;
  }

  /** L'eau qui arrive dans une cellule pas encore explorée hérite de celle qui l'envoie, jusqu'à la prochaine exploration de la nappe. */
  private inherit(key: number, from: Flow, reach: number, falling: boolean): boolean {
    const known = this.flows.get(key);
    if (known && known.until > this.tickCount && known.reach >= reach) return false;
    this.flows.set(key, { reach, natural: from.natural, falling, until: Math.min(from.until, this.tickCount + NAPPE_TTL) });
    return true;
  }

  /**
   * Une chute qui démarre (rien ne coulait de cette cellule depuis STREAM_GAP pas, × viscosité) attend `fallDelay` pas avant de franchir le
   * bloc suivant ; un filet déjà établi continue sans délai, même si l'eau du dessous s'étale aussitôt. À appeler à chaque pas où l'eau tombe,
   * y compris dans une cellule déjà mouillée (`wet`, sans délai) : sinon le filet passerait pour arrêté et la colonne se bloquerait.
   * Renvoie le débit maximal de ce pas (0 : le front attend).
   */
  private streamRate(key: number, fluid: string, wet: boolean): number {
    const now = this.tickCount;
    const { viscosity } = this.world.registry.fluidDef(fluid)!;
    const { every, fallDelay, frontMax, fallMax } = flowOf(viscosity);
    let s = this.streams.get(key);
    if (!s || now - s.last > STREAM_GAP * viscosity) {
      s = { readyAt: wet ? now - every : now + fallDelay, last: now };
      this.streams.set(key, s);
    }
    s.last = now;
    return now < s.readyAt ? 0 : now < s.readyAt + every ? frontMax : fallMax;
  }

  /** Vrai si l'eau alimentée de cette case peut mouiller une voisine sèche : elle avance d'une case tous les `frontDelay` pas. */
  private frontReady(key: number, viscosity: number): boolean {
    let f = this.fronts.get(key);
    if (!f || this.tickCount - f.last > STREAM_GAP * viscosity) this.fronts.set(key, (f = { readyAt: this.tickCount + flowOf(viscosity).frontDelay, last: 0 }));
    f.last = this.tickCount;
    if (this.tickCount >= f.readyAt) return true;
    this.active.add(key);
    return false;
  }

  /** Pas écoulés depuis que l'eau a atteint cette case (Infinity : établie). `dry` : elle l'atteint maintenant. */
  private ageOf(key: number, dry: boolean): number {
    let at = this.born.get(key);
    if (dry && at !== this.tickCount) this.born.set(key, (at = this.tickCount));
    return at === undefined || this.tickCount - at >= YOUNG_TICKS ? Infinity : this.tickCount - at;
  }

  /** Case entre des sources : `closed` si elle ne donne que sur elles, `open` si elle touche au moins deux sources et donne aussi ailleurs ; null sinon. */
  private holeAt(x: number, y: number, z: number, fluid: string): "closed" | "open" | null {
    let sources = 0;
    let others = 0;
    for (const [dx, dz] of HORIZONTAL) {
      const cell = this.read(x + dx, y, z + dz);
      if (cell.source && cell.fluid === fluid) sources++;
      else if (cell.kind !== "blocked") others++;
    }
    return others === 0 ? "closed" : sources >= 2 ? "open" : null;
  }

  /** L'eau alimentée qui tombe de (x, y, z) atteint-elle le sol, directement ou à travers une ou deux cases d'eau ? Son cours d'eau part de là. */
  private landing(x: number, y: number, z: number, fluid: string): void {
    let foot = y - 1;
    for (let n = 0; n < 2; n++) {
      const under = this.read(x, foot - 1, z);
      if (under.kind === "fluid" && under.fluid === fluid && !under.source) foot--;
    }
    if (this.read(x, foot - 1, z).kind === "blocked") this.currents.land(x, foot, z, fluid);
  }

  /** Phase verticale : chute dans la cellule du dessous. */
  private fall(x: number, y: number, z: number, key: number): void {
    const here = this.read(x, y, z);
    if (here.kind !== "fluid") return;
    const fluid = here.fluid;
    const def = this.world.registry.fluidDef(fluid)!;
    const p = flowOf(def.viscosity);
    if (this.tickCount % p.every !== 0) {
      this.active.add(key); // trop visqueux pour ce pas : on y revient
      return;
    }
    if (this.cooling.has(key)) return; // elle se fige : elle ne coule plus
    const below = this.read(x, y - 1, z);
    if (!this.accepts(below, fluid)) return;
    // La sortie d'un cours d'eau garde son niveau : seul ce qui le dépasse tombe.
    const spare = here.source ? p.sourceFall : here.v - Math.max(this.currents.held(key), p.column > 0 && this.poured(x, y, z, fluid) ? p.column : 0);
    if (spare <= 1e-9) {
      if (p.column > 0) this.active.add(key); // la colonne tient tant que l'amont coule : on y revient
      return;
    }
    // Rideau : une cellule traversée par la chute laisse passer son débit sans attendre d'être pleine (1/16 par pas).
    // Seul le front, la cellule dont le dessous est vide, avance d'un bloc tous les `fallDelay` pas, comme une
    // cascade de Minecraft ; il attend son tour en gardant ce qu'il reçoit (le stock se vide avec le débit).
    const belowV = below.kind === "fluid" ? below.v : 0;
    const rate = this.streamRate(key, fluid, belowV > 0);
    if (rate === 0) {
      this.active.add(key);
      return;
    }
    const room = 1 - belowV;
    // Une source ne verse qu'un filet (eau : 1/16 par pas) ; l'eau libre passe jusqu'à `fallMax`, plus que ce qu'un canal apporte :
    // la colonne ne se remplit pas jusqu'à pulser, le débit est celui de l'amont.
    const moved = Math.min(spare, room, here.source ? p.sourceFall : rate);
    if (moved <= 0) return;
    this.write(x, y - 1, z, fluid, belowV + moved);
    this.fell(x, y, z, key, fluid, this.flowAt(x, y, z), here.source, def.viscosity);
    // Une source n'est jamais décrémentée : ce qui en sort est créé.
    if (!here.source) this.write(x, y, z, fluid, here.v - moved);
    this.active.add(key); // le rideau coule tant qu'il y a de quoi tomber
  }

  /** Vrai si cette case d'une chute reçoit encore du fluide : du dessus, ou d'une voisine posée et alimentée. */
  private poured(x: number, y: number, z: number, fluid: string): boolean {
    const above = this.read(x, y + 1, z);
    if (above.kind === "fluid" && above.fluid === fluid && above.v >= MIN_VOLUME) return true;
    return HORIZONTAL.some(([dx, dz]) => {
      const side = this.read(x + dx, y, z + dz);
      return side.kind === "fluid" && side.fluid === fluid && !this.accepts(this.read(x + dx, y - 1, z + dz), fluid) && (side.source || this.flowAt(x + dx, y, z + dz).reach >= 0);
    });
  }

  /** De l'eau vient de tomber de (x, y, z) : la case du dessous en hérite, et un cours d'eau peut partir de là. */
  private fell(x: number, y: number, z: number, key: number, fluid: string, flow: Flow, source: boolean, viscosity: number): void {
    const target = keyOf(x, y - 1, z);
    const falls = source || flow.falling;
    const { range, streams } = flowOf(viscosity);
    // Un fluide visqueux (lave) n'a pas de cours : il s'étale lentement, comme toujours.
    if (streams && (source || flow.reach >= 0 || this.currents.bedAt(key))) this.landing(x, y, z, fluid);
    this.inherit(target, flow, falls ? range : flow.reach, falls);
    if (flow.reach >= 0) this.impacts.set(target, { reach: falls ? range : flow.reach, natural: true, falling: falls, until: this.tickCount + IMPACT_TICKS * viscosity });
  }

  /** Chute par la sortie (x, y, z) d'un cours d'eau, de l'eau venue de (fx, y, fz) : mêmes effets qu'une chute, sans remplir la sortie. */
  private fallFrom(fx: number, fz: number, x: number, y: number, z: number, fluid: string, v: number): number {
    const below = this.read(x, y - 1, z);
    if (below.kind === "blocked" || (below.kind === "fluid" && (below.fluid !== fluid || below.source))) return 0;
    const belowV = below.kind === "fluid" ? below.v : 0;
    // Dans un bassin (case posée, hors d'un lit ouvert), tout ce qui tombe pendant un pas arrive d'un coup, dans `splash`.
    const pond = this.currents.bedAt(keyOf(x, y - 1, z)) !== "open" && !this.accepts(this.read(x, y - 2, z), fluid);
    if (!pond && belowV >= FULL) return 0;
    const key = keyOf(x, y, z);
    const rate = this.streamRate(key, fluid, belowV > 0);
    if (rate === 0) return 0;
    if (pond) {
      const known = this.splashes.get(key);
      if (known) known.v += v;
      else this.splashes.set(key, { fx, fz, x, y, z, fluid, v });
      return v;
    }
    const moved = Math.min(v, 1 - belowV, rate);
    this.write(x, y - 1, z, fluid, belowV + moved);
    this.fellFromOutlet(fx, fz, x, y, z, fluid);
    return moved;
  }

  private fellFromOutlet(fx: number, fz: number, x: number, y: number, z: number, fluid: string): void {
    const from = this.flowAt(fx, y, fz);
    this.fell(x, y, z, keyOf(x, y, z), fluid, { ...from, reach: Math.max(-1, from.reach - 1), falling: true }, false, this.world.registry.fluidDef(fluid)!.viscosity);
  }

  /**
   * La case où un cours d'eau tombe dans un bassin monte peu à peu, sans dépasser de beaucoup ses voisines. Le surplus va au reste du bassin
   * une fois la case entourée d'eau ; tant qu'elle a une voisine sèche, il se perd : c'est l'étalement qui avance.
   */
  private splash(): void {
    for (const { fx, fz, x, y, z, fluid, v } of this.splashes.values()) {
      const below = this.read(x, y - 1, z);
      const belowV = below.kind === "fluid" ? below.v : 0;
      let low = 1;
      let dry = false;
      const wet: { x: number; z: number; v: number }[] = [];
      for (const [dx, dz] of HORIZONTAL) {
        const side = this.read(x + dx, y - 1, z + dz);
        if (side.kind === "blocked" || (side.kind === "fluid" && (side.fluid !== fluid || side.source))) continue;
        if (this.accepts(this.read(x + dx, y - 2, z + dz), fluid)) continue; // au-dessus du vide : pas une voisine du bassin
        if (side.kind === "empty") dry = true;
        else wet.push({ x: x + dx, z: z + dz, v: side.v });
        low = Math.min(low, side.v);
      }
      // Pleine, elle prendrait la charge de la sortie au-dessus et chasserait son eau d'un coup, un pas sur deux : pas avant ses voisines.
      const top = low < 1 - GAIN_MAX ? 1 - 1 / FLUID_LEVELS : 1;
      const moved = Math.max(0, Math.min(v, top - belowV, low + POND_RISE - belowV, GAIN_MAX));
      if (moved > 0) this.write(x, y - 1, z, fluid, belowV + moved);
      this.fellFromOutlet(fx, fz, x, y, z, fluid);
      let rest = v - moved;
      if (dry || rest <= 1e-9) continue;
      // À parts égales entre les voisines, pour que la nappe avance du même pas de chaque côté, puis plus loin.
      const share = rest / wet.length;
      for (const side of wet) {
        const give = Math.min(share, 1 - side.v, GAIN_MAX);
        if (give <= 1e-9) continue;
        this.write(side.x, y - 1, side.z, fluid, side.v + give);
        rest -= give;
      }
      if (rest > 1e-9) this.currents.fillPond(x, y - 1, z, fluid, rest, GAIN_MAX);
    }
    this.splashes.clear();
  }

  /**
   * Une chute coupée ou un terrain creusé abandonné : sa nappe, au repos sur la pente de l'eau alimentée, est réexplorée et réveillée, et
   * s'aplanit. Une chute endormie (loin des joueurs) n'est pas coupée.
   */
  private settle(viewers?: readonly Viewer[]): void {
    const stale = this.currents.takeReleased();
    if (this.tickCount % REFRESH_EVERY === 0) {
      for (const [key, impact] of this.impacts) {
        if (impact.until > this.tickCount) continue;
        const [x, y, z] = decode(key);
        if (viewers && !this.isNear(x, y, z, viewers)) impact.until = this.tickCount + IMPACT_TICKS;
        else {
          this.impacts.delete(key);
          stale.push(key);
        }
      }
    }
    const seen = new Set<number>();
    for (const key of stale) {
      if (seen.has(key)) continue;
      seen.add(key);
      const [x, y, z] = decode(key);
      const start = this.read(x, y, z);
      if (start.kind !== "fluid" || start.source) continue;
      const cells: [number, number, number][] = [[x, y, z]];
      for (let i = 0; i < cells.length && cells.length < NAPPE_MAX; i++) {
        const [cx, cy, cz] = cells[i]!;
        this.flows.delete(keyOf(cx, cy, cz));
        this.activate(cx, cy, cz);
        for (const [nx, ny, nz] of this.neighbors(cx, cy, cz)) {
          const k = keyOf(nx, ny, nz);
          if (seen.has(k)) continue;
          const cell = this.read(nx, ny, nz);
          if (cell.kind !== "fluid" || cell.fluid !== start.fluid || cell.source) continue;
          seen.add(k);
          cells.push([nx, ny, nz]);
        }
      }
    }
  }

  /** Phase horizontale : débits simultanés vers les 4 voisins (instantané), bornés puis appliqués dans un ordre fixe. */
  private spread(batch: readonly number[], at: Int32Array, pass: number): boolean {
    /** Passes suivantes : étalement seul (pas d'absorption, d'infiltration ni d'évaporation, une fois par pas suffit). */
    const extra = pass > 0;
    interface Transfer {
      from: number;
      to: number;
      fx: number;
      fz: number;
      tx: number;
      tz: number;
      y: number;
      flow: number;
      /** Eau finie : le donneur ne cède que ce qui dépasse `cover`. */
      keep?: boolean;
    }
    const transfers: Transfer[] = [];
    const vanish: { x: number; y: number; z: number; fluid: string; v: number }[] = [];
    /** Eau en trop au-dessus d'un bassin alimenté : elle finit de le remplir. */
    const spill: typeof vanish = [];
    /** Distances aux trous, une carte par couche et par fluide, partagée par tous les films du lot (rien n'est écrit avant la fin de la boucle). */
    const dropMaps = new Map<string, Map<number, number>>();
    let changed = false;
    const options: { tx: number; tz: number; dh: number }[] = [];
    const drops: { tx: number; tz: number }[] = [];
    /** Volume que la case garde au lieu de tout verser dans `drops`. */
    let trail = 0;
    for (let i = 0; i < batch.length; i++) {
      const key = batch[i]!;
      const x = at[i * 3]!;
      const y = at[i * 3 + 1]!;
      const z = at[i * 3 + 2]!;
      const here = this.read(x, y, z);
      if (here.kind !== "fluid") continue;
      if (this.cooling.size > 0 && this.cooling.has(key)) continue;
      const def = this.world.registry.fluidDef(here.fluid)!;
      const p = flowOf(def.viscosity);
      const acts = this.tickCount % p.every === 0;
      const hereBelow = this.read(x, y - 1, z);
      // Au-dessus d'un lac, d'une rivière ou de la mer (une source ; au niveau de la mer, aussi une case pleine alimentée par une source), l'eau en trop est absorbée au lieu de déborder.
      // Un bassin creusé et rempli par un joueur à cette hauteur n'est pas la mer : il garde son eau.
      if (!extra && !here.source && hereBelow.kind === "fluid" && hereBelow.fluid === here.fluid && (hereBelow.source || (y === this.seaLevel + 1 && hereBelow.v >= FULL && (this.flowAt(x, y - 1, z).reach >= 0 || this.currents.bedAt(keyOf(x, y - 1, z)))))) {
        const above = this.read(x, y + 1, z);
        const splash = above.kind === "fluid" && above.fluid === here.fluid ? SPLASH : 0; // la fin de la chute réveille cette case
        const left = Math.min(here.v, Math.max(splash, this.currents.held(key, true))); // la sortie d'un cours d'eau garde son niveau
        if (left !== here.v) {
          vanish.push({ x, y, z, fluid: here.fluid, v: left });
          if (!hereBelow.source) spill.push({ x, y: y - 1, z, fluid: here.fluid, v: here.v - left });
        }
        continue;
      }
      if (this.accepts(hereBelow, here.fluid)) continue; // il va tomber : pas d'étalement
      // Posé sur du solide, le fluide peut couler par-dessus un bord ; posé sur du fluide (une colonne qui se remplit), il ne
      // s'écarte que vers des cases elles-mêmes soutenues : la couche du dessous se remplit d'abord, sans éclaboussures.
      const onSolid = hereBelow.kind === "blocked";
      const flow = this.flowAt(x, y, z);
      // Dans le lit d'un cours d'eau, la portée ne compte plus : l'eau va jusqu'à la sortie. Un lit en terrain ouvert garde son eau entre ses rives.
      const bed = here.source ? null : this.currents.bedAt(key);
      if (bed === "open" && this.currents.draining(key)) continue;
      const fed = flow.reach >= 0 || bed !== null;
      if (pass >= (fed ? p.passes : p.finitePasses)) continue;
      // Au bout de sa portée, l'eau alimentée n'avance plus : ce qui devrait déborder plus loin s'infiltre dans le sol.
      const atLimit = bed === null && flow.reach === 0;
      let overflow = false;
      const hereHead = this.head(x, y, z, here);
      // L'eau alimentée garde une pente de 2 niveaux par case sur le sol ; sur de l'eau (bassin plein) et pour l'eau finie, la surface s'aplanit.
      const slope = p.streams && !here.source && hereBelow.kind === "fluid" && hereBelow.fluid === here.fluid ? 0 : p.slope;
      const eps = fed ? slope + EPS_REST : Math.max(EPS_FINITE, slope * p.finiteSlack);
      options.length = 0;
      drops.length = 0;
      trail = 0;
      let waiting = false;
      let openSides = 0;
      for (const [dx, dz] of HORIZONTAL) {
        const side = this.read(x + dx, y, z + dz);
        if (side.kind !== "blocked") openSides++;
        if (!this.accepts(side, here.fluid)) continue;
        if (bed === "open") {
          const c = this.atSide;
          this.world.canonInto(x + dx, z + dz, c);
          const k = keyOf(c.x, y, c.z);
          // Ni hors du lit, ni dans la sortie (le cours d'eau l'alimente), ni à rebours dans une case qui se vide.
          if (!this.currents.bedAt(k) || this.currents.outletAt(k) || this.currents.draining(k)) continue;
        }
        // D'une eau inépuisable à une autre juste en contrebas (rivière en marches, mer) : rien à verser.
        if (here.source && side.kind === "empty") {
          const under = this.read(x + dx, y - 1, z + dz);
          if (under.source && under.fluid === here.fluid) continue;
        }
        const sideBelowAccepts = this.accepts(this.read(x + dx, y - 1, z + dz), here.fluid);
        if (!onSolid && sideBelowAccepts) {
          waiting = true; // case voisine pas encore soutenue : on attend (et on revient voir au pas suivant)
          continue;
        }
        // Un vide au bord d'un trou : tout ce qui arrive là tombe aussitôt, donc le fluide s'y déverse même sans écart de charge.
        if (side.kind === "empty" && sideBelowAccepts) {
          if (bed === "open") continue;
          if (atLimit) {
            overflow ||= here.v > p.limit;
            continue;
          }
          if (fed && !this.frontReady(key, def.viscosity)) continue;
          const c = this.atSide;
          this.world.canonInto(x + dx, z + dz, c);
          drops.push({ tx: c.x, tz: c.z });
          continue;
        }
        const dh = hereHead - this.head(x + dx, y, z + dz, side);
        // Un trou entre deux eaux inépuisables (rivière ou lac bouché, puis rouvert) se remplit jusqu'à leur hauteur : ni pente, ni creux.
        const hole = here.source && dh > 1e-10 ? this.holeAt(x + dx, y, z + dz, here.fluid) : null;
        if (hole) {
          const c = this.atSide;
          this.world.canonInto(x + dx, z + dz, c);
          options.push({ tx: c.x, tz: c.z, dh: dh + slope });
          if (hole === "open" && p.streams && this.read(x + dx, y - 1, z + dz).kind === "blocked") this.currents.land(c.x, y, c.z, here.fluid, true);
          continue;
        }
        // L'eau finie ne s'étale pas en fond d'eau infime : seule une couche plus profonde que `cover` avance.
        // L'eau alimentée n'entre dans une case sèche que si elle peut y tenir un niveau entier (sinon le filet s'évapore et revient sans fin).
        const wanted = fed && side.kind === "empty" ? slope + p.entry : eps;
        if (dh > wanted && (fed || here.v > p.cover + 1e-9)) {
          if (atLimit && (side.kind === "empty" || this.flowAt(x + dx, y, z + dz).reach < 0)) {
            overflow = true;
            continue;
          }
          if (side.kind === "empty" && this.tickCount < this.calmUntil && bed === null) {
            this.active.add(key);
            continue;
          }
          if (fed && side.kind === "empty" && !this.frontReady(key, def.viscosity)) continue;
          const c = this.atSide;
          this.world.canonInto(x + dx, z + dz, c);
          options.push({ tx: c.x, tz: c.z, dh });
          // L'eau d'un lac ou d'une rivière qui sort par une brèche cherche aussi son chemin.
          if (here.source && p.streams && this.read(x + dx, y - 1, z + dz).kind === "blocked") this.currents.land(c.x, y, c.z, here.fluid, true);
        }
      }
      if (overflow && here.v > p.limit) {
        if (extra) continue;
        if (acts) vanish.push({ x, y, z, fluid: here.fluid, v: p.limit });
        else this.active.add(key);
        continue;
      }
      if (waiting) this.active.add(key);
      // Au bord d'un trou, la case garde un film tant qu'une voisine en retrait est mouillée : elle se vide la dernière.
      if (drops.length > 0 && !here.source && this.followed(x, y, z, here.fluid)) trail = TRAIL;
      if (drops.length === 0 && (options.length === 0 || (!here.source && onSolid && here.v < FILM))) {
        // Film mince : s'il existe un trou à proximité, la cellule s'y dirige (elle ne s'étale pas en couche toujours plus fine).
        // Pas pour l'eau alimentée : elle suit la pente jusqu'au bord, sans palier de film puis marche vers la chute.
        const dir = fed || !onSolid || here.v >= FILM ? null : this.towardDrop(x, y, z, here.fluid, batch, dropMaps);
        if (dir) {
          drops.push(dir);
          trail = dir.supplied ? TRAIL : 0;
        }
      }
      // Trace trop mince pour exister (moins d'un demi-niveau) : si elle le reste, elle s'évapore. Une case ne compte son immobilité
      // qu'aux pas où elle peut agir (un fluide visqueux avance plus lentement).
      if (!extra) {
        if (!acts) {
          if (this.thinTicks.has(key)) this.active.add(key);
        } else if (!here.source && drops.length === 0 && here.v < MIN_VOLUME) {
          const prev = this.thinTicks.get(key);
          const n = prev && here.v <= prev.v + 1e-9 ? prev.n + 1 : 1;
          if (n >= EVAPORATE_AFTER) {
            this.thinTicks.delete(key);
            vanish.push({ x, y, z, fluid: here.fluid, v: 0 });
            continue;
          }
          this.thinTicks.set(key, { n, v: here.v });
          this.active.add(key);
        } else if (this.thinTicks.size > 0) this.thinTicks.delete(key);
      }
      if (options.length === 0 && drops.length === 0) continue;
      if (!acts) {
        this.active.add(key);
        continue;
      }
      if (drops.length > 0) {
        // Priorité à la chute : une cellule se vide vers le trou (une source en envoie sans compter), les autres voisins attendent.
        const above = fed && !here.source ? this.read(x, y + 1, z) : EMPTY;
        const film = above.kind === "fluid" && above.fluid === here.fluid ? STRIKE_FILM : trail;
        const per = here.source ? p.sourceHole : ((here.v - film) * p.hole) / drops.length;
        if (per <= 0) continue;
        for (const o of drops) transfers.push({ from: key, to: keyOf(o.tx, y, o.tz), fx: x, fz: z, tx: o.tx, tz: o.tz, y, flow: per });
        continue;
      }
      // Eau alimentée : le débit part de zéro au seuil (dh − pente) ; sinon il saute de zéro à plein et l'eau scintille, ce qui charge le réseau.
      for (const o of options) transfers.push({ from: key, to: keyOf(o.tx, y, o.tz), fx: x, fz: z, tx: o.tx, tz: o.tz, y, flow: stableK(fed ? p.k : p.finiteK, openSides) * (fed ? o.dh - slope : o.dh), ...(fed ? {} : { keep: true }) });
    }
    for (const c of vanish) this.write(c.x, c.y, c.z, c.fluid, c.v);
    for (const s of spill) this.currents.overflow(s.x, s.y, s.z, s.fluid, s.v, this.profile(s.fluid).streams);
    if (vanish.length > 0) changed = true;
    if (transfers.length === 0) return changed;
    transfers.sort((a, b) => a.to - b.to || a.from - b.from);

    // Bornage (instantané) : une cellule ne donne pas plus qu'elle n'a, ne reçoit pas plus que sa place ; chaque transfert est réduit
    // par le plus contraignant des deux, ce qui garde la conservation exacte.
    interface State {
      kind: Cell["kind"];
      fluid: string;
      v: number;
      source: boolean;
      x: number;
      y: number;
      z: number;
      dirty: boolean;
      out: number;
      inn: number;
      keep: boolean;
    }
    const states = new Map<number, State>();
    const stateOf = (x: number, y: number, z: number): State => {
      const k = keyOf(x, y, z);
      let st = states.get(k);
      if (!st) states.set(k, (st = { ...this.read(x, y, z), x, y, z, dirty: false, out: 0, inn: 0, keep: false }));
      return st;
    };
    const usable: { src: State; dst: State; flow: number }[] = [];
    for (const t of transfers) {
      const src = stateOf(t.fx, t.y, t.fz);
      const dst = stateOf(t.tx, t.y, t.tz);
      if (src.kind !== "fluid" || !this.accepts(dst, src.fluid)) continue;
      if (this.cooling.size > 0 && dst.kind === "empty" && this.cooling.has(t.to)) continue;
      if (!t.keep && this.profile(src.fluid).young && this.ageOf(t.to, dst.kind === "empty") < YOUNG_TICKS) {
        if (extra) continue; // une seule passe par pas tant que la case se remplit
        t.flow = Math.min(t.flow, GAIN_MAX);
      }
      usable.push({ src, dst, flow: t.flow });
      const flow = this.flowAt(t.fx, t.y, t.fz);
      if (this.inherit(t.to, flow, Math.max(-1, flow.reach - 1), this.read(t.fx, t.y - 1, t.fz).kind === "blocked")) changed = true;
      if (t.keep) src.keep = true;
      src.out += t.flow;
      dst.inn += t.flow;
    }
    const snap = new Map<State, number>();
    for (const st of states.values()) snap.set(st, st.kind === "fluid" ? st.v : 0);
    const outScale = (s: State): number => {
      if (s.source) return 1;
      const { cover, gain } = this.profile(s.fluid);
      // Un fluide visqueux ne se vide pas plus vite qu'il ne se remplit (eau : sans limite).
      const have = Math.min(gain, s.keep ? Math.max(0, snap.get(s)! - cover) : snap.get(s)!);
      return s.out <= have ? 1 : have / s.out;
    };
    // `fluid` : celui qui arrive (la case d'arrivée peut être encore vide).
    const inScale = (s: State, fluid: string): number => {
      const room = Math.min(1 - snap.get(s)!, this.profile(fluid).gain);
      return s.inn <= room ? 1 : room / s.inn;
    };
    for (const u of usable) {
      const moved = u.flow * Math.min(outScale(u.src), inScale(u.dst, u.src.fluid));
      if (moved <= 0) continue;
      if (u.dst.kind === "empty") {
        u.dst.kind = "fluid";
        u.dst.fluid = u.src.fluid;
        u.dst.v = 0;
      }
      u.dst.v += moved;
      u.dst.dirty = true;
      if (!u.src.source) {
        u.src.v -= moved;
        u.src.dirty = true;
      }
    }
    for (const st of states.values()) {
      if (!st.dirty) continue;
      if (st.kind === "fluid" && st.v < 1e-12) st.v = 0;
      this.write(st.x, st.y, st.z, st.fluid, st.kind === "fluid" ? st.v : 0);
      changed = true;
    }
    return changed;
  }

  /**
   * Vases communicants : dans une nappe finie (qui ne touche aucune source), les cellules pleines transmettent la pression. L'eau passe de la
   * surface la plus haute à la plus basse, y compris vers le haut, tant que l'écart dépasse `EPS`. Le volume est seulement déplacé : rien n'est
   * créé, donc rien ne peut inonder le monde. Une fois par nappe et par pas.
   */
  private rise(batch: readonly number[]): void {
    const done = new Set<number>();
    for (const key of batch) {
      if (done.has(key)) continue;
      const [x, y, z] = decode(key);
      const start = this.read(x, y, z);
      if (start.kind !== "fluid" || start.source) continue;
      const fluid = start.fluid;
      const { viscosity } = this.world.registry.fluidDef(fluid)!;
      const { every, fallMax } = flowOf(viscosity);
      if (this.tickCount % every !== 0 || this.flowAt(x, y, z).natural) continue;
      type Surface = { x: number; y: number; z: number; head: number };
      let high: Surface | null = null;
      let low: Surface | null = null;
      const cells: [number, number, number][] = [[x, y, z]];
      done.add(key);
      for (let i = 0; i < cells.length; i++) {
        const [cx, cy, cz] = cells[i]!;
        const cell = this.read(cx, cy, cz);
        const full = cell.v >= PRESSURE_FULL;
        const above = this.read(cx, cy + 1, cz);
        if (!(above.kind === "fluid" && above.fluid === fluid)) {
          const head = cy + cell.v;
          if (!high || head > high.head) high = { x: cx, y: cy, z: cz, head };
          // Une surface pleine reçoit dans la case du dessus ; une surface partielle, posée sur une case pleine, en elle-même.
          if (!full) {
            if (!low || head < low.head) low = { x: cx, y: cy, z: cz, head };
          } else if (above.kind === "empty" && (!low || cy + 1 < low.head)) low = { x: cx, y: cy + 1, z: cz, head: cy + 1 };
        }
        for (const [nx, ny, nz] of this.neighbors(cx, cy, cz)) {
          const k = keyOf(nx, ny, nz);
          if (done.has(k)) continue;
          const next = this.read(nx, ny, nz);
          if (next.kind !== "fluid" || next.fluid !== fluid || next.source) continue;
          // La pression passe par les cellules pleines ; une cellule partielle n'est reliée qu'à la pleine qui la porte.
          if (ny < cy ? next.v < PRESSURE_FULL : ny > cy ? !full : !full || next.v < PRESSURE_FULL) continue;
          done.add(k);
          cells.push([nx, ny, nz]);
        }
      }
      if (!high || !low || high.head - low.head <= EPS) continue;
      const from = this.read(high.x, high.y, high.z);
      const to = this.read(low.x, low.y, low.z);
      // Dans une zone qui se réveille, la sortie d'un cours encore pleine ne pousse pas de film sur le bassin : il n'y a pas encore de cours.
      if (to.kind === "empty" && this.tickCount < this.calmUntil) {
        this.active.add(key);
        continue;
      }
      const moved = Math.min(from.v, 1 - to.v, ((high.head - low.head) / 2) * (every / viscosity), fallMax);
      if (moved <= 0) continue;
      this.write(high.x, high.y, high.z, fluid, from.v - moved);
      this.write(low.x, low.y, low.z, fluid, to.v + moved);
    }
  }

  /** Vrai si une voisine mouillée, qui n'est pas elle-même au bord d'un trou, se videra par cette case. */
  private followed(x: number, y: number, z: number, fluid: string): boolean {
    for (const [dx, dz] of HORIZONTAL) {
      const side = this.read(x + dx, y, z + dz);
      if (side.kind !== "fluid" || side.fluid !== fluid || side.v < MIN_VOLUME) continue;
      if (!HORIZONTAL.some(([ex, ez]) => this.read(x + dx + ex, y, z + dz + ez).kind === "empty" && this.accepts(this.read(x + dx + ex, y - 1, z + dz + ez), fluid))) return true;
    }
    return false;
  }

  /**
   * Premier pas (case voisine) du plus court chemin horizontal vers une case qui surplombe un vide (rayon limité), ou null.
   * `supplied` : de l'eau arrive encore de l'amont (une voisine plus loin du trou a de quoi couler, ou est elle-même un film qui se vide).
   */
  private towardDrop(x: number, y: number, z: number, fluid: string, batch: readonly number[], maps: Map<string, Map<number, number>>): { tx: number; tz: number; supplied: boolean } | null {
    const id = `${y},${fluid}`;
    let distances = maps.get(id);
    if (!distances) maps.set(id, (distances = this.dropDistances(y, fluid, batch)));
    let best: { tx: number; tz: number } | null = null;
    let bestDistance = DROP_RADIUS; // la case voisine est à un pas : elle doit être à moins de DROP_RADIUS du trou
    const c = this.atDrop;
    for (const [dx, dz] of HORIZONTAL) {
      if (!this.world.canonInto(x + dx, z + dz, c)) continue;
      const d = distances.get(keyOf(c.x, y, c.z));
      if (d === undefined || d >= bestDistance) continue;
      bestDistance = d;
      best = { tx: c.x, tz: c.z };
    }
    if (!best || !this.accepts(this.read(best.tx, y, best.tz), fluid)) return null;
    let supplied = false;
    const { cover } = this.profile(fluid);
    const flowing = (cell: Cell) => cell.kind === "fluid" && cell.fluid === fluid && cell.v > cover + EPS_REST;
    for (const [dx, dz] of HORIZONTAL) {
      if (!this.world.canonInto(x + dx, z + dz, c)) continue;
      const side = this.read(c.x, y, c.z);
      if (side.kind !== "fluid" || side.fluid !== fluid) continue;
      const d = distances.get(keyOf(c.x, y, c.z));
      // Hors de portée du trou, une couche au repos (`cover`) n'avance plus : elle n'alimente rien, sauf si l'eau arrive juste derrière.
      if (d === undefined ? flowing(side) || HORIZONTAL.some(([ex, ez]) => flowing(this.read(x + dx + ex, y, z + dz + ez))) : d > bestDistance + 1 && side.v >= MIN_VOLUME) supplied = true;
    }
    return { ...best, supplied };
  }

  /**
   * Distance (en cases) au trou le plus proche, pour toutes les cases à portée des films du lot dans la couche `y`. Une seule exploration pour
   * toute la nappe : on part de tous les films à la fois pour trouver les trous, puis de tous les trous à la fois pour remplir les distances.
   */
  private dropDistances(y: number, fluid: string, batch: readonly number[]): Map<number, number> {
    const seen = new Set<number>();
    let frontier: { x: number; z: number }[] = [];
    for (const key of batch) {
      const [x, cy, z] = decode(key);
      if (cy !== y) continue;
      const cell = this.read(x, y, z);
      if (cell.kind !== "fluid" || cell.fluid !== fluid || cell.source || cell.v >= FILM) continue;
      seen.add(key);
      frontier.push({ x, z });
    }
    const distances = new Map<number, number>();
    let holes: { x: number; z: number }[] = [];
    const isHole = (x: number, z: number) => this.accepts(this.read(x, y - 1, z), fluid);
    const mark = (n: { x: number; z: number }) => {
      if (!isHole(n.x, n.z)) return;
      distances.set(keyOf(n.x, y, n.z), 0);
      holes.push(n);
    };
    for (const n of frontier) mark(n);
    for (let depth = 0; depth < DROP_RADIUS && frontier.length > 0; depth++) {
      const next: typeof frontier = [];
      for (const node of frontier) {
        for (const [dx, dz] of HORIZONTAL) {
          const c = this.world.canon(node.x + dx, node.z + dz);
          if (!c) continue;
          const k = keyOf(c.x, y, c.z);
          if (seen.has(k)) continue;
          const cell = this.read(c.x, y, c.z);
          if (!(cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === fluid))) continue;
          seen.add(k);
          next.push(c);
          mark(c);
        }
      }
      frontier = next;
    }
    for (let d = 1; d < DROP_RADIUS && holes.length > 0; d++) {
      const next: typeof holes = [];
      for (const node of holes) {
        for (const [dx, dz] of HORIZONTAL) {
          const c = this.world.canon(node.x + dx, node.z + dz);
          if (!c) continue;
          const k = keyOf(c.x, y, c.z);
          if (!seen.has(k) || distances.has(k)) continue;
          distances.set(k, d);
          next.push(c);
        }
      }
      holes = next;
    }
    return distances;
  }

  /** Fluide brûlant de la case, ou null ; la lave, calculée en nappe ailleurs, compte aussi. */
  private hotAt(x: number, y: number, z: number): { fluid: string; v: number; source: boolean } | null {
    const cell = this.read(x, y, z);
    if (cell.kind === "fluid") return this.world.registry.fluidDef(cell.fluid)!.hot ? cell : null;
    const f = cell.kind === "blocked" && this.world.contains(y) ? this.world.registry.get(this.world.getBlock(x, y, z)).fluid : undefined;
    return f && this.world.registry.fluidDef(f.fluid)!.hot ? { fluid: f.fluid, v: f.level / FLUID_LEVELS, source: f.source === true } : null;
  }

  /** Première voisine (par une face) qui porte un fluide froid, ou null. Une nappe d'eau n'en est pas un : elle et la lave se bloquent. */
  private coldAround(x: number, y: number, z: number, fluid: string): { x: number; y: number; z: number; cell: Cell } | null {
    for (const [dx, dy, dz] of AROUND) {
      const cell = this.read(x + dx, y + dy, z + dz);
      if (cell.kind === "fluid" && cell.fluid !== fluid && !this.world.registry.fluidDef(cell.fluid)!.hot) return { x: x + dx, y: y + dy, z: z + dz, cell };
    }
    return null;
  }

  /**
   * Cases brûlantes au contact d'un fluide froid : figées (elles ne coulent plus mais reçoivent encore), elles se solidifient après 20 à 60 pas
   * selon leur volume. Source ou case pleine : obsidienne ; le reste : pierre ; une trace invisible
   * disparaît. Le fluide froid perd un niveau par case solidifiée (une source ne perd rien).
   */
  private cool(viewers?: readonly Viewer[]): void {
    let done = 0;
    for (const [key, state] of this.cooling) {
      const [x, y, z] = decode(key);
      if (viewers && !this.isNear(x, y, z, viewers)) {
        state.since++;
        state.last = this.tickCount;
        continue;
      }
      if (++done > COOL_MAX) break;
      const here = this.hotAt(x, y, z);
      if (!here) {
        this.cooling.delete(key);
        continue;
      }
      const cold = this.coldAround(x, y, z, here.fluid);
      if (cold) state.last = this.tickCount;
      else {
        if (this.tickCount - state.last >= COOL_PATIENCE) {
          this.cooling.delete(key);
          this.activateAround(x, y, z); // l'eau est repartie : la lave reprend sa course
        }
        continue;
      }
      state.v = Math.max(state.v, here.v);
      const duration = Math.round(20 + 40 * state.v);
      const age = this.tickCount - state.since;
      if (age < duration) continue;
      const obsidian = here.source || state.v >= PRESSURE_FULL;
      if (!obsidian && Math.round(here.v * FLUID_LEVELS) < STONE_LEVELS) {
        this.cooling.delete(key);
        this.write(x, y, z, here.fluid, 0);
        continue;
      }
      this.cooling.delete(key);
      this.solidify(x, y, z, this.world.registry.require(obsidian ? "base:obsidian" : "base:stone"));
      if (!cold.cell.source) this.write(cold.x, cold.y, cold.z, cold.cell.fluid, Math.max(0, cold.cell.v - 1 / FLUID_LEVELS));
    }
  }

  private solidify(x: number, y: number, z: number, id: number): void {
    const c = this.atReact;
    this.world.canonInto(x, z, c);
    const key = keyOf(c.x, y, c.z);
    this.precise.delete(key);
    this.forget(c.x, y, c.z);
    if (this.world.setBlock(c.x, y, c.z, id)) {
      this.changes.set(key, id);
      this.activateAround(c.x, y, c.z);
    }
  }
}
