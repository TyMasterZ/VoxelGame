import { AIR, FLUID_LEVELS, type BlockDef } from "../blocks";
import { CHUNK_SIZE, chunkKey } from "../chunk";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import { FLUID_RANGE, nearViewers, type FluidChange, type Viewer } from "../fluids";
import { nearest } from "../topology";
import type { World } from "../world";
import { CANAL_MAX, Canals } from "./canal";
import { Rims, type Holes } from "./cuve";
import { beyondFilm, CUVE_SPEED, LEAK_LEVEL, CUVES_MAX, Pools, type Arrival, type PoolHost } from "./pool";
import { Puddles } from "./puddle";
import { sheet, sheetProfile, type Flow, type SheetProfile } from "./sheet";
import { isFed, isFullDef, natureOf, WATER, type Nature } from "./terrain";

/** Un battement tous les 5 pas de 0,05 s : l'eau avance ou recule d'une case toutes les 0,25 s. */
export const BEAT_STEPS = 5;
/** Côté d'une tuile de la liste des sources, en cases (une couche). */
const TILE = 16;
/** Pas entre deux recherches de chunks modifiés entrés dans la zone des joueurs. */
const SCAN_EVERY = 10;
/** Au-delà de ce nombre de cases du journal lues pendant un pas, les chunks suivants attendent le pas d'après. */
const SCAN_CELLS = 2048;
/** Colonnes de chunks dont les sources ouvertes du relief sont lues par pas. */
const COLUMNS_PER_STEP = 2;
/** Tuiles de sources gardées en mémoire ; au-delà, la liste est refaite. */
const TILES_MAX = 4096;

/** Bornes du travail (réduites dans les tests). */
export interface WaterLimits {
  /** Cases d'un battement ; les suivantes passent au battement d'après. */
  batch: number;
  /** Cases de canal plat qu'une source couvre au plus. */
  canal: number;
  /** Trous de plus d'une case de large entre cuves. */
  holes: Holes;
  /** Cuves gardées en mémoire au plus. */
  cuves: number;
  /** Part des battements où le bilan des cuves s'applique (voir `CUVE_SPEED`). */
  cuveSpeed: number;
}
const LIMITS: WaterLimits = { batch: 8192, canal: CANAL_MAX, holes: "reunis", cuves: CUVES_MAX, cuveSpeed: CUVE_SPEED };
/** Pieds dont l'origine est relue par pas ; s'il en reste, le battement suivant attend un pas de plus. */
const FEET_PER_STEP = 24;
/** Cases parcourues par pas, environ, pour savoir quelles cases sont des parois de cuve. */
const RIM_SLICE = 384;
/** Pied dont rien n'alimente plus la chute et dont l'origine n'est pas connue (monde rechargé pendant la vidange) : sa nappe n'avance plus. */
const UNKNOWN: Flow = -1;
/** Cases libérées, et retraits de canal, gardés en mémoire au plus. */
export const KEPT_MAX = 4096;
/** Blocs d'eau posés suivis à la fois : au-delà, un nouveau suit le calcul ordinaire. Chacun diffuse 2 cases par battement en tombant. */
const PUDDLES_MAX = 256;

interface Source {
  x: number;
  z: number;
  level: number;
  /** Origine de l'eau d'un pied de chute ; absente pour une source, ou un pied juste sous une source. */
  flow?: Flow;
  /** Sortie de cuve par une ouverture pas pleine : sa nappe reste sous cette hauteur. */
  film?: number;
}

/** Ce qui alimente une chute : quelque chose, plus qu'une fuite, une eau qui ne sort d'aucune cuve ; et les sorties de cuve dont vient son eau. */
interface Origin {
  fed: boolean;
  strong: boolean;
  genuine: boolean;
  outflows: Set<number>;
}

/**
 * Un fluide calculé en nappe (voir `sheet.ts`), l'eau par défaut, sans volume hors des cuves. Sa forme vient de sa viscosité. Le niveau visé d'une case est le maximum des nappes des sources à portée ; le niveau
 * atteint est celui du bloc enregistré : rien d'autre n'est retenu, un monde rechargé reprend où il en était. À chaque battement, une case
 * active monte à son niveau visé quand une voisine le dépasse (l'eau avance depuis la source), et y descend quand plus aucune voisine plus
 * haute n'attend elle-même de descendre (le retrait part de la source). Chaque case ne change donc que dans un sens.
 *
 * Chutes : sous de l'eau, une case vide se remplit entièrement, un bloc par battement, et se vide de même dès que l'eau n'est plus au-dessus.
 * Une case de chute posée sur du solide (le pied) étale sa nappe comme une source. Tout se lit dans les blocs, et une chute ne tient que de
 * ce qui est plus haut qu'elle : l'eau ne peut pas s'entretenir seule. La nappe d'un pied dépend aussi du sens d'arrivée de l'eau, relu
 * en haut de sa chute.
 *
 * Sur un bloc `canal`, les règles changent : région plate (`canal.ts`) et cuves menées par leur bilan (`pool.ts`). Le dessus des parois d'une cuve
 * suit les règles du sol naturel. Là aussi, tout se relit dans les blocs.
 */
export class WaterSim {
  private active = new Set<number>();
  /** Lot du battement en cours et niveaux calculés, pas encore écrits. */
  private queue: number[] = [];
  private position = 0;
  private readonly pending = new Map<number, number>();
  /** Cases d'une nappe qui se retire, déjà en pente : clé → battement où elles se vident. */
  private readonly ramps = new Map<number, number>();
  private readonly wakes = new Map<number, number[]>();
  /** Cases modifiées de l'extérieur pendant le battement : leur calcul est périmé. */
  private readonly stale = new Set<number>();
  private readonly changes = new Map<number, number>();
  /** Sources qui s'étalent, par tuile : gardées tant qu'aucune source ni aucun appui de source n'y change. */
  private readonly tiles = new Map<number, Source[]>();
  /** Origine de l'eau de chaque pied. Gardée quand rien n'alimente plus sa chute : sa nappe ne change pas tant que la chute se vide. */
  private readonly flows = new Map<number, Flow>();
  /** Hauts de chute dont l'alimentation a pu changer : l'origine de leur pied est à relire au prochain battement. */
  private readonly tops = new Set<number>();
  /** Hauts de chute dont le canal n'est pas encore calculé : à relire au battement suivant. */
  private readonly unread = new Set<number>();
  /** Pieds à relire, du plus bas au plus haut (pris par la fin). */
  private feet: number[] = [];
  /** Caches d'un battement : nappe par source, niveau visé par case. */
  private readonly sheets = new Map<number, Map<number, number>>();
  private readonly targets = new Map<number, number>();
  /** Origine des chutes, par case de pied, et pieds qu'une fuite seule alimente (gardés quand plus rien ne les alimente). */
  private readonly origins = new Map<number, Origin>();
  private readonly weak = new Set<number>();
  private readonly scanned = new Set<string>();
  private toScan: string[] = [];
  /**
   * Colonnes dont toutes les sources ouvertes du relief sont activées, sources encore hors de portée des autres colonnes lues, et colonnes à
   * traiter (la plus proche à la fin).
   */
  private readonly opened = new Set<string>();
  private readonly unopened = new Map<string, readonly (readonly [number, number, number])[]>();
  private toOpen: [number, number][] = [];
  private phase = 0;
  private steps = 0;
  private writing = false;
  /** Cases vidées d'une source ou d'un bloc, qui reçoivent l'eau d'un canal ou d'un réservoir. */
  private readonly freed = new Set<number>();
  private beats = 0;
  private readonly canals: Canals;
  private readonly rims: Rims;
  private readonly pools: Pools;
  private readonly puddles: Puddles;
  /** Sources couvertes par un bloc d'eau posé : seul un bloc solide les coupe, elles sont remises au pas suivant. */
  private readonly covered = new Set<number>();
  private readonly cells: PoolHost;
  private readonly limits: WaterLimits;
  readonly profile: SheetProfile;
  /** Tous les blocs de ce fluide. */
  private readonly ids: ReadonlySet<number>;
  /** Travail fait depuis le début (mesure). */
  readonly work = { cells: 0, sheets: 0, tiles: 0 };

  constructor(private readonly world: World, limits: Partial<WaterLimits> = {}, private readonly fluid = WATER) {
    this.limits = { ...LIMITS, ...limits };
    this.profile = sheetProfile(world.registry.fluidDef(fluid)!.viscosity);
    this.ids = new Set(["source" as const, ...Array.from({ length: FLUID_LEVELS }, (_, i) => i + 1)].map((level) => world.registry.fluidBlock(fluid, level)));
    this.cells = {
      profile: this.profile,
      nature: (x, y, z) => this.nature(x, y, z),
      canon: (x, z) => world.canon(x, z),
      canal: (x, y, z) => this.isCanal(x, y, z),
      rim: (x, y, z) => this.rims.has(x, y, z),
      contains: (y) => world.contains(y),
      level: (x, y, z) => this.fedLevel(x, y, z),
      source: (x, y, z) => this.sourceLevel(x, y, z) > 0,
      falling: (x, y, z) => this.arrivals(x, y, z),
      inflow: (x, y, z) => this.inflow(x, y, z),
      fedBy: (from) => this.fedBy(from),
      write: (key, level) => this.writePool(key, level),
      wake: (key) => this.wakeSheet(key),
      gaps: () => this.freed,
      settled: (key) => this.freed.delete(key),
      freed: (cells) => {
        this.forget();
        for (const key of cells) this.active.add(key);
      },
    };
    this.rims = new Rims(this.cells, this.limits.holes);
    this.pools = new Pools(this.cells, this.limits.holes, this.limits.cuves, this.limits.cuveSpeed);
    // Savoir si une case est une paroi de cuve coûte une recherche de cuve : au-delà de la part du pas, la région de canal attend le suivant.
    const ready = (x: number, y: number, z: number) => this.rims.spent < RIM_SLICE || this.rims.answered(x, y, z);
    this.canals = new Canals({ ...this.cells, ready }, (x, y, z) => this.feedsCanal(x, y, z), this.limits.canal);
    this.puddles = new Puddles(
      {
        canon: this.cells.canon,
        contains: this.cells.contains,
        loaded: (x, y, z) => world.hasChunk(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE)),
        nature: this.cells.nature,
        level: this.cells.level,
        cuve: (x, y, z) => {
          const pool = this.pools.at(x, y, z);
          if (pool === undefined || (pool === null && this.pools.unsettled(keyOf(x, y, z)))) return undefined;
          return pool !== null;
        },
        reached: (x, y, z) => {
          const wanted = this.target(x, y, z);
          return wanted === undefined ? undefined : wanted > 0;
        },
        sourced: (x, y, z) => this.arrived(x, y, z, false),
        write: (key, level) => {
          this.write(key, ...decode(key), level > 0 ? world.registry.fluidBlock(fluid, level) : AIR);
          this.quiet(...decode(key));
        },
        pour: (key, amount) => this.pools.pour(key, amount),
        wake: (key) => this.active.add(key),
      },
      PUDDLES_MAX,
    );
    // Avec plusieurs nappes, `FluidEngine` reprend la main et choisit celle du bloc.
    world.savedAs = (x, y, z, id) => this.savedAs(x, y, z, id);
    world.addChangeListener((x, y, z, previous, next) => {
      if (this.writing) return;
      const before = world.registry.get(previous);
      const after = world.registry.get(next);
      if (this.foreign(previous, before) && this.foreign(next, after) && !this.concerned(x, y, z)) {
        // Une autre nappe qui bouge à l'écart : seuls les caches de lecture sont à refaire.
        this.forget();
        this.rims.clear();
        this.pools.forgetSky();
        return;
      }
      const c = isFullDef(after, fluid) ? world.canon(x, z) : null;
      if (c) {
        if (natureOf(previous, before, fluid) === "vide") {
          // Un bloc d'eau posé n'alimente rien et ne réveille aucune eau : le terrain et les sources sont inchangés.
          const key = keyOf(c.x, y, c.z);
          // La hauteur montrée dans un trou n'est pas de l'eau recouverte.
          this.puddles.add(key, this.pools.cover(key) ?? (isFed(before, fluid) ? before.fluid!.level : 0));
          this.quiet(c.x, y, c.z);
          this.forget();
          this.pools.changed(x, y, z, false);
          return;
        }
        if (natureOf(previous, before, fluid) !== "source") this.puddles.add(keyOf(c.x, y, c.z), 0);
        else if (this.covered.size < KEPT_MAX) this.covered.add(keyOf(c.x, y, c.z));
      }
      this.changed(x, y, z, natureOf(previous, before, fluid), natureOf(next, after, fluid), isFullDef(before, fluid), !!before.canal, !!after.canal);
    });
  }

  /** Bloc enregistré à la place de celui que la case montre. */
  savedAs(x: number, y: number, z: number, id: number): number {
    if (this.puddles.airborne(keyOf(x, y, z))) return AIR;
    const own = this.pools.hiddenLevel(keyOf(x, y, z));
    if (own === undefined || !isFed(this.world.registry.get(id), this.fluid)) return id;
    return own > 0 ? this.world.registry.fluidBlock(this.fluid, own) : AIR;
  }

  /** Vrai pour de l'air ou un bloc d'une autre nappe. */
  private foreign(id: number, def: BlockDef): boolean {
    if (id === AIR) return true;
    return !!def.fluid && def.fluid.fluid !== this.fluid && this.world.registry.fluidDef(def.fluid.fluid)!.sheet === true;
  }

  /**
   * Vrai si un bloc changé en (x, y, z), air ou autre nappe avant comme après, peut changer quelque chose ici : une cuve, un canal, ou de ce
   * fluide juste dessous, ou à portée sur sa couche et les deux du dessus (ses nappes lisent le terrain jusque-là).
   */
  private concerned(x: number, y: number, z: number): boolean {
    return this.nearby(x, y, z) || this.pools.reads(x, y, z) || this.canals.reads(x, y, z);
  }

  /** Vrai s'il y a de ce fluide juste dessous, ou à portée sur cette couche et les deux du dessus. */
  private nearby(x: number, y: number, z: number): boolean {
    const { reach } = this.profile;
    if (!this.mayHold(x - reach, y - 1, z - reach, x + reach, y + 2, z + reach)) return false;
    const own = (ox: number, oy: number, oz: number): boolean => this.world.registry.get(this.world.getBlock(ox, oy, oz)).fluid?.fluid === this.fluid;
    if (own(x, y - 1, z)) return true;
    for (let dz = -reach; dz <= reach; dz++) {
      for (let dx = Math.abs(dz) - reach; dx <= reach - Math.abs(dz); dx++) {
        if (own(x + dx, y, z + dz) || own(x + dx, y + 1, z + dz) || own(x + dx, y + 2, z + dz)) return true;
      }
    }
    return false;
  }

  /** Faux si aucun chunk de cette boîte n'a de ce fluide. */
  private mayHold(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean {
    const chunkOf = (v: number): number => Math.floor(v / CHUNK_SIZE);
    for (let cy = chunkOf(y0); cy <= chunkOf(y1); cy++) {
      if (!this.world.contains(cy * CHUNK_SIZE)) continue;
      for (let cz = chunkOf(z0); cz <= chunkOf(z1); cz++) {
        for (let cx = chunkOf(x0); cx <= chunkOf(x1); cx++) {
          const c = this.world.canon(cx * CHUNK_SIZE, cz * CHUNK_SIZE);
          if (c && this.world.getChunk(chunkOf(c.x), cy, chunkOf(c.z)).mayHold(this.ids)) return true;
        }
      }
    }
    return false;
  }

  /** Cases qui restent à traiter. */
  get activeCount(): number {
    return this.active.size + this.queue.length - this.position + this.pending.size + this.tops.size + this.unread.size + this.feet.length + this.wakes.size + this.canals.pending + this.pools.pending + this.puddles.size + this.covered.size;
  }

  /** Un pas (0,05 s) : calcule au plus `maxCells` cases du battement ; si elles ne suffisent pas, le battement s'allonge. */
  step(maxCells = 2048, viewers?: readonly Viewer[]): void {
    if (this.steps++ % SCAN_EVERY === 0) {
      this.findChunks(viewers);
      this.findColumns(viewers);
    }
    this.restore();
    this.scan();
    this.open(viewers);
    this.rims.spent = 0;
    this.pools.period = this.world.topology?.period ?? 0;
    this.pools.step();
    this.origins.clear();
    this.canals.step(this.beats, (key) => {
      this.targets.clear();
      this.active.add(key);
      this.stale.add(key);
    });
    if (this.phase === 0) {
      for (const key of this.unread) this.tops.add(key);
      this.unread.clear();
      if (!this.reviewFlows()) return;
      this.start(viewers);
    }
    for (let n = 0; n < maxCells && this.position < this.queue.length; n++) this.compute(this.queue[this.position++]!);
    if (++this.phase >= BEAT_STEPS && this.position >= this.queue.length) {
      this.commit();
      this.phase = 0;
      this.beats++;
      this.pools.beat(viewers);
    }
  }

  /** Remet les sources sur lesquelles un bloc d'eau a été posé. */
  private restore(): void {
    for (const key of this.covered) {
      const [x, y, z] = decode(key);
      const source = this.world.registry.fluidBlock(this.fluid, "source");
      // Pas d'écriture silencieuse : la source remise se traite comme une source posée.
      if (this.isFull(x, y, z) && this.world.setBlock(x, y, z, source)) this.changes.set(key, source);
    }
    this.covered.clear();
  }

  /** Modifications faites depuis le dernier appel, à diffuser. */
  drainChanges(): FluidChange[] {
    const out: FluidChange[] = [];
    for (const [key, id] of this.changes) {
      const [x, y, z] = decode(key);
      out.push({ x, y, z, id });
    }
    this.changes.clear();
    return out;
  }

  private nature(x: number, y: number, z: number): Nature {
    const id = this.world.getBlock(x, y, z);
    return natureOf(id, this.world.registry.get(id), this.fluid);
  }

  private isCanal(x: number, y: number, z: number): boolean {
    return this.world.registry.get(this.world.getBlock(x, y, z)).canal === true;
  }

  /** Vrai sur le sol d'un canal : ni ailleurs, ni au-dessus d'une cuve, qui se comporte en bloc naturel. */
  private onCanal(x: number, y: number, z: number): boolean {
    return this.isCanal(x, y - 1, z) && !this.rims.has(x, y, z);
  }

  /** Vrai si la case alimente un canal plat : source ou pied posé sur du canal, hors réservoir. */
  private feedsCanal(x: number, y: number, z: number): boolean | undefined {
    if (this.rims.has(x, y, z)) return false;
    if (this.sourceLevel(x, y, z) === 0 && (!this.isFoot(x, y, z) || this.weakFoot(x, y, z))) return false;
    const pool = this.pools.at(x, y, z);
    return pool === undefined ? undefined : pool === null;
  }

  /** Vrai si de l'eau tombe d'au-dessus de la case, depuis une source ou une nappe : un reste au-dessus d'un bord abaissé n'en est pas une. */
  private falling(x: number, y: number, z: number): boolean {
    let top = y;
    while (this.world.contains(top + 1) && this.wetAbove(x, top, z)) {
      top++;
      if (this.sourceLevel(x, top, z) > 0) return true;
    }
    return top > y && (this.target(x, top, z) ?? 1) > 0;
  }

  /** Vrai si l'eau qui occupe la case du dessus descend d'une source : celle d'une cuve, posée en hauteur, tombe aussi à l'intérieur. */
  private poured(x: number, y: number, z: number): boolean {
    let top = y;
    while (this.world.contains(top + 1) && this.wetAbove(x, top, z)) if (this.sourceLevel(x, ++top, z) > 0) return true;
    return false;
  }

  /**
   * Ce qui tombe d'au-dessus de la case : la source du haut de la chute, ou ce qui alimente la case d'où elle part. L'eau sortie d'une cuve tombe
   * avec un niveau nul : elle se voit, mais c'est le bilan de sa cuve qui verse ce qui en est reçu (voir `fedBy`).
   */
  private arrivals(x: number, y: number, z: number): Arrival[] | undefined {
    if (!this.falling(x, y, z)) return [];
    let top = y;
    while (this.world.contains(top + 1) && this.wetAbove(x, top, z)) if (this.sourceLevel(x, ++top, z) > 0) return [[keyOf(x, top, z), FLUID_LEVELS]];
    // Au bout d'un jet, le bilan de la cuve d'où il sort verse déjà son eau.
    if (this.pools.landing(keyOf(x, top, z))) return [];
    const near = this.emitters(x, top, z, true);
    if (!near) return undefined;
    const out = near.map(([from, level]): Arrival => [from, this.genuine(...decode(from)) ? level : 0]);
    if (this.outflowAt(x, top, z) > 0) out.push([keyOf(x, top, z), 0]);
    // Sans rien qui l'alimente, hors entre deux sources : un reste, qui n'apporte rien.
    return out.length > 0 ? out : [[keyOf(x, top, z), this.betweenSources(x, top, z) ? FLUID_LEVELS : 0]];
  }

  /** L'eau du dehors qui arrive à la case, et ne sort d'aucune cuve : sinon une cuve se remplirait de sa propre eau. */
  private inflow(x: number, y: number, z: number): Arrival[] | undefined {
    return this.emitters(x, y, z, false)?.filter(([from]) => this.genuine(...decode(from)));
  }

  /** Sorties de cuve dont vient l'eau d'une source, d'un pied ou d'un écoulement, à travers les nappes et les chutes au-dessus. */
  private fedBy(from: number): Iterable<number> {
    const [x, y, z] = decode(from);
    return this.sourceLevel(x, y, z) > 0 ? [] : this.origin(x, y, z).outflows;
  }

  /** Canaux et nappes qui atteignent la case : leur source ou leur pied, et le niveau qu'ils y donnent. Undefined : canal pas encore calculé. */
  private emitters(x: number, y: number, z: number, outflows: boolean): Arrival[] | undefined {
    const key = keyOf(x, y, z);
    const out: Arrival[] = [];
    const canal = this.canals.level(x, y, z);
    if (canal === undefined) return undefined;
    if (canal > 0) for (const from of this.canals.emittersAt(x, y, z)) out.push([from, canal]);
    for (const s of this.sourcesNear(x, y, z, outflows)) {
      const level = this.sheetOf(s, y).get(key) ?? 0;
      if (level > 0) out.push([keyOf(s.x, y, s.z), level]);
    }
    return out;
  }

  private genuine(x: number, y: number, z: number): boolean {
    return this.sourceLevel(x, y, z) > 0 || this.origin(x, y, z).genuine;
  }

  /**
   * Ce qui alimente la chute dont (x, y, z) est le pied : une source, un canal, des nappes ou des écoulements de cuve, le long de la colonne.
   * Ne remonte qu'à des eaux plus hautes : la recherche finit.
   */
  private origin(x: number, y: number, z: number): Origin {
    const foot = keyOf(x, y, z);
    const known = this.origins.get(foot);
    if (known) return known;
    const out: Origin = { fed: false, strong: false, genuine: false, outflows: new Set() };
    this.origins.set(foot, out);
    let top = y;
    for (;;) {
      const outflow = this.outflowAt(x, top, z);
      if (outflow > 0) {
        out.fed = true;
        out.strong ||= outflow === FLUID_LEVELS;
        out.outflows.add(keyOf(x, top, z));
      }
      if (this.sourceLevel(x, top, z) > 0) {
        out.fed = out.strong = out.genuine = true;
        return out;
      }
      if (!this.world.contains(top + 1) || !this.wetAbove(x, top, z)) break;
      // L'eau qui goutte d'une cuve.
      if (this.pools.owns(keyOf(x, top + 1, z))) return out;
      top++;
    }
    if (top === y) return out;
    const key = keyOf(x, top, z);
    const merge = (from: Origin): void => {
      for (const outflow of from.outflows) out.outflows.add(outflow);
    };
    if ((this.canals.level(x, top, z) ?? 0) > 0) {
      out.fed = out.strong = true;
      for (const emitter of this.canals.emittersAt(x, top, z)) {
        const [ex, ey, ez] = decode(emitter);
        if (this.sourceLevel(ex, ey, ez) > 0) out.genuine = true;
        else {
          const from = this.origin(ex, ey, ez);
          out.genuine ||= from.genuine;
          merge(from);
        }
      }
    }
    for (const s of this.sourcesNear(x, top, z)) {
      if ((this.sheetOf(s, top).get(key) ?? 0) === 0) continue;
      const hole = this.outflowAt(s.x, top, s.z);
      const source = this.sourceLevel(s.x, top, s.z) > 0;
      const above = source ? undefined : this.origin(s.x, top, s.z);
      if (above) merge(above);
      const from = source ? { strong: true, genuine: true } : hole > 0 ? { strong: hole === FLUID_LEVELS, genuine: false } : above!;
      out.fed = true;
      out.strong ||= from.strong;
      out.genuine ||= from.genuine;
    }
    return out;
  }

  /** Vrai si seule une fuite alimente la chute de ce pied. */
  private weakFoot(x: number, y: number, z: number): boolean {
    // Sans écoulement de cuve ni fuite connue, rien à remonter.
    if (!this.pools.hasOutflows && this.weak.size === 0) return false;
    const origin = this.origin(x, y, z);
    return origin.fed ? !origin.strong : this.weak.has(keyOf(x, y, z));
  }

  private forget(): void {
    this.targets.clear();
    this.origins.clear();
  }

  private writePool(key: number, level: number): void {
    const [x, y, z] = decode(key);
    if (this.nature(x, y, z) !== "vide") return;
    this.write(key, x, y, z, level > 0 ? this.world.registry.fluidBlock(this.fluid, level) : AIR);
    // Le bloc montré peut rester le même quand l'eau à enregistrer change.
    if (this.pools.hiddenLevel(key) !== undefined) this.world.markUnsaved(x, y, z);
    for (const [dx, dz] of HORIZONTAL) {
      const c = this.world.canon(x + dx, z + dz);
      if (c && !this.pools.owns(keyOf(c.x, y, c.z))) this.active.add(keyOf(c.x, y, c.z));
    }
    if (!this.pools.owns(keyOf(x, y - 1, z))) this.below(x, y, z, this.active);
    if (this.wetAbove(x, y, z)) this.active.add(key); // une chute passe par là

    // Une case de cuve qui n'est plus un pied ne doit pas garder sa nappe : de l'eau resterait en l'air.
    for (const cy of [y, y - 1]) {
      const listed = this.tiles.get(this.tileOf(x, cy, z))?.some((s) => s.x === x && s.z === z);
      if (listed && this.spreading(x, cy, z) === 0) this.emitterChanged(x, cy, z);
    }
  }

  /** Un écoulement commence ou cesse en (x, y, z) : sa nappe est à calculer. */
  private wakeSheet(from: number): void {
    const [x, y, z] = decode(from);
    this.sheets.clear();
    this.forget();
    this.disk(x, y, z);
    this.active.add(from);
    if (this.isWet(x, y, z) && this.nature(x, y - 1, z) === "vide") this.tops.add(from);
  }

  private activate(x: number, y: number, z: number, set: Set<number>): void {
    const c = this.world.canon(x, z);
    if (c) set.add(keyOf(c.x, y, c.z));
  }

  /** Eau qui arrive sur de l'eau : le réservoir ou le canal du fond de la colonne a peut-être une nouvelle arrivée. */
  private probeBelow(x: number, y: number, z: number): void {
    let bottom = y;
    while (this.isWet(x, bottom - 1, z)) bottom--;
    if (bottom < y && this.isCanal(x, bottom - 1, z)) this.pools.touch(keyOf(x, bottom, z));
  }

  /** La case du dessous, si une chute peut y être : un bloc ou une source n'ont rien à calculer. */
  private below(x: number, y: number, z: number, set: Set<number>): void {
    if (this.nature(x, y - 1, z) === "vide") this.activate(x, y - 1, z, set);
  }

  /**
   * Bloc modifié de l'extérieur, sur sa couche et celle du dessus (qui vient peut-être de perdre ou de gagner son appui) : la case et ses
   * voisines, et, si le terrain ou une source change, tout ce qu'atteignent les nappes à portée.
   */
  private changed(x: number, y: number, z: number, previous: Nature, next: Nature, wasFull: boolean, wasCanal: boolean, isCanal: boolean): void {
    // Un obstacle qui en remplace un autre (lave ou fluide de mod qui bouge) ne change rien aux nappes.
    if (previous === "sol" && next === "sol" && wasCanal === isCanal) return;
    this.sheets.clear();
    this.forget();
    this.rims.clear();
    this.pools.changed(x, y, z, previous === "sol" || next === "sol" || wasCanal !== isCanal);
    if (previous !== "vide" || next !== "vide") {
      this.canals.changed(x, y, z);
      const c = this.world.canon(x, z);
      if (c) {
        // Seule une case de l'intérieur se remplit comme ses voisines : une paroi retirée part vide.
        if (previous !== "vide" && next === "vide" && !wasCanal) {
          if (this.freed.size >= KEPT_MAX) this.freed.delete(this.freed.values().next().value!);
          this.freed.add(keyOf(c.x, y, c.z));
        }
        // La case elle-même (source posée), ou celle du dessus (son appui change).
        for (const cy of [y, y + 1]) if (this.isCanal(c.x, cy - 1, c.z) && this.nature(c.x, cy, c.z) === "source") this.pools.touch(keyOf(c.x, cy, c.z));
      }
    }
    if (previous === "source" || next === "source") {
      // Ses voisines sont peut-être d'une autre tuile, et peuvent s'ouvrir ou s'entourer.
      for (const [dx, dz] of [[0, 0], ...HORIZONTAL] as const) {
        const c = this.world.canon(x + dx, z + dz);
        if (c) this.tiles.delete(this.tileOf(c.x, y, c.z));
      }
    }
    const own = this.world.canon(x, z);
    if (own && next === "source") this.probeBelow(own.x, y, own.z);
    if (own && this.nature(own.x, y + 1, own.z) === "source") this.tiles.delete(this.tileOf(own.x, y + 1, own.z)); // son appui change
    if (own && this.isWet(own.x, y, own.z)) this.tops.add(keyOf(own.x, y, own.z)); // une source posée dans une chute en change l'origine
    // La case du dessous gagne ou perd la chute. Les nappes qui naissent ou s'arrêtent avec ce changement : pieds et sources.
    this.below(x, y, z, this.active);
    this.below(x, y, z, this.stale);
    for (const [dx, dy, dz] of [[0, -1, 0], [0, 0, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const) {
      const c = this.world.canon(x + dx, z + dz);
      if (!c) continue;
      const listed = this.tiles.get(this.tileOf(c.x, y + dy, c.z))?.some((s) => s.x === c.x && s.z === c.z);
      const changed = listed !== undefined && listed !== this.spreading(c.x, y + dy, c.z) > 0;
      // Sur la colonne modifiée, une case pleine a pu être ou devenir un pied. Enfermée, elle n'est dans aucune liste, mais ses voisines s'ouvrent.
      const foot = dx === 0 && dz === 0 && (this.isFull(c.x, y + dy, c.z) || (dy === 0 && wasFull));
      if (changed || foot) this.emitterChanged(c.x, y + dy, c.z);
      // Une tuile pas encore lue ne dit rien : la voisine est peut-être un pied.
      else if (previous !== next && this.isFull(c.x, y + dy, c.z)) this.disk(c.x, y + dy, c.z);
    }
    if (previous !== next) this.stepsAbove(x, y, z);
    for (const cy of [y, y + 1]) {
      this.touch(x, cy, z, this.active);
      this.touch(x, cy, z, this.stale);
      // Entre air et eau, les nappes ne changent pas.
      if (previous === "vide" && next === "vide") continue;
      for (const source of this.sourcesNear(x, cy, z)) this.disk(source.x, cy, source.z);
      // Une source qui ne s'étale plus (retirée, entourée, suspendue) n'est pas dans la liste.
      for (const [dx, dz] of [[0, 0], ...HORIZONTAL] as const) {
        const c = this.world.canon(x + dx, z + dz);
        if (c && (this.nature(c.x, cy, c.z) === "source" || (dx === 0 && dz === 0 && cy === y && previous === "source"))) this.disk(c.x, cy, c.z);
      }
    }
  }

  /** Pieds voisins, deux couches plus haut : la hauteur de la marche devant eux vient peut-être de changer. */
  private stepsAbove(x: number, y: number, z: number): void {
    for (const [dx, dz] of HORIZONTAL) {
      const c = this.world.canon(x + dx, z + dz);
      if (c && this.isFoot(c.x, y + 2, c.z)) this.disk(c.x, y + 2, c.z);
    }
  }

  /** Active les cases, hors sources, qu'une nappe partie de (x, y, z) peut atteindre. */
  private disk(x: number, y: number, z: number): void {
    const { reach } = this.profile;
    for (let dz = -reach; dz <= reach; dz++) {
      for (let dx = Math.abs(dz) - reach; dx <= reach - Math.abs(dz); dx++) {
        const c = this.world.canon(x + dx, z + dz);
        if (!c || this.nature(c.x, y, c.z) === "source") continue;
        const key = keyOf(c.x, y, c.z);
        this.active.add(key);
        this.stale.add(key);
        if (this.isWet(c.x, y, c.z) && this.nature(c.x, y - 1, c.z) === "vide") this.tops.add(key);
      }
    }
  }

  /** La case et ses 4 voisines. */
  private touch(x: number, y: number, z: number, set: Set<number>): void {
    this.activate(x, y, z, set);
    for (const [dx, dz] of HORIZONTAL) this.activate(x + dx, y, z + dz, set);
  }

  private isNear(x: number, y: number, z: number, viewers: readonly Viewer[]): boolean {
    return nearViewers(x, y, z, viewers, this.world.topology?.period ?? 0);
  }

  /** Nouveau lot : les cases actives proches d'un joueur, dans la limite d'un lot. Les autres attendent. */
  private start(viewers?: readonly Viewer[]): void {
    this.queue = [];
    this.position = 0;
    this.pending.clear();
    this.stale.clear();
    if (this.tiles.size > TILES_MAX) this.tiles.clear();
    this.targets.clear();
    const later = new Set<number>();
    for (const key of this.active) {
      let now = this.queue.length < this.limits.batch;
      if (now && viewers) {
        const [x, y, z] = decode(key);
        now = this.isNear(x, y, z, viewers);
      }
      if (now) this.queue.push(key);
      else later.add(key);
    }
    this.active = later;
  }

  private tileOf(x: number, y: number, z: number): number {
    return keyOf(Math.floor(x / TILE), y, Math.floor(z / TILE));
  }

  /** Niveau d'une case source, ou 0. */
  private sourceLevel(x: number, y: number, z: number): number {
    const fluid = this.world.registry.get(this.world.getBlock(x, y, z)).fluid;
    return fluid?.source && fluid.fluid === this.fluid ? fluid.level : 0;
  }

  /** Vrai si de l'eau occupe la case, source comprise : celle du dessous la reçoit. */
  private isWet(x: number, y: number, z: number): boolean {
    const fluid = this.world.registry.get(this.world.getBlock(x, y, z)).fluid;
    return fluid?.fluid === this.fluid && fluid.level > 0;
  }

  /** Vrai si l'eau du dessus tombe dans la case : la langue d'un jet et un bloc d'eau posé passent sans rien laisser tomber. */
  private wetAbove(x: number, y: number, z: number): boolean {
    const above = keyOf(x, y + 1, z);
    return this.isWet(x, y + 1, z) && !this.pools.hanging(above) && !this.puddles.holds(above);
  }

  /** Niveau d'eau alimentée de la case, ou 0. */
  private fedLevel(x: number, y: number, z: number): number {
    const def = this.world.registry.get(this.world.getBlock(x, y, z));
    return isFed(def, this.fluid) ? def.fluid!.level : 0;
  }

  /** Eau alimentée qui remplit la case : une chute, un pied, ou un bloc d'eau posé. */
  private isFull(x: number, y: number, z: number): boolean {
    return isFullDef(this.world.registry.get(this.world.getBlock(x, y, z)), this.fluid);
  }

  /**
   * Pied de chute : une case pleine (ou, sous une fuite, à son niveau), posée sur du solide, sous de l'eau. Sans eau au-dessus, ce n'est qu'un
   * bloc d'eau qui se retire.
   */
  private isFoot(x: number, y: number, z: number): boolean {
    if (this.nature(x, y - 1, z) !== "sol" || !this.wetAbove(x, y, z)) return false;
    const def = this.world.registry.get(this.world.getBlock(x, y, z));
    return isFullDef(def, this.fluid) || (isFed(def, this.fluid) && def.fluid!.level === LEAK_LEVEL && this.weakFoot(x, y, z));
  }

  /**
   * Niveau de la nappe qui part de la case (source ou pied), ou 0. Une nappe enfermée entre des blocs, des sources au moins aussi hautes et des
   * pieds est ignorée : ses voisines vont plus loin. Une mer ne coûte ainsi que son rivage, et une large chute que son bord.
   */
  private spreading(x: number, y: number, z: number): number {
    let level = this.sourceLevel(x, y, z);
    if (level > 0) {
      if (this.nature(x, y - 1, z) === "vide") return 0; // suspendue : elle ne fait que tomber
    } else if (this.isFoot(x, y, z)) level = this.weakFoot(x, y, z) ? LEAK_LEVEL : FLUID_LEVELS;
    else return 0;
    if (level !== LEAK_LEVEL && this.isCanal(x, y - 1, z) && !this.rims.has(x, y, z)) return 0; // canal ou réservoir : ses propres règles
    const open = HORIZONTAL.some(([dx, dz]) => {
      const c = this.world.canon(x + dx, z + dz);
      return !!c && this.nature(c.x, y, c.z) !== "sol" && this.sourceLevel(c.x, y, c.z) < level && !this.isFoot(c.x, y, c.z);
    });
    return open ? level : 0;
  }

  /** Les sources et les pieds d'une tuile qui s'étalent. */
  private tileSources(tile: number): Source[] {
    let list = this.tiles.get(tile);
    if (list) return list;
    this.work.tiles++;
    list = [];
    const [tx, y, tz] = decode(tile);
    for (let z = tz * TILE; z < (tz + 1) * TILE; z++) {
      for (let x = tx * TILE; x < (tx + 1) * TILE; x++) {
        const level = this.spreading(x, y, z);
        if (level > 0) list.push({ x, z, level, flow: this.sourceLevel(x, y, z) > 0 ? undefined : this.flowOf(x, y, z) });
      }
    }
    this.tiles.set(tile, list);
    return list;
  }

  /** Nappe d'une source ou d'un pied, gardée le temps d'un battement. */
  private sheetOf(s: Source, y: number): Map<number, number> {
    const from = keyOf(s.x, y, s.z);
    let levels = this.sheets.get(from);
    if (!levels) {
      this.work.sheets++;
      levels = sheet(this.cells, s.x, y, s.z, s.level, s.flow);
      this.sheets.set(from, levels);
    }
    return levels;
  }

  /** Origine de l'eau d'un pied. Si elle a changé depuis la dernière lecture, sa nappe est à recalculer. */
  private flowOf(x: number, y: number, z: number): Flow | undefined {
    const foot = keyOf(x, y, z);
    const weak = this.weakFoot(x, y, z);
    if (weak !== this.weak.has(foot)) {
      if (weak) this.weak.add(foot);
      else this.weak.delete(foot);
      this.sheets.delete(foot);
      this.tiles.delete(this.tileOf(x, y, z));
      if (this.isCanal(x, y - 1, z)) this.canals.changed(x, y, z);
      this.disk(x, y, z);
    }
    const before = this.flows.get(foot);
    const flow = this.readFlow(x, y, z, before);
    if (flow !== undefined) this.flows.set(foot, flow);
    else this.flows.delete(foot);
    if (flow !== before) {
      this.sheets.delete(foot);
      this.disk(x, y, z);
    }
    return flow;
  }

  /** Sens des nappes qui atteignent le haut de la chute ; `before` si plus rien ne l'alimente. */
  private readFlow(x: number, y: number, z: number, before: Flow | undefined): Flow | undefined {
    let top = y;
    while (this.nature(x, top, z) !== "source" && this.wetAbove(x, top, z)) top++;
    if (this.nature(x, top, z) === "source") return undefined;
    // Sortie d'une cuve : au pied, la nappe est entière.
    if (this.outflowAt(x, top, z) > 0) return 0;
    const key = keyOf(x, top, z);
    // Alimentée par un canal : au pied, la nappe est entière.
    const canal = this.canals.level(x, top, z);
    if (canal === undefined || this.pools.waits(x, z)) {
      this.unread.add(key);
      return before ?? UNKNOWN;
    }
    if (canal > 0) return 0;
    let fed = false;
    let dirs = 0;
    for (const s of this.sourcesNear(x, top, z)) {
      const levels = this.sheetOf(s, top);
      const here = levels.get(key);
      if (here === undefined || s.flow === UNKNOWN) continue;
      fed = true;
      // L'eau arrive des cases posées plus hautes ; elle repart dans le même sens au pied.
      HORIZONTAL.forEach(([dx, dz], i) => {
        const c = this.world.canon(x - dx, z - dz);
        if (!c || this.nature(c.x, top - 1, c.z) !== "sol") return;
        if ((c.x === s.x && c.z === s.z) || (levels.get(keyOf(c.x, top, c.z)) ?? 0) > here) dirs |= 1 << i;
      });
    }
    if (!fed) return before ?? UNKNOWN;
    return top === y + 1 ? dirs : 0; // une marche ne fait qu'un bloc de haut
  }

  /** Relit l'origine des pieds sous les chutes de `tops`, `FEET_PER_STEP` au plus. Vrai quand il n'en reste plus. */
  private reviewFlows(): boolean {
    for (let n = 0; n < FEET_PER_STEP; n++) {
      if (this.feet.length === 0) this.gatherFeet();
      const foot = this.feet.pop();
      if (foot === undefined) return true;
      const [x, y, z] = decode(foot);
      if (!this.isFoot(x, y, z)) continue;
      const before = this.flows.get(foot);
      const after = this.flowOf(x, y, z);
      if (before !== after) this.tiles.delete(this.tileOf(x, y, z));
    }
    return this.feet.length === 0 && this.tops.size === 0;
  }

  /**
   * Les pieds sous les chutes de `tops`, chacun une fois. Du plus haut au plus bas : l'origine d'un pied dépend des pieds au-dessus. Un
   * changement ne touche que des chutes plus basses : la relecture finit.
   */
  private gatherFeet(): void {
    const feet = new Set<number>();
    for (const key of this.tops) {
      const [x, top, z] = decode(key);
      if (!this.isWet(x, top, z)) continue;
      let y = top;
      while (this.nature(x, y - 1, z) === "vide" && this.isWet(x, y - 1, z)) y--;
      if (y < top && this.isFoot(x, y, z)) feet.add(keyOf(x, y, z));
    }
    this.tops.clear();
    this.feet = [...feet].sort((a, b) => a - b); // les clés sont rangées par hauteur
  }

  /** Sources qui s'étalent à portée de nappe au plus de (x, y, z), sans compter les blocs. */
  private sourcesNear(x: number, y: number, z: number, outflows = true): Source[] {
    const period = this.world.topology?.period ?? 0;
    const { reach } = this.profile;
    const tiles = new Set<number>();
    for (let tz = Math.floor((z - reach) / TILE); tz <= Math.floor((z + reach) / TILE); tz++) {
      for (let tx = Math.floor((x - reach) / TILE); tx <= Math.floor((x + reach) / TILE); tx++) {
        const c = this.world.canon(tx * TILE, tz * TILE);
        if (c) tiles.add(this.tileOf(c.x, y, c.z));
      }
    }
    const near = (s: Source) => Math.abs(nearest(x - s.x, period)) + Math.abs(nearest(z - s.z, period)) <= reach;
    const out: Source[] = outflows ? this.pools.holes(y, near) : [];
    for (const tile of tiles) {
      for (const s of this.tileSources(tile)) if (near(s)) out.push(s);
    }
    return out;
  }

  /** Niveau que les sources donnent à une case : pleine sous de l'eau (chute), sinon le meilleur des nappes et des canaux. Undefined : attendre. */
  private target(x: number, y: number, z: number): number | undefined {
    const key = keyOf(x, y, z);
    let best = this.targets.get(key);
    if (best !== undefined) return best;
    const falls = this.wetAbove(x, y, z);
    // Ce qui ne tombe que d'une fuite reste un filet.
    best = !falls ? 0 : this.weakFoot(x, y, z) ? LEAK_LEVEL : FLUID_LEVELS;
    if (!falls) {
      for (const s of this.sourcesNear(x, y, z)) {
        let level = this.sheetOf(s, y).get(key) ?? 0;
        // La portée reste entière : seule la hauteur est plafonnée, case après case (une pente de nappe par case).
        if (s.film !== undefined && s.film < FLUID_LEVELS && level > 0) level = Math.min(level, beyondFilm(s.film, (FLUID_LEVELS - level) / this.profile.slope));
        best = Math.max(best, s.flow === UNKNOWN ? Math.min(level, this.fedLevel(x, y, z)) : level);
      }
      const canal = this.canals.level(x, y, z);
      if (canal === undefined) return undefined;
      best = Math.max(best, canal);
      best = Math.max(best, this.outflowAt(x, y, z));
      if (this.betweenSources(x, y, z)) best = FLUID_LEVELS;
    }
    this.targets.set(key, best);
    return best;
  }

  /** Vrai si au moins 2 sources posées touchent la case, hors canal : elle se remplit entièrement (bloc cassé dans un lac). */
  private betweenSources(x: number, y: number, z: number): boolean {
    let count = 0;
    for (const [dx, dz] of HORIZONTAL) {
      const c = this.world.canon(x + dx, z + dz);
      if (c && this.sourceLevel(c.x, y, c.z) > 0 && this.nature(c.x, y - 1, c.z) !== "vide") count++;
    }
    // Le canal en dernier : savoir si la case est sur une paroi de cuve coûte plus que compter les sources.
    return count >= 2 && !this.onCanal(x, y, z);
  }

  /** Niveau qu'un écoulement de cuve donne à sa case de départ, ou 0. */
  private outflowAt(x: number, y: number, z: number): number {
    return this.pools.outflow(keyOf(x, y, z));
  }

  /** Niveau que la case doit atteindre : `target`, plus ce qu'un réservoir garde. Undefined : attendre. */
  private goal(x: number, y: number, z: number, shown: number): number | undefined {
    const key = keyOf(x, y, z);
    const wanted = this.target(x, y, z);
    if (wanted === undefined) return undefined;
    if (wanted === 0 && shown === 0 && this.freed.has(key)) return this.refill(x, y, z);
    if (wanted >= shown) return wanted;
    const pool = this.pools.at(x, y, z);
    if (pool === undefined) return undefined;
    return pool ? shown : wanted;
  }

  /** Eau rendue à une case libérée : celle de ses voisines, dans un réservoir seulement. */
  private refill(x: number, y: number, z: number): number | undefined {
    const pool = this.pools.at(x, y, z);
    if (!pool) return pool === undefined ? undefined : 0;
    let most = 0;
    for (const [dx, dz] of HORIZONTAL) {
      const c = this.world.canon(x + dx, z + dz);
      const fluid = c && !this.puddles.holds(keyOf(c.x, y, c.z)) ? this.world.registry.get(this.world.getBlock(c.x, y, c.z)).fluid : undefined;
      if (fluid?.fluid === this.fluid) most = Math.max(most, fluid.level);
    }
    return most;
  }

  /** Un obstacle posé sur le canal ne coupe pas les sorties : l'eau passe par celles de ses voisines. */
  private beyondObstacle(x: number, y: number, z: number): boolean {
    return HORIZONTAL.some(([dx, dz]) => {
      const c = this.world.canon(x + dx, z + dz);
      return !!c && this.nature(c.x, y, c.z) === "sol" && this.isCanal(c.x, y - 1, c.z) && !this.isCanal(c.x, y, c.z) && HORIZONTAL.some(([ax, az]) => this.isWet(c.x + ax, y, c.z + az));
    });
  }

  /**
   * Vrai si l'eau d'une source est arrivée à la case : chute, sortie de cuve, ou voisine mouillée assez haut. Un bloc d'eau posé n'en est pas une.
   * `sources` : une source voisine suffit (la case n'est alors calculée que parce que cette source s'est réveillée). Undefined : attendre.
   */
  private arrived(x: number, y: number, z: number, sources: boolean): boolean | undefined {
    const wanted = this.target(x, y, z);
    if (!wanted) return wanted === undefined ? undefined : false;
    if (this.wetAbove(x, y, z) || this.outflowAt(x, y, z) === wanted || (sources && wanted === FLUID_LEVELS && this.betweenSources(x, y, z))) return true;
    const canal = this.canals.level(x, y, z) === wanted;
    const least = canal ? (this.isCanal(x, y - 1, z) ? Math.min(wanted, this.profile.slope) : wanted) : wanted + 1;
    return HORIZONTAL.some(([dx, dz]) => {
      const c = this.world.canon(x + dx, z + dz);
      if (!c) return false;
      const fluid = this.sourceWater(c.x, y, c.z);
      return !!fluid && (fluid.source ? sources : fluid.level >= least);
    });
  }

  /** Eau de la case qui peut en alimenter une voisine : celle d'un bloc d'eau posé ne compte pas, mais ce qu'il recouvre encore, si. */
  private sourceWater(x: number, y: number, z: number): { level: number; source?: boolean } | undefined {
    const key = keyOf(x, y, z);
    // La case d'un trou ne montre que la hauteur de sa cuve : elle alimente ses voisines comme pleine.
    if (this.pools.gauged(key)) return { level: this.outflowAt(x, y, z) || FLUID_LEVELS };
    if (this.puddles.holds(key)) {
      const level = this.puddles.covering(key);
      return level > 0 ? { level } : undefined;
    }
    const fluid = this.world.registry.get(this.world.getBlock(x, y, z)).fluid;
    return fluid?.fluid === this.fluid ? fluid : undefined;
  }

  private compute(key: number): void {
    this.work.cells++;
    const [x, y, z] = decode(key);
    const def = this.world.registry.get(this.world.getBlock(x, y, z));
    const { slope } = this.profile;
    // Seuls l'air et l'eau alimentée changent : une source ne montre pas l'eau qui la traverse, elle absorbe la chute.
    if (!this.world.contains(y) || this.nature(x, y, z) !== "vide" || this.pools.dripping(key)) return;
    // Une flaque ne rend sa case qu'à l'eau d'une source qui y arrive.
    const held = this.puddles.holds(key);
    const covered = held && this.target(x, y, z) ? this.puddles.covering(key) : 0;
    if (held && !covered && !this.arrived(x, y, z, true)) return;
    // Les écoulements d'une cuve encore cherchée doivent être connus avant de recalculer l'eau autour.
    // Sous une source de sa cuve, la chute n'attend pas le reste de la recherche.
    if (this.pools.waits(x, z) && !(this.pools.owns(key) && this.poured(x, y, z))) {
      this.active.add(key);
      return;
    }
    // Une case de cuve n'est menée ici que par une chute qui la traverse.
    const top = this.pools.topOf(key);
    // L'eau sortie d'une cuve n'y est pas écrite : elle serait comptée en plus de ce que le bilan verse.
    if (top) {
      if (!this.wetAbove(x, y, z) || this.pools.hung(key)) return;
      const from = this.arrivals(...top);
      if (!from) {
        this.active.add(key);
        return;
      }
      if (!from.some(([, level]) => level > 0) && !this.poured(x, y, z)) return;
    }
    // La case d'une flaque reprise retrouve l'eau qu'elle recouvrait, sinon repart à sec : l'eau y avance comme sans flaque.
    if (held) {
      this.puddles.release(key);
      if (covered) this.write(key, x, y, z, this.world.registry.fluidBlock(this.fluid, covered));
    }
    const shown = held ? covered : isFed(def, this.fluid) ? def.fluid!.level : 0;
    const wanted = this.goal(x, y, z, shown);
    if (wanted === undefined) {
      this.active.add(key);
      return;
    }
    const refilled = this.freed.has(key) && shown === 0;
    if (wanted === shown) {
      this.freed.delete(key);
      return;
    }
    // Retrait d'un canal : une case par battement depuis la source perdue.
    if (wanted < shown && (this.canals.holds.get(key) ?? 0) > this.beats) {
      this.active.add(key);
      return;
    }
    this.canals.holds.delete(key);
    const due = wanted < shown ? this.ramps.get(key) : undefined;
    if (due !== undefined && due > this.beats) return;
    this.ramps.delete(key);
    const canal = wanted > shown && this.canals.level(x, y, z) === wanted;
    // La chute arrive d'en haut, sans attendre une voisine.
    let fed = this.wetAbove(x, y, z) && (wanted === FLUID_LEVELS || (wanted === LEAK_LEVEL && this.weakFoot(x, y, z)));
    fed ||= refilled || this.outflowAt(x, y, z) === wanted || (wanted === FLUID_LEVELS && this.betweenSources(x, y, z));
    // Sur le canal lui-même, l'eau avance en front penché : 2/16 de plus par battement, jusqu'au niveau visé.
    const next = canal && !fed && this.isCanal(x, y - 1, z) ? Math.min(wanted, shown + slope) : wanted;
    fed ||= canal && this.beyondObstacle(x, y, z);
    // Sur le canal, le retrait est la pente de l'avancée à l'envers : 2/16 de moins par battement, dans l'ordre des retraits de la région.
    const ebb = wanted < shown && this.onCanal(x, y, z);
    for (const [dx, dz] of HORIZONTAL) {
      const c = this.world.canon(x + dx, z + dz);
      if (!c) continue;
      const fluid = this.sourceWater(c.x, y, c.z);
      // Vers le bas, une flaque ne retient rien et ne bouge pas avec ses voisines.
      if (!fluid || (wanted < shown && this.puddles.holds(keyOf(c.x, y, c.z)))) continue;
      // Sur un canal, une région plate avance de voisine en voisine à hauteur égale.
      // Au plus bas (1/16), l'eau avance à hauteur égale : sous un film, elle ne peut plus descendre.
      if (wanted > shown) fed ||= canal ? fluid.level >= next : fluid.level > wanted || (wanted === 1 && fluid.level === 1);
      // Une voisine plus haute qui doit elle-même descendre passe d'abord.
      else if (!ebb && due === undefined && !fluid.source && fluid.level > shown && !this.pools.owns(keyOf(c.x, y, c.z))) {
        const goal = this.goal(c.x, y, c.z, fluid.level);
        if (goal === undefined || fluid.level > goal) {
          this.active.add(keyOf(c.x, y, c.z));
          if (goal === undefined) this.active.add(key);
          return;
        }
      }
    }
    if (wanted < shown) {
      const level = ebb ? Math.max(wanted, shown - slope) : wanted;
      this.pending.set(key, level);
      if (level > wanted) this.active.add(key);
    }
    else if (fed) {
      this.pending.set(key, next);
      if (next < wanted) this.active.add(key);
    }
  }

  /**
   * Hors du canal, le bord d'une nappe qui se retire est en pente comme un front : derrière chaque case qui se vide, 2/16 de plus par case vers
   * l'aval. Chacune se vide toujours à son tour, une case par battement. Une case prise entre deux qui se vident part avec elles : plusieurs
   * retraits voisins (les pieds d'une large chute) ouvrent un seul trou, pas un damier.
   */
  private slope(): void {
    const { slope } = this.profile;
    let edge: number[] = [];
    for (const [key, level] of this.pending) {
      const [x, y, z] = decode(key);
      if (level === 0 && this.fedLevel(x, y, z) > 0 && !this.wetAbove(x, y, z) && !this.onCanal(x, y, z)) edge.push(key);
    }
    const seen = new Set(edge);
    /** Niveau d'une eau qu'aucune source ne tient plus, et celui où elle va ; undefined pour une autre case. */
    const loose = (key: number): { shown: number; goal: number } | undefined => {
      const [x, y, z] = decode(key);
      const shown = this.fedLevel(x, y, z);
      if (shown === 0 || this.pools.owns(key) || this.puddles.holds(key) || this.wetAbove(x, y, z) || this.onCanal(x, y, z)) return undefined;
      const goal = this.goal(x, y, z, shown);
      return goal === undefined || goal >= shown ? undefined : { shown, goal };
    };
    const beside = (key: number, dx: number, dz: number): number | undefined => {
      const [x, y, z] = decode(key);
      const c = this.world.canon(x + dx, z + dz);
      return c ? keyOf(c.x, y, c.z) : undefined;
    };
    for (const from of [...edge]) {
      for (const [dx, dz] of HORIZONTAL) {
        const [between, across] = [beside(from, dx, dz), beside(from, 2 * dx, 2 * dz)];
        if (between === undefined || across === undefined || seen.has(between) || this.pending.get(across) !== 0 || !seen.has(across) || loose(between)?.goal !== 0) continue;
        seen.add(between);
        edge.push(between);
        this.ramps.delete(between);
        this.pending.set(between, 0);
      }
    }
    for (let k = 1; edge.length > 0 && k * slope < FLUID_LEVELS; k++) {
      const next: number[] = [];
      for (const from of edge) {
        for (const [dx, dz] of HORIZONTAL) {
          const key = beside(from, dx, dz);
          if (key === undefined || seen.has(key)) continue;
          const water = loose(key);
          if (!water) continue;
          seen.add(key);
          next.push(key);
          this.ramps.set(key, this.beats + k);
          let wake = this.wakes.get(this.beats + k);
          if (!wake) this.wakes.set(this.beats + k, (wake = []));
          wake.push(key);
          const level = Math.max(water.goal, k * slope);
          if (level < water.shown) this.pending.set(key, level);
        }
      }
      edge = next;
    }
  }

  private commit(): void {
    const { registry } = this.world;
    // Le terrain a changé pendant le battement : ces cases sont recalculées, pas abandonnées, sinon des changements répétés figeraient l'eau.
    for (const key of [...this.pending.keys()]) {
      if (!this.stale.has(key)) continue;
      this.pending.delete(key);
      this.compute(key);
    }
    this.slope();
    // Une écriture peut créer ou retirer un pied, sur la case ou juste dessous (l'eau qui était dessus).
    const feet = new Map<number, boolean>();
    for (const key of this.pending.keys()) {
      const [x, y, z] = decode(key);
      for (const cy of [y, y - 1]) feet.set(keyOf(x, cy, z), this.isFoot(x, cy, z));
    }
    for (const [key, level] of this.pending) {
      const [x, y, z] = decode(key);
      // Une autre nappe a pu prendre la case depuis son calcul.
      if (this.nature(x, y, z) !== "vide") continue;
      this.freed.delete(key);
      this.write(key, x, y, z, level > 0 ? registry.fluidBlock(this.fluid, level) : AIR);
      for (const [dx, dz] of HORIZONTAL) this.activate(x + dx, y, z + dz, this.active);
      this.below(x, y, z, this.active);
      if (level > 0 && this.nature(x, y - 1, z) === "vide") this.tops.add(key);
      if (level > 0 && this.isWet(x, y - 1, z)) this.probeBelow(x, y, z);
    }
    // Les retraits passés des cases jamais relues ne s'accumulent pas.
    if (this.canals.holds.size > KEPT_MAX) {
      for (const [key, beat] of this.canals.holds) if (beat <= this.beats || this.canals.holds.size > KEPT_MAX) this.canals.holds.delete(key);
    }
    this.sheets.clear();
    this.forget();
    for (const [key, was] of feet) {
      const [x, y, z] = decode(key);
      if (this.isFoot(x, y, z) !== was) this.emitterChanged(x, y, z);
    }
    this.pending.clear();
    this.puddles.beat();
    for (const key of this.wakes.get(this.beats + 1) ?? []) this.active.add(key);
    this.wakes.delete(this.beats + 1);
    if (this.ramps.size > KEPT_MAX) this.ramps.clear();
    this.queue = [];
    this.position = 0;
  }

  /** Une nappe naît ou s'arrête (pied, source) : la sienne, et celles des voisines qu'elle enferme ou libère, sont à recalculer. */
  private emitterChanged(x: number, y: number, z: number): void {
    if (!this.isFoot(x, y, z)) {
      this.flows.delete(keyOf(x, y, z));
      this.weak.delete(keyOf(x, y, z));
    }
    if (this.isCanal(x, y - 1, z)) {
      this.canals.changed(x, y, z);
      this.pools.touch(keyOf(x, y, z));
      this.targets.clear();
    }
    for (const [dx, dz] of [[0, 0], ...HORIZONTAL] as const) {
      const c = this.world.canon(x + dx, z + dz);
      if (!c) continue;
      this.tiles.delete(this.tileOf(c.x, y, c.z));
      if ((dx === 0 && dz === 0) || this.nature(c.x, y, c.z) === "source" || this.isFull(c.x, y, c.z)) this.disk(c.x, y, c.z);
    }
  }

  private write(key: number, x: number, y: number, z: number, id: number): void {
    this.writing = true;
    try {
      if (this.world.setBlock(x, y, z, id)) {
        this.changes.set(key, id);
        this.pools.stir(key, this.fedLevel(x, y, z));
      }
    } finally {
      this.writing = false;
    }
  }

  /** La première modification d'un chunk vient d'une flaque : elle n'est pas à balayer, ce qui réveillerait les eaux voisines. */
  private quiet(x: number, y: number, z: number): void {
    if (this.world.editsIn(x, y, z) === 1) this.scanned.add(chunkKey(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE)));
  }

  /** Chunks modifiés entrés dans la zone d'un joueur, à balayer. */
  private findChunks(viewers?: readonly Viewer[]): void {
    const half = CHUNK_SIZE / 2;
    this.toScan = this.world.editedChunkKeys().filter((key) => {
      if (this.scanned.has(key)) return false;
      if (!viewers) return true;
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      return this.isNear(cx * CHUNK_SIZE + half, cy * CHUNK_SIZE + half, cz * CHUNK_SIZE + half, viewers);
    });
  }

  /** Colonnes de chunks à portée d'un joueur dont des sources ouvertes du relief restent à activer. */
  private findColumns(viewers?: readonly Viewer[]): void {
    // Le relief n'a que des sources d'eau.
    if (this.fluid !== WATER || !this.world.openSources || !viewers) return;
    const found = new Map<string, [number, number, number]>();
    for (const [vx, , vz] of viewers) {
      for (let cz = Math.floor((vz - FLUID_RANGE) / CHUNK_SIZE); cz <= Math.floor((vz + FLUID_RANGE) / CHUNK_SIZE); cz++) {
        for (let cx = Math.floor((vx - FLUID_RANGE) / CHUNK_SIZE); cx <= Math.floor((vx + FLUID_RANGE) / CHUNK_SIZE); cx++) {
          const key = `${cx},${cz}`;
          if (this.opened.has(key) || (this.world.topology && !this.world.topology.chunk(cx, cz))) continue;
          // Une colonne déjà lue n'est reprise que si l'une de ses sources restantes est à portée : sinon elle prendrait la place des autres.
          if (this.unopened.get(key)?.some(([x, y, z]) => this.isNear(x, y, z, viewers)) === false) continue;
          const away = Math.hypot((cx + 0.5) * CHUNK_SIZE - vx, (cz + 0.5) * CHUNK_SIZE - vz);
          if (away < (found.get(key)?.[2] ?? Infinity)) found.set(key, [cx, cz, away]);
        }
      }
    }
    this.toOpen = [...found.values()].sort((a, b) => b[2] - a[2]).map(([cx, cz]) => [cx, cz]);
  }

  /**
   * Active les voisines des sources ouvertes, à portée, de quelques colonnes : ce qui est déjà en pente n'est pas réécrit. Les sources trop
   * hautes, trop basses ou trop loin attendent qu'un joueur s'en approche.
   */
  private open(viewers?: readonly Viewer[]): void {
    if (!viewers) return;
    for (let n = 0; n < COLUMNS_PER_STEP && this.toOpen.length > 0; n++) {
      const [cx, cz] = this.toOpen.pop()!;
      const key = `${cx},${cz}`;
      const later: (readonly [number, number, number])[] = [];
      for (const source of this.unopened.get(key) ?? this.world.openSources!(cx, cz)) {
        if (this.isNear(...source, viewers)) this.touch(...source, this.active);
        else later.push(source);
      }
      if (later.length > 0) this.unopened.set(key, later);
      else {
        this.unopened.delete(key);
        this.opened.add(key);
      }
    }
  }

  /** Eau, sources et cases vidées du journal d'un ou plusieurs chunks, dans la limite de `SCAN_CELLS`. */
  private scan(): void {
    const world = this.world;
    for (let read = 0; read < SCAN_CELLS && this.toScan.length > 0; ) {
      const key = this.toScan.pop()!;
      this.scanned.add(key);
      this.tiles.clear(); // un chunk chargé peut apporter des sources sans prévenir
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      for (const [index, id] of world.chunkEdits(key)) {
        read++;
        const x = cx * CHUNK_SIZE + (index % CHUNK_SIZE);
        const y = cy * CHUNK_SIZE + Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE));
        const z = cz * CHUNK_SIZE + (Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE);
        const def = world.registry.get(id);
        const water = isFed(def, this.fluid) || natureOf(id, def, this.fluid) === "source";
        if (water || (id === AIR && this.nearWater(x, y, z))) this.touch(x, y, z, this.active);
        if (water && world.canon(x, z)) this.pools.touch(keyOf(x, y, z));
        if (water) this.below(x, y, z, this.active); // le front d'une chute
      }
    }
  }

  /** Vrai si une voisine ou la case du dessus contient de l'eau. */
  private nearWater(x: number, y: number, z: number): boolean {
    const wet = (wx: number, wy: number, wz: number) => this.world.registry.get(this.world.getBlock(wx, wy, wz)).fluid?.fluid === this.fluid;
    return wet(x, y + 1, z) || HORIZONTAL.some(([dx, dz]) => wet(x + dx, y, z + dz));
  }
}
