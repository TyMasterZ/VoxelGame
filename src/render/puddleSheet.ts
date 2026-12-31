/**
 * Bloc d'eau posé, en mouvement continu : sa chute (dessus étiré en goutte), son engloutissement s'il arrive dans de l'eau, puis sa flaque, qui
 * s'arrondit, se tend en carré, et s'ouvre depuis le centre ; les parts sans appui coulent du bord en un seul
 * rideau et forment une seule nappe au pied. Un seul maillage pour tous, réécrit à chaque image tant qu'il y en a, avec la matière de l'eau. Tout est déduit des blocs reçus (hôte et
 * clients pareils) ; le calcul de l'eau n'y change rien.
 *
 * Règle : une face d'eau n'est masquée que si son eau est celle d'une chute ou d'une flaque dessinée ici ; rendue aux blocs, celle-ci reste
 * dessinée jusqu'à ce que leurs chunks soient remaillés.
 */
import * as THREE from "three";
import { AIR, FLUID_LEVELS, type BlockDef } from "../world/blocks";
import { keyOf } from "../world/cellKey";
import { CHUNK_SIZE, chunkKey } from "../world/chunk";
import { WATER_TOP } from "../world/mesher";
import { nearest, type Placement } from "../world/topology";
import { sheetProfile } from "../world/water/sheet";
import { PART_FALL_MAX } from "../world/water/puddle";
import type { World } from "../world/world";
import { SHEET_MORPH_SECONDS } from "./fluidFront";

/** Flaque ; les durées sont en battements (0,25 s) depuis le début de l'étalement. */
export const PUDDLE = {
  /** Au plus de flaques, et de chutes, animées à la fois ; au-delà elles restent dessinées par leurs blocs. */
  max: 48,
  /** Demi-côté final (case) : les bords des trois cases. */
  radius: 1.5,
  /** Le carré du bloc devient rond. */
  round: 0.75,
  /** Le rond commence à se tendre en carré, et le carré est atteint. */
  tense: 1,
  square: 2.5,
  /** Fin de l'élargissement. */
  grow: 2,
  /** Le centre commence à s'amincir avant de s'ouvrir. */
  open: 4,
  /** Plus rien. */
  end: 7,
  /** Volume maximal dessiné (case). */
  volume: 0.95,
  /** Largeur du biseau du bord (case). */
  bevel: 0.5,
  /** Largeur du dernier cadre : plus fin, la grille le couperait en morceaux. Il s'éteint en hauteur. */
  ring: 0.36,
};

/** Bloc qui tombe. */
export const DROP = {
  /** Marge avant la fin du premier bloc d'une chute : elle absorbe les maillages en retard (secondes). */
  margin: 0.08,
  /** Bornes de la durée d'un bloc de chute : le recalage sur les blocs reçus reste doux. */
  shortest: 0.2,
  longest: 0.45,
  /** Blocs de chute pour atteindre la déformation complète. */
  grow: 2,
  /** Déformation d'une chute d'un seul bloc (part de la complète). */
  single: 0.25,
  /** Bombé du centre du dessus, et abaissement de ses coins (case). */
  rise: 0.45,
  droop: 0.15,
  /** Resserrement des coins du haut (case). */
  pinch: 0.2,
  /** Attente, après son horaire, du battement qui décide d'un bloc arrivé (secondes). */
  grace: 0.15,
};

/** Ce qui coule des bords d'une flaque : un rideau, puis une nappe au pied. Il descend à la vitesse d'un bloc par battement. */
export const SPILL = {
  /** Écart du rideau à la paroi (case). */
  film: 0.125,
  /** Retard des extrémités de son bas sur le centre (case). */
  round: 0.3,
  /** Temps pour s'écarter de la paroi, puis d'étalement au pied (secondes). */
  bulge: 0.15,
  spread: 0.4,
  /** La nappe du pied s'ouvre depuis la paroi puis disparaît (secondes). */
  open: 0.6,
  /** Largeur de la bande qui reste quand elle s'éteint (case). */
  ring: 0.35,
};
/** Subdivisions d'un tronçon de bord et d'un angle du rideau. */
const WIDE = 8;
const TURN = 4;
/** Pas et carrés de la grille d'une flaque, subdivisions du dessus et des flancs d'une goutte, attente maximale (secondes). */
const STEP = 0.25;
const SPAN = 12;
const TOP = 6;
const RISE = 4;
const WAIT = 4;
/** Sommets prévus au départ ; les tableaux doublent au besoin, rien n'est jamais laissé de côté. */
const VERTICES = 4096;
interface Leaving {
  pending?: Set<string>;
  since?: number;
}

/** Colonne de blocs pleins qui tombent ensemble ; (x, y, z) : sa case du bas, `n` : ses cases. */
interface Column extends Leaving {
  x: number;
  y: number;
  z: number;
  n: number;
  fluid: string;
  birth: number;
  end: number;
  /** Cases à parcourir depuis `birth`. */
  from: number;
  /** Déformation du dessus (0 à 1) au départ et à l'arrivée de ce bloc de chute. */
  deform: readonly [number, number];
  /** Dernier bloc de la chute : la case du dessous n'est pas vide. */
  lands: boolean;
  /** Chute d'un seul bloc : une petite déformation à mi-course. */
  single: boolean;
  /** Vrai dès qu'un de ses chunks a été maillé sans elle : elle est alors dessinée ici. */
  shown: boolean;
  /** De l'eau sous elle, et la hauteur de sa surface. */
  wet: boolean;
  surface: number;
  /** Instant où une de ses cases a perdu son eau, sans bloc de chute suivant. */
  gone?: number;
  sink?: Sink;
}

/** Engloutissement : la colonne continue à sa vitesse sous la surface, qui passe de `s0` à `s1` entre le contact et la fin. */
interface Sink {
  since: number;
  from: number;
  speed: number;
  deform: number;
  s0: number;
  s1: number;
  contact: number;
  until: number;
  /** Chunks dont la surface est déjà repartie du fond de la case. */
  reset: Set<string>;
}

/** Case d'une flaque qui est tombée : (x, y, z) sa case actuelle, `cells` celles qu'elle a occupées. */
interface Part {
  x: number;
  y: number;
  z: number;
  level: number;
  /** Sa case dans les 3 × 3 de la flaque (bit (dz + 1) × 3 + dx + 1). */
  at: number;
  cells: [number, number, number][];
  gone?: number;
  fall: Fall;
}

/** Tronçon d'une case du bord : de (ax, az) à (bx, bz), vers (nx, nz) ; `cell` : la case sans appui qu'il longe. */
interface Edge {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  nx: number;
  nz: number;
  cell: number;
}

/** Angle saillant du bord, en (x, z), entre deux tronçons. */
interface Turn {
  x: number;
  z: number;
  from: Edge;
  to: Edge;
}

/** Bord coupé d'une flaque au-dessus d'un vide, tourné vers (nx, nz) : il est fermé par un rideau, sinon par une paroi. */
interface Rim {
  puddle: Puddle;
  x0: number;
  z0: number;
  h0: number;
  x1: number;
  z1: number;
  h1: number;
  nx: number;
  nz: number;
  /** Épaisseur que le rideau couvre à chaque bout. */
  low0: number;
  low1: number;
}

/** Tout ce qui coule d'une flaque : (x, y, z) la case de son centre. */
interface Fall {
  x: number;
  y: number;
  z: number;
  fluid: string;
  puddle: Puddle;
  edges: Edge[];
  turns: Turn[];
  /** Par case sans appui : hauteur atteinte, et vrai si c'est un sol (une nappe s'y étale). */
  floors: Map<number, { y: number; dry: boolean }>;
  parts: Set<Part>;
  /** Instant où il est montré. */
  start?: number;
  /** Épaisseur de la flaque à son bord, et par tronçon le dernier profil qu'elle y a eu : (part du tronçon, épaisseur). */
  top: number;
  profiles: Map<Edge, [number, number][]>;
  /** Instants où la flaque le quitte, et où ses dernières cases disparaissent. */
  detached?: number;
  ended?: number;
  /** Instant où chaque nappe a touché sa hauteur. */
  landed: Map<number, number>;
  /** Par nappe, ses cases et, à chaque nœud de la grille, les distances qui ne changent pas : contour, pied du rideau, contour extérieur. */
  nodes: Map<number, { cells: number; fixed: Float64Array }>;
}

interface Puddle extends Leaving {
  id: number;
  x: number;
  y: number;
  z: number;
  fluid: string;
  born: number;
  /** Début de l'étalement ; absent tant qu'aucun maillage ne l'a masquée. */
  start?: number;
  /** Chute de son bloc, dessinée jusqu'à son arrivée. */
  column?: Column;
  /** Cases ouvertes des 3 × 3 (bit (dz + 1) × 3 + dx + 1). */
  open: number;
}

const clamp = (v: number): number => Math.min(1, Math.max(0, v));
const smooth = (v: number): number => v * v * (3 - 2 * v);
const chunkAt = (x: number, y: number, z: number): string => chunkKey(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE));
const bit = (dx: number, dz: number): number => (dz + 1) * 3 + dx + 1;

/** Ce qui reste à parcourir à l'instant, et la déformation du dessus. */
const columnAt = (c: Column, now: number): { left: number; deform: number } => {
  if (c.sink) return { left: c.sink.from - c.sink.speed * (now - c.sink.since), deform: c.sink.deform };
  const k = clamp((now - c.birth) / (c.end - c.birth));
  // Au-dessus d'une eau, elle ne s'arrête pas à la surface en attendant d'être absorbée.
  const past = c.wet ? Math.max(0, Math.min(0.3, (now - c.end) / (c.end - c.birth))) : 0;
  return { left: c.from * (1 - k - past), deform: c.single ? DROP.single * 4 * k * (1 - k) : c.deform[0] + (c.deform[1] - c.deform[0]) * smooth(k) };
};
/** Surface qui cache le bas d'une colonne. */
const surfaceAt = (c: Column, now: number): number => {
  const s = c.sink;
  if (!s) return c.wet ? c.surface : -Infinity;
  return s.s0 + (s.s1 - s.s0) * clamp((now - s.contact) / (s.until - s.contact));
};

export class PuddleSheet {
  /** Blocs d'eau pleins apparus sur un sol : une flaque s'ils tombent à 8. */
  private readonly candidates = new Map<number, { x: number; y: number; z: number; at: number }>();
  private readonly puddles = new Map<number, Puddle>();
  /** Cases couvertes et la flaque de chacune (la dernière). */
  private readonly cells = new Map<number, Puddle>();
  /** Colonnes en chute, par case du bas, et par case. */
  private readonly columns = new Map<number, Column>();
  private readonly columnCells = new Map<number, Column>();
  private readonly leaving = new Set<Column | Puddle>();
  /** Écoulements des bords, par flaque ; leurs parts par case actuelle, et par case occupée. */
  private readonly falls = new Map<number, Fall>();
  private readonly parts = new Map<number, Part>();
  private readonly partCells = new Map<number, Part>();
  private readonly released: [number, number, number][] = [];
  /** Bords coupés des flaques de l'image en cours. */
  private readonly rim: Rim[] = [];
  private ids = 0;
  private mesh: THREE.Mesh | null = null;
  private positions!: Float32Array;
  private normals!: Float32Array;
  private colors!: Float32Array;
  private indices!: Uint32Array;
  private vertices = 0;
  private triangles = 0;
  /** Placement et couleur de ce qui est en train d'être écrit. */
  private place!: Placement;
  private origin!: THREE.Vector3;
  /** Hauteur locale sous laquelle rien n'est dessiné (colonne engloutie). */
  private floor = -Infinity;
  /** Vrai : chaque triangle est tourné du côté de sa normale, sinon la matière, double face, l'éclairerait à l'envers. */
  private oriented = false;
  private readonly rgba = [0, 0, 0, 0];

  /** Allure du fluide : toutes les durées du module sont comptées à son rythme (1 pour l'eau, moins pour un fluide épais). */
  private readonly pace: number;
  readonly hot: boolean;

  /** `now` est partout, dans ce module, l'heure du fluide ; seuls `applied`, `update` et `rise` reçoivent ou rendent l'heure réelle. */
  constructor(private readonly scene: THREE.Scene, private readonly world: World, private readonly material: THREE.Material, private readonly fluid: string) {
    const def = world.registry.fluidDef(fluid)!;
    this.pace = 1 / sheetProfile(def.viscosity).every;
    this.hot = def.hot;
    world.addChangeListener((x, y, z, previous, next) => this.changed(x, y, z, previous, next));
  }

  /** Chutes, flaques et écoulements en cours. */
  get size(): number {
    return this.puddles.size + this.columns.size + this.leaving.size + this.falls.size;
  }

  private clock(): number {
    return (performance.now() / 1000) * this.pace;
  }

  /** Le fluide de ce bloc si c'est celui dessiné ici ; un autre compte comme un obstacle. */
  private own(id: number): BlockDef["fluid"] {
    const f = this.world.registry.get(id).fluid;
    return f?.fluid === this.fluid ? f : undefined;
  }

  /** Clé de la case (x, z), ramenée dans le monde ; -1 hors d'un monde borné. */
  private key(x: number, y: number, z: number): number {
    const c = this.world.canon(x, z);
    return c ? keyOf(c.x, y, c.z) : -1;
  }

  /** Niveau d'eau posée d'une case : 0 sans eau, -1 pour une source. */
  private level(x: number, y: number, z: number): number {
    const f = this.own(this.world.getBlock(x, y, z));
    return !f ? 0 : f.source ? -1 : f.level;
  }

  /** Écart de la case à un centre, au plus court sur un tore. */
  private delta(from: number, to: number): number {
    return nearest(from - to, this.world.topology?.period ?? 0);
  }

  private changed(x: number, y: number, z: number, previous: number, next: number): void {
    const after = this.own(next);
    if (!after && this.candidates.size === 0 && this.size === 0) return;
    const now = this.clock();
    const key = keyOf(x, y, z);
    const water = after && !after.source ? after : undefined;
    const full = water?.level === FLUID_LEVELS;
    const born = this.candidates.get(key);
    if (born) this.candidates.delete(key);
    const own = this.cells.get(key);
    if (own) this.follow(own, x, y, z, previous, next, now);
    const column = this.columnCells.get(key);
    if (column && !full) {
      // Un solide ou une source l'arrêtent ; une case vidée attend le bloc de chute suivant, sinon son eau a été absorbée (voir `settle`).
      if ((next !== AIR && !after) || after?.source) this.drop(column);
      else column.gone ??= now;
    }
    this.flows(x, y, z, previous, next);
    if (full && previous === AIR && this.world.falling(x, y, z)) this.fell(x, y, z, water.fluid, now);
    if (full && (previous === AIR || own) && this.supported(x, y, z) && !this.flanked(x, y, z)) {
      for (const [k, c] of this.candidates) if (now - c.at > WAIT) this.candidates.delete(k);
      this.candidates.set(key, { x, y, z, at: now });
    } else if (born && now - born.at < WAIT && water?.level === FLUID_LEVELS / 2 && this.puddles.size < PUDDLE.max) this.add(x, y, z, water.fluid, now);
  }

  /** La colonne d'eau vient d'arriver en (x, y, z) : elle suit l'horaire du bloc de chute précédent. */
  private fell(x: number, y: number, z: number, fluid: string, now: number): void {
    let n = 1;
    while (this.world.contains(y + n) && this.level(x, y + n, z) === FLUID_LEVELS && this.world.falling(x, y + n, z)) n++;
    const above = this.columns.get(this.key(x, y + 1, z));
    const before = above && !above.sink && now - above.end < SHEET_MORPH_SECONDS ? above : undefined;
    if (!before && this.columns.size >= PUDDLE.max) return;
    const under = this.level(x, y - 1, z);
    const wet = under !== 0;
    const lands = !wet && this.world.getBlock(x, y - 1, z) !== AIR;
    // Chaque bloc finit un battement après le précédent et part de ce qui est affiché : vitesse constante.
    const seconds = before ? Math.min(DROP.longest, Math.max(DROP.shortest, before.end + SHEET_MORPH_SECONDS - now)) : SHEET_MORPH_SECONDS + DROP.margin;
    const at = before ? columnAt(before, now) : { left: 0, deform: 0 };
    const was = { left: Math.max(0, at.left), deform: at.deform };
    const column: Column = {
      x, y, z, n, fluid,
      birth: now,
      end: now + seconds,
      from: 1 + was.left,
      deform: [was.deform, lands ? 0 : Math.min(1, (before?.deform[1] ?? 0) + 1 / DROP.grow)],
      lands,
      single: !before && lands,
      shown: before?.shown ?? false,
      wet,
      surface: wet ? y - 1 + Math.min(under < 0 ? FLUID_LEVELS : under, WATER_TOP * FLUID_LEVELS) / FLUID_LEVELS : y,
    };
    if (before) this.forgetColumn(before);
    this.columns.set(keyOf(x, y, z), column);
    for (let i = 0; i < n; i++) this.columnCells.set(keyOf(x, y + i, z), column);
  }

  /** Une case de la colonne a perdu son eau sans bloc suivant : elle s'enfonce dans l'eau qui l'absorbe, sinon elle est rendue aux blocs. */
  private settle(c: Column, now: number): void {
    if (c.sink || c.gone === undefined) return;
    if (Array.from({ length: c.n }, (_, i) => this.level(c.x, c.y + i, c.z)).every((l) => l === FLUID_LEVELS)) return void (c.gone = undefined);
    let s1: number | undefined;
    // Versée dans une cuve : son niveau apparaît dans la couche de la case, ou plus bas.
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const level = this.level(c.x + dx, c.y, c.z + dz);
      if (level > 0 && level < FLUID_LEVELS) s1 = Math.max(s1 ?? 0, c.y + Math.min(level, WATER_TOP * FLUID_LEVELS) / FLUID_LEVELS);
    }
    for (let y = c.y - 1; s1 === undefined && y >= c.y - 32; y--) {
      const level = this.level(c.x, y, c.z);
      if (level !== 0) s1 = y + Math.min(level < 0 ? FLUID_LEVELS : level, WATER_TOP * FLUID_LEVELS) / FLUID_LEVELS;
      else if (this.world.getBlock(c.x, y, c.z) !== AIR) break;
    }
    // Le niveau versé dans une cuve vide n'est écrit qu'au pas suivant.
    if (s1 === undefined) return now - c.gone < 0.15 ? undefined : this.drop(c);
    const at = columnAt(c, c.gone);
    const from = c.wet ? at.left : Math.max(0, at.left);
    const speed = c.from / (c.end - c.birth);
    const contact = c.gone + Math.max(0, c.y + from - s1) / speed;
    const until = Math.max(c.gone + (c.y + from + c.n - 1 + WATER_TOP + DROP.rise * at.deform - s1) / speed, c.gone + 0.3);
    c.sink = { since: c.gone, from, speed, deform: at.deform, s0: Math.min(c.wet ? c.surface : c.y, s1), s1, contact, until, reset: new Set() };
  }

  /** Cases (locales au chunk) d'une colonne engloutie : la surface qui y apparaît repart du bas de la case, pas du haut du bloc. */
  *sunk(cx: number, cy: number, cz: number): Generator<[number, number, number]> {
    const key = chunkKey(cx, cy, cz);
    for (const c of this.columns.values()) {
      if (!c.sink || c.sink.reset.has(key)) continue;
      c.sink.reset.add(key);
      for (let i = 0; i < c.n; i++) if (chunkAt(c.x, c.y + i, c.z) === key) yield [c.x - cx * CHUNK_SIZE, c.y + i - cy * CHUNK_SIZE, c.z - cz * CHUNK_SIZE];
    }
  }

  /** Hauteur à dessiner au coin (x, y, z) d'une surface sous un bloc qui tombe : celle qu'elle avait, tant qu'il n'y est pas entré. */
  calm(x: number, y: number, z: number): number | undefined {
    for (const c of this.columns.values()) {
      if (!c.wet || c.sink || !c.shown || c.y !== y) continue;
      const dx = this.delta(x, c.x);
      const dz = this.delta(z, c.z);
      if ((dx === 0 || dx === 1) && (dz === 0 || dz === 1)) return c.surface;
    }
    return undefined;
  }

  /** Horaire de la montée d'une surface près d'une colonne engloutie : elle commence au contact et dure jusqu'à la fin. */
  rise(x: number, y: number, z: number, at: number): { birth: number; seconds: number } | undefined {
    const now = at * this.pace;
    for (const c of this.columns.values()) {
      const s = c.sink;
      if (!s || now >= s.until || Math.abs(this.delta(x, c.x)) > CHUNK_SIZE || Math.abs(this.delta(z, c.z)) > CHUNK_SIZE || Math.abs(y - Math.floor(s.s1)) > 1) continue;
      const birth = Math.max(now, s.contact);
      return { birth: birth / this.pace, seconds: Math.max(0.1, s.until - birth) };
    }
    return undefined;
  }

  /** Suit les parts qui coulent d'un bord : elles naissent hors des cases de leur flaque et descendent d'un bloc par battement. */
  private flows(x: number, y: number, z: number, previous: number, next: number): void {
    const after = this.own(next);
    const level = !after || after.source ? 0 : after.level;
    const key = keyOf(x, y, z);
    const here = this.parts.get(key);
    if (here && level !== here.level) {
      if (level === 0 && (next === AIR || after)) here.gone ??= this.clock();
      else this.forgetPart(here);
    } else if (here?.gone !== undefined) this.forgetPart(here); // Une autre eau, du même niveau.
    if (level !== 1 && level !== 2) return;
    if ((this.own(previous)?.level ?? 0) > 0) return;
    const above = this.parts.get(this.key(x, y + 1, z));
    if (above?.level === level) {
      this.parts.delete(keyOf(above.x, above.y, above.z));
      above.y = y;
      above.gone = undefined;
      above.cells.push([x, y, z]);
      this.parts.set(key, above);
      this.partCells.set(key, above);
      return;
    }
    if (this.supported(x, y, z)) return;
    for (const p of this.puddles.values()) {
      const dx = this.delta(x, p.x);
      const dz = this.delta(z, p.z);
      if (p.y !== y || Math.abs(dx) > 1 || Math.abs(dz) > 1 || this.cells.get(key) === p) continue;
      const fall = this.falls.get(p.id) ?? this.pourOff(p, after!.fluid);
      // Une case que le rideau ne longe pas reste montrée par son bloc.
      if (!fall?.floors.has(bit(dx, dz))) continue;
      const part: Part = { x, y, z, level, at: bit(dx, dz), cells: [[x, y, z]], fall };
      fall.parts.add(part);
      fall.ended = undefined;
      this.parts.set(key, part);
      this.partCells.set(key, part);
      return;
    }
  }

  /** Le bord d'une flaque : entre ses cases ouvertes et les cases voisines sans appui où son eau passe. */
  private pourOff(p: Puddle, fluid: string): Fall | undefined {
    if (this.falls.size >= PUDDLE.max) return undefined;
    const passable = (dx: number, dz: number): boolean => {
      const id = this.world.getBlock(p.x + dx, p.y, p.z + dz);
      const f = this.own(id);
      return id === AIR || (!!f && !f.source);
    };
    const open = (dx: number, dz: number): boolean => Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && !!(p.open & (1 << bit(dx, dz)));
    const void_ = (dx: number, dz: number): boolean =>
      Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && !open(dx, dz) && passable(dx, dz) && !this.supported(p.x + dx, p.y, p.z + dz) && (dx === 0 || dz === 0 || passable(dx, 0) || passable(0, dz));
    const edges: Edge[] = [];
    for (let dz = -1; dz <= 1; dz++)
      for (let dx = -1; dx <= 1; dx++) {
        if (!open(dx, dz)) continue;
        for (const [nx, nz] of SIDES) {
          if (!void_(dx + nx, dz + nz)) continue;
          // Les deux bouts du côté (nx, nz) de la case, en tournant autour d'elle.
          const mx = p.x + dx + 0.5 + nx / 2;
          const mz = p.z + dz + 0.5 + nz / 2;
          edges.push({ ax: mx + nz / 2, az: mz - nx / 2, bx: mx - nz / 2, bz: mz + nx / 2, nx, nz, cell: bit(dx + nx, dz + nz) });
        }
      }
    const turns: Turn[] = [];
    for (const from of edges)
      for (const to of edges) {
        if (from.bx !== to.ax || from.bz !== to.az || (from.nx === to.nx && from.nz === to.nz)) continue;
        // Saillant : le tronçon suivant regarde vers l'avant du précédent.
        if (to.nx * (from.bx - from.ax) + to.nz * (from.bz - from.az) > 0) turns.push({ x: from.bx, z: from.bz, from, to });
        else {
          // Rentrant : les deux sont raccourcis pour ne pas se traverser.
          from.bx += from.nz * SPILL.film;
          from.bz -= from.nx * SPILL.film;
          to.ax -= to.nz * SPILL.film;
          to.az += to.nx * SPILL.film;
        }
      }
    const floors = new Map<number, { y: number; dry: boolean }>();
    for (const e of edges) floors.set(e.cell, this.floorUnder(p.x + (e.cell % 3) - 1, p.y, p.z + Math.floor(e.cell / 3) - 1));
    // Le coin au-delà de deux bords : le rideau le contourne.
    for (const t of turns) {
      const dx = (t.from.cell % 3) - 1 + t.to.nx;
      const dz = Math.floor(t.from.cell / 3) - 1 + t.to.nz;
      if (void_(dx, dz)) floors.set(bit(dx, dz), this.floorUnder(p.x + dx, p.y, p.z + dz));
    }
    if (edges.length === 0) return undefined;
    const fall: Fall = { x: p.x, y: p.y, z: p.z, fluid, puddle: p, edges, turns, floors, parts: new Set(), top: PUDDLE.volume / 9, landed: new Map(), nodes: new Map(), profiles: new Map() };
    this.falls.set(p.id, fall);
    return fall;
  }

  private floorUnder(x: number, y: number, z: number): { y: number; dry: boolean } {
    for (let at = y; at > y - PART_FALL_MAX; at--) {
      const id = this.world.getBlock(x, at - 1, z);
      const f = this.own(id);
      if (f) return { y: at - 1 + Math.min(f.source ? FLUID_LEVELS : f.level, WATER_TOP * FLUID_LEVELS) / FLUID_LEVELS, dry: false };
      if (id !== AIR) return { y: at, dry: true };
      if (!this.world.contains(at - 1)) return { y: at, dry: false };
    }
    return { y: y - PART_FALL_MAX, dry: false };
  }

  /** Rend une part aux blocs. */
  private forgetPart(part: Part): void {
    part.fall.parts.delete(part);
    for (const c of part.cells) {
      const key = keyOf(...c);
      if (this.parts.get(key) === part) this.parts.delete(key);
      if (this.partCells.get(key) === part) this.partCells.delete(key);
      this.released.push(c);
    }
  }

  private stop(fall: Fall): void {
    for (const part of [...fall.parts]) this.forgetPart(part);
    this.falls.delete(fall.puddle.id);
  }

  private forgetColumn(c: Column): void {
    this.columns.delete(keyOf(c.x, c.y, c.z));
    for (let i = 0; i < c.n; i++) if (this.columnCells.get(keyOf(c.x, c.y + i, c.z)) === c) this.columnCells.delete(keyOf(c.x, c.y + i, c.z));
  }

  /** Rend une colonne aux blocs. */
  private drop(c: Column): void {
    this.forgetColumn(c);
    const cells: [number, number, number][] = Array.from({ length: c.n }, (_, i) => [c.x, c.y + i, c.z]);
    if (c.shown) this.leave(c, cells);
  }

  /** L'objet reste dessiné jusqu'au remaillage des chunks de `cells`. */
  private leave(item: Column | Puddle, cells: readonly (readonly [number, number, number])[]): void {
    item.pending = new Set(cells.map((c) => chunkAt(...c)));
    item.since = this.clock();
    this.released.push(...cells.map((c): [number, number, number] => [...c]));
    this.leaving.add(item);
  }

  /** Niveau que les flaques peuvent donner à une case : 8 au centre, 2 à côté, 1 au coin. */
  private allowance(x: number, y: number, z: number): number {
    let most = 0;
    for (const p of this.puddles.values()) {
      if (p.y !== y) continue;
      const dx = this.delta(x, p.x);
      const dz = this.delta(z, p.z);
      if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && p.open & (1 << bit(dx, dz))) most = Math.max(most, dx === 0 && dz === 0 ? 8 : dx === 0 || dz === 0 ? 2 : 1);
    }
    return most;
  }

  /** Vrai si un autre bloc posé est assez proche de la case pour y ajouter son eau. */
  private joined(p: Puddle, x: number, y: number, z: number): boolean {
    const near = (o: { x: number; y: number; z: number }): boolean => o.y === y && Math.abs(this.delta(x, o.x)) <= 2 && Math.abs(this.delta(z, o.z)) <= 2;
    for (const o of this.puddles.values()) if (o !== p && near(o)) return true;
    for (const o of this.candidates.values()) if (near(o)) return true;
    return false;
  }

  /**
   * Une case de flaque change : un solide la ferme. Toute eau qui n'est pas la sienne (source, niveau qui monte ou apparaît hors de son étalement),
   * ou un centre disparu trop tôt, rendent la flaque aux blocs.
   */
  private follow(p: Puddle, x: number, y: number, z: number, previous: number, next: number, now: number): void {
    const after = this.own(next);
    const dx = this.delta(x, p.x);
    const dz = this.delta(z, p.z);
    const center = dx === 0 && dz === 0;
    if (next !== AIR && !after) {
      if (center) return this.release(p);
      p.open &= ~(1 << bit(dx, dz));
      this.cells.delete(keyOf(x, y, z));
      this.released.push([x, y, z]);
      return;
    }
    if (after?.source) return this.release(p);
    const level = after?.level ?? 0;
    if (level === 0) {
      if (center && (p.start === undefined || now - p.start < (PUDDLE.open - 1) * SHEET_MORPH_SECONDS)) this.release(p);
      return;
    }
    // Un bloc neuf sur une case de côté : il est montré par son bloc (voir `hide`), puis par sa propre flaque.
    if (level === FLUID_LEVELS && !center) return;
    const before = this.own(previous)?.level ?? 0;
    if (level <= before) return;
    // La flaque ne mouille ses côtés qu'avec le centre à 8, ses coins au battement suivant.
    const spreading = dx === 0 || dz === 0 ? this.level(p.x, y, p.z) === FLUID_LEVELS / 2 : now - p.born < 2 * SHEET_MORPH_SECONDS;
    if (level > this.allowance(x, y, z) || (!(before === 0 && spreading) && !this.joined(p, x, y, z))) this.release(p);
  }

  private supported(x: number, y: number, z: number): boolean {
    const below = this.world.getBlock(x, y - 1, z);
    return below !== AIR && !this.own(below);
  }

  /** Vrai si une eau qui n'est ni d'une flaque ni d'un autre bloc posé touche la case. */
  private flanked(x: number, y: number, z: number): boolean {
    return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => {
      const key = this.key(x + dx!, y, z + dz!);
      return !this.cells.has(key) && !this.candidates.has(key) && !this.columnCells.has(key) && !this.partCells.has(key) && this.level(x + dx!, y, z + dz!) !== 0;
    });
  }

  private add(x: number, y: number, z: number, fluid: string, now: number): void {
    const passable = (dx: number, dz: number): boolean => {
      const id = this.world.getBlock(x + dx, y, z + dz);
      const f = this.own(id);
      return id === AIR || (!!f && !f.source);
    };
    const free = (dx: number, dz: number): boolean => passable(dx, dz) && this.supported(x + dx, y, z + dz);
    let open = 1 << bit(0, 0);
    for (let dz = -1; dz <= 1; dz++)
      for (let dx = -1; dx <= 1; dx++) {
        // Un coin n'est atteint que par un côté ouvert, comme la flaque elle-même.
        if ((dx !== 0 || dz !== 0) && free(dx, dz) && (dx === 0 || dz === 0 || passable(dx, 0) || passable(0, dz))) open |= 1 << bit(dx, dz);
      }
    const key = keyOf(x, y, z);
    const old = this.puddles.get(key);
    // La nouvelle flaque couvre l'ancienne : rien à attendre.
    if (old) this.release(old, true);
    const p: Puddle = { id: this.ids++, x, y, z, fluid, born: now, open };
    // La chute de ce bloc continue d'être dessinée par la flaque jusqu'à son arrivée.
    const column = this.columns.get(key);
    if (column && !column.sink && column.gone === undefined) {
      this.forgetColumn(column);
      if (column.shown) p.column = column;
    }
    this.puddles.set(key, p);
    this.cover(p);
  }

  /** Cases ouvertes d'une flaque. */
  private reach(p: Puddle): [number, number, number][] {
    const out: [number, number, number][] = [];
    for (let i = 0; i < 9; i++) {
      if (!(p.open & (1 << i))) continue;
      const c = this.world.canon(p.x + (i % 3) - 1, p.z + Math.floor(i / 3) - 1);
      if (c) out.push([c.x, p.y, c.z]);
    }
    return out;
  }

  private cover(p: Puddle): void {
    for (const c of this.reach(p)) this.cells.set(keyOf(...c), p);
  }

  private release(p: Puddle, replaced = false): void {
    this.puddles.delete(keyOf(p.x, p.y, p.z));
    const cells = this.reach(p).filter((c) => this.cells.get(keyOf(...c)) === p);
    for (const c of cells) this.cells.delete(keyOf(...c));
    // Les flaques voisines reprennent les cases partagées.
    for (const other of this.puddles.values()) if (other.y === p.y && Math.abs(this.delta(other.x, p.x)) <= 2 && Math.abs(this.delta(other.z, p.z)) <= 2) this.cover(other);
    if (!replaced && (p.start !== undefined || p.column)) this.leave(p, this.reach(p));
    else this.released.push(...cells);
  }

  /** Un chunk va être affiché : ce qui y commence est désormais dessiné ici, ce qui le quittait ne l'est plus. */
  applied(cx: number, cy: number, cz: number, at: number): void {
    const now = at * this.pace;
    const key = chunkKey(cx, cy, cz);
    for (const c of [...this.columns.values()]) this.settle(c, now);
    for (const f of this.falls.values()) {
      if (f.start === undefined && [...f.parts].some((part) => part.cells.some((c) => chunkAt(...c) === key))) f.start = now;
    }
    for (const c of this.columns.values()) {
      if (c.shown) continue;
      // La case quittée, au-dessus, compte aussi : sans elle, la colonne disparaîtrait une image.
      for (let i = 0; i <= c.n; i++) {
        if (chunkAt(c.x, c.y + i, c.z) !== key) continue;
        c.shown = true;
        // Premier bloc de la chute : il part quand il est montré.
        c.end = now + (c.end - c.birth);
        c.birth = now;
        // Ses autres chunks sont remaillés sans elle, même ceux dont aucun bloc ne change.
        for (let j = 0; j < c.n; j++) if (chunkAt(c.x, c.y + j, c.z) !== key) this.released.push([c.x, c.y + j, c.z]);
        break;
      }
    }
    for (const p of this.puddles.values()) {
      if (p.start !== undefined || chunkAt(p.x, p.y, p.z) !== key) continue;
      p.start = Math.max(now, p.column?.end ?? now);
      for (const c of this.reach(p)) if (chunkAt(...c) !== key) this.released.push(c);
    }
    for (const item of this.leaving) {
      item.pending!.delete(key);
      if (item.pending!.size === 0) this.leaving.delete(item);
    }
  }

  /** Vrai si la face d'eau de la case ne doit pas être maillée : son eau est dessinée ici. */
  hide(x: number, y: number, z: number): boolean {
    const key = keyOf(x, y, z);
    const column = this.columnCells.get(key);
    const p = this.cells.get(key);
    const part = this.partCells.get(key);
    if (!column && !p && !part) return false;
    const level = this.level(x, y, z);
    // La case vidée d'une colonne engloutie ou d'une part ne se vide pas à plat : elles sont dessinées ici.
    if (column?.shown && (level === FLUID_LEVELS || (column.gone !== undefined && level === 0))) return true;
    if (part?.fall.start !== undefined && (level === 0 || (level === part.level && this.parts.get(key) === part))) return true;
    return p?.start !== undefined && level >= 0 && level <= this.allowance(x, y, z);
  }

  private wet(p: Puddle): boolean {
    return this.reach(p).some((c) => this.level(...c) > 0);
  }

  /** À appeler à chaque image, après les maillages. Renvoie les cases à remailler. */
  update(at: number, placeOf: (x: number, y: number, z: number) => Placement | undefined): [number, number, number][] {
    const now = at * this.pace;
    for (const c of [...this.columns.values()]) {
      this.settle(c, now);
      if (!placeOf(c.x, c.y, c.z)) this.forgetColumn(c);
      // Engloutie, ou arrivée sans qu'un battement l'ait reprise : rendue aux blocs.
      else if (c.sink ? now >= c.sink.until : c.gone === undefined && now >= c.end + DROP.grace) this.drop(c);
    }
    for (const f of this.falls.values()) this.advance(f, now, placeOf);
    for (const p of this.puddles.values()) {
      const age = p.start === undefined ? 0 : (now - p.start) / SHEET_MORPH_SECONDS;
      if (p.start === undefined ? now - p.born > WAIT : age > PUDDLE.end + 1.5 && (!this.wet(p) || now - p.born > 2 * WAIT)) this.release(p);
    }
    for (const item of this.leaving) if (!placeOf(item.x, item.y, item.z) || now - item.since! > WAIT) this.leaving.delete(item);
    if (this.mesh) this.mesh.visible = false;
    if (this.size > 0) this.draw(now, placeOf);
    return this.released.length > 0 ? this.released.splice(0) : this.released;
  }

  private create(): THREE.Mesh {
    this.positions = new Float32Array(VERTICES * 3);
    this.normals = new Float32Array(VERTICES * 3);
    this.colors = new Float32Array(VERTICES * 4);
    this.indices = new Uint32Array(VERTICES * 3);
    const mesh = new THREE.Mesh(this.geometry(), this.material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 1;
    this.scene.add(mesh);
    return mesh;
  }

  private geometry(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    for (const [name, array, size] of [["position", this.positions, 3], ["normal", this.normals, 3], ["color", this.colors, 4]] as const)
      geometry.setAttribute(name, new THREE.BufferAttribute(array, size).setUsage(THREE.DynamicDrawUsage));
    // Allure de l'eau pour ses rides ; les autres attributs de la matière, absents, valent zéro : aucun glissement.
    geometry.setAttribute("aTrait", new THREE.BufferAttribute(new Float32Array(this.positions.length / 3).fill(this.hot ? -this.pace : this.pace), 1));
    geometry.setIndex(new THREE.BufferAttribute(this.indices, 1).setUsage(THREE.DynamicDrawUsage));
    return geometry;
  }

  /** Double les tableaux : une case masquée doit toujours être dessinée. */
  private grow(): void {
    const more = <T extends Float32Array | Uint32Array>(old: T): T => {
      const next = new (old.constructor as new (length: number) => T)(old.length * 2);
      next.set(old);
      return next;
    };
    this.positions = more(this.positions);
    this.normals = more(this.normals);
    this.colors = more(this.colors);
    this.indices = more(this.indices);
    this.mesh!.geometry.dispose();
    this.mesh!.geometry = this.geometry();
  }

  private draw(now: number, placeOf: (x: number, y: number, z: number) => Placement | undefined): void {
    this.vertices = 0;
    this.triangles = 0;
    const columns: Column[] = [];
    const puddles: Puddle[] = [];
    for (const c of this.columns.values()) if (c.shown) columns.push(c);
    for (const item of this.leaving) if ("n" in item) columns.push(item);
    for (const p of [...this.puddles.values(), ...[...this.leaving].filter((i): i is Puddle => !("n" in i))]) {
      // Tant que son bloc n'est pas arrivé, c'est lui qu'on dessine.
      if (p.column && (p.start === undefined || now < p.start)) columns.push(p.column);
      else if (p.start !== undefined) puddles.push(p);
    }
    puddles.sort((a, b) => a.id - b.id);
    let first = true;
    const begin = (item: { x: number; y: number; z: number; fluid: string }): boolean => {
      const place = placeOf(item.x, item.y, item.z);
      if (!place) return false;
      this.mesh ??= this.create();
      // Positions relatives à un point proche : précision gardée loin de l'origine.
      if (first) this.mesh.position.set(Math.floor(place.m00 * item.x + place.m01 * item.z + place.tx), item.y, Math.floor(place.m10 * item.x + place.m11 * item.z + place.tz));
      first = false;
      this.origin = this.mesh.position;
      this.place = place;
      const def = this.world.registry.fluidDef(item.fluid)!;
      for (let i = 0; i < 3; i++) this.rgba[i] = Math.pow(((def.color >> (16 - 8 * i)) & 255) / 255, 2.2);
      this.rgba[3] = def.alpha;
      return true;
    };
    for (const c of columns) if (begin(c)) this.writeColumn(c, now);
    this.rim.length = 0;
    for (const p of puddles) if (begin(p)) this.writePuddle(p, puddles, now);
    this.oriented = true;
    for (const f of this.falls.values()) if (f.start !== undefined && begin(f)) this.writeFall(f, now);
    for (const r of this.rim) if (begin(r.puddle)) this.writeRim(r);
    this.oriented = false;
    if (!this.mesh || this.triangles === 0) return;
    const geometry = this.mesh.geometry;
    geometry.setDrawRange(0, this.triangles * 3);
    for (const name of ["position", "normal", "color"]) geometry.getAttribute(name).needsUpdate = true;
    geometry.index!.needsUpdate = true;
    this.mesh.visible = true;
  }

  /** Ajoute un sommet : (x, z) dans le monde canonique, hauteur y, normale et ombrage. */
  private vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, shade: number): number {
    if (this.vertices * 3 === this.positions.length || this.triangles * 3 + 600 > this.indices.length) this.grow();
    const i = this.vertices++;
    const p = this.place;
    this.positions[i * 3] = p.m00 * x + p.m01 * z + p.tx - this.origin.x;
    this.positions[i * 3 + 1] = y - this.origin.y;
    this.positions[i * 3 + 2] = p.m10 * x + p.m11 * z + p.tz - this.origin.z;
    this.normals[i * 3] = p.m00 * nx + p.m01 * nz;
    this.normals[i * 3 + 1] = ny;
    this.normals[i * 3 + 2] = p.m10 * nx + p.m11 * nz;
    this.colors[i * 4] = this.rgba[0]! * shade;
    this.colors[i * 4 + 1] = this.rgba[1]! * shade;
    this.colors[i * 4 + 2] = this.rgba[2]! * shade;
    this.colors[i * 4 + 3] = this.rgba[3]!;
    return i;
  }

  private triangle(i: number, j: number, k: number): void {
    const y = this.positions;
    if (Math.max(y[i * 3 + 1]!, y[j * 3 + 1]!, y[k * 3 + 1]!) <= this.floor + 1e-3) return;
    if (this.oriented) {
      const n = this.normals;
      const [a, b, c] = [i * 3, j * 3, k * 3];
      const [ux, uy, uz] = [y[b]! - y[a]!, y[b + 1]! - y[a + 1]!, y[b + 2]! - y[a + 2]!];
      const [vx, vy, vz] = [y[c]! - y[a]!, y[c + 1]! - y[a + 1]!, y[c + 2]! - y[a + 2]!];
      const facing = (uy * vz - uz * vy) * (n[a]! + n[b]! + n[c]!) + (uz * vx - ux * vz) * (n[a + 1]! + n[b + 1]! + n[c + 1]!) + (ux * vy - uy * vx) * (n[a + 2]! + n[b + 2]! + n[c + 2]!);
      if (Math.abs(facing) < 1e-9) return;
      if (facing < 0) [j, k] = [k, j];
    }
    const at = 3 * this.triangles++;
    this.indices[at] = i;
    this.indices[at + 1] = j;
    this.indices[at + 2] = k;
  }

  private quad(a: number, b: number, c: number, d: number): void {
    this.triangle(a, b, c);
    this.triangle(a, c, d);
  }

  /** Grille de sommets (i de 0 à `columns`, j de 0 à `rows`) reliés en carrés. */
  private grid(columns: number, rows: number, at: (i: number, j: number) => void): void {
    const first = this.vertices;
    for (let j = 0; j <= rows; j++) for (let i = 0; i <= columns; i++) at(i, j);
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < columns; i++) {
        const a = first + j * (columns + 1) + i;
        this.quad(a, a + 1, a + columns + 2, a + columns + 1);
      }
  }

  /**
   * Une colonne qui tombe : des flancs droits, puis la dernière case en goutte étirée. Le centre du dessus se bombe, ses coins rentrent et
   * s'abaissent ; le bas garde la largeur du bloc.
   */
  private writeColumn(c: Column, now: number): void {
    const { left, deform } = columnAt(c, now);
    const surface = surfaceAt(c, now);
    // Seul ce qui dépasse de la surface est dessiné.
    const clip = (y: number): number => Math.max(y, surface);
    const bottom = c.y + left;
    const neck = bottom + c.n - 1;
    // La surface sous le bloc, que le maillage ne dessine pas tant qu'il la touche.
    if (c.wet && !c.sink) this.grid(1, 1, (i, j) => void this.vertex(c.x + i, surface, c.z + 1 - j, 0, 1, 0, 1));
    this.floor = surface - this.origin.y;
    const top = (u: number, v: number): number => neck + WATER_TOP + deform * (DROP.rise - (DROP.rise + DROP.droop) * ((u * u + v * v) / 2));
    /** Place dans la case d'un point (u, v) de -1 à 1, à la hauteur relative t de la dernière case. */
    const across = (u: number, v: number, t: number): number => 0.5 + 0.5 * u * (1 - 2 * DROP.pinch * deform * t * t * (0.5 + 0.5 * v * v));
    this.grid(TOP, TOP, (i, j) => {
      const u = (2 * i) / TOP - 1;
      const v = (2 * j) / TOP - 1;
      const sx = 2 * deform * (DROP.rise + DROP.droop) * u;
      const sz = 2 * deform * (DROP.rise + DROP.droop) * v;
      const length = Math.hypot(sx, 1, sz);
      this.vertex(c.x + across(u, v, 1), clip(top(u, v)), c.z + across(v, u, 1), sx / length, 1 / length, sz / length, 1);
    });
    for (const [nx, nz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      this.grid(TOP, RISE, (i, j) => {
        const a = (2 * i) / TOP - 1;
        const t = j / RISE;
        const u = nx !== 0 ? nx : a;
        const v = nz !== 0 ? nz : a;
        this.vertex(c.x + across(u, v, t), clip(neck + (top(u, v) - neck) * t), c.z + across(v, u, t), nx, 0, nz, 0.8);
      });
      if (c.n === 1) continue;
      this.grid(1, 1, (i, j) => {
        const x = nx !== 0 ? (nx + 1) / 2 : i;
        const z = nz !== 0 ? (nz + 1) / 2 : i;
        this.vertex(c.x + x, clip(j ? neck : bottom), c.z + z, nx, 0, nz, 0.8);
      });
    }
    if (bottom > surface) this.grid(1, 1, (i, j) => void this.vertex(c.x + i, bottom, c.z + j, 0, -1, 0, 0.5));
    this.floor = -Infinity;
  }

  /** Le front du rideau, en son centre. */
  private front(f: Fall, now: number): number {
    return f.y + f.top - (now - f.start!) / SHEET_MORPH_SECONDS;
  }

  /** Haut du rideau : joint à la flaque tant qu'elle existe, puis il suit. */
  private head(f: Fall, now: number): number {
    return f.y + f.top - (f.detached === undefined ? 0 : (now - f.detached) / SHEET_MORPH_SECONDS);
  }

  /** Progression (0 à 1) de la disparition : le temps que la nappe s'ouvre et que le front arrive. */
  private fading(f: Fall, now: number): number {
    if (f.ended === undefined) return 0;
    const lowest = Math.min(...[...f.floors.values()].map((v) => v.y));
    const seconds = Math.max(SPILL.open, (this.front(f, f.ended) + SPILL.round - lowest) * SHEET_MORPH_SECONDS);
    return clamp((now - f.ended) / seconds);
  }

  private advance(f: Fall, now: number, placeOf: (x: number, y: number, z: number) => Placement | undefined): void {
    if (!placeOf(f.x, f.y, f.z)) return this.stop(f);
    if (f.start === undefined) {
      if (f.parts.size === 0 || [...f.parts].every((part) => part.gone !== undefined)) this.stop(f);
      return;
    }
    for (const part of f.parts) {
      const floor = f.floors.get(part.at)!;
      if (part.gone === undefined && (!floor.dry || part.y < floor.y)) {
        // L'appui noté peut s'en aller (eau de passage, bloc cassé) : le rideau continue plus bas.
        const under = this.floorUnder(part.x, part.y, part.z);
        if (under.y < floor.y) f.floors.set(part.at, under);
      }
      if (part.gone === undefined && this.supported(part.x, part.y, part.z) && this.front(f, now) <= part.y + 1e-6) {
        f.floors.set(part.at, { y: part.y, dry: true });
        if (!f.landed.has(part.y)) f.landed.set(part.y, now);
      }
    }
    if ([...f.parts].every((part) => part.gone !== undefined)) f.ended ??= now;
    if (f.ended !== undefined && this.fading(f, now) >= 1) this.stop(f);
  }

  /** La paroi d'un bord coupé, au-dessus de ce que le rideau couvre. */
  private writeRim(r: Rim): void {
    const low0 = Math.min(r.h0, r.low0);
    const low1 = Math.min(r.h1, r.low1);
    if (Math.max(r.h0, r.h1) < 0.01 || Math.max(r.h0 - low0, r.h1 - low1) < 0.001) return;
    const y = r.puddle.y;
    this.quad(
      this.vertex(r.x0, y + r.h0, r.z0, r.nx, 0, r.nz, 0.8),
      this.vertex(r.x1, y + r.h1, r.z1, r.nx, 0, r.nz, 0.8),
      this.vertex(r.x1, y + low1, r.z1, r.nx, 0, r.nz, 0.8),
      this.vertex(r.x0, y + low0, r.z0, r.nx, 0, r.nz, 0.8),
    );
  }

  /** Note ce que le rideau, de `low` à `high` sur le tronçon, couvre des bords de la flaque ; ce qui en dépasse garde sa paroi. */
  private shroud(f: Fall, e: Edge, low: number, high: number, height: (t: number) => number): void {
    for (const { r, from, to } of [...this.along(f, e)]) {
      const run = to - from;
      /** Le morceau du bord entre les parts `a` et `b` de sa longueur. */
      const cut = (a: number, b: number): Rim => ({
        ...r,
        x0: r.x0 + (r.x1 - r.x0) * a,
        z0: r.z0 + (r.z1 - r.z0) * a,
        h0: r.h0 + (r.h1 - r.h0) * a,
        x1: r.x0 + (r.x1 - r.x0) * b,
        z1: r.z0 + (r.z1 - r.z0) * b,
        h1: r.h0 + (r.h1 - r.h0) * b,
      });
      const inside = [clamp((low - from) / run), clamp((high - from) / run)].sort((a, b) => a - b) as [number, number];
      if (inside[1] - inside[0] < 1e-4) continue;
      const rest = [[0, inside[0]], [inside[1], 1]].filter(([a, b]) => b! - a! > 1e-4).map(([a, b]) => cut(a!, b!));
      const covered = cut(...inside);
      covered.low0 = Math.max(0, height(from + run * inside[0]));
      covered.low1 = Math.max(0, height(from + run * inside[1]));
      this.rim.splice(this.rim.indexOf(r), 1, covered, ...rest);
    }
  }

  /** Les bords de la flaque sur la ligne d'un tronçon, avec leur part de ce tronçon. */
  private *along(f: Fall, e: Edge): Generator<{ r: Rim; from: number; to: number }> {
    const share = (x: number, z: number): number => (x - e.ax) * (e.bx - e.ax) + (z - e.az) * (e.bz - e.az);
    const length = (e.bx - e.ax) ** 2 + (e.bz - e.az) ** 2;
    for (const r of this.rim) {
      if (r.puddle.y !== f.y || r.nx !== e.nx || r.nz !== e.nz || Math.abs(e.nx !== 0 ? r.x0 - e.ax : r.z0 - e.az) > 1e-6) continue;
      const from = share(r.x0, r.z0) / length;
      const to = share(r.x1, r.z1) / length;
      if (Math.max(from, to) > 1e-6 && Math.min(from, to) < 1 - 1e-6) yield { r, from, to };
    }
  }

  /**
   * Ce que la flaque donne au rideau : sa largeur et sa hauteur sur chaque tronçon. Il s'en détache quand elle n'a plus de surface au milieu du
   * bord, et garde alors le dernier profil.
   */
  private attach(f: Fall, now: number): void {
    if (f.detached !== undefined) return;
    const profiles = new Map<Edge, [number, number][]>();
    let holed = false;
    let top: number | undefined;
    for (const e of f.edges) {
      const points: [number, number][] = [];
      for (const { r, from, to } of this.along(f, e)) {
        for (const t of [clamp(Math.min(from, to)), clamp(Math.max(from, to))]) points.push([t, r.h0 + (r.h1 - r.h0) * clamp((t - from) / (to - from))]);
      }
      points.sort((a, b) => a[0] - b[0]);
      if (points.length > 1) profiles.set(e, points);
      // Le milieu du bord : le point du tronçon à la hauteur du centre de la flaque.
      const middle = ((f.x + 0.5 - e.ax) * (e.bx - e.ax) + (f.z + 0.5 - e.az) * (e.bz - e.az)) / ((e.bx - e.ax) ** 2 + (e.bz - e.az) ** 2);
      if (middle < 0 || middle > 1) continue;
      const wet = [...this.along(f, e)].find(({ from, to }) => middle >= Math.min(from, to) - 1e-6 && middle <= Math.max(from, to) + 1e-6);
      if (!wet) holed = true;
      else top = wet.r.h0 + (wet.r.h1 - wet.r.h0) * clamp((middle - wet.from) / (wet.to - wet.from));
    }
    if (holed || profiles.size === 0) {
      f.detached = now;
      // Jamais jointe : tout le bord, à l'épaisseur d'une flaque étalée.
      if (f.profiles.size === 0) for (const e of f.edges) f.profiles.set(e, [[0, f.top], [1, f.top]]);
      return;
    }
    f.profiles = profiles;
    f.top = top ?? f.top;
  }

  /** Un rideau continu le long du bord, au bas arrondi, puis la nappe de chaque hauteur atteinte. */
  private writeFall(f: Fall, now: number): void {
    this.attach(f, now);
    // Il part presque à ras du bord, puis s'en écarte.
    const film = SPILL.film * Math.max(0.1, clamp((now - f.start!) / SPILL.bulge));
    const [mx, mz] = [f.x + 0.5, f.z + 0.5];
    const front = this.front(f, now);
    const fading = this.fading(f, now);
    const floors = [...f.floors.values()].map((v) => v.y);
    const lowest = Math.min(...floors);
    const drop = f.detached === undefined ? 0 : (now - f.detached) / SHEET_MORPH_SECONDS;
    const sheet = (PUDDLE.volume / 9) * clamp((1 - fading) / 0.3);
    /** Bouts de rideau : ceux que deux morceaux partagent s'annulent, les autres sont fermés. */
    const ends = new Map<string, { x: number; z: number; nx: number; nz: number; tx: number; tz: number; upper: number; bottom: number }>();
    /** Une colonne du rideau : au bord en (x, z), tourné vers (nx, nz), de l'épaisseur `h` de la flaque jusqu'à `floor`. */
    const strip = (x: number, z: number, nx: number, nz: number, h: number, floor: { y: number; dry: boolean }) => {
      const under = floor.y + (floor.dry && f.landed.has(floor.y) ? sheet : 0);
      const lag = SPILL.round * clamp((Math.hypot(x - mx, z - mz) - 0.5) / 1.1) ** 2;
      const head = Math.max(lowest, f.y + h - drop);
      const upper = Math.max(under, head + (lowest - head) * smooth(fading));
      // Dès le départ il couvre la flanc de la flaque, jusqu'au dessus de l'appui.
      // Quand la nappe du pied s'ouvre, il descend jusqu'au sol à travers elle.
      const bottom = Math.min(upper, Math.max(fading > 0 ? floor.y : under, Math.min(front + lag, f.y)));
      for (const [out, y, lean] of [[0, upper, 0], [0.7 * film, upper - 0.3 * film, 0.45], [film, upper - film, 0.45], [film, bottom, 0.45]] as const) {
        const up = Math.sqrt(1 - lean * lean);
        this.vertex(x + nx * out, Math.max(bottom, y), z + nz * out, nx * lean, up, nz * lean, 1);
      }
      // Le dessous de son front, jusqu'à la paroi du bloc ; une fois au pied, la nappe le ferme.
      const since = floor.dry ? f.landed.get(floor.y) : undefined;
      const spread = since === undefined ? 0 : 1.5 * smooth(clamp((now - since) / SPILL.spread));
      const closed = bottom <= under + 1e-4 && (since === undefined || spread > 2 * film);
      for (const out of [film, closed ? film : 0]) this.vertex(x + nx * out, bottom, z + nz * out, 0, -1, 0, 0.8);
      return { x, z, nx, nz, upper, bottom };
    };
    const end = (column: ReturnType<typeof strip>, tx: number, tz: number): void => {
      const key = [column.x, column.z, column.nx, column.nz].map((v) => v.toFixed(3)).join();
      if (!ends.delete(key)) ends.set(key, { ...column, tx, tz });
    };
    /** Relie les colonnes écrites depuis `first`. */
    const join = (first: number): void => {
      for (let a = first; a + 6 < this.vertices; a += 6) for (const row of [0, 1, 2, 4]) this.quad(a + row, a + row + 6, a + row + 7, a + row + 1);
    };
    for (const e of f.edges) {
      const points = f.profiles.get(e);
      if (!points) continue;
      const [low, high] = [points[0]![0], points.at(-1)![0]];
      if (high - low < 1e-6) continue;
      const heightAt = (t: number): number => {
        const i = Math.max(1, points.findIndex((p) => p[0] >= t - 1e-6));
        const [a, b] = [points[i - 1]!, points[i]!];
        return a[1] + (b[1] - a[1]) * clamp((t - a[0]) / (b[0] - a[0] || 1));
      };
      // Les points de la flaque, pour des sommets communs, et de quoi arrondir le bas.
      const shares = [...points.map((p) => p[0]), ...Array.from({ length: WIDE + 1 }, (_, i) => low + ((high - low) * i) / WIDE)].sort((a, b) => a - b);
      const [rx, rz] = [e.bx - e.ax, e.bz - e.az];
      const first = this.vertices;
      let previous = -1;
      let column: ReturnType<typeof strip> | undefined;
      for (const t of shares) {
        if (t - previous < 1e-4) continue;
        previous = t;
        column = strip(e.ax + rx * t, e.az + rz * t, e.nx, e.nz, heightAt(t), f.floors.get(e.cell)!);
        if (this.vertices === first + 6) end(column, -rx, -rz);
      }
      join(first);
      end(column!, rx, rz);
      this.shroud(f, e, low, high, (t) => Math.max(lowest, f.y + heightAt(t) - drop) * (1 - smooth(fading)) + lowest * smooth(fading) - f.y);
    }
    for (const t of f.turns) {
      const from = f.profiles.get(t.from)?.at(-1);
      const to = f.profiles.get(t.to)?.[0];
      if (!from || !to || from[0] < 1 - 1e-4 || to[0] > 1e-4) continue;
      const a = f.floors.get(t.from.cell)!;
      const b = f.floors.get(t.to.cell)!;
      const first = this.vertices;
      for (let i = 0; i <= TURN; i++) {
        const angle = (i / TURN) * (Math.PI / 2);
        const [c, d] = i === TURN ? [0, 1] : [Math.cos(angle), Math.sin(angle)];
        const column = strip(t.x, t.z, t.from.nx * c + t.to.nx * d, t.from.nz * c + t.to.nz * d, from[1] + (to[1] - from[1]) * (i / TURN), i <= TURN / 2 ? a : b);
        if (i === 0 || i === TURN) end(column, 0, 0);
      }
      join(first);
    }
    // Les bouts libres sont bouchés jusqu'en bas : sinon on verrait sous la flaque, et entre le rideau et la paroi du bloc.
    for (const c of ends.values()) {
      const base = c.bottom;
      if (c.upper < base + 0.005) continue;
      const length = Math.hypot(c.tx, c.tz) || 1;
      const put = (out: number, y: number): number => this.vertex(c.x + c.nx * out, Math.max(base, y), c.z + c.nz * out, (0.45 * c.tx) / length, 0.89, (0.45 * c.tz) / length, 1);
      const first = put(0, base);
      for (const [out, y] of [[0, c.upper], [0.7 * film, c.upper - 0.3 * film], [film, c.upper - film], [film, base]] as const) put(out, y);
      for (let i = 1; i < 4; i++) this.triangle(first, first + i, first + i + 1);
    }
    for (const [y, since] of f.landed) this.writeFoot(f, y, smooth(clamp((now - since) / SPILL.spread)), fading, sheet);
  }

  /**
   * La nappe au pied, à la hauteur `y` : la réunion des cases qui y arrivent, d'abord arrondie autour du pied du rideau puis à bords droits. En
   * disparaissant, elle s'ouvre depuis la paroi : il reste une bande le long de son contour extérieur, qui s'éteint.
   */
  private writeFoot(f: Fall, y: number, grown: number, fading: number, height: number): void {
    const member = (dx: number, dz: number): boolean => {
      if (Math.abs(dx) > 1 || Math.abs(dz) > 1) return false;
      const floor = f.floors.get(bit(dx, dz));
      return !!floor?.dry && floor.y === y;
    };
    const ledge = (dx: number, dz: number): boolean => Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && !!(f.puddle.open & (1 << bit(dx, dz)));
    /** Distance d'un point (depuis le centre de la case centrale) aux cases voulues. */
    const distance = (x: number, z: number, wanted: (dx: number, dz: number) => boolean): number => {
      let least = Infinity;
      for (let dz = -2; dz <= 2; dz++)
        for (let dx = -2; dx <= 2; dx++) if (wanted(dx, dz)) least = Math.min(least, Math.hypot(Math.max(0, Math.abs(x - dx) - 0.5), Math.max(0, Math.abs(z - dz) - 0.5)));
      return least;
    };
    /** Distance au pied du rideau. */
    const foot = (x: number, z: number): number =>
      f.edges.reduce((least, e) => {
        const [ax, az] = [e.ax - f.x - 0.5, e.az - f.z - 0.5];
        const [rx, rz] = [e.bx - e.ax, e.bz - e.az];
        const t = clamp(((x - ax) * rx + (z - az) * rz) / (rx * rx + rz * rz));
        return Math.min(least, Math.hypot(x - ax - rx * t, z - az - rz * t));
      }, Infinity);
    // Largeur gardée depuis le contour extérieur : toute la nappe au départ (1,45 : la diagonale d'une case), puis une bande.
    const kept = 1.45 + (SPILL.ring - 1.45) * smooth(fading);
    const reach = 1.5 * grown;
    /** Contour de la nappe (positif dedans), pied du rideau et contour extérieur, depuis un point. */
    const distances = (x: number, z: number): [number, number, number] => {
      const rx = x - f.x - 0.5;
      const rz = z - f.z - 0.5;
      const inside = distance(rx, rz, (dx, dz) => !member(dx, dz));
      return [inside > 0 ? inside : -distance(rx, rz, member), foot(rx, rz), distance(rx, rz, (dx, dz) => !member(dx, dz) && !ledge(dx, dz))];
    };
    const mix = (signed: number, near: number, outer: number): number => Math.min(signed, reach - near, fading === 0 ? Infinity : kept - outer);
    const fieldAt = (x: number, z: number): number => mix(...distances(x, z));
    if (grown <= 0 || height <= 0.002) return;
    let cells = 0;
    for (let i = 0; i < 9; i++) if (member((i % 3) - 1, Math.floor(i / 3) - 1)) cells |= 1 << i;
    let nodes = f.nodes.get(y);
    if (nodes?.cells !== cells) {
      nodes = { cells, fixed: new Float64Array((SPAN + 1) * (SPAN + 1) * 3) };
      for (let j = 0, n = 0; j <= SPAN; j++) for (let i = 0; i <= SPAN; i++, n += 3) nodes.fixed.set(distances(f.x - 1 + i * STEP, f.z - 1 + j * STEP), n);
      f.nodes.set(y, nodes);
    }
    const fixed = nodes.fixed;
    for (let n = 0; n < field.length; n++) {
      field[n] = mix(fixed[n * 3]!, fixed[n * 3 + 1]!, fixed[n * 3 + 2]!);
      depth[n] = height;
    }
    // Pas de paroi contre le bord : elle doublerait la face du bloc.
    this.contour(f.x - 1, f.z - 1, y, fieldAt, () => true, (x, z) => foot(x - f.x - 0.5, z - f.z - 0.5) > 1e-3);
  }

  /** La surface d'une flaque. Là où des flaques se recouvrent, la première dessine leur réunion : jamais deux couches. */
  private writePuddle(p: Puddle, puddles: readonly Puddle[], now: number): void {
    const near: { o: Puddle; dx: number; dz: number }[] = [];
    for (const o of puddles) {
      const dx = this.delta(o.x, p.x);
      const dz = this.delta(o.z, p.z);
      if (o.y === p.y && Math.abs(dx) <= 2 && Math.abs(dz) <= 2) near.push({ o, dx, dz });
    }
    // Distance au contour et hauteur en chaque nœud de la grille, réunion des flaques voisines : calculées une fois.
    field.fill(-1);
    depth.fill(0);
    const shapes: { shape: ReturnType<typeof shapeAt>; dx: number; dz: number }[] = [];
    /** Champ réuni en un point, depuis le coin (x − 1, z − 1) de la flaque. */
    const fieldAt = (x: number, z: number): number => shapes.reduce((most, s) => Math.max(most, s.shape.field(x - 1.5 - s.dx, z - 1.5 - s.dz)), -1);
    for (const { o, dx, dz } of near) {
      // Tant que ses blocs ont de l'eau, elle reste visible, même si l'hôte est en retard.
      const age = (now - o.start!) / SHEET_MORPH_SECONDS;
      const shape = shapeAt(age > PUDDLE.end - 0.25 && this.wet(o) ? PUDDLE.end - 0.25 : age);
      shapes.push({ shape, dx, dz });
      for (let j = 0, n = 0; j <= SPAN; j++) {
        for (let i = 0; i <= SPAN; i++, n++) {
          const f = shape.field(i * STEP - 1.5 - dx, j * STEP - 1.5 - dz);
          if (f > field[n]!) field[n] = f;
          if (f > -STEP) depth[n] = Math.max(depth[n]!, shape.height(f));
        }
      }
    }
    // La première flaque qui couvre la case la dessine.
    this.contour(
      p.x - 1,
      p.z - 1,
      p.y,
      (x, z) => fieldAt(x - p.x + 1, z - p.z + 1),
      (i, j) => owner(near, Math.floor((i + 0.5) * STEP) - 1, Math.floor((j + 0.5) * STEP) - 1) === p,
      undefined,
      (i, j, nx, nz, x0, z0, h0, x1, z1, h1) => {
        // Coupé à une case d'aucune flaque, sans appui : le volume y serait ouvert.
        const dx = Math.floor((i + nx + 0.5) * STEP) - 1;
        const dz = Math.floor((j + nz + 0.5) * STEP) - 1;
        if (owner(near, dx, dz) || this.supported(p.x + dx, p.y, p.z + dz)) return;
        const id = this.world.getBlock(p.x + dx, p.y, p.z + dz);
        const fluid = this.own(id);
        if (id === AIR || (fluid && !fluid.source)) this.rim.push({ puddle: p, x0, z0, h0, x1, z1, h1, nx, nz, low0: 0, low1: 0 });
      },
    );
  }

  /** Surface et parois de la zone où `field` est positif, sur la grille posée en (left, back) à la hauteur `y`, de hauteur `depth`. */
  private contour(
    left: number,
    back: number,
    y: number,
    fieldAt: (x: number, z: number) => number,
    owned: (i: number, j: number) => boolean,
    walled: (x: number, z: number) => boolean = () => true,
    cut?: (i: number, j: number, nx: number, nz: number, x0: number, z0: number, h0: number, x1: number, z1: number, h1: number) => void,
  ): void {
    for (let j = 0; j < SPAN; j++) {
      for (let i = 0; i < SPAN; i++) {
        // Nœuds du carré, dans l'ordre du contour.
        const n = j * (SPAN + 1) + i;
        square[0] = n;
        square[1] = n + SPAN + 1;
        square[2] = n + SPAN + 2;
        square[3] = n + 1;
        if (field[square[0]]! <= 1e-6 && field[square[1]]! <= 1e-6 && field[square[2]]! <= 1e-6 && field[square[3]]! <= 1e-6) continue;
        if (!owned(i, j)) continue;
        const x0 = left + i * STEP;
        const z0 = back + j * STEP;
        // Carré coupé par le contour.
        let count = 0;
        const add = (x: number, z: number, h: number, edge: boolean): void => {
          cutX[count] = x;
          cutZ[count] = z;
          cutH[count] = h;
          cutEdge[count++] = edge ? 1 : 0;
        };
        for (let k = 0; k < 4; k++) {
          const at = square[k]!;
          const to = square[(k + 1) % 4]!;
          const af = field[at]!;
          const bf = field[to]!;
          const ax = x0 + (k >> 1) * STEP;
          const az = z0 + (k === 1 || k === 2 ? STEP : 0);
          if (af >= -1e-6) add(ax, az, depth[at]!, af <= 1e-6);
          if ((af > 1e-6 && bf < -1e-6) || (af < -1e-6 && bf > 1e-6)) {
            const t = af / (af - bf);
            const next = (k + 1) % 4;
            add(ax + (x0 + (next >> 1) * STEP - ax) * t, az + (z0 + (next === 1 || next === 2 ? STEP : 0) - az) * t, depth[at]! + (depth[to]! - depth[at]!) * t, true);
          }
        }
        if (count < 3) continue;
        // Un coin du contour tombe entre les nœuds : un segment en biais reçoit un point sur le vrai contour, sinon le coin serait rogné.
        let pivot = 0;
        for (let k = 0; k < count && count < cutX.length; k++) {
          const next = (k + 1) % count;
          const run = cutX[next]! - cutX[k]!;
          const depthRun = cutZ[next]! - cutZ[k]!;
          if (!cutEdge[k] || !cutEdge[next] || Math.abs(run) < 1e-6 || Math.abs(depthRun) < 1e-6) continue;
          const x = (cutX[k]! + cutX[next]!) / 2;
          const z = (cutZ[k]! + cutZ[next]!) / 2;
          const f = Math.max(-STEP / 2, Math.min(STEP / 2, fieldAt(x, z)));
          if (Math.abs(f) < 1e-4) continue;
          const h = (cutH[k]! + cutH[next]!) / 2;
          for (const array of [cutX, cutZ, cutH, cutEdge]) array.copyWithin(k + 2, k + 1, count);
          cutX[k + 1] = x - Math.sign(depthRun) * f;
          cutZ[k + 1] = z + Math.sign(run) * f;
          cutH[k + 1] = h;
          cutEdge[k + 1] = 1;
          count++;
          pivot = ++k;
        }
        const first = this.vertices;
        for (let k = 0; k < count; k++) this.vertex(cutX[k]!, y + cutH[k]!, cutZ[k]!, 0, 1, 0, 1);
        // En éventail depuis le point ajouté : valable aussi pour un coin rentrant.
        for (let k = 1; k + 1 < count; k++) this.triangle(first + pivot, first + ((pivot + k) % count), first + ((pivot + k + 1) % count));
        // Côtés de la surface sur un côté du carré : la voisine n'est peut-être pas dessinée.
        for (let k = 0; cut && k < count; k++) {
          const next = (k + 1) % count;
          if (cutEdge[k] && cutEdge[next]) continue;
          const [ax, az, bx, bz] = [cutX[k]!, cutZ[k]!, cutX[next]!, cutZ[next]!];
          const on = (a: number, b: number, side: number): boolean => Math.abs(a - side) < 1e-9 && Math.abs(b - side) < 1e-9;
          const [nx, nz] = on(ax, bx, x0) ? [-1, 0] : on(ax, bx, x0 + STEP) ? [1, 0] : on(az, bz, z0) ? [0, -1] : on(az, bz, z0 + STEP) ? [0, 1] : [0, 0];
          if (nx !== 0 || nz !== 0) cut(i, j, nx!, nz!, ax, az, cutH[k]!, bx, bz, cutH[next]!);
        }
        // Paroi le long du contour : les flancs du cube au départ.
        for (let k = 0; k < count; k++) {
          const next = (k + 1) % count;
          if (!cutEdge[k] || !cutEdge[next] || Math.max(cutH[k]!, cutH[next]!) < 0.01) continue;
          if (!walled((cutX[k]! + cutX[next]!) / 2, (cutZ[k]! + cutZ[next]!) / 2)) continue;
          const [ax, az, bx, bz] = [cutX[k]!, cutZ[k]!, cutX[next]!, cutZ[next]!];
          const length = Math.hypot(bx - ax, bz - az);
          if (length < 1e-6) continue;
          const nx = (az - bz) / length;
          const nz = (bx - ax) / length;
          this.quad(
            this.vertex(ax, y + cutH[k]!, az, nx, 0, nz, 0.8),
            this.vertex(bx, y + cutH[next]!, bz, nx, 0, nz, 0.8),
            this.vertex(bx, y, bz, nx, 0, nz, 0.8),
            this.vertex(ax, y, az, nx, 0, nz, 0.8),
          );
        }
      }
    }
  }
}

/** Les quatre côtés d'une case. */
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/** Tableaux de travail du dessin (synchrone) : nœuds de la grille d'une flaque, et un carré coupé. */
const field = new Float64Array((SPAN + 1) * (SPAN + 1));
const depth = new Float64Array((SPAN + 1) * (SPAN + 1));
const square: [number, number, number, number] = [0, 0, 0, 0];
const cutX = new Float64Array(12);
const cutZ = new Float64Array(12);
const cutH = new Float64Array(12);
const cutEdge = new Uint8Array(12);

/** Première des flaques voisines qui couvre la case (x, z), relative au centre de celle qu'on dessine. */
const owner = (near: readonly { o: Puddle; dx: number; dz: number }[], x: number, z: number): Puddle | undefined => {
  for (const { o, dx, dz } of near) if (Math.abs(x - dx) <= 1 && Math.abs(z - dz) <= 1 && o.open & (1 << bit(x - dx, z - dz))) return o;
  return undefined;
};

/** Norme de superellipse : `q` = 1/exposant, de 0,5 (cercle) à 0 (carré). */
const norm = (x: number, z: number, q: number): number => {
  const a = Math.abs(x);
  const b = Math.abs(z);
  const most = Math.max(a, b);
  if (q < 0.005 || most === 0) return most;
  if (q === 0.5) return Math.sqrt(a * a + b * b);
  return most * (1 + (Math.min(a, b) / most) ** (1 / q)) ** q;
};

/** Forme d'une flaque à l'âge `age` : `field`, positif dans l'eau (distance au contour), et la hauteur selon cette distance. */
function shapeAt(age: number): { field: (x: number, z: number) => number; height: (f: number) => number } {
  const t = Math.max(0, age);
  // Un rien plus qu'une case au départ : le carré a ses quatre coins, comme le bloc.
  const radius = 0.51 + (PUDDLE.radius - 0.51) * clamp(t / PUDDLE.grow);
  // Carré du bloc, cercle, puis carré des trois cases.
  const q = t < PUDDLE.tense ? 1 / (2 + 100 * (1 - clamp(t / PUDDLE.round)) ** 3) : 0.5 * (1 - smooth(clamp((t - PUDDLE.tense) / (PUDDLE.square - PUDDLE.tense))));
  const opening = clamp((t - PUDDLE.open) / (PUDDLE.end - PUDDLE.open));
  const hole = t <= PUDDLE.open - 1 ? -Infinity : t <= PUDDLE.open ? -PUDDLE.bevel : -PUDDLE.bevel + (radius - PUDDLE.ring + PUDDLE.bevel) * opening;
  // Le trou, rond au départ, se tend vers le carré : un cadre d'épaisseur régulière.
  const inner = 0.5 * (1 - opening);
  const area = (4 - (4 - Math.PI) * 2 * q) * radius * radius;
  const full = Math.min(WATER_TOP, PUDDLE.volume / area) * (1 - 0.4 * opening) * clamp((PUDDLE.end - t) / 0.75);
  const bevel = 0.7 * clamp(t);
  // Pendant le battement qui précède l'ouverture, le centre s'amincit.
  const thin = clamp(t - (PUDDLE.open - 1));
  return {
    field: (x, z) => {
      if (t >= PUDDLE.end) return -1;
      const outside = radius - norm(x, z, q);
      return hole === -Infinity ? outside : Math.min(outside, norm(x, z, inner) - Math.max(0, hole));
    },
    height: (f) => {
      const edge = clamp(f / PUDDLE.bevel);
      return full * (1 - bevel * (1 - smooth(edge))) * (hole === -Infinity ? 1 : 1 - 0.15 * thin);
    },
  };
}
