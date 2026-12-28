import { AIR, FLUID_LEVELS } from "../blocks";
import { CHUNK_SIZE } from "../chunk";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import { FLUID_RANGE, type FluidChange, type Viewer } from "../fluids";
import { nearest } from "../topology";
import type { World } from "../world";
import { REACH, sheet, type SheetCells } from "./sheet";
import { isFed, isFullDef, natureOf, WATER, type Nature } from "./terrain";

/** Un battement tous les 5 pas de 0,05 s : l'eau avance ou recule d'une case toutes les 0,25 s. */
export const BEAT_STEPS = 5;
/** Côté d'une tuile de la liste des sources, en cases (une couche). */
const TILE = 16;
/** Pas entre deux recherches de chunks modifiés entrés dans la zone des joueurs. */
const SCAN_EVERY = 10;
/** Au-delà de ce nombre de cases du journal lues pendant un pas, les chunks suivants attendent le pas d'après. */
const SCAN_CELLS = 2048;
/** Tuiles de sources gardées en mémoire ; au-delà, la liste est refaite. */
const TILES_MAX = 4096;

/** Bornes du travail (réduites dans les tests). */
export interface WaterLimits {
  /** Cases d'un battement ; les suivantes passent au battement d'après. */
  batch: number;
}
const LIMITS: WaterLimits = { batch: 8192 };

interface Source {
  x: number;
  z: number;
  level: number;
}

/**
 * Eau calculée en nappe (voir `sheet.ts`), sans volume. Le niveau visé d'une case est le maximum des nappes des sources à portée ; le niveau
 * atteint est celui du bloc enregistré : rien d'autre n'est retenu, un monde rechargé reprend où il en était. À chaque battement, une case
 * active monte à son niveau visé quand une voisine le dépasse (l'eau avance depuis la source), et y descend quand plus aucune voisine plus
 * haute n'attend elle-même de descendre (le retrait part de la source). Chaque case ne change donc que dans un sens.
 *
 * Chutes : sous de l'eau, une case vide se remplit entièrement, un bloc par battement, et se vide de même dès que l'eau n'est plus au-dessus.
 * Une case de chute posée sur du solide (le pied) étale sa nappe comme une source. Tout se lit dans les blocs, et une chute ne tient que de
 * ce qui est plus haut qu'elle : l'eau ne peut pas s'entretenir seule.
 */
export class WaterSim {
  private active = new Set<number>();
  /** Lot du battement en cours et niveaux calculés, pas encore écrits. */
  private queue: number[] = [];
  private position = 0;
  private readonly pending = new Map<number, number>();
  /** Cases modifiées de l'extérieur pendant le battement : leur calcul est périmé. */
  private readonly stale = new Set<number>();
  private readonly changes = new Map<number, number>();
  /** Sources qui s'étalent, par tuile : gardées tant qu'aucune source ni aucun appui de source n'y change. */
  private readonly tiles = new Map<number, Source[]>();
  /** Caches d'un battement : nappe par source, niveau visé par case. */
  private readonly sheets = new Map<number, Map<number, number>>();
  private readonly targets = new Map<number, number>();
  private readonly scanned = new Set<string>();
  private toScan: string[] = [];
  private phase = 0;
  private steps = 0;
  private writing = false;
  private readonly cells: SheetCells;
  private readonly limits: WaterLimits;
  /** Travail fait depuis le début (mesure). */
  readonly work = { cells: 0, sheets: 0, tiles: 0 };

  constructor(private readonly world: World, limits: Partial<WaterLimits> = {}) {
    this.limits = { ...LIMITS, ...limits };
    this.cells = { nature: (x, y, z) => this.nature(x, y, z), canon: (x, z) => world.canon(x, z) };
    world.addChangeListener((x, y, z, previous, next) => {
      if (this.writing) return;
      const before = world.registry.get(previous);
      this.changed(x, y, z, natureOf(previous, before), natureOf(next, world.registry.get(next)), isFullDef(before));
    });
  }

  /** Cases qui restent à traiter. */
  get activeCount(): number {
    return this.active.size + this.queue.length - this.position;
  }

  /** Un pas (0,05 s) : calcule au plus `maxCells` cases du battement ; si elles ne suffisent pas, le battement s'allonge. */
  step(maxCells = 2048, viewers?: readonly Viewer[]): void {
    if (this.steps++ % SCAN_EVERY === 0) this.findChunks(viewers);
    this.scan();
    if (this.phase === 0) this.start(viewers);
    for (let n = 0; n < maxCells && this.position < this.queue.length; n++) this.compute(this.queue[this.position++]!);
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

  /** La case du dessous, si une chute peut y être : un bloc ou une source n'ont rien à calculer. */
  private below(x: number, y: number, z: number, set: Set<number>): void {
    if (this.nature(x, y - 1, z) === "vide") this.activate(x, y - 1, z, set);
  }

  /**
   * Bloc modifié de l'extérieur, sur sa couche et celle du dessus (qui vient peut-être de perdre ou de gagner son appui) : la case et ses
   * voisines, et, si le terrain ou une source change, tout ce qu'atteignent les nappes à portée.
   */
  private changed(x: number, y: number, z: number, previous: Nature, next: Nature, wasFull: boolean): void {
    // Un obstacle qui en remplace un autre (lave ou fluide de mod qui bouge) ne change rien aux nappes.
    if (previous === "sol" && next === "sol") return;
    this.sheets.clear();
    this.targets.clear();
    if (previous === "source" || next === "source") {
      // Ses voisines sont peut-être d'une autre tuile, et peuvent s'ouvrir ou s'entourer.
      for (const [dx, dz] of [[0, 0], ...HORIZONTAL] as const) {
        const c = this.world.canon(x + dx, z + dz);
        if (c) this.tiles.delete(this.tileOf(c.x, y, c.z));
      }
    }
    const own = this.world.canon(x, z);
    if (own && this.nature(own.x, y + 1, own.z) === "source") this.tiles.delete(this.tileOf(own.x, y + 1, own.z)); // son appui change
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

  /** Active les cases, hors sources, qu'une nappe partie de (x, y, z) peut atteindre. */
  private disk(x: number, y: number, z: number): void {
    for (let dz = -REACH; dz <= REACH; dz++) {
      for (let dx = Math.abs(dz) - REACH; dx <= REACH - Math.abs(dz); dx++) {
        const c = this.world.canon(x + dx, z + dz);
        if (!c || this.nature(c.x, y, c.z) === "source") continue;
        const key = keyOf(c.x, y, c.z);
        this.active.add(key);
        this.stale.add(key);
      }
    }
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
    if (this.tiles.size > TILES_MAX) this.tiles.clear();
    this.sheets.clear();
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
    return fluid?.source && fluid.fluid === WATER ? fluid.level : 0;
  }

  /** Vrai si de l'eau occupe la case, source comprise : celle du dessous la reçoit. */
  private isWet(x: number, y: number, z: number): boolean {
    const fluid = this.world.registry.get(this.world.getBlock(x, y, z)).fluid;
    return fluid?.fluid === WATER && fluid.level > 0;
  }

  /** Eau alimentée qui remplit la case : une chute, un pied, ou un bloc d'eau posé. */
  private isFull(x: number, y: number, z: number): boolean {
    return isFullDef(this.world.registry.get(this.world.getBlock(x, y, z)));
  }

  /** Pied de chute : une case pleine, posée sur du solide, sous de l'eau. Sans eau au-dessus, ce n'est qu'un bloc d'eau qui se retire. */
  private isFoot(x: number, y: number, z: number): boolean {
    return this.isFull(x, y, z) && this.nature(x, y - 1, z) === "sol" && this.isWet(x, y + 1, z);
  }

  /**
   * Niveau de la nappe qui part de la case (source ou pied), ou 0. Une nappe enfermée entre des blocs, des sources au moins aussi hautes et des
   * pieds est ignorée : ses voisines vont plus loin. Une mer ne coûte ainsi que son rivage, et une large chute que son bord.
   */
  private spreading(x: number, y: number, z: number): number {
    let level = this.sourceLevel(x, y, z);
    if (level > 0) {
      if (this.nature(x, y - 1, z) === "vide") return 0; // suspendue : elle ne fait que tomber
    } else if (this.isFoot(x, y, z)) level = FLUID_LEVELS;
    else return 0;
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
        if (level > 0) list.push({ x, z, level });
      }
    }
    this.tiles.set(tile, list);
    return list;
  }

  /** Sources qui s'étalent à `REACH` cases au plus de (x, y, z), sans compter les blocs. */
  private sourcesNear(x: number, y: number, z: number): Source[] {
    const period = this.world.topology?.period ?? 0;
    const tiles = new Set<number>();
    for (let tz = Math.floor((z - REACH) / TILE); tz <= Math.floor((z + REACH) / TILE); tz++) {
      for (let tx = Math.floor((x - REACH) / TILE); tx <= Math.floor((x + REACH) / TILE); tx++) {
        const c = this.world.canon(tx * TILE, tz * TILE);
        if (c) tiles.add(this.tileOf(c.x, y, c.z));
      }
    }
    const out: Source[] = [];
    for (const tile of tiles) {
      for (const s of this.tileSources(tile)) if (Math.abs(nearest(x - s.x, period)) + Math.abs(nearest(z - s.z, period)) <= REACH) out.push(s);
    }
    return out;
  }

  /** Niveau visé d'une case : pleine sous de l'eau (chute), sinon le meilleur des nappes. */
  private target(x: number, y: number, z: number): number {
    const key = keyOf(x, y, z);
    let best = this.targets.get(key);
    if (best !== undefined) return best;
    const falls = this.isWet(x, y + 1, z);
    best = falls ? FLUID_LEVELS : 0;
    for (const s of falls ? [] : this.sourcesNear(x, y, z)) {
      const from = keyOf(s.x, y, s.z);
      let levels = this.sheets.get(from);
      if (!levels) {
        this.work.sheets++;
        levels = sheet(this.cells, s.x, y, s.z, s.level);
        this.sheets.set(from, levels);
      }
      best = Math.max(best, levels.get(key) ?? 0);
    }
    this.targets.set(key, best);
    return best;
  }

  private compute(key: number): void {
    this.work.cells++;
    const [x, y, z] = decode(key);
    const def = this.world.registry.get(this.world.getBlock(x, y, z));
    // Seuls l'air et l'eau alimentée changent : une source ne montre pas l'eau qui la traverse, elle absorbe la chute.
    if (!this.world.contains(y) || this.nature(x, y, z) !== "vide") return;
    const shown = isFed(def) ? def.fluid!.level : 0;
    const wanted = this.target(x, y, z);
    if (wanted === shown) return;
    let fed = wanted === FLUID_LEVELS; // la chute arrive d'en haut, sans attendre une voisine
    for (const [dx, dz] of HORIZONTAL) {
      const c = this.world.canon(x + dx, z + dz);
      if (!c) continue;
      const fluid = this.world.registry.get(this.world.getBlock(c.x, y, c.z)).fluid;
      if (fluid?.fluid !== WATER) continue;
      if (wanted > shown) fed ||= fluid.level > wanted;
      // Une voisine plus haute qui doit elle-même descendre passe d'abord.
      else if (!fluid.source && fluid.level > shown && fluid.level > this.target(c.x, y, c.z)) {
        this.active.add(keyOf(c.x, y, c.z));
        return;
      }
    }
    if (wanted < shown || fed) this.pending.set(key, wanted);
  }

  private commit(): void {
    const { registry } = this.world;
    // Le terrain a changé pendant le battement : ces cases sont recalculées, pas abandonnées, sinon des changements répétés figeraient l'eau.
    for (const key of [...this.pending.keys()]) {
      if (!this.stale.has(key)) continue;
      this.pending.delete(key);
      this.compute(key);
    }
    // Une écriture peut créer ou retirer un pied, sur la case ou juste dessous (l'eau qui était dessus).
    const feet = new Map<number, boolean>();
    for (const key of this.pending.keys()) {
      const [x, y, z] = decode(key);
      for (const cy of [y, y - 1]) feet.set(keyOf(x, cy, z), this.isFoot(x, cy, z));
    }
    for (const [key, level] of this.pending) {
      const [x, y, z] = decode(key);
      this.write(key, x, y, z, level > 0 ? registry.fluidBlock(WATER, level) : AIR);
      for (const [dx, dz] of HORIZONTAL) this.activate(x + dx, y, z + dz, this.active);
      this.below(x, y, z, this.active);
    }
    for (const [key, was] of feet) {
      const [x, y, z] = decode(key);
      if (this.isFoot(x, y, z) !== was) this.emitterChanged(x, y, z);
    }
    this.pending.clear();
    this.queue = [];
    this.position = 0;
  }

  /** Une nappe naît ou s'arrête (pied, source) : la sienne, et celles des voisines qu'elle enferme ou libère, sont à recalculer. */
  private emitterChanged(x: number, y: number, z: number): void {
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
      if (this.world.setBlock(x, y, z, id)) this.changes.set(key, id);
    } finally {
      this.writing = false;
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
      this.tiles.clear(); // un chunk chargé peut apporter des sources sans prévenir
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      for (const [index, id] of world.chunkEdits(key)) {
        read++;
        const x = cx * CHUNK_SIZE + (index % CHUNK_SIZE);
        const y = cy * CHUNK_SIZE + Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE));
        const z = cz * CHUNK_SIZE + (Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE);
        const def = world.registry.get(id);
        const water = isFed(def) || natureOf(id, def) === "source";
        if (water || (id === AIR && this.nearWater(x, y, z))) this.touch(x, y, z, this.active);
        if (water) this.below(x, y, z, this.active); // le front d'une chute
      }
    }
  }

  /** Vrai si une voisine ou la case du dessus contient de l'eau. */
  private nearWater(x: number, y: number, z: number): boolean {
    const wet = (wx: number, wy: number, wz: number) => this.world.registry.get(this.world.getBlock(wx, wy, wz)).fluid?.fluid === WATER;
    return wet(x, y + 1, z) || HORIZONTAL.some(([dx, dz]) => wet(x + dx, y, z + dz));
  }
}
