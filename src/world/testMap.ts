import type { BlockRegistry } from "./blocks";
import { CHUNK_SIZE, type Chunk } from "./chunk";

/**
 * Carte de test dessinée dans l'éditeur (`editeur.html`) et relue par le jeu : des boîtes de blocs posées par-dessus le monde de test.
 * Coordonnées relatives au centre du monde (comme `testFeatureColumn`), y absolu. Bornes incluses ; une boîte écrase les précédentes ;
 * `base:air` creuse. Les blocs sont désignés par leur nom, jamais par leur id.
 */
export type Vec3 = [number, number, number];
export type MapBox = [block: string, from: Vec3, to: Vec3];

/** Repère de dialogue posé sur le brouillon : le joueur écrit `text`, Claude peut répondre dans `reply`. Jamais dans la carte officielle. */
export interface MapNote {
  id: string;
  from: Vec3;
  to: Vec3;
  text: string;
  reply?: string;
}

export interface TestMap {
  version: 1;
  boxes: MapBox[];
  notes: MapNote[];
}

/** Demi-côté modifiable autour du centre : tient dans le plus petit monde (32 chunks). */
export const MAP_HALF = 255;
/** Hauteurs modifiables : au-dessus de la bedrock, sous le plafond. */
export const MAP_MIN_Y = -255;
export const MAP_MAX_Y = 255;
/** Nombre maximal de cellules décrites par une carte. */
export const MAP_MAX_CELLS = 2_000_000;
const MAX_NOTES = 500;
const MAX_TEXT = 2000;

export const emptyMap = (): TestMap => ({ version: 1, boxes: [], notes: [] });

export const inMap = (x: number, y: number, z: number): boolean => Math.abs(x) <= MAP_HALF && Math.abs(z) <= MAP_HALF && y >= MAP_MIN_Y && y <= MAP_MAX_Y;

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

function parseVec(raw: unknown, where: string): Vec3 {
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every((n) => Number.isInteger(n))) throw new Error(`${where} : trois entiers [x, y, z] attendus`);
  const [x, y, z] = raw as Vec3;
  if (!inMap(x, y, z)) throw new Error(`${where} : hors de la carte (x et z de -${MAP_HALF} à ${MAP_HALF}, y de ${MAP_MIN_Y} à ${MAP_MAX_Y})`);
  return [x, y, z];
}

const order = (a: Vec3, b: Vec3): [Vec3, Vec3] => [
  [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
  [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
];

/** Valide une carte lue du disque ou reçue de l'éditeur ; lève une erreur qui dit où est le problème (le fichier s'écrit aussi à la main). */
export function parseTestMap(raw: unknown): TestMap {
  if (!isRec(raw) || raw.version !== 1 || !Array.isArray(raw.boxes)) throw new Error("Carte illisible : { version: 1, boxes: […], notes: […] } attendu");
  const map = emptyMap();
  let cells = 0;
  raw.boxes.forEach((b: unknown, i: number) => {
    if (!Array.isArray(b) || b.length !== 3 || !isText(b[0], 100)) throw new Error(`Boîte ${i} : ["bloc", [x, y, z], [x, y, z]] attendu`);
    const [from, to] = order(parseVec(b[1], `Boîte ${i}`), parseVec(b[2], `Boîte ${i}`));
    cells += (to[0] - from[0] + 1) * (to[1] - from[1] + 1) * (to[2] - from[2] + 1);
    if (cells > MAP_MAX_CELLS) throw new Error(`Carte trop grande : plus de ${MAP_MAX_CELLS} cellules`);
    map.boxes.push([b[0], from, to]);
  });
  const notes = raw.notes ?? [];
  if (!Array.isArray(notes) || notes.length > MAX_NOTES) throw new Error(`Notes : une liste d'au plus ${MAX_NOTES} éléments est attendue`);
  const ids = new Set<string>();
  notes.forEach((n: unknown, i: number) => {
    if (!isRec(n) || !isText(n.id, 40) || !isText(n.text, MAX_TEXT) || (n.reply !== undefined && !isText(n.reply, MAX_TEXT))) throw new Error(`Note ${i} : id, text et reply (facultatif) attendus`);
    if (ids.has(n.id)) throw new Error(`Note ${i} : id « ${n.id} » en double`);
    ids.add(n.id);
    const [from, to] = order(parseVec(n.from, `Note ${i}`), parseVec(n.to ?? n.from, `Note ${i}`));
    map.notes.push({ id: n.id, from, to, text: n.text, ...(n.reply !== undefined ? { reply: n.reply } : {}) });
  });
  return map;
}

/** Zone envoyée par l'éditeur : deux coins, remis dans l'ordre. */
export function parseZone(raw: unknown): [Vec3, Vec3] {
  if (!isRec(raw)) throw new Error("Zone : { from, to } attendu");
  return order(parseVec(raw.from, "Zone"), parseVec(raw.to, "Zone"));
}

/** Texte du fichier : une boîte ou une note par ligne, pour rester lisible et comparable dans git. Sans les notes pour la carte officielle. */
export function formatTestMap(map: TestMap, withNotes = true): string {
  const list = (items: unknown[]) => (items.length === 0 ? "[]" : `[\n${items.map((i) => `    ${JSON.stringify(i)}`).join(",\n")}\n  ]`);
  return `{\n  "version": 1,\n  "boxes": ${list(map.boxes)}${withNotes ? `,\n  "notes": ${list(map.notes)}` : ""}\n}\n`;
}

const SPAN = 1024;
/** Clé numérique d'une cellule de la carte ; l'ordre des clés est celui de y, puis z, puis x. */
export const cellKey = (x: number, y: number, z: number): number => ((y + 512) * SPAN + (z + 512)) * SPAN + (x + 512);
export const cellOf = (key: number): Vec3 => [(key % SPAN) - 512, Math.floor(key / (SPAN * SPAN)) - 512, (Math.floor(key / SPAN) % SPAN) - 512];

/** Regroupe des cellules en boîtes disjointes (extension gloutonne en x, puis z, puis y) : résultat indépendant de l'ordre d'édition. */
export function cellsToBoxes(cells: ReadonlyMap<number, string>): MapBox[] {
  const left = new Set([...cells.keys()].sort((a, b) => a - b));
  const boxes: MapBox[] = [];
  for (const key of left) {
    const block = cells.get(key)!;
    const [x, y, z] = cellOf(key);
    const free = (cx: number, cy: number, cz: number) => {
      const k = cellKey(cx, cy, cz);
      return left.has(k) && cells.get(k) === block;
    };
    let x1 = x;
    while (free(x1 + 1, y, z)) x1++;
    const row = (cy: number, cz: number) => {
      for (let i = x; i <= x1; i++) if (!free(i, cy, cz)) return false;
      return true;
    };
    let z1 = z;
    while (row(y, z1 + 1)) z1++;
    const layer = (cy: number) => {
      for (let i = z; i <= z1; i++) if (!row(cy, i)) return false;
      return true;
    };
    let y1 = y;
    while (layer(y1 + 1)) y1++;
    for (let cy = y; cy <= y1; cy++) for (let cz = z; cz <= z1; cz++) for (let cx = x; cx <= x1; cx++) left.delete(cellKey(cx, cy, cz));
    boxes.push([block, [x, y, z], [x1, y1, z1]]);
  }
  return boxes;
}

/** Cellules décrites par des boîtes (la dernière posée l'emporte). */
export function boxesToCells(boxes: readonly MapBox[]): Map<number, string> {
  const cells = new Map<number, string>();
  for (const [block, a, b] of boxes) for (let y = a[1]; y <= b[1]; y++) for (let z = a[2]; z <= b[2]; z++) for (let x = a[0]; x <= b[0]; x++) cells.set(cellKey(x, y, z), block);
  return cells;
}

const put = (cells: Map<number, string>, key: number, block: string | undefined): void => {
  if (block === undefined) cells.delete(key);
  else cells.set(key, block);
};

/** Reporte dans le brouillon ce qui a changé dans la carte officielle (`base` → `official`), sauf là où le brouillon a sa propre modification. */
export function mergeBoxes(base: readonly MapBox[], draft: readonly MapBox[], official: readonly MapBox[]): MapBox[] {
  const before = boxesToCells(base);
  const after = boxesToCells(official);
  const cells = boxesToCells(draft);
  for (const key of new Set([...before.keys(), ...after.keys()])) if (cells.get(key) === before.get(key)) put(cells, key, after.get(key));
  return cellsToBoxes(cells);
}

/** Carte officielle après validation du brouillon, entier ou limité à `zone` (bornes incluses). */
export function publishBoxes(official: readonly MapBox[], draft: readonly MapBox[], zone: [Vec3, Vec3] | null): MapBox[] {
  const from = boxesToCells(draft);
  if (!zone) return cellsToBoxes(from);
  const cells = boxesToCells(official);
  const [a, b] = zone;
  for (const key of new Set([...cells.keys(), ...from.keys()])) if (cellOf(key).every((n, i) => n >= a[i]! && n <= b[i]!)) put(cells, key, from.get(key));
  return cellsToBoxes(cells);
}

/** Pose la carte dans les chunks générés. Un bloc inconnu du registre (mod absent) est ignoré, avec un avertissement. */
export function createMapOverlay(map: TestMap, registry: BlockRegistry, centerX: number, centerZ: number): (chunk: Chunk) => void {
  interface Placed { id: number; from: Vec3; to: Vec3 }
  const byChunk = new Map<string, Placed[]>();
  const unknown = new Set<string>();
  const c = (n: number) => Math.floor(n / CHUNK_SIZE);
  for (const [name, a, b] of map.boxes) {
    const id = registry.idOf(name);
    if (id === undefined) {
      unknown.add(name);
      continue;
    }
    const placed: Placed = { id, from: [a[0] + centerX, a[1], a[2] + centerZ], to: [b[0] + centerX, b[1], b[2] + centerZ] };
    for (let cy = c(placed.from[1]); cy <= c(placed.to[1]); cy++)
      for (let cz = c(placed.from[2]); cz <= c(placed.to[2]); cz++)
        for (let cx = c(placed.from[0]); cx <= c(placed.to[0]); cx++) {
          const key = `${cx},${cy},${cz}`;
          const list = byChunk.get(key);
          if (list) list.push(placed);
          else byChunk.set(key, [placed]);
        }
  }
  if (unknown.size > 0) console.warn(`[carte de test] blocs inconnus ignorés : ${[...unknown].join(", ")}`);
  return (chunk) => {
    const list = byChunk.get(`${chunk.cx},${chunk.cy},${chunk.cz}`);
    if (!list) return;
    const ox = chunk.cx * CHUNK_SIZE;
    const oy = chunk.cy * CHUNK_SIZE;
    const oz = chunk.cz * CHUNK_SIZE;
    const last = CHUNK_SIZE - 1;
    for (const { id, from, to } of list)
      for (let y = Math.max(from[1] - oy, 0); y <= Math.min(to[1] - oy, last); y++)
        for (let z = Math.max(from[2] - oz, 0); z <= Math.min(to[2] - oz, last); z++)
          for (let x = Math.max(from[0] - ox, 0); x <= Math.min(to[0] - ox, last); x++) chunk.set(x, y, z, id);
  };
}
