import { AIR } from "../world/blocks";
import { boxesToCells, cellKey, cellOf, cellsToBoxes, inMap, type MapBox, type MapNote, type TestMap, type Vec3 } from "../world/testMap";
import type { World } from "../world/world";

/** Boîte de cellules, bornes incluses, coordonnées de la carte (relatives au centre). */
export interface Box {
  from: Vec3;
  to: Vec3;
}

/** Blocs copiés (sans l'air), relatifs au coin minimal ; `size` est la taille de la boîte copiée. */
export interface Clip {
  size: Vec3;
  cells: [x: number, y: number, z: number, id: number][];
}

/** Taille maximale d'une action, pour qu'un geste trop large ne fige pas la page. */
export const MAX_ACTION = 100_000;

export const boxOf = (a: Vec3, b: Vec3): Box => ({
  from: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
  to: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
});
export const sizeOf = (b: Box): Vec3 => [b.to[0] - b.from[0] + 1, b.to[1] - b.from[1] + 1, b.to[2] - b.from[2] + 1];
export const volumeOf = (b: Box): number => sizeOf(b).reduce((v, n) => v * n, 1);
export const shiftBox = (b: Box, d: Vec3): Box => ({ from: [b.from[0] + d[0], b.from[1] + d[1], b.from[2] + d[2]], to: [b.to[0] + d[0], b.to[1] + d[1], b.to[2] + d[2]] });
const sameBox = (a: Box, b: Box): boolean => a.from.every((n, i) => n === b.from[i]) && a.to.every((n, i) => n === b.to[i]);

/** Une face d'une boîte : son axe et son côté. */
export interface Face {
  axis: 0 | 1 | 2;
  sign: 1 | -1;
}

/** Face par laquelle un rayon entre dans la boîte, et à quelle distance ; null s'il la manque ou s'il part de l'intérieur. */
export function faceHit(b: Box, o: Vec3, d: Vec3): (Face & { distance: number }) | null {
  let near = -Infinity;
  let far = Infinity;
  let face: Face | null = null;
  for (const axis of [0, 1, 2] as const) {
    const lo = b.from[axis] - o[axis];
    const hi = b.to[axis] + 1 - o[axis];
    if (d[axis] === 0) {
      if (lo > 0 || hi < 0) return null;
      continue;
    }
    const sign = d[axis] > 0 ? -1 : 1; // on entre par le côté tourné vers nous
    const enter = (sign < 0 ? lo : hi) / d[axis];
    if (enter > near) {
      near = enter;
      face = { axis, sign };
    }
    far = Math.min(far, (sign < 0 ? hi : lo) / d[axis]);
  }
  return face && near >= 0 && near <= far ? { ...face, distance: near } : null;
}

function* cellsIn(b: Box): Generator<Vec3> {
  for (let y = b.from[1]; y <= b.to[1]; y++) for (let z = b.from[2]; z <= b.to[2]; z++) for (let x = b.from[0]; x <= b.to[0]; x++) yield [x, y, z];
}

/** Quart de tour horaire vu du dessus. */
export function rotateClip(c: Clip): Clip {
  return { size: [c.size[2], c.size[1], c.size[0]], cells: c.cells.map(([x, y, z, id]) => [c.size[2] - 1 - z, y, x, id]) };
}

type Change = [key: number, previous: number, next: number];

/**
 * Édition de la carte, sans DOM ni three.js. Le monde contient le terrain de test ; seules les cellules qui en diffèrent sont gardées
 * (`cells`) et exportées. Chaque action s'annule en une fois.
 */
export class MapModel {
  /** Augmente à chaque changement de la carte ou des notes. */
  revision = 0;
  notes: MapNote[] = [];
  /** Cellules différentes du terrain d'origine. */
  private cells = new Map<number, number>();
  /** Bloc d'origine de chaque cellule déjà modifiée. */
  private original = new Map<number, number>();
  private done: Change[][] = [];
  private undone: Change[][] = [];
  /** Boîtes dont le bloc n'existe pas ici (mod absent) : conservées telles quelles à l'export. */
  private foreign: MapBox[] = [];
  /** État du fichier à la dernière synchronisation, pour fusionner un changement venu d'ailleurs sans perdre le travail en cours. */
  private synced = { cells: new Map<number, number>(), notes: new Map<string, string>() };
  /** Sélection en cours de déplacement : ce qu'elle porte et ce qu'elle recouvre. */
  private carried: { box: Box; revision: number; cells: Map<number, number>; under: Map<number, number> } | null = null;

  constructor(
    readonly world: World,
    readonly centerX: number,
    readonly centerZ: number,
  ) {}

  get(x: number, y: number, z: number): number {
    return this.world.getBlock(x + this.centerX, y, z + this.centerZ);
  }

  private write(key: number, id: number): void {
    const [x, y, z] = cellOf(key);
    let base = this.original.get(key);
    if (base === undefined) this.original.set(key, (base = this.get(x, y, z)));
    if (!this.world.setBlock(x + this.centerX, y, z + this.centerZ, id)) return;
    if (id === base) this.cells.delete(key);
    else this.cells.set(key, id);
  }

  /** Applique des écritures en une seule action annulable ; renvoie le nombre de blocs réellement changés. */
  private apply(writes: ReadonlyMap<number, number>): number {
    const changes: Change[] = [];
    for (const [key, id] of writes) {
      const [x, y, z] = cellOf(key);
      if (!inMap(x, y, z)) continue;
      const previous = this.get(x, y, z);
      if (previous === id) continue;
      this.write(key, id);
      changes.push([key, previous, id]);
    }
    if (changes.length === 0) return 0;
    this.done.push(changes);
    if (this.done.length > 200) this.done.shift();
    this.undone = [];
    this.revision++;
    return changes.length;
  }

  private over(box: Box, pick: (id: number, cell: Vec3) => number | null): number {
    const volume = volumeOf(box);
    if (volume > MAX_ACTION) throw new Error(`Zone trop grande : ${volume.toLocaleString("fr")} blocs (maximum ${MAX_ACTION.toLocaleString("fr")})`);
    const writes = new Map<number, number>();
    for (const c of cellsIn(box)) {
      const id = pick(this.get(...c), c);
      if (id !== null) writes.set(cellKey(...c), id);
    }
    return this.apply(writes);
  }

  fill(box: Box, id: number): number {
    return this.over(box, () => id);
  }

  /** Les quatre côtés de la boîte, sans sol, plafond ni intérieur. */
  walls(box: Box, id: number): number {
    return this.over(box, (_, [x, , z]) => (x === box.from[0] || x === box.to[0] || z === box.from[2] || z === box.to[2] ? id : null));
  }

  /** Change la matière de tout ce qui n'est pas de l'air. */
  replace(box: Box, id: number): number {
    return this.over(box, (old) => (old === AIR ? null : id));
  }

  copy(box: Box): Clip {
    if (volumeOf(box) > MAX_ACTION) throw new Error(`Zone trop grande à copier (maximum ${MAX_ACTION.toLocaleString("fr")} blocs)`);
    const clip: Clip = { size: sizeOf(box), cells: [] };
    for (const [x, y, z] of cellsIn(box)) {
      const id = this.get(x, y, z);
      if (id !== AIR) clip.cells.push([x - box.from[0], y - box.from[1], z - box.from[2], id]);
    }
    return clip;
  }

  /** Colle avec le coin minimal en `at` ; l'air copié n'efface rien. */
  paste(clip: Clip, at: Vec3): number {
    return this.apply(new Map(clip.cells.map(([x, y, z, id]) => [cellKey(x + at[0], y + at[1], z + at[2]), id])));
  }

  /**
   * Déplace le contenu de la boîte (sans l'air) et renvoie la boîte d'arrivée, ou null si elle sortirait de la carte. Tant que la même
   * sélection est déplacée, ce qu'elle recouvre au passage réapparaît derrière elle.
   */
  move(box: Box, d: Vec3): Box | null {
    const next = shiftBox(box, d);
    if (!inMap(...next.from) || !inMap(...next.to)) return null;
    let c = this.carried;
    if (!c || c.revision !== this.revision || !sameBox(c.box, box)) {
      const clip = this.copy(box);
      const cells = new Map(clip.cells.map(([x, y, z, id]) => [cellKey(x + box.from[0], y + box.from[1], z + box.from[2]), id]));
      c = { box, revision: this.revision, cells, under: new Map([...cells.keys()].map((k) => [k, AIR])) };
    }
    const writes = new Map(c.under);
    const cells = new Map<number, number>();
    const under = new Map<number, number>();
    for (const [key, id] of c.cells) {
      const [x, y, z] = cellOf(key);
      const to: Vec3 = [x + d[0], y + d[1], z + d[2]];
      const k = cellKey(...to);
      under.set(k, writes.get(k) ?? this.get(...to));
      cells.set(k, id);
    }
    for (const [k, id] of cells) writes.set(k, id);
    this.apply(writes);
    this.carried = { box: next, revision: this.revision, cells, under };
    return next;
  }

  undo(): boolean {
    const changes = this.done.pop();
    if (!changes) return false;
    for (const [key, previous] of changes) this.write(key, previous);
    this.undone.push(changes);
    this.revision++;
    return true;
  }

  redo(): boolean {
    const changes = this.undone.pop();
    if (!changes) return false;
    for (const [key, , next] of changes) this.write(key, next);
    this.done.push(changes);
    this.revision++;
    return true;
  }

  setNote(note: MapNote): void {
    const i = this.notes.findIndex((n) => n.id === note.id);
    if (i < 0) this.notes.push(note);
    else this.notes[i] = note;
    this.revision++;
  }

  removeNote(id: string): void {
    this.notes = this.notes.filter((n) => n.id !== id);
    this.revision++;
  }

  export(): TestMap {
    const names = new Map([...this.cells].map(([k, id]) => [k, this.world.registry.get(id).name]));
    return { version: 1, boxes: [...this.foreign, ...cellsToBoxes(names)], notes: this.notes.map((n) => ({ ...n })) };
  }

  /** Nombre de blocs qui diffèrent de la carte officielle, dans toute la carte ou seulement dans `zone`. */
  countChanges(official: readonly MapBox[], zone: Box | null = null): number {
    const inside = (key: number) => !zone || cellOf(key).every((n, i) => n >= zone.from[i]! && n <= zone.to[i]!);
    const theirs = boxesToCells(official);
    let n = 0;
    for (const [key, name] of theirs) {
      const id = this.world.registry.idOf(name);
      if (id !== undefined && inside(key) && this.get(...cellOf(key)) !== id) n++;
    }
    for (const key of this.cells.keys()) if (!theirs.has(key) && inside(key)) n++;
    return n;
  }

  /** Photo de l'état actuel, à passer à `markSynced` une fois qu'il est écrit dans le fichier. */
  snapshot(): { cells: Map<number, number>; notes: Map<string, string> } {
    return { cells: new Map(this.cells), notes: new Map(this.notes.map((n) => [n.id, JSON.stringify(n)])) };
  }

  markSynced(s: { cells: Map<number, number>; notes: Map<string, string> }): void {
    this.synced = s;
  }

  /**
   * Reprend le contenu du fichier : seul ce qui y a changé depuis la dernière synchronisation est appliqué, en une action annulable ;
   * le travail local pas encore enregistré est gardé. Renvoie le nombre de blocs changés.
   */
  merge(map: TestMap): number {
    const { registry } = this.world;
    const next = new Map<number, number>();
    this.foreign = [];
    for (const box of map.boxes) {
      const id = registry.idOf(box[0]);
      if (id === undefined) this.foreign.push(box);
      else for (const c of cellsIn({ from: box[1], to: box[2] })) next.set(cellKey(...c), id);
    }
    const writes = new Map<number, number>();
    for (const [key, id] of next) if (this.synced.cells.get(key) !== id) writes.set(key, id);
    for (const key of this.synced.cells.keys()) if (!next.has(key)) writes.set(key, this.original.get(key)!);
    // Une boîte peut redire le terrain d'origine : ces cellules ne font pas partie des différences gardées.
    for (const [key, id] of next) if ((this.original.get(key) ?? this.get(...cellOf(key))) === id) next.delete(key);
    const changed = this.apply(writes);

    const incoming = new Map(map.notes.map((n) => [n.id, n]));
    const before = this.synced.notes;
    const notes = this.notes.filter((n) => incoming.has(n.id) || !before.has(n.id)); // supprimée dans le fichier : supprimée ici
    for (const [id, n] of incoming) {
      if (before.get(id) === JSON.stringify(n)) continue; // inchangée dans le fichier : la version locale compte
      const i = notes.findIndex((o) => o.id === id);
      if (i < 0) notes.push(n);
      else notes[i] = n;
    }
    if (JSON.stringify(notes) !== JSON.stringify(this.notes)) {
      this.notes = notes;
      this.revision++;
    }
    this.synced = { cells: next, notes: new Map([...incoming].map(([id, n]) => [id, JSON.stringify(n)])) };
    return changed;
  }
}
