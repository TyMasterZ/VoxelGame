/**
 * Forme d'une cuve : volume fermé par du canal, d'au plus `CUVE_SIDE` × `CUVE_SIDE` cases d'intérieur et `CUVE_DEPTH` couches. Tout se relit
 * dans les blocs. Une ouverture est un étranglement d'une case d'épaisseur dans une paroi (ou un trou d'une case dans le fond, ou dans le
 * plancher d'une cuve posée dessus) : la recherche ne la traverse pas. Un bloc naturel posé au milieu n'en est pas une.
 *
 * Le haut d'une cuve est son bloc de paroi le plus haut : au-dessus des couches fermées, une couche en fait partie si au moins la moitié de son
 * bord propre (hors parois d'une voisine plus haute) porte du canal, et les blocs qui y manquent sont des ouvertures. Une couche d'air sous un
 * plafond qui couvre au moins la moitié de l'intérieur en fait partie aussi.
 */
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import type { CanalCells } from "./canal";

export const CUVE_SIDE = 14;
export const CUVE_DEPTH = 15;
/** Blocs pleins traversés au plus sous une case avant de renoncer à y chercher un fond. */
const UNDER = 4;

/** « reunis » : un trou de plus d'une case de large réunit deux cuves, et compte une fois vers l'extérieur ; « separes » : une fois par colonne. */
export type Holes = "reunis" | "separes";

export interface ShapeCells extends CanalCells {
  contains(y: number): boolean;
}

/** Case d'ouverture, dans le sens `dir` (indice de `HORIZONTAL`, -1 : le fond, -2 : le dessus) depuis la cuve. */
export interface Throat {
  key: number;
  /** Case de la cuve qui la touche. */
  from: number;
  dir: number;
  /** Les colonnes d'un même trou large ont le même groupe (mode « reunis »). */
  group: string;
}

export interface Shape {
  cells: Set<number>;
  /** Première couche au-dessus du haut de la cuve. */
  rim: number;
  throats: Throat[];
}

/** Boîte lue : [x0, x1, y0, y1, z0, z1]. Un changement dedans remet le résultat en cause. */
export type Box = [number, number, number, number, number, number];

export interface Found {
  shape: Shape | null;
  /** Cases lues de la cuve ou de ce qui n'en est pas une : de quoi ne pas chercher deux fois. */
  seen: Set<number>;
  box: Box;
}

/** Cases lues entre deux pauses de la recherche. */
export const SEARCH_SLICE = 128;

/** Les huit cases autour d'un dessus de paroi : un coin ne touche l'intérieur qu'en diagonale. */
const AROUND = [...HORIZONTAL, [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;

/**
 * Dessus des parois de cuve, relus dans les blocs à la demande : une case posée sur du canal qui borde l'intérieur d'une cuve. La réponse ne
 * dépend que des blocs, pas des cuves déjà découvertes.
 */
export class Rims {
  /** Case libre → vrai si une cuve occupe sa colonne. */
  private readonly known = new Map<number, boolean>();
  private readonly sky = new Set<number>();
  /** Réponses déjà données : une grande région de canal repose la question à chaque case. */
  private readonly asked = new Map<number, boolean>();
  /** Blocs de canal déjà lus : chacun est le voisin de huit cases. */
  private readonly walls = new Map<number, boolean>();

  /** Cases parcourues par les recherches depuis que l'appelant l'a remis à zéro (début d'un pas). */
  spent = 0;

  constructor(private readonly host: ShapeCells, private readonly holes: Holes) {}

  /** Vrai si la réponse est déjà connue : la redonner ne coûte rien. */
  answered(x: number, y: number, z: number): boolean {
    return this.asked.has(keyOf(x, y, z));
  }

  /** À appeler quand un bloc change. */
  clear(): void {
    this.known.clear();
    this.asked.clear();
    this.walls.clear();
    this.sky.clear();
  }

  has(x: number, y: number, z: number): boolean {
    const key = keyOf(x, y, z);
    let out = this.asked.get(key);
    if (out === undefined) {
      out = this.canal(x, y - 1, z) && !this.canal(x, y, z) && AROUND.some(([dx, dz]) => {
        const c = this.host.canon(x + dx, z + dz);
        return !!c && this.inside(c.x, y - 1, c.z);
      });
      this.asked.set(key, out);
    }
    return out;
  }

  private canal(x: number, y: number, z: number): boolean {
    const key = keyOf(x, y, z);
    let out = this.walls.get(key);
    if (out === undefined) this.walls.set(key, (out = this.host.canal(x, y, z)));
    return out;
  }

  private inside(x: number, y: number, z: number): boolean {
    if (this.canal(x, y, z) || this.host.nature(x, y, z) === "sol") return false;
    const key = keyOf(x, y, z);
    const known = this.known.get(key);
    if (known !== undefined) return known;
    // Sans fond en canal dans la colonne, pas de cuve : rien à chercher.
    let floor = y - 1;
    while (floor > y - CUVE_DEPTH - UNDER && this.host.contains(floor) && !this.host.canal(x, floor, z)) floor--;
    let out = false;
    if (this.host.contains(floor) && this.host.canal(x, floor, z)) {
      const search = findShape(this.host, x, y, z, this.holes, this.sky);
      let step = search.next();
      while (!step.done) step = search.next();
      const { shape, seen } = step.value;
      this.spent += seen.size;
      for (const cell of shape ? shape.cells : seen) {
        this.known.set(cell, !!shape);
        const [cx, , cz] = decode(cell);
        out ||= !!shape && cx === x && cz === z;
      }
    }
    this.known.set(key, out);
    return out;
  }
}

/**
 * Intérieur d'une couche, ce qu'elle enferme compris, et son bord : les cases du dehors qui le touchent, chacune avec la case de l'intérieur qui
 * la précède et le sens de l'une à l'autre. Positions relatives.
 */
function outline(cells: readonly [number, number][]): {
  inner: [number, number][];
  border: { p: [number, number]; from: [number, number]; dir: number }[];
} {
  const id = (rx: number, rz: number): string => `${rx},${rz}`;
  const own = new Set(cells.map(([rx, rz]) => id(rx, rz)));
  const xs = cells.map(([rx]) => rx);
  const zs = cells.map(([, rz]) => rz);
  const [x0, x1, z0, z1] = [Math.min(...xs) - 1, Math.max(...xs) + 1, Math.min(...zs) - 1, Math.max(...zs) + 1];
  const outside = new Set([id(x0, z0)]);
  const queue: [number, number][] = [[x0, z0]];
  for (let i = 0; i < queue.length; i++) {
    for (const [dx, dz] of HORIZONTAL) {
      const [rx, rz] = [queue[i]![0] + dx, queue[i]![1] + dz];
      if (rx < x0 || rx > x1 || rz < z0 || rz > z1 || own.has(id(rx, rz)) || outside.has(id(rx, rz))) continue;
      outside.add(id(rx, rz));
      queue.push([rx, rz]);
    }
  }
  const inner: [number, number][] = [];
  for (let rz = z0 + 1; rz < z1; rz++) for (let rx = x0 + 1; rx < x1; rx++) if (!outside.has(id(rx, rz))) inner.push([rx, rz]);
  const border = new Map<string, { p: [number, number]; from: [number, number]; dir: number }>();
  for (const [fx, fz] of inner) {
    HORIZONTAL.forEach(([dx, dz], dir) => {
      const key = id(fx + dx, fz + dz);
      if (outside.has(key) && !border.has(key)) border.set(key, { p: [fx + dx, fz + dz], from: [fx, fz], dir });
    });
  }
  return { inner, border: [...border.values()] };
}

/**
 * S'interrompt toutes les `SEARCH_SLICE` cases, en donnant la boîte lue jusque-là. `sky` retient les cases de couches non closes, d'une
 * recherche à l'autre tant que les blocs ne changent pas : le ciel au-dessus d'un réseau ne se parcourt qu'une fois.
 */
export function* findShape(host: ShapeCells, x: number, y: number, z: number, holes: Holes, sky = new Set<number>()): Generator<Box, Found> {
  const seen = new Set<number>();
  const box: Box = [x, x, y, y, z, z];
  const fail = (): Found => ({ shape: null, seen, box });
  /** Case sans canal : sa clé ; -1 sur du canal ou hors du monde. */
  const open = (cx: number, cy: number, cz: number): number => {
    const c = host.canon(cx, cz);
    return !c || !host.contains(cy) || host.canal(c.x, cy, c.z) ? -1 : keyOf(c.x, cy, c.z);
  };
  const beside = (key: number, dir: number, n = 1): number => {
    const [cx, cy, cz] = decode(key);
    const [ax, az] = HORIZONTAL[dir]!;
    return open(cx + n * ax, cy, cz + n * az);
  };
  const runs = new Map<string, [number, number]>();
  /** Largeur sans canal le long de l'axe x ou z par la case, et cases avant elle ; infinie au-delà d'une cuve. */
  const run = (key: number, alongX: boolean): [number, number] => {
    const id = `${key},${alongX}`;
    let found = runs.get(id);
    if (found) return found;
    const [cx, cy, cz] = decode(key);
    const [ax, az] = alongX ? [1, 0] : [0, 1];
    let width = 1;
    let before = 0;
    for (const sign of [-1, 1]) {
      let n = 1;
      while (width <= CUVE_SIDE && open(cx + sign * n * ax, cy, cz + sign * n * az) >= 0) {
        n++;
        width++;
      }
      if (sign === -1) before = n - 1;
    }
    found = [width > CUVE_SIDE ? Infinity : width, before];
    runs.set(id, found);
    return found;
  };
  /** Largeur et groupe de l'ouverture si la case, abordée dans le sens `dir`, est un étranglement. */
  const throat = (key: number, dir: number): { width: number; group: string } | null => {
    const [ax] = HORIZONTAL[dir]!;
    const alongX = ax === 0;
    const [width, before] = run(key, alongX);
    if (width === Infinity) return null;
    for (const side of [beside(key, dir), beside(key, (dir + 2) % 4)]) if (side < 0 || run(side, alongX)[0] <= width) return null;
    const [cx, , cz] = decode(key);
    const first = holes === "separes" ? 0 : before;
    return { width, group: alongX ? `${dir},${cx - first},${cz}` : `${dir},${cx},${cz - first}` };
  };
  /** Vrai si la couche de la case est close : un trou large y donne sur une autre cuve. */
  const closed = (from: number, visited?: number[]): boolean => {
    if (from < 0) return false;
    const at = new Map<number, [number, number]>([[from, [0, 0]]]);
    const list = [from];
    let [x0, x1, z0, z1] = [0, 0, 0, 0];
    for (let i = 0; i < list.length; i++) {
      const [rx, rz] = at.get(list[i]!)!;
      for (let dir = 0; dir < 4; dir++) {
        const next = beside(list[i]!, dir);
        if (next < 0 || at.has(next) || throat(next, dir)) continue;
        const [ax, az] = HORIZONTAL[dir]!;
        at.set(next, [rx + ax, rz + az]);
        list.push(next);
        visited?.push(next);
        [x0, x1, z0, z1] = [Math.min(x0, rx + ax), Math.max(x1, rx + ax), Math.min(z0, rz + az), Math.max(z1, rz + az)];
        if (x1 - x0 >= CUVE_SIDE || z1 - z0 >= CUVE_SIDE) return false;
      }
    }
    return true;
  };

  const enclosed = (cx: number, cy: number, cz: number): boolean => HORIZONTAL.every(([ax, az]) => open(cx + ax, cy, cz + az) < 0);
  /** Vrai si la case à la hauteur `hy` est un trou du plancher commun de deux cuves, l'une dessous et l'autre dessus. */
  const shared = (cx: number, hy: number, cz: number): boolean =>
    open(cx, hy, cz) >= 0 && enclosed(cx, hy, cz) && open(cx, hy - 1, cz) >= 0 && !enclosed(cx, hy - 1, cz) && !enclosed(cx, hy + 1, cz) && closed(open(cx, hy + 1, cz));

  // Descendre jusqu'au fond, sans passer dans la cuve du dessous.
  let start = y;
  while (start > y - CUVE_DEPTH && host.contains(start - 1) && !host.canal(x, start - 1, z) && host.nature(x, start - 1, z) !== "sol" && !shared(x, start - 1, z)) start--;
  // Une case d'ouverture revient à la cuve qui est avant elle.
  const own = keyOf(x, start, z);
  if (throat(own, 1)) [x, z] = [decode(beside(own, 3))[0], decode(beside(own, 3))[2]];
  else if (throat(own, 2)) [x, z] = [decode(beside(own, 0))[0], decode(beside(own, 0))[2]];

  const cells = new Set<number>();
  const throats: Throat[] = [];
  /** Cases rencontrées → position relative à la graine, qui mesure l'étendue même à cheval sur le bord d'un tore. */
  const at = new Map<number, [number, number]>([[keyOf(x, start, z), [0, 0]]]);
  const widen = (key: number): void => {
    const [cx, cy, cz] = decode(key);
    box[0] = Math.min(box[0], cx);
    box[1] = Math.max(box[1], cx);
    box[2] = Math.min(box[2], cy);
    box[3] = Math.max(box[3], cy);
    box[4] = Math.min(box[4], cz);
    box[5] = Math.max(box[5], cz);
  };
  const extent: [number, number, number, number] = [0, 0, 0, 0];
  let current = [keyOf(x, start, z)];
  let next: number[] = [];
  let layer = start;
  let lowest = start;
  while (current.length > 0 && layer < lowest + CUVE_DEPTH) {
    const found: number[] = [];
    let walls: Throat[] = [];
    let shut = true;
    for (let i = 0; i < current.length; i++) {
      if (seen.size % SEARCH_SLICE === SEARCH_SLICE - 1) yield box;
      const key = current[i]!;
      const [cx, cy, cz] = decode(key);
      const [rx, rz] = at.get(key)!;
      if (cy === layer && sky.has(key)) {
        shut = false;
        break;
      }
      seen.add(key);
      widen(key);
      found.push(key);
      extent[0] = Math.min(extent[0], rx);
      extent[1] = Math.max(extent[1], rx);
      extent[2] = Math.min(extent[2], rz);
      extent[3] = Math.max(extent[3], rz);
      if (extent[1] - extent[0] >= CUVE_SIDE || extent[3] - extent[2] >= CUVE_SIDE) {
        shut = false;
        break;
      }
      for (let dir = 0; dir < 4; dir++) {
        const to = beside(key, dir);
        if (to < 0 || at.has(to)) continue;
        const t = throat(to, dir);
        if (t && !(holes === "reunis" && t.width > 1 && closed(beside(key, dir, 2)))) {
          walls.push({ key: to, from: key, dir, group: t.group });
          continue;
        }
        const [ax, az] = HORIZONTAL[dir]!;
        at.set(to, [rx + ax, rz + az]);
        current.push(to);
      }
      const up = open(cx, cy + 1, cz);
      if (up >= 0 && !at.has(up)) {
        if (shared(cx, cy + 1, cz)) {
          const [ux, , uz] = decode(up);
          walls.push({ key: up, from: key, dir: -2, group: `-2,${ux},${uz}` });
        } else {
          at.set(up, [rx, rz]);
          (cy + 1 > layer ? next : current).push(up);
        }
      }
      const down = open(cx, cy - 1, cz);
      if (down >= 0 && !at.has(down)) {
        const [dx, dy, dz] = decode(down);
        // Trou d'une case dans un fond sans canal dessous : une ouverture, et non un creux.
        const holed = HORIZONTAL.every(([ax, az]) => open(dx + ax, dy, dz + az) < 0) && host.contains(dy - 1) && !host.canal(dx, dy - 1, dz);
        if (holed) walls.push({ key: down, from: key, dir: -1, group: `-1,${dx},${dz}` });
        else if (host.nature(dx, dy, dz) !== "sol") {
          at.set(down, [rx, rz]);
          current.push(down);
          lowest = Math.min(lowest, dy);
        } else {
          // Sous une case, il faut finir par trouver du canal : sinon la couche n'est pas close.
          let under = dy - 1;
          while (under > dy - 1 - UNDER && host.contains(under) && !host.canal(dx, under, dz) && host.nature(dx, under, dz) === "sol") under--;
          if (!host.contains(under) || !host.canal(dx, under, dz)) {
            shut = false;
            break;
          }
        }
      }
      // Un étranglement qui ramène dans la couche en fait partie.
      if (i === current.length - 1) {
        walls = walls.filter((wall) => {
          if (at.has(wall.key)) return false;
          if (wall.dir < 0 || !at.has(beside(wall.key, wall.dir))) return true;
          const [fx, fz] = at.get(wall.from)!;
          const [ax, az] = HORIZONTAL[wall.dir]!;
          at.set(wall.key, [fx + ax, fz + az]);
          current.push(wall.key);
          return false;
        });
      }
    }
    if (!shut) {
      for (const key of found) if (decode(key)[1] === layer) sky.add(key);
      break;
    }
    for (const key of found) cells.add(key);
    throats.push(...walls);
    current = next;
    next = [];
    layer++;
  }
  if (cells.size === 0) return fail();
  // Au-dessus des couches fermées, sans plus rien parcourir : seuls l'intérieur de la dernière et son bord sont lus.
  const top = new Map<string, [number, number]>();
  for (const key of cells) if (decode(key)[1] === layer - 1) top.set(String(at.get(key)), at.get(key)!);
  const { inner, border } = outline([...top.values()]);
  /** Case (rx, rz) de la couche `cy` : sa clé, ou -1 sur du canal. */
  const cell = (rx: number, rz: number, cy: number): number => open(x + rx, cy, z + rz);
  const covers = (cy: number): boolean => 2 * inner.filter(([rx, rz]) => cell(rx, rz, cy) < 0).length >= inner.length;
  /** Case hors de la cuve → vrai si elle est dans une voisine fermée à cette hauteur. */
  const beyond = new Map<number, boolean>();
  const neighbour = (qx: number, qz: number, cy: number): boolean => {
    const key = cell(qx, qz, cy);
    if (key < 0) return false;
    let found = beyond.get(key);
    if (found === undefined) {
      const [cx, , cz] = decode(key);
      let floor = cy - 1;
      while (floor > cy - CUVE_DEPTH && host.contains(floor) && !host.canal(cx, floor, cz)) floor--;
      const visited = [key];
      found = host.contains(floor) && host.canal(cx, floor, cz) && closed(key, visited);
      for (const other of visited) {
        beyond.set(other, found);
        // Un changement dans la voisine, ouverte ou fermée, peut changer à qui sont les parois communes.
        widen(other);
      }
    }
    return found;
  };
  /** Vrai si au moins la moitié du bord propre de la couche porte du canal. */
  const walled = (cy: number): boolean => {
    const present = border.filter(({ p: [rx, rz] }) => cell(rx, rz, cy) < 0);
    if (2 * present.length < border.length) return false;
    const theirs = present.filter(({ p: [rx, rz], dir }) => neighbour(rx + HORIZONTAL[dir]![0], rz + HORIZONTAL[dir]![1], cy)).length;
    return border.length > theirs && 2 * (present.length - theirs) >= border.length - theirs;
  };
  while (layer < lowest + CUVE_DEPTH && host.contains(layer) && !covers(layer)) {
    // Sans assez de bord, la couche ne compte que sous un plafond.
    const full = walled(layer);
    if (!full && !(host.contains(layer + 1) && covers(layer + 1))) break;
    for (const [rx, rz] of inner) {
      const key = cell(rx, rz, layer);
      if (key < 0) continue;
      cells.add(key);
      seen.add(key);
      widen(key);
    }
    for (const { p: [rx, rz], from: [fx, fz], dir } of border) {
      const key = cell(rx, rz, layer);
      const from = cell(fx, fz, layer);
      if (key < 0 || from < 0) continue;
      // Un seul tenant par côté ; en « separes », un par colonne.
      const group = holes === "separes" ? `${dir},${x + rx},${z + rz}` : `o${dir},${dir % 2 === 0 ? rz : rx}`;
      throats.push({ key, from, dir, group });
    }
    layer++;
    if (!full) break;
    yield box;
  }
  // Un étranglement entre deux parties d'une même cuve (reliées par une autre couche) n'est pas une ouverture : des blocs posés dedans.
  const openings = throats.filter((t) => {
    if (t.dir < 0 || !cells.has(beside(t.key, t.dir))) return true;
    cells.add(t.key);
    return false;
  });
  return { shape: { cells, rim: layer, throats: openings }, seen, box };
}
