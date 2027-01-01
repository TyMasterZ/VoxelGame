/**
 * Volume des chutes d'une nappe, pour le dessin seulement : les cases d'une chute sont toutes pleines dans le monde, quelle que soit l'eau qui y
 * passe. Chacune retient ici le niveau de l'eau au bord d'où elle tombe, et de quels côtés elle y arrive. Tout est déduit des blocs, à mesure
 * qu'ils changent : rien n'est enregistré ni envoyé. Une chute coupée garde ainsi son épaisseur ; relue depuis un journal, elle est pleine.
 */
import { AIR, FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { blockIndex, CHUNK_SIZE, chunkKey } from "./chunk";

/** Niveau à partir duquel une chute remplit sa case. */
export const FULL_FALL = 14;
/** Côtés d'où l'eau arrive au bord d'une chute, un bit chacun : x - 1, x + 1, z - 1, z + 1. */
const FEED_SIDES = [[-1, 0], [1, 0], [0, -1], [0, 1]] as const;

/** Ce qu'une chute a de particulier : son niveau (1 à `FULL_FALL` - 1) et les bits de ses côtés d'arrivée, dans un entier. 0 : elle est pleine. */
export type Fall = number;
export const fallLevel = (fall: Fall): number => fall >> 4;
export const fallSides = (fall: Fall): number => fall & 15;

/** Ce qui est lu du monde ; les coordonnées reçues et rendues par `canon` sont celles des cases. */
export interface FallHost {
  readonly registry: BlockRegistry;
  getBlock(x: number, y: number, z: number): number;
  canon(x: number, z: number): { x: number; z: number } | null;
  contains(y: number): boolean;
  hasChunk(cx: number, cy: number, cz: number): boolean;
  unloadChunk(cx: number, cy: number, cz: number): void;
  chunkEdits(key: string): [number, number][];
}

const NOTHING: ReadonlyMap<number, Fall> = new Map();
const chunkOf = (v: number): number => Math.floor(v / CHUNK_SIZE);

export class Falls {
  /** Chutes par chunk, puis par case ; un chunk absent n'a pas encore été lu. */
  private readonly chunks = new Map<string, Map<number, Fall>>();
  /** Chunks chargés par la lecture en cours : elle les rend. */
  private borrowed: [cx: number, cy: number, cz: number][] | null = null;
  /** Vrai si les chutes sont annoncées (Worker) : rien à déduire ici. */
  private told = false;

  constructor(private readonly host: FallHost) {}

  private block(x: number, y: number, z: number): number {
    if (this.borrowed && this.host.contains(y)) {
      const at = [chunkOf(x), chunkOf(y), chunkOf(z)] as const;
      if (!this.host.hasChunk(...at)) this.borrowed.push([...at]);
    }
    return this.host.getBlock(x, y, z);
  }

  /** Fluide en nappe de la case, sans les sources. */
  private water(x: number, y: number, z: number): { fluid: string; level: number } | undefined {
    const f = this.host.registry.get(this.block(x, y, z)).fluid;
    return f && !f.source && f.level > 0 && this.host.registry.fluidDef(f.fluid)?.sheet ? f : undefined;
  }

  private posed(x: number, y: number, z: number): boolean {
    const id = this.block(x, y - 1, z);
    return id !== AIR && this.host.registry.get(id).fluid === undefined;
  }

  private cells(x: number, y: number, z: number): ReadonlyMap<number, Fall> {
    const [cx, cy, cz] = [chunkOf(x), chunkOf(y), chunkOf(z)];
    return this.chunks.get(chunkKey(cx, cy, cz)) ?? this.read(cx, cy, cz);
  }

  private indexOf(x: number, y: number, z: number): number {
    return blockIndex(x - chunkOf(x) * CHUNK_SIZE, y - chunkOf(y) * CHUNK_SIZE, z - chunkOf(z) * CHUNK_SIZE);
  }

  /** Lit les chutes d'un chunk dont le journal vient d'ailleurs (sauvegarde, hôte). Un journal vide n'est pas retenu : la mémoire suit les journaux. */
  private read(cx: number, cy: number, cz: number): ReadonlyMap<number, Fall> {
    const key = chunkKey(cx, cy, cz);
    const edits = this.host.chunkEdits(key);
    if (edits.length === 0) return NOTHING;
    const cells = new Map<number, Fall>();
    const mine: [cx: number, cy: number, cz: number][] = [];
    this.borrowed = mine;
    for (const [index, id] of edits) {
      const f = this.host.registry.get(id).fluid;
      if (!f || f.source) continue;
      const [x, y, z] = [cx * CHUNK_SIZE + (index % CHUNK_SIZE), cy * CHUNK_SIZE + Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE)), cz * CHUNK_SIZE + (Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE)];
      const water = this.water(x, y, z);
      if (!water) continue;
      let top = y;
      while (this.water(x, top + 1, z)?.fluid === water.fluid) top++;
      const fall = this.edge(x, top, z);
      if (fall > 0) cells.set(index, fall);
    }
    this.borrowed = null;
    for (const at of mine) this.host.unloadChunk(...at);
    this.chunks.set(key, cells);
    return cells;
  }

  /**
   * Ce que laisse tomber la case, si l'eau y passe un bord ; 0 si elle remplit la chute, ou si rien ne l'alimente de côté. `before` : ce qu'elle
   * laissait tomber jusque-là ; un bord qui se vide après l'eau qui l'alimentait garde ses côtés.
   */
  private edge(x: number, y: number, z: number, before: Fall = 0): Fall {
    const water = this.water(x, y, z);
    if (!water || water.level >= FULL_FALL || this.posed(x, y, z)) return 0;
    if (this.host.registry.get(this.block(x, y + 1, z)).fluid?.fluid === water.fluid) return 0; // sous une source : pleine
    let sides = 0;
    FEED_SIDES.forEach(([dx, dz], i) => {
      const c = this.host.canon(x + dx, z + dz);
      const beside = c && this.host.registry.get(this.block(c.x, y, c.z)).fluid;
      if (c && beside?.fluid === water.fluid && beside.level > 0 && this.posed(c.x, y, c.z)) sides |= 1 << i;
    });
    return sides > 0 || before > 0 ? water.level * 16 + (sides || fallSides(before)) : 0;
  }

  /** Volume de la chute qui passe par la case (coordonnées canoniques), 0 si elle est pleine ou si ce n'en est pas une. */
  at(x: number, y: number, z: number): Fall {
    return this.cells(x, y, z).get(this.indexOf(x, y, z)) ?? 0;
  }

  private set(x: number, y: number, z: number, fall: Fall): boolean {
    if (this.at(x, y, z) === fall) return false;
    const key = chunkKey(chunkOf(x), chunkOf(y), chunkOf(z));
    let cells = this.chunks.get(key);
    if (!cells) this.chunks.set(key, (cells = new Map()));
    if (fall > 0) cells.set(this.indexOf(x, y, z), fall);
    else cells.delete(this.indexOf(x, y, z));
    return true;
  }

  /** Un bloc vient de changer (coordonnées canoniques). `redraw` : une autre case de chute a changé de volume. */
  changed(x: number, y: number, z: number, redraw: (x: number, y: number, z: number) => void): void {
    this.settle(x, y, z, redraw);
    // Un bord dépend aussi de l'eau qui l'alimente, et du sol sous elle et sous lui.
    this.review(x, y + 1, z, redraw);
    this.review(x, y - 1, z, redraw);
    for (const [dx, dz] of FEED_SIDES) {
      const c = this.host.canon(x + dx, z + dz);
      if (!c) continue;
      this.review(c.x, y, c.z, redraw);
      this.review(c.x, y + 1, c.z, redraw);
    }
  }

  /** Revoit un bord dont l'entourage a changé. Le haut d'une chute coupée, plein, garde ce qu'il a. */
  private review(x: number, y: number, z: number, redraw: (x: number, y: number, z: number) => void): void {
    if (!this.host.contains(y) || !this.host.hasChunk(chunkOf(x), chunkOf(y), chunkOf(z))) return;
    const water = this.water(x, y, z);
    if (water && water.level < FULL_FALL && this.settle(x, y, z, redraw)) redraw(x, y, z);
  }

  /** Met à jour la case et la chute sous elle ; vrai si la case a changé. */
  private settle(x: number, y: number, z: number, redraw: (x: number, y: number, z: number) => void): boolean {
    const water = this.water(x, y, z);
    if (!water) return this.set(x, y, z, 0);
    const fall = this.water(x, y + 1, z)?.fluid === water.fluid ? this.at(x, y + 1, z) : this.edge(x, y, z, this.at(x, y, z));
    const moved = this.set(x, y, z, fall);
    for (let low = y - 1; this.water(x, low, z)?.fluid === water.fluid && this.set(x, low, z, fall); low--) redraw(x, low, z);
    return moved;
  }

  /**
   * Un journal vient d'ailleurs : les chutes du chunk, et celles qui passent dessous ou contre lui, sont à relire. Rend les clés de ceux qui en
   * avaient.
   */
  refresh(cx: number, cy: number, cz: number): string[] {
    const out: string[] = [];
    if (this.told || this.chunks.size === 0) return out;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const c = this.host.canon((cx + dx) * CHUNK_SIZE, (cz + dz) * CHUNK_SIZE);
      if (c) for (let low = cy; this.host.contains(low * CHUNK_SIZE); low--) {
        const key = chunkKey(chunkOf(c.x), low, chunkOf(c.z));
        const cells = this.chunks.get(key);
        if (!cells) continue;
        this.chunks.delete(key);
        if (cells.size > 0) out.push(key);
      }
    }
    return out;
  }

  /** Oublie un chunk qui n'est plus chargé. */
  forget(key: string): void {
    this.chunks.delete(key);
  }

  /** Les chutes d'un chunk qui ne remplissent pas leurs cases, pour un maillage fait ailleurs (Worker). */
  list(cx: number, cy: number, cz: number): [number, Fall][] {
    return [...(this.chunks.get(chunkKey(cx, cy, cz)) ?? this.read(cx, cy, cz))];
  }

  /** Remplace les chutes d'un chunk par celles qu'annonce le jeu. */
  replace(key: string, falls: Iterable<[number, Fall]>): void {
    this.told = true;
    this.chunks.set(key, new Map(falls));
  }
}

/** Épaisseur d'une chute (case) : proportionnelle à son niveau, d'un filet encore visible à une case entière. */
export const fallThickness = (fall: Fall): number => (fall === 0 ? 1 : Math.max(2, fallLevel(fall)) / FLUID_LEVELS);
