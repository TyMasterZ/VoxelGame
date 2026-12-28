import { AIR } from "../blocks";
import { CHUNK_SIZE } from "../chunk";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import { FLUID_RANGE, type FluidChange, type Viewer } from "../fluids";
import { nearest } from "../topology";
import type { World } from "../world";
import { sheetLevel, sheetState, type SheetCells } from "./sheet";
import { isFed, natureOf, WATER, type Nature } from "./terrain";

/** Un battement tous les 5 pas de 0,05 s : l'eau avance ou recule d'une case toutes les 0,25 s. */
export const BEAT_STEPS = 5;
/** Portée maximale d'une source, en cases : l'état d'une case ne dépend de rien au-delà. */
const REACH = 7;
/** Côté d'une tuile de réveil, en cases (une couche). */
const TILE = 16;
/** Pas entre deux recherches de chunks modifiés entrés dans la zone des joueurs. */
const SCAN_EVERY = 10;
/** Au-delà de ce nombre de cases du journal lues pendant un pas, les chunks suivants attendent le pas d'après. */
const SCAN_CELLS = 2048;

/** Bornes du travail (réduites dans les tests). */
export interface WaterLimits {
  /** Cases d'un battement ; les suivantes passent au battement d'après. */
  batch: number;
  /** Tuiles réveillées par pas. */
  wakes: number;
}
const LIMITS: WaterLimits = { batch: 8192, wakes: 8 };

/**
 * Eau calculée en nappe (voir `sheet.ts`), sans volume : à chaque battement, les cases actives déduisent leur état de celui de leurs voisines
 * au battement précédent, puis tout est écrit d'un coup. Les états ne sont qu'en mémoire. Avant de calculer dans une tuile, on la « réveille » :
 * l'eau qui y est déjà enregistrée reçoit l'état que lui donnent les sources à portée (chargement, joueur qui approche).
 */
export class WaterSim {
  private readonly states = new Map<number, number>();
  private active = new Set<number>();
  /** Lot du battement en cours et états calculés, pas encore écrits. */
  private queue: number[] = [];
  private position = 0;
  private readonly pending = new Map<number, number>();
  /** Cases modifiées de l'extérieur pendant le battement : leur calcul est périmé. */
  private readonly stale = new Set<number>();
  private readonly changes = new Map<number, number>();
  private readonly awake = new Set<number>();
  /** Tuiles du journal à réveiller. */
  private readonly toWake = new Set<number>();
  private readonly scanned = new Set<string>();
  private toScan: string[] = [];
  private phase = 0;
  private steps = 0;
  private budget = 0;
  private writing = false;
  private readonly cells: SheetCells;
  private readonly limits: WaterLimits;

  constructor(private readonly world: World, limits: Partial<WaterLimits> = {}) {
    this.limits = { ...LIMITS, ...limits };
    const registry = world.registry;
    this.cells = {
      nature: (x, y, z) => this.nature(x, y, z),
      sourceLevel: (x, y, z) => registry.get(world.getBlock(x, y, z)).fluid!.level,
      state: (x, y, z) => this.states.get(keyOf(x, y, z)) ?? 0,
      canon: (x, z) => world.canon(x, z),
    };
    world.addChangeListener((x, y, z, previous, next) => {
      if (this.writing) return;
      const sol = natureOf(next, registry.get(next)) === "sol";
      // Un obstacle qui en remplace un autre (lave ou fluide de mod qui bouge) ne change rien à la nappe.
      if (sol && natureOf(previous, registry.get(previous)) === "sol") return;
      // Une case qui reste ouverte à l'eau garde son état : ce qui traversait une source coupée continue de couler.
      if (sol) this.states.delete(keyOf(x, y, z));
      // La case, ses voisines, et la couche du dessus : elle vient peut-être de perdre ou de gagner son appui.
      for (const set of [this.active, this.stale]) {
        this.touch(x, y, z, set);
        this.touch(x, y + 1, z, set);
      }
    });
  }

  /** Cases et tuiles qui restent à traiter. */
  get activeCount(): number {
    return this.active.size + this.queue.length - this.position + this.toWake.size;
  }

  /** Un pas (0,05 s) : calcule au plus `maxCells` cases du battement ; si elles ne suffisent pas, le battement s'allonge. */
  step(maxCells = 2048, viewers?: readonly Viewer[]): void {
    this.budget = this.limits.wakes;
    if (this.steps++ % SCAN_EVERY === 0) this.findChunks(viewers);
    this.scan();
    if (this.phase === 0) this.start(viewers);
    for (let n = 0; n < maxCells && this.position < this.queue.length; n++) this.compute(this.queue[this.position++]!);
    for (const tile of this.toWake) {
      if (this.budget <= 0) break;
      this.wake(tile);
    }
    if (++this.phase >= BEAT_STEPS && this.position >= this.queue.length) {
      this.commit();
      this.phase = 0;
    }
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
    return natureOf(id, this.world.registry.get(id));
  }

  private activate(x: number, y: number, z: number, set: Set<number>): void {
    const c = this.world.canon(x, z);
    if (c) set.add(keyOf(c.x, y, c.z));
  }

  /** La case et ses 4 voisines. */
  private touch(x: number, y: number, z: number, set: Set<number>): void {
    this.activate(x, y, z, set);
    for (const [dx, dz] of HORIZONTAL) this.activate(x + dx, y, z + dz, set);
  }

  private isNear(x: number, y: number, z: number, viewers: readonly Viewer[]): boolean {
    const period = this.world.topology?.period ?? 0;
    return viewers.some((v) => Math.abs(y - v[1]) <= FLUID_RANGE && Math.abs(nearest(x - v[0], period)) <= FLUID_RANGE && Math.abs(nearest(z - v[2], period)) <= FLUID_RANGE);
  }

  /** Nouveau lot : les cases actives proches d'un joueur, dans la limite d'un lot. Les autres attendent. */
  private start(viewers?: readonly Viewer[]): void {
    this.queue = [];
    this.position = 0;
    this.pending.clear();
    this.stale.clear();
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

  private compute(key: number): void {
    const [x, y, z] = decode(key);
    // Une eau enregistrée et pas encore connue est d'abord recalculée : sinon elle passerait pour sèche et viderait sa voisine.
    let ready = this.ready(x, y, z);
    for (const [dx, dz] of HORIZONTAL) {
      const c = this.world.canon(x + dx, z + dz);
      if (c && !this.ready(c.x, y, c.z)) ready = false;
    }
    if (!ready) {
      this.active.add(key); // trop de tuiles à réveiller pour ce pas : la case garde son eau jusque-là
      return;
    }
    this.pending.set(key, this.nature(x, y, z) === "sol" ? 0 : sheetState(this.cells, x, y, z));
  }

  private commit(): void {
    const { registry } = this.world;
    for (const [key, next] of this.pending) {
      if (this.stale.has(key)) continue;
      const [x, y, z] = decode(key);
      const previous = this.states.get(key) ?? 0;
      const def = registry.get(this.world.getBlock(x, y, z));
      const level = sheetLevel(next);
      if (level > 0) this.states.set(key, next);
      else this.states.delete(key);
      // Une source ne montre pas l'eau qui la traverse.
      if (!def.fluid?.source) {
        if (level > 0) this.write(key, x, y, z, registry.fluidBlock(WATER, level));
        else if (isFed(def)) this.write(key, x, y, z, AIR);
      }
      if (next !== previous) for (const [dx, dz] of HORIZONTAL) this.follow(x + dx, y, z + dz, def.fluid?.source === true);
    }
    this.pending.clear();
    this.queue = [];
    this.position = 0;
  }

  /** Réactive une voisine d'aval ; d'une source à l'autre rien ne se propage, sinon toute une mer serait recalculée. */
  private follow(x: number, y: number, z: number, fromSource: boolean): void {
    if (!fromSource || this.nature(x, y, z) !== "source") this.activate(x, y, z, this.active);
  }

  private write(key: number, x: number, y: number, z: number, id: number): void {
    this.writing = true;
    try {
      if (this.world.setBlock(x, y, z, id)) this.changes.set(key, id);
    } finally {
      this.writing = false;
    }
  }

  private tileOf(x: number, y: number, z: number): number {
    return keyOf(Math.floor(x / TILE), y, Math.floor(z / TILE));
  }

  /** Vrai si la tuile de la case est réveillée, ou peut l'être dans ce pas. */
  private ready(x: number, y: number, z: number): boolean {
    const tile = this.tileOf(x, y, z);
    if (this.awake.has(tile)) return true;
    if (this.budget <= 0) return false;
    this.wake(tile);
    return true;
  }

  /**
   * Donne à l'eau enregistrée d'une tuile son état : le point fixe des sources à `REACH` cases autour d'elle, qui suffit puisqu'aucune ne
   * porte plus loin. Travail borné à la tuile et sa marge. Une case conforme n'est pas réécrite ; une case sans source se retirera. Les
   * cases sèches à remplir ne le sont pas ici : elles sont réactivées, et la nappe y avance au rythme des battements.
   */
  private wake(tile: number): void {
    this.budget--;
    this.toWake.delete(tile);
    this.awake.add(tile);
    const [tx, y, tz] = decode(tile);
    const { world } = this;
    const inTile: [number, number, number][] = [];
    let recorded = false;
    for (let z = tz * TILE; z < (tz + 1) * TILE; z++) {
      for (let x = tx * TILE; x < (tx + 1) * TILE; x++) {
        const c = world.canon(x, z);
        if (!c || c.x !== x || c.z !== z) continue;
        const id = world.getBlock(x, y, z);
        const def = world.registry.get(id);
        const fed = isFed(def);
        recorded ||= fed;
        if (fed || def.fluid?.source) inTile.push([x, z, id]);
      }
    }
    if (!recorded) return;

    const region = new Set<number>();
    for (let z = tz * TILE - REACH; z < (tz + 1) * TILE + REACH; z++) {
      for (let x = tx * TILE - REACH; x < (tx + 1) * TILE + REACH; x++) {
        const c = world.canon(x, z);
        if (c) region.add(keyOf(c.x, y, c.z));
      }
    }
    const local = new Map<number, number>();
    const cells: SheetCells = { ...this.cells, state: (x, cy, z) => local.get(keyOf(x, cy, z)) ?? 0 };
    const work: number[] = [];
    const around = (key: number) => {
      const [x, , z] = decode(key);
      for (const [dx, dz] of HORIZONTAL) {
        const c = world.canon(x + dx, z + dz);
        if (c && region.has(keyOf(c.x, y, c.z))) work.push(keyOf(c.x, y, c.z));
      }
    };
    for (const key of region) {
      const [x, , z] = decode(key);
      if (this.nature(x, y, z) === "source") around(key);
    }
    // Les niveaux ne font que monter depuis zéro : la file se vide.
    for (let i = 0; i < work.length; i++) {
      const key = work[i]!;
      const [x, , z] = decode(key);
      if (this.nature(x, y, z) === "sol") continue;
      const next = sheetState(cells, x, y, z);
      if (next === (local.get(key) ?? 0)) continue;
      local.set(key, next);
      around(key);
    }

    for (const [x, z, id] of inTile) {
      const key = keyOf(x, y, z);
      const state = local.get(key) ?? 0;
      if (state !== 0) this.states.set(key, state);
      const def = world.registry.get(id);
      if (!isFed(def)) continue;
      const level = sheetLevel(state);
      if (level !== def.fluid!.level) this.active.add(key);
      if (level === 0) continue;
      // La nappe continue : cases sèches à remplir, tuiles voisines à réveiller.
      for (const [dx, dz] of HORIZONTAL) {
        const c = world.canon(x + dx, z + dz);
        if (!c || this.nature(c.x, y, c.z) === "source") continue;
        if (this.tileOf(c.x, y, c.z) !== tile || world.getBlock(c.x, y, c.z) === AIR) this.active.add(keyOf(c.x, y, c.z));
      }
    }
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

  /** Eau, sources et cases vidées du journal d'un ou plusieurs chunks, dans la limite de `SCAN_CELLS`. */
  private scan(): void {
    const world = this.world;
    for (let read = 0; read < SCAN_CELLS && this.toScan.length > 0; ) {
      const key = this.toScan.pop()!;
      this.scanned.add(key);
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      for (const [index, id] of world.chunkEdits(key)) {
        read++;
        const x = cx * CHUNK_SIZE + (index % CHUNK_SIZE);
        const y = cy * CHUNK_SIZE + Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE));
        const z = cz * CHUNK_SIZE + (Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE);
        const def = world.registry.get(id);
        if (isFed(def)) {
          const tile = this.tileOf(x, y, z);
          if (!this.awake.has(tile)) this.toWake.add(tile);
        } else if (natureOf(id, def) === "source" || (id === AIR && this.nearWater(x, y, z))) this.touch(x, y, z, this.active);
      }
    }
  }

  /** Vrai si une voisine ou la case du dessus contient de l'eau. */
  private nearWater(x: number, y: number, z: number): boolean {
    const wet = (wx: number, wy: number, wz: number) => this.world.registry.get(this.world.getBlock(wx, wy, wz)).fluid?.fluid === WATER;
    return wet(x, y + 1, z) || HORIZONTAL.some(([dx, dz]) => wet(x + dx, y, z + dz));
  }
}
