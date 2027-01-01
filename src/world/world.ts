import { AIR, FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { blockIndex, CHUNK_SIZE, Chunk, chunkKey, WORLD_MAX_Y, WORLD_MIN_Y } from "./chunk";
import { EditLog } from "./editLog";
import { Falls } from "./falls";
import { UP_Y, type UpIndex } from "./frames";
import type { Topology } from "./topology";
import type { WorldProfile } from "./profile";
import type { TerrainSpec } from "./terrain";
import { sheetProfile } from "./water/sheet";

export type ChunkGenerator = (chunk: Chunk) => void;

export interface BlockEdit {
  x: number;
  y: number;
  z: number;
  id: number;
}

const floorDiv = (a: number, b: number) => Math.floor(a / b);
const mod = (a: number, b: number) => ((a % b) + b) % b;

/** Clé numérique d'un chunk chargé : exacte pour |cx|, |cz| < 2^20 et |cy| < 2^9 (16 millions de blocs) ; au-delà, clé texte (`far`). */
const KEY_XZ = 1 << 20;
const KEY_Y = 1 << 9;
const nearKey = (cx: number, cy: number, cz: number): number => ((cx + KEY_XZ) * (2 * KEY_XZ) + (cz + KEY_XZ)) * (2 * KEY_Y) + (cy + KEY_Y);
const isNear = (cx: number, cy: number, cz: number): boolean => cx >= -KEY_XZ && cx < KEY_XZ && cz >= -KEY_XZ && cz < KEY_XZ && cy >= -KEY_Y && cy < KEY_Y;

/** Durée pendant laquelle une cellule de rideau qui se vide un instant reste dessinée comme un filet (ms). */
export const GHOST_MS = 500;
/** Durée pendant laquelle une case d'eau en nappe reste dessinée pendant que sa surface descend (ms) : un battement. */
export const DRAIN_MS = 250;
/** La surface d'un fluide se dessine d'après des cases situées jusqu'à cette distance de côté, et jusqu'à `FLUID_DEPTH` couches de là. */
export const FLUID_REACH = 3;
const FLUID_DEPTH = 4;
/** Délai entre les deux blocs d'une chute d'un bloc d'eau : ils arrivent ensemble (même pas de calcul, ou même message). */
const FALL_MS = 100;
/** Au plus de cases animées en train de se vider ; au-delà elles disparaissent sans glisser. */
export const DRAIN_MAX = 4096;
const ghostKey = (x: number, y: number, z: number) => ((x + 1048576) * 2097152 + (z + 1048576)) * 1024 + (y + 512);

export class World {
  /** Chunks chargés, par clé numérique (sans chaîne à fabriquer à chaque lecture de bloc). */
  private chunks = new Map<number, Chunk>();
  /** Chunks chargés au-delà de la portée des clés numériques (monde plat infini, très loin de l'origine). */
  private far = new Map<string, Chunk>();
  /** Dernier chunk lu : les lectures successives tombent presque toujours dans le même chunk. */
  private last: Chunk | null = null;
  /** Journal des modifications par chunk : survit au déchargement, seul état à synchroniser. */
  private edits = new Map<string, EditLog>();
  /** Chunks dont le journal a changé depuis le dernier `takeEditedChunks` (sauvegarde incrémentale). */
  private editedSinceSave = new Set<string>();
  private dirty = new Set<string>();
  /** Incrémenté à chaque modification : sert à savoir si une sauvegarde est à jour. */
  revision = 0;
  private editTotal = 0;
  /** Appelé après chaque modification effective d'un bloc (toutes origines : local, réseau, mod). */
  onChange?: (x: number, y: number, z: number, previous: number, next: number) => void;
  /** Persistance visuelle : cellules d'air d'un rideau d'eau gardées dessinées en filet (niveau 1), sans effet sur le monde ni la simulation. */
  private ghosts = new Map<number, { x: number; y: number; z: number; id: number; until: number }>();
  /** Cases d'eau en nappe qui viennent de se vider, dessinées à hauteur 0 le temps que leur surface y glisse. */
  private draining = new Map<number, { x: number; y: number; z: number; id: number; until: number; full: boolean }>();
  /** Les mêmes, par chunk (clés de `draining`). */
  private drainingByChunk = new Map<string, Set<number>>();
  private nextDrainPurge = -Infinity;
  /** Heure de la dernière montée d'une cellule d'eau : une baisse qui la suit aussitôt est une ondulation, qu'on ne dessine pas. */
  private rises = new Map<number, number>();
  /** Cases où un bloc d'eau vient de descendre d'un bloc, dessinées en glissant depuis la case quittée : clé → fin. */
  private falls = new Map<number, number>();
  /** Volume des chutes, pour le dessin. */
  readonly streams = new Falls(this);
  /** Horloge des fantômes (ms) ; remplaçable dans les tests. */
  ghostClock: () => number = () => Date.now();
  private changeListeners: ((x: number, y: number, z: number, previous: number, next: number) => void)[] = [];

  /** Écouteur supplémentaire des modifications (simulation de fluides) : n'écrase pas `onChange`. */
  addChangeListener(fn: (x: number, y: number, z: number, previous: number, next: number) => void): void {
    this.changeListeners.push(fn);
  }

  constructor(
    readonly registry: BlockRegistry,
    private generate: ChunkGenerator,
    /** Bornes verticales en blocs : [yMin, yMax[ = [-256, 256[ (bedrock au fond, plafond invisible en haut). */
    readonly yMin: number = WORLD_MIN_Y,
    readonly yMax: number = WORLD_MAX_Y,
  ) {}

  /**
   * Orientation du haut (gravité) au point donné, `current` étant l'orientation actuelle (pour l'hystérésis).
   * Monde plat : toujours +Y ; une planète cubique remplace cette fonction.
   */
  /** Nature du monde (enregistrée dans la sauvegarde et annoncée aux joueurs qui rejoignent) ; null seulement pour les mondes de test. */
  profile: WorldProfile | null = null;
  /** Description du relief (seed, profil, minerais) : permet à un Worker de régénérer les mêmes chunks. Null pour les mondes de test. */
  terrain: TerrainSpec | null = null;

  upAt: (x: number, y: number, z: number, current: UpIndex) => UpIndex = () => UP_Y;

  /** Monde borné ou tore : les coordonnées au-delà du bord sont résolues (mur invisible ou retour de l'autre côté). Absent : monde plat infini. */
  topology: Topology | null = null;
  /**
   * Sources générées ouvertes sur le côté, par colonne de chunks : la nappe les calcule à l'approche d'un joueur, sans que rien n'ait été
   * modifié. Null : le relief n'en a pas (tore, premier générateur) ou son eau ne bouge qu'à côté d'un bloc modifié (monde de test).
   */
  openSources: ((cx: number, cz: number) => readonly (readonly [number, number, number])[]) | null = null;
  /** Vrai si l'eau du relief est celle des mers, lacs et rivières : ses sources ne bouillonnent pas. Faux dans le monde de test, fait d'ouvrages. */
  wild = false;
  private scratch = { x: 0, z: 0 };
  private cornerBlock = 0;

  /** Vrai si la hauteur y est dans le monde (au-delà, les blocs sont de l'air et rien ne s'écrit). */
  contains(y: number): boolean {
    return y >= this.yMin && y < this.yMax;
  }

  /** Charge (génère + applique le journal) le chunk s'il n'est pas en mémoire. */
  getChunk(cx: number, cy: number, cz: number): Chunk {
    let chunk = this.loaded(cx, cy, cz);
    if (!chunk) {
      chunk = new Chunk(cx, cy, cz);
      this.generate(chunk);
      const edits = this.edits.get(chunkKey(cx, cy, cz));
      if (edits) for (const [index, id] of edits) chunk.setIndex(index, id);
      if (isNear(cx, cy, cz)) this.chunks.set(nearKey(cx, cy, cz), chunk);
      else this.far.set(chunkKey(cx, cy, cz), chunk);
      this.last = chunk;
    }
    return chunk;
  }

  /** Chunk déjà en mémoire, ou undefined (ne génère rien). */
  private loaded(cx: number, cy: number, cz: number): Chunk | undefined {
    const last = this.last;
    if (last !== null && last.cx === cx && last.cy === cy && last.cz === cz) return last;
    const chunk = isNear(cx, cy, cz) ? this.chunks.get(nearKey(cx, cy, cz)) : this.far.get(chunkKey(cx, cy, cz));
    if (chunk) this.last = chunk;
    return chunk;
  }

  hasChunk(cx: number, cy: number, cz: number): boolean {
    return this.loaded(cx, cy, cz) !== undefined;
  }

  unloadChunk(cx: number, cy: number, cz: number): void {
    if (isNear(cx, cy, cz)) this.chunks.delete(nearKey(cx, cy, cz));
    else this.far.delete(chunkKey(cx, cy, cz));
    this.streams.forget(chunkKey(cx, cy, cz));
    const last = this.last;
    if (last !== null && last.cx === cx && last.cy === cy && last.cz === cz) this.last = null;
  }

  /** Résout (x, z) vers la cellule canonique ; faux hors d'un monde borné, où l'on trouve une barrière invisible. */
  private resolve(x: number, z: number): boolean {
    if (!this.topology) {
      this.scratch.x = x;
      this.scratch.z = z;
      return true;
    }
    return this.topology.canonical(x, z, this.scratch);
  }

  /** Cellule canonique de (x, z) ; null hors d'un monde borné. Les coordonnées envoyées au réseau ou enregistrées sont canoniques. */
  canon(x: number, z: number): { x: number; z: number } | null {
    return this.resolve(x, z) ? { x: this.scratch.x, z: this.scratch.z } : null;
  }

  /** Comme `canon`, sans allocation : écrit la cellule canonique dans `out` ; faux hors d'un monde borné (`out` n'est alors pas fiable). */
  canonInto(x: number, z: number, out: { x: number; z: number }): boolean {
    if (!this.topology) {
      out.x = x;
      out.z = z;
      return true;
    }
    return this.topology.canonical(x, z, out);
  }

  getBlock(x: number, y: number, z: number): number {
    if (!this.contains(y)) {
      // Plafond du monde : une barrière invisible infranchissable (comme le mur latéral du monde borné).
      if (y >= this.yMax && this.topology) return this.cornerBlock || (this.cornerBlock = this.registry.require("base:barrier"));
      return AIR;
    }
    if (this.topology) {
      if (!this.resolve(x, z)) return this.cornerBlock || (this.cornerBlock = this.registry.require("base:barrier"));
      x = this.scratch.x;
      z = this.scratch.z;
    }
    const cx = floorDiv(x, CHUNK_SIZE);
    const cy = floorDiv(y, CHUNK_SIZE);
    const cz = floorDiv(z, CHUNK_SIZE);
    // Chemin rapide : même chunk que la lecture précédente. x − cx·16 vaut mod(x, 16) pour un entier, sans les deux restes.
    const last = this.last;
    const chunk = last !== null && last.cx === cx && last.cy === cy && last.cz === cz ? last : this.getChunk(cx, cy, cz);
    return chunk.get(x - cx * CHUNK_SIZE, y - cy * CHUNK_SIZE, z - cz * CHUNK_SIZE);
  }

  /** Modifie un bloc, l'inscrit au journal et marque les chunks à remailler. */
  setBlock(x: number, y: number, z: number, id: number): boolean {
    if (!this.contains(y)) return false;
    if (this.topology) {
      if (!this.resolve(x, z)) return false;
      x = this.scratch.x;
      z = this.scratch.z;
    }
    const cx = floorDiv(x, CHUNK_SIZE);
    const cy = floorDiv(y, CHUNK_SIZE);
    const cz = floorDiv(z, CHUNK_SIZE);
    const lx = mod(x, CHUNK_SIZE);
    const ly = mod(y, CHUNK_SIZE);
    const lz = mod(z, CHUNK_SIZE);
    const chunk = this.getChunk(cx, cy, cz);
    const previous = chunk.get(lx, ly, lz);
    if (previous === id || this.registry.get(previous).unbreakable) return false;
    chunk.set(lx, ly, lz, id);
    if (this.ghosts.size > 0 && id !== AIR && !this.registry.get(id).fluid) this.ghosts.delete(ghostKey(x, y, z));
    if (this.draining.size > 0 && id !== AIR) this.undrain(x, y, z);
    this.haunt(x, y, z, previous, id);
    if (previous === AIR && this.draining.size > 0) this.fall(x, y, z, id);

    const key = chunkKey(cx, cy, cz);
    let log = this.edits.get(key);
    if (!log) this.edits.set(key, (log = new EditLog()));
    if (log.set(blockIndex(lx, ly, lz), id)) this.editTotal++;
    this.editedSinceSave.add(key);
    this.revision++;

    const wet = this.registry.get(previous).fluid || this.registry.get(id).fluid || this.nearFluid(x, y, z);
    this.markDirtyAround(x, y, z, wet ? FLUID_REACH : 1);
    if (wet) this.streams.changed(x, y, z, (fx, fy, fz) => this.markDirtyAround(fx, fy, fz, FLUID_REACH));
    this.onChange?.(x, y, z, previous, id);
    for (const fn of this.changeListeners) fn(x, y, z, previous, id);
    return true;
  }

  /**
   * Persistance visuelle d'un écoulement : une cellule de chute dont le niveau baisse ou qui se vide garde son niveau le plus haut
   * récent pendant GHOST_MS (le calcul oscille d'un pas à l'autre, le dessin ne doit pas le suivre).
   */
  private haunt(x: number, y: number, z: number, previous: number, next: number): void {
    const f = this.registry.get(previous).fluid;
    if (!f) return;
    // Eau en nappe : la case vidée glisse jusqu'à 0. Elle ne masque jamais une baisse.
    if (this.registry.fluidDef(f.fluid)?.sheet) {
      if (next === AIR && !f.source) this.drain(x, y, z, f.fluid, f.level === FLUID_LEVELS);
      return;
    }
    if (f.source) return;
    const nf = next === AIR ? undefined : this.registry.get(next).fluid;
    const same = nf?.fluid === f.fluid && !nf.source;
    const key = ghostKey(x, y, z);
    const now = this.ghostClock();
    if (same && nf.level > f.level) {
      if (this.rises.size > 4096) this.rises.clear();
      this.rises.set(key, now);
    }
    if (next !== AIR && !(same && nf.level < f.level)) return; // seulement une baisse
    const ripple = now - (this.rises.get(key) ?? -Infinity) < GHOST_MS && this.registry.fluidDef(f.fluid)?.viscosity === 1;
    const above = this.registry.get(this.shownBlock(x, y + 1, z)).fluid;
    const belowId = this.shownBlock(x, y - 1, z);
    const below = this.registry.get(belowId).fluid;
    // Écoulement : sous de l'eau, au-dessus d'un filet qui continue de couler, ou au bord d'un vide.
    const fed = above?.fluid === f.fluid;
    const feeds = below?.fluid === f.fluid && !below.source && below.level < FLUID_LEVELS;
    if (!ripple && !fed && !feeds && belowId !== AIR) return;
    if (this.ghosts.size > 4096) this.pruneGhosts();
    const old = this.ghosts.get(key);
    const oldLevel = old && old.until > now ? (this.registry.get(old.id).fluid?.level ?? 0) : 0;
    this.ghosts.set(key, { x, y, z, id: this.registry.fluidBlock(f.fluid, Math.max(f.level, oldLevel)), until: now + GHOST_MS });
  }

  /**
   * Une eau pleine apparaît sous une case pleine qui vient de se vider, ou sous une colonne pleine que coiffe une telle case : c'est la même qui
   * est descendue. La case quittée ne se vide pas à l'écran, et toute la colonne glisse depuis un bloc plus haut. Déduit des blocs reçus : hôte et
   * clients pareils.
   */
  private fall(x: number, y: number, z: number, id: number): void {
    const f = this.registry.get(id).fluid;
    if (!f || f.source || f.level !== FLUID_LEVELS || !this.registry.fluidDef(f.fluid)?.sheet) return;
    let top = y + 1;
    while (this.contains(top) && this.isFullWater(this.getBlock(x, top, z), f.fluid)) top++;
    const left = this.draining.get(ghostKey(x, top, z));
    const now = this.ghostClock();
    const beat = this.beatMs(f.fluid);
    if (!left?.full || left.until - now < beat - FALL_MS) return;
    this.undrain(x, top, z);
    if (this.falls.size > DRAIN_MAX) this.falls.clear();
    for (let cy = y; cy < top; cy++) this.falls.set(ghostKey(x, cy, z), now + beat);
  }

  /** Durée d'un battement de ce fluide en nappe (ms). */
  private beatMs(fluid: string): number {
    return DRAIN_MS * sheetProfile(this.registry.fluidDef(fluid)!.viscosity).every;
  }

  private isFullWater(id: number, fluid: string): boolean {
    const f = this.registry.get(id).fluid;
    return !!f && f.fluid === fluid && !f.source && f.level === FLUID_LEVELS;
  }

  /** Vrai si l'eau de la case vient d'y descendre. */
  falling(x: number, y: number, z: number): boolean {
    return (this.falls.get(ghostKey(x, y, z)) ?? -Infinity) > this.ghostClock();
  }

  get hasFalls(): boolean {
    return this.falls.size > 0;
  }

  private drain(x: number, y: number, z: number, fluid: string, full: boolean): void {
    const now = this.ghostClock();
    // Purge ici aussi : `takeDirty` n'est plus appelé quand rien n'est affiché (onglet en arrière-plan).
    if (now >= this.nextDrainPurge) {
      this.nextDrainPurge = now + DRAIN_MS;
      this.pruneGhosts();
    }
    if (this.draining.size >= DRAIN_MAX) return;
    const key = ghostKey(x, y, z);
    this.draining.set(key, { x, y, z, id: this.registry.drainedBlock(fluid), until: now + this.beatMs(fluid), full });
    const chunk = chunkKey(floorDiv(x, CHUNK_SIZE), floorDiv(y, CHUNK_SIZE), floorDiv(z, CHUNK_SIZE));
    let cells = this.drainingByChunk.get(chunk);
    if (!cells) this.drainingByChunk.set(chunk, (cells = new Set()));
    cells.add(key);
  }

  private undrain(x: number, y: number, z: number): void {
    const key = ghostKey(x, y, z);
    if (!this.draining.delete(key)) return;
    const chunk = chunkKey(floorDiv(x, CHUNK_SIZE), floorDiv(y, CHUNK_SIZE), floorDiv(z, CHUNK_SIZE));
    const cells = this.drainingByChunk.get(chunk);
    cells?.delete(key);
    if (cells?.size === 0) this.drainingByChunk.delete(chunk);
  }

  private pruneGhosts(): void {
    const now = this.ghostClock();
    for (const [k, until] of this.falls) if (until <= now) this.falls.delete(k);
    for (const [k, g] of this.ghosts) {
      if (g.until > now) continue;
      this.ghosts.delete(k);
      this.markDirtyAround(g.x, g.y, g.z, FLUID_REACH);
    }
    for (const g of this.draining.values()) {
      if (g.until > now) continue;
      this.undrain(g.x, g.y, g.z);
      this.markDirtyAround(g.x, g.y, g.z, FLUID_REACH);
    }
  }

  /** Cases du chunk `key` en train de se vider : [index dans le chunk, id], à dessiner par un maillage fait ailleurs (Worker). */
  drainingCells(key: string): [number, number][] {
    const out: [number, number][] = [];
    const cells = this.drainingByChunk.get(key);
    if (!cells) return out;
    const now = this.ghostClock();
    for (const cell of cells) {
      const g = this.draining.get(cell)!;
      if (g.until > now) out.push([blockIndex(mod(g.x, CHUNK_SIZE), mod(g.y, CHUNK_SIZE), mod(g.z, CHUNK_SIZE)), g.id]);
    }
    return out;
  }

  /** Bloc tel qu'il est dessiné : un fantôme de filet remplace l'air d'une cellule de rideau qui vient de se vider. */
  shownBlock(x: number, y: number, z: number): number {
    return this.ghostOver(x, y, z, this.getBlock(x, y, z));
  }

  /** Le bloc `id` d'une cellule tel qu'il est dessiné : l'air ou un niveau plus bas du même fluide cède la place au fantôme de niveau plus haut. */
  ghostOver(x: number, y: number, z: number, id: number): number {
    if (this.ghostCount === 0) return id;
    const g = this.ghostAt(x, y, z);
    if (!g) return id;
    if (id === AIR) return g;
    const f = this.registry.get(id).fluid;
    const gf = this.registry.get(g).fluid;
    return f && gf && f.fluid === gf.fluid && !f.source && f.level < gf.level ? g : id;
  }

  /** Bloc fantôme de la cellule (0 : aucun). */
  ghostAt(x: number, y: number, z: number): number {
    if (this.ghostCount === 0) return 0;
    if (this.topology) {
      if (!this.resolve(x, z)) return 0;
      x = this.scratch.x;
      z = this.scratch.z;
    }
    const key = ghostKey(x, y, z);
    const g = this.ghosts.get(key) ?? this.draining.get(key);
    return g && g.until > this.ghostClock() ? g.id : 0;
  }

  get ghostCount(): number {
    return this.ghosts.size + this.draining.size;
  }

  /** Vrai si un fluide dont la forme dépend de ce bloc est tout près (chunks chargés seulement). */
  private nearFluid(x: number, y: number, z: number): boolean {
    for (let ny = y - 1; ny <= y + 1; ny++) {
      if (!this.contains(ny)) continue;
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          const c = this.canon(x + dx, z + dz);
          if (!c || !this.hasChunk(floorDiv(c.x, CHUNK_SIZE), floorDiv(ny, CHUNK_SIZE), floorDiv(c.z, CHUNK_SIZE))) continue;
          if (this.registry.get(this.getBlock(c.x, ny, c.z)).fluid) return true;
        }
      }
    }
    return false;
  }

  /** Marque à remailler le chunk de la cellule (coordonnées canoniques) et les chunks voisins si elle est à moins de `reach` cases du bord. */
  markDirtyAround(x: number, y: number, z: number, reach = 1): void {
    const cx = floorDiv(x, CHUNK_SIZE);
    const cy = floorDiv(y, CHUNK_SIZE);
    const cz = floorDiv(z, CHUNK_SIZE);
    const lx = mod(x, CHUNK_SIZE);
    const ly = mod(y, CHUNK_SIZE);
    const lz = mod(z, CHUNK_SIZE);
    this.dirty.add(chunkKey(cx, cy, cz));
    if (reach > 1) {
      // Fluide : tous les voisins touchés, coins compris.
      for (const dy of [-FLUID_DEPTH, 0, FLUID_DEPTH]) {
        const ny = floorDiv(y + dy, CHUNK_SIZE);
        if (dy !== 0 && ny === cy) continue;
        for (const dx of [-reach, 0, reach]) for (const dz of [-reach, 0, reach]) {
          if ((dx === 0 || floorDiv(x + dx, CHUNK_SIZE) !== cx) && (dz === 0 || floorDiv(z + dz, CHUNK_SIZE) !== cz)) this.markLateral(x + dx, ny, z + dz);
        }
      }
      return;
    }
    if (lx === 0) this.markLateral(x - 1, cy, z);
    if (lx === CHUNK_SIZE - 1) this.markLateral(x + 1, cy, z);
    if (ly === 0) this.dirty.add(chunkKey(cx, cy - 1, cz));
    if (ly === CHUNK_SIZE - 1) this.dirty.add(chunkKey(cx, cy + 1, cz));
    if (lz === 0) this.markLateral(x, cy, z - 1);
    if (lz === CHUNK_SIZE - 1) this.markLateral(x, cy, z + 1);
  }

  /** Marque le chunk contenant la cellule voisine (au-delà d'un bord de plaque, celui de la plaque voisine). */
  private markLateral(x: number, cy: number, z: number): void {
    if (!this.resolve(x, z)) return;
    this.dirty.add(chunkKey(floorDiv(this.scratch.x, CHUNK_SIZE), cy, floorDiv(this.scratch.z, CHUNK_SIZE)));
  }

  /** Nombre de blocs modifiés dans le journal. */
  get editCount(): number {
    return this.editTotal;
  }

  /** Nombre de chunks qui ont au moins une modification. */
  get editedChunkCount(): number {
    return this.edits.size;
  }

  /** Clés des chunks modifiés. */
  editedChunkKeys(): string[] {
    return [...this.edits.keys()];
  }

  /** Vrai si la case a encore le bloc du relief : ni joueur ni écoulement ne l'a changée. */
  untouched(x: number, y: number, z: number): boolean {
    const c = this.canon(x, z);
    if (!c) return true;
    const log = this.edits.get(chunkKey(floorDiv(c.x, CHUNK_SIZE), floorDiv(y, CHUNK_SIZE), floorDiv(c.z, CHUNK_SIZE)));
    return log?.get(blockIndex(mod(c.x, CHUNK_SIZE), mod(y, CHUNK_SIZE), mod(c.z, CHUNK_SIZE))) === undefined;
  }

  /** Nombre de cellules modifiées dans le chunk de la case. */
  editsIn(x: number, y: number, z: number): number {
    const c = this.canon(x, z);
    return c ? (this.edits.get(chunkKey(floorDiv(c.x, CHUNK_SIZE), floorDiv(y, CHUNK_SIZE), floorDiv(c.z, CHUNK_SIZE)))?.size ?? 0) : 0;
  }

  /** Cellules modifiées d'un chunk : [index dans le chunk, id de bloc]. */
  chunkEdits(key: string): [number, number][] {
    const log = this.edits.get(key);
    return log ? [...log] : [];
  }

  /** Bloc à enregistrer à la place du bloc montré : l'eau dessinée dans une cuve n'est pas la sienne. */
  savedAs?: (x: number, y: number, z: number, id: number) => number;

  /** Comme `chunkEdits`, pour la sauvegarde. */
  savedEdits(key: string): [number, number][] {
    const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
    return this.chunkEdits(key).map(([index, id]) => {
      const x = cx * CHUNK_SIZE + (index % CHUNK_SIZE);
      const y = cy * CHUNK_SIZE + Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE));
      const z = cz * CHUNK_SIZE + (Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE);
      return [index, this.savedAs?.(x, y, z, id) ?? id];
    });
  }

  /** Le chunk de la case est à enregistrer de nouveau. */
  markUnsaved(x: number, y: number, z: number): void {
    this.editedSinceSave.add(chunkKey(floorDiv(x, CHUNK_SIZE), floorDiv(y, CHUNK_SIZE), floorDiv(z, CHUNK_SIZE)));
  }

  /** Clés des chunks modifiés depuis le dernier appel (sauvegarde incrémentale). */
  takeEditedChunks(): string[] {
    const keys = [...this.editedSinceSave];
    this.editedSinceSave.clear();
    return keys;
  }

  /** Remet des chunks dans la liste à écrire (écriture échouée). */
  markEditsUnsaved(keys: Iterable<string>): void {
    for (const key of keys) this.editedSinceSave.add(key);
  }

  /** Marque tout le journal comme à écrire (migration d'une ancienne sauvegarde). */
  markAllEditsUnsaved(): void {
    for (const key of this.edits.keys()) this.editedSinceSave.add(key);
  }

  /**
   * Inscrit au journal des modifications venues d'ailleurs (sauvegarde, hôte) sans générer le chunk : s'il est
   * chargé, ses données sont mises à jour et lui (et ses voisins chargés) remaillés ; sinon la génération
   * appliquera le journal à sa création. Aucune limite de nombre de chunks.
   */
  restoreChunkEdits(cx: number, cy: number, cz: number, cells: Iterable<[number, number]>): void {
    const key = chunkKey(cx, cy, cz);
    let log = this.edits.get(key);
    if (!log) this.edits.set(key, (log = new EditLog()));
    const chunk = this.loaded(cx, cy, cz);
    let any = false;
    for (const [index, id] of cells) {
      if (index < 0 || index >= CHUNK_SIZE ** 3) continue;
      if (log.set(index, id)) this.editTotal++;
      if (chunk) chunk.setIndex(index, id);
      any = true;
    }
    if (!any) {
      if (log.size === 0) this.edits.delete(key);
      return;
    }
    this.revision++;
    for (const below of this.streams.refresh(cx, cy, cz)) this.dirty.add(below);
    // À remailler même s'il n'est pas chargé ici : le maillage peut se faire ailleurs (Worker), à partir du journal.
    this.dirty.add(key);
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
      let nx = cx + dx;
      let nz = cz + dz;
      if (this.topology && (dx !== 0 || dz !== 0)) {
        const ref = this.topology.chunk(nx, nz);
        if (!ref) continue;
        nx = ref.cx;
        nz = ref.cz;
      }
      this.dirty.add(chunkKey(nx, cy + dy, nz));
    }
  }

  /**
   * Remplace tout le journal d'un chunk par `cells` et le décharge (il sera régénéré avec ce journal à la prochaine lecture).
   * Sert à la copie du monde tenue par le Worker de maillage, pas au jeu.
   */
  replaceChunkEdits(cx: number, cy: number, cz: number, cells: Iterable<[number, number]>): void {
    const key = chunkKey(cx, cy, cz);
    const old = this.edits.get(key);
    if (old) {
      this.editTotal -= old.size;
      this.edits.delete(key);
    }
    this.unloadChunk(cx, cy, cz);
    const log = new EditLog();
    for (const [index, id] of cells) if (index >= 0 && index < CHUNK_SIZE ** 3 && log.set(index, id)) this.editTotal++;
    if (log.size > 0) this.edits.set(key, log);
  }

  /** Vrai si un fantôme de filet (pas une case qui se vide : `drainingCells`) se trouve dans l'un des chunks `keys` (clés canoniques). */
  hasGhostIn(keys: ReadonlySet<string>): boolean {
    for (const g of this.ghosts.values()) if (keys.has(chunkKey(floorDiv(g.x, CHUNK_SIZE), floorDiv(g.y, CHUNK_SIZE), floorDiv(g.z, CHUNK_SIZE)))) return true;
    return false;
  }

  /**
   * Modification confirmée par l'hôte : appliquée normalement si le chunk est chargé, sinon seulement inscrite au
   * journal (pas de génération d'un chunk lointain). Résout le bord du tore ; ignorée hors d'un monde borné.
   */
  applyRemoteBlock(x: number, y: number, z: number, id: number): void {
    if (!this.contains(y) || !this.resolve(x, z)) return;
    const cx = floorDiv(this.scratch.x, CHUNK_SIZE);
    const cy = floorDiv(y, CHUNK_SIZE);
    const cz = floorDiv(this.scratch.z, CHUNK_SIZE);
    if (this.loaded(cx, cy, cz)) {
      this.setBlock(x, y, z, id);
      return;
    }
    const cellX = this.scratch.x;
    const cellZ = this.scratch.z;
    const index = blockIndex(mod(cellX, CHUNK_SIZE), mod(y, CHUNK_SIZE), mod(cellZ, CHUNK_SIZE));
    // Bloc précédent s'il est au journal (l'eau qui coule y est toujours) : le chunk n'est pas généré pour le savoir.
    const previous = this.edits.get(chunkKey(cx, cy, cz))?.get(index);
    this.restoreChunkEdits(cx, cy, cz, [[index, id]]);
    const before = previous === undefined ? undefined : this.registry.get(previous).fluid;
    if (before && !before.source && id === AIR && this.registry.fluidDef(before.fluid)?.sheet) this.drain(cellX, y, cellZ, before.fluid, before.level === FLUID_LEVELS);
    else if (id !== AIR) this.undrain(cellX, y, cellZ);
    // La surface d'un fluide se lit jusqu'aux chunks en diagonale.
    if (before || this.registry.get(id).fluid) this.markDirtyAround(cellX, y, cellZ, FLUID_REACH);
  }

  /** Récupère et vide la liste des chunks à remailler. */
  takeDirty(): string[] {
    if (this.ghostCount > 0) this.pruneGhosts();
    const keys = [...this.dirty];
    this.dirty.clear();
    return keys;
  }

  /** Toutes les modifications (pour sauvegarde / synchronisation réseau). */
  *allEdits(): Generator<BlockEdit> {
    for (const [key, log] of this.edits) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      for (const [index, id] of log) {
        const lx = index % CHUNK_SIZE;
        const lz = Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE;
        const ly = Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE));
        yield { x: cx * CHUNK_SIZE + lx, y: cy * CHUNK_SIZE + ly, z: cz * CHUNK_SIZE + lz, id };
      }
    }
  }
}
