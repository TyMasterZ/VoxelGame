/**
 * Étanchéité de l'eau en mouvement, sans DOM ni three.js. Le mailleur rend une surface fermée une fois au repos ; pendant qu'elle glisse, deux règles
 * la gardent fermée : les sommets qui finissent au même endroit bougent ensemble, et un bord qui finit contre un bloc sans y être encore est fermé
 * jusqu'au sol par une paroi provisoire.
 */
import { CHUNK_SIZE } from "../world/chunk";
import { DRAIN_KEY, FOLLOW_KEY, HANG_KEY, HANG_STILL_KEY, RIM_FOOT, type MeshData, HUB_KEY, RIM_TOP } from "../world/mesher";
import type { FluidAttributes } from "./fluidFront";

type Fluid = NonNullable<MeshData["fluid"]>;

/** `aTop` d'un sommet de face provisoire, qui ondule comme la surface ou non ; elle disparaît à l'heure donnée par la première composante de `flows`. */
export const VEIL = 4;
export const STIFF_VEIL = 5;

/** Mouvement d'un sommet à la limite du chunk, repris tel quel par le chunk voisin. */
interface Rim {
  /** Écart de hauteur au départ. */
  rise: number;
  birth: number;
  top: number;
  seconds: number;
  slide: readonly [number, number];
}
/** Sommets d'un chunk à sa limite, par place. */
export type FluidRims = ReadonlyMap<number, Rim>;

/** Ce que le maillage touche autour de lui. */
export interface SealAround {
  /** Sommets affichés à la limite d'un chunk voisin, à côté ou au-dessus (`dy` 1). */
  rims(dx: number, dz: number, dy?: 0 | 1): FluidRims | undefined;
  /** Vrai si la case (coordonnées du chunk, dehors compris) n'est pas un bloc plein. */
  open(x: number, y: number, z: number): boolean;
  /** Vrai si elle contient du fluide. */
  wet(x: number, y: number, z: number): boolean;
  /** Pour des chutes minces : tous les sommets de l'eau d'où elles partent, dans ce chunk (`dy` 0) ou celui du dessus (1). */
  lips?(dy: 0 | 1): FluidRims | undefined;
}

/** Deux places à moins de 1/512 de case sont la même. */
const GRAIN = 512;
/** Déplacement (case) en dessous duquel un sommet est à sa place. */
const STILL = 1e-3;
/** Écart (case) dont un coin arrondi s'éloigne au plus de sa place à angle droit. */
const ROUNDING = 0.3;

/** Soude les sommets de même place, puis ferme les bords qui bougent. Renvoie le maillage complété, ses attributs, et ses sommets de bordure. */
export function seal(fluid: Fluid, attributes: FluidAttributes, now: number, around: SealAround): { fluid: Fluid; attributes: FluidAttributes; rims: FluidRims } {
  const n = fluid.tops.length;
  const { positions } = fluid;
  /** Cases des chutes minces : le haut de celles qui n'en ont pas au-dessus tient au bord d'où l'eau tombe. */
  const falls = around.lips ? new Set(fluid.cells) : undefined;
  /** De l'eau au bord d'une chute mince se fait suivre par elle : toutes ses places comptent. */
  const leads = !around.lips && fluid.pulls.some((v) => v !== 0);
  const { aPrev, aBirth, aTop, aSheet, aSlide } = attributes;
  /** Vrai si le sommet n'est pas encore arrivé. */
  const moves = (i: number): boolean =>
    aTop[i]! > 0 && aSheet[i]! > 0 && (now - aBirth[i]!) * Math.abs(fluid.traits[i]!) < aSheet[i]! &&
    (Math.abs(aSlide[i * 2]!) > STILL || Math.abs(aSlide[i * 2 + 1]!) > STILL || Math.abs(aPrev[i]! - positions[i * 3 + 1]!) > STILL);
  /** Numéro de la place d'un sommet, décalée de (dx, dz) chunks. */
  const placeOf = (i: number, dx = 0, dz = 0, dy = 0): number => {
    // Les points d'une eau qui s'amincit jusqu'à rien finissent ensemble : ils comptent là d'où ils partent, une couche fictive plus haut.
    const dries = fluid.tops[i] === DRAIN_KEY;
    const [sx, sy, sz] = dries ? [aSlide[i * 2]!, aPrev[i]! - positions[i * 3 + 1]! + CHUNK_SIZE + 2, aSlide[i * 2 + 1]!] : [0, 0, 0];
    const [x, y, z] = [positions[i * 3]! + sx - dx * CHUNK_SIZE, positions[i * 3 + 1]! + sy - dy * CHUNK_SIZE, positions[i * 3 + 2]! + sz - dz * CHUNK_SIZE].map((v) => Math.round((v + 4) * GRAIN)) as [number, number, number];
    return ((y * 16384 + z) * 16384 + x) * 4 + (fluid.traits[i]! < 0 ? 2 : 0) + (aTop[i] === 2 ? 1 : 0);
  };
  const outward = (v: number): number => (v === 0 ? -1 : v === CHUNK_SIZE ? 1 : 0);
  /** Vrai pour un sommet d'une chute mince à la hauteur du bord d'où elle part. */
  const hung = (i: number): boolean => {
    if (!falls) return false;
    const cell = fluid.cells[i >> 2]!;
    return positions[i * 3 + 1] === Math.floor(cell / 256) + 1 && !falls.has(cell + 256);
  };
  /** Vrai en haut d'une chute mince coupée : il descend d'un bloc, sans suivre la colonne d'à côté. */
  const lone = (i: number): boolean => fluid.thin === true && fluid.tops[i]! >= HUB_KEY && fluid.tops[i]! < RIM_TOP;
  /** Sa place, à part de celles des autres colonnes : sa case, et où il est dans elle. */
  const ownPlace = (i: number): number => {
    const cell = fluid.cells[i >> 2]!;
    const [x, z] = [positions[i * 3]! - (cell % CHUNK_SIZE), positions[i * 3 + 2]! - (Math.floor(cell / CHUNK_SIZE) % CHUNK_SIZE)].map((v) => Math.round(v * GRAIN)) as [number, number];
    return -1 - ((cell * 1024 + z) * 1024 + x);
  };
  /** Le même sommet, tel qu'un chunk voisin l'affiche, ou tel que l'eau le montre au départ d'une chute mince. */
  const beyond = (i: number): Rim | undefined => {
    if (hung(i)) {
      const up = positions[i * 3 + 1] === CHUNK_SIZE ? 1 : 0;
      const lip = around.lips!(up)?.get(placeOf(i, 0, 0, up));
      if (lip) return lip;
    }
    // Le haut d'une chute suit le bas de celle du chunk du dessus, qui n'est pas encore arrivé.
    const over = positions[i * 3 + 1] === CHUNK_SIZE ? around.rims(0, 0, 1)?.get(placeOf(i, 0, 0, 1)) : undefined;
    if (over) return over;
    if (lone(i)) return undefined;
    const [ox, oz] = [outward(positions[i * 3]!), outward(positions[i * 3 + 2]!)];
    for (const [dx, dz] of [[ox, 0], [0, oz], [ox, oz]] as const) {
      const rim = dx === 0 && dz === 0 ? undefined : around.rims(dx, dz)?.get(placeOf(i, dx, dz));
      if (rim) return rim;
    }
    return undefined;
  };
  const rims = new Map<number, Rim>();
  const hidden = (face: number): boolean => fluid.indices[face * 6] === fluid.indices[face * 6 + 1];
  /** Note, pour les chunks voisins, ce que celui-ci montre à sa limite : une face cachée n'y compte pas. */
  const keep = (): FluidRims => {
    for (let i = 0; i < n; i++) {
      if (fluid.sheets[i] !== 1 || hidden(i >> 2) || lone(i) || (!leads && positions[i * 3 + 1] !== 0 && outward(positions[i * 3]!) === 0 && outward(positions[i * 3 + 2]!) === 0)) continue;
      rims.set(placeOf(i), { rise: aPrev[i]! - positions[i * 3 + 1]!, birth: aBirth[i]!, top: aTop[i]!, seconds: aSheet[i]!, slide: [aSlide[i * 2]!, aSlide[i * 2 + 1]!] });
    }
    return rims;
  };
  let any = false;
  for (let i = 0; i < n && !any; i++) any = moves(i) || (hung(i) || positions[i * 3 + 1] === CHUNK_SIZE || outward(positions[i * 3]!) !== 0 || outward(positions[i * 3 + 2]!) !== 0 ? (beyond(i)?.top ?? 0) > 0 : false);
  /** Rend provisoire la face : elle disparaît quand son dernier sommet est arrivé ; aussitôt si rien n'y bouge. */
  const expire = (face: number, to: Fluid, on: FluidAttributes): void => {
    let end = -Infinity;
    // Sous une chute déjà prolongée, le milieu ne compte pas.
    const inner = to.tops[face * 4 + 1]! >= HANG_STILL_KEY && to.tops[face * 4 + 1]! < FOLLOW_KEY ? 1 : 0;
    for (let i = face * 4 + inner; i < face * 4 + 4; i++) if (on.aTop[i]! > 0) end = Math.max(end, on.aBirth[i]! + on.aSheet[i]! / Math.abs(to.traits[i]!));
    if (end <= now) return void to.indices.fill(face * 4, face * 6, face * 6 + 6);
    for (let i = face * 4; i < face * 4 + 4; i++) {
      on.aTop[i] = on.aTop[i] === 1 ? VEIL : STIFF_VEIL;
      to.flows.set([end, 0, 0], i * 3);
    }
  };
  if (!any) {
    for (const f of fluid.brief) fluid.indices.fill(f * 4, f * 6, f * 6 + 6);
    return { fluid, attributes, rims: keep() };
  }

  // Une place : un numéro, et le sommet qui donne son mouvement. Le bout d'une chute descend seul, même là où il touche une surface.
  const places = new Map<number, number>();
  const at = new Int32Array(n);
  const leader: number[] = [];
  /** Un point du contour ou un coin mène, puis un sommet qui ne fait que glisser, puis un sommet fixe. */
  const rank = (i: number): number => (!moves(i) ? 0 : Math.abs(aPrev[i]! - positions[i * 3 + 1]!) > STILL ? 2 : 1);
  for (let i = 0; i < n; i++) {
    const key = lone(i) ? ownPlace(i) : placeOf(i);
    let place = places.get(key);
    if (place === undefined) {
      places.set(key, (place = leader.length));
      leader.push(i);
    } else if (rank(i) > rank(leader[place]!)) leader[place] = i;
    at[i] = place;
  }
  // Un voisin déjà affiché mène ce qu'il partage.
  const led = new Set<number>();
  leader.forEach((from, place) => {
    const rim = fluid.sheets[from] === 1 ? beyond(from) : undefined;
    if (!rim) return;
    led.add(place);
    aTop[from] = rim.top;
    aPrev[from] = positions[from * 3 + 1]! + rim.rise;
    aBirth[from] = rim.birth;
    aSheet[from] = rim.seconds;
    aSlide.set(rim.slide, from * 2);
  });
  /** Pied d'une paroi. */
  const foot = (i: number): boolean => {
    const k = fluid.tops[i]!;
    return (k < 0 || k === RIM_FOOT || (k >= FOLLOW_KEY && k < DRAIN_KEY)) && fluid.normals[i * 3 + 1] === 0 && (i & 3) < 2;
  };
  /** Pied d'une paroi de hauteur nulle au repos : il reste au sol pendant que son haut bouge. */
  const flat = (i: number): boolean => foot(i) && at[i] === at[(i | 3) - (i & 3)];
  const grounded = new Set<number>();
  for (let i = 0; i < n; i++) if (flat(i)) grounded.add(at[i]!);
  /** Sommet qui ne change jamais de hauteur : ce pied, et le dessous d'une eau suspendue qui le touche. */
  const level = new Uint8Array(n);
  for (let i = 0; i < n; i++) if ((flat(i) || (grounded.has(at[i]!) && fluid.tops[i]! < 0 && fluid.normals[i * 3 + 1]! < -0.5)) && !(moves(i) && Math.abs(aPrev[i]! - positions[i * 3 + 1]!) > STILL)) level[i] = 1;
  for (let i = 0; i < n; i++) {
    const from = leader[at[i]!]!;
    if ((from === i && !level[i]) || fluid.sheets[i] !== 1 || (!moves(from) && !led.has(at[i]!))) continue;
    aTop[i] = aTop[from]!;
    if (fluid.tops[i] === DRAIN_KEY) positions.copyWithin(i * 3, from * 3, from * 3 + 3);
    aPrev[i] = level[i] ? positions[i * 3 + 1]! : aPrev[from]! - positions[from * 3 + 1]! + positions[i * 3 + 1]!;
    aBirth[i] = aBirth[from]!;
    aSheet[i] = aSheet[from]!;
    aSlide.copyWithin(i * 2, from * 2, from * 2 + 2);
  }
  // Des pieds de paroi au même endroit restent sous leurs hauts, que la soudure vient de placer, si ces hauts vont du même pas.
  const heads = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    if (!foot(i) || !foot(leader[at[i]!]!) || led.has(at[i]!)) continue;
    const head = (i | 3) - (i & 3);
    const known = heads.get(at[i]!) ?? head;
    const together = positions[i * 3] === positions[head * 3] && positions[i * 3 + 2] === positions[head * 3 + 2] && known >= 0 && aSlide[known * 2] === aSlide[head * 2] && aSlide[known * 2 + 1] === aSlide[head * 2 + 1];
    heads.set(at[i]!, together ? known : -1);
  }
  for (let i = 0; i < n; i++) {
    const head = heads.get(at[i]!) ?? -1;
    if (head < 0 || !foot(i) || (aSlide[i * 2] === aSlide[head * 2] && aSlide[i * 2 + 1] === aSlide[head * 2 + 1])) continue;
    aTop[i] = Math.max(aTop[i]!, aTop[head]!);
    aBirth[i] = aBirth[head]!;
    aSheet[i] = aSheet[head]!;
    aSlide.copyWithin(i * 2, head * 2, head * 2 + 2);
  }

  // Bords d'une seule face : rien ne les suit dans le chunk quand ils bougent.
  const edges = new Map<number, number>();
  const count = leader.length;
  for (let i = 0; i < n; i++) {
    const [a, b] = [at[i]!, at[(i & ~3) | ((i + 1) & 3)]!];
    if (a === b || ((i & 3) === 0 && flat(i) && flat(i + 1) && level[i] && level[i + 1])) continue;
    const key = Math.min(a, b) * count + Math.max(a, b);
    edges.set(key, edges.has(key) ? -1 : i);
  }
  const alone = [...edges.values()].filter((i) => i >= 0 && fluid.normals[i * 3 + 1]! >= 0.5 && fluid.sheets[i] === 1).map((i) => [i, (i & ~3) | ((i + 1) & 3)] as const);
  /** Côté du chunk où est le bord, s'il en est la limite et qu'aucun bloc plein ne le touche : l'eau du chunk voisin le prolonge. */
  const limit = (i: number, j: number, holds: SealAround["open"] = around.open): 0 | 2 | undefined => {
    const layer = Math.floor(fluid.cells[i >> 2]! / 256);
    // Une eau qui s'amincit jusqu'à rien se juge là d'où elle part.
    const place = (k: number, a: 0 | 2): number => positions[k * 3 + a]! + (fluid.tops[i] === DRAIN_KEY ? aSlide[k * 2 + a / 2]! : 0);
    for (const a of [0, 2] as const) {
      const out = Math.abs(place(i, a) - place(j, a)) < 1e-5 ? outward(Math.round(place(i, a) * GRAIN) / GRAIN) : 0;
      if (out === 0) continue;
      const along = Math.min(CHUNK_SIZE - 1, Math.max(0, Math.floor(Math.min(place(i, a === 0 ? 2 : 0), place(j, a === 0 ? 2 : 0)) + 1e-4)));
      const side = out > 0 ? CHUNK_SIZE : -1;
      if (a === 0 ? holds(side, layer, along) : holds(along, layer, side)) return a;
    }
    return undefined;
  };
  // Les deux chunks ne se voient pas glisser : l'eau de leur limite ne glisse que le long de celle-ci.
  const column = (i: number): number => Math.round(positions[i * 3]! * GRAIN) * 16384 + Math.round(positions[i * 3 + 2]! * GRAIN);
  const pinned = new Map<number, Set<0 | 2>>();
  for (const [i, j] of alone) {
    const side = fluid.tops[i] !== DRAIN_KEY && (moves(i) || moves(j)) ? limit(i, j) : undefined;
    if (side !== undefined) for (const k of [i, j]) pinned.set(column(k), (pinned.get(column(k)) ?? new Set()).add(side));
  }
  if (pinned.size > 0) for (let i = 0; i < n; i++) if (fluid.tops[i] !== DRAIN_KEY) for (const side of pinned.get(column(i)) ?? []) aSlide[i * 2 + side / 2] = 0;
  // Un coin d'où une chute descend est à angle droit : la surface n'y garde pas le petit écart de l'arrondi qu'elle quitte.
  const square = new Set<number>();
  for (let i = 0; i < n; i++) if (fluid.tops[i]! >= HANG_KEY && fluid.tops[i]! < HANG_STILL_KEY && moves(i)) square.add(column(i));
  for (let i = 0; i < n; i++) if (Math.hypot(aSlide[i * 2]!, aSlide[i * 2 + 1]!) < ROUNDING && fluid.tops[i] !== DRAIN_KEY && square.has(column(i))) aSlide.fill(0, i * 2, i * 2 + 2);
  // Une paroi contre une chute n'a de sens que si sa propre case ne descend pas avec elle.
  const falling = new Set<number>();
  for (let i = 0; i < n; i += 4) if (fluid.normals[i * 3 + 1]! < -0.5 && aTop[i] === 2 && [i, i + 1, i + 2, i + 3].some(moves)) falling.add(fluid.cells[i >> 2]!);
  for (const f of fluid.brief) if (fluid.normals[f * 12 + 1] === 0 && falling.has(fluid.cells[f]!)) fluid.indices.fill(f * 4, f * 6, f * 6 + 6);
  keep();

  // Ceux qui s'écartent de leur place y touchent un bloc, mais pas encore : une paroi provisoire les ferme.
  // Sur une marche, l'eau descend jusqu'au sol de la couche du dessous.
  const lowest = new Map<number, number>();
  for (let i = 0; i < n; i++) lowest.set(fluid.cells[i >> 2]!, Math.min(lowest.get(fluid.cells[i >> 2]!) ?? Infinity, positions[i * 3 + 1]!));
  /** Le bord (i, j), vu d'en haut, tel qu'il part. */
  const span = (i: number, j: number): [number, number] => {
    const from = fluid.tops[i] === DRAIN_KEY ? 1 : 0;
    return [positions[j * 3]! - positions[i * 3]! + from * (aSlide[j * 2]! - aSlide[i * 2]!), positions[j * 3 + 2]! - positions[i * 3 + 2]! + from * (aSlide[j * 2 + 1]! - aSlide[i * 2 + 1]!)];
  };
  /** La case d'à côté, pour un bord posé sur le côté d'une case. */
  const against = (i: number, j: number): readonly [number, number] | undefined => {
    const [mx, mz] = [(positions[i * 3]! + positions[j * 3]!) / 2, (positions[i * 3 + 2]! + positions[j * 3 + 2]!) / 2];
    const cell = fluid.cells[i >> 2]! % 256;
    const [cx, cz] = [(cell % CHUNK_SIZE) + 0.5, Math.floor(cell / CHUNK_SIZE) + 0.5];
    if (Number.isInteger(positions[i * 3]!) && positions[i * 3] === positions[j * 3]) return [mx + (mx > cx ? 0 : -1), Math.floor(mz)];
    if (Number.isInteger(positions[i * 3 + 2]!) && positions[i * 3 + 2] === positions[j * 3 + 2]) return [Math.floor(mx), mz + (mz > cz ? 0 : -1)];
    return undefined;
  };
  /** Vrai si l'eau du chunk voisin prolonge le bord (i, j), depuis la case d'en face ou depuis celle d'à côté, dont l'angle rentrant déborde. */
  const continued = (i: number, j: number): boolean =>
    limit(i, j, (x, y, z) => {
      if (around.wet(x, y, z)) return true;
      if (!around.open(x, y, z)) return false;
      const across = x < 0 || x >= CHUNK_SIZE ? 2 : 0;
      const middle = (positions[i * 3 + across]! + positions[j * 3 + across]!) / 2;
      const step = middle - Math.floor(middle) < 0.5 ? -1 : 1;
      return across === 0 ? around.wet(x + step, y, z) : around.wet(x, y, z + step);
    }) !== undefined;
  const veils: [a: number, b: number, floor: number][] = [];
  for (const [i, j] of alone) {
    if ((!moves(i) && !moves(j)) || (!lone(i) && continued(i, j))) continue;
    const [ex, ez] = span(i, j);
    const length = Math.hypot(ex, ez) || 1;
    const away = (k: number): number => (moves(k) ? Math.abs((aSlide[k * 2]! * ez - aSlide[k * 2 + 1]! * ex) / length) : 0);
    // Une surface qui redescend découvre le bord du bloc où elle s'arrête.
    const drops = (k: number): number => (moves(k) ? aPrev[k]! - positions[k * 3 + 1]! : 0);
    if (Math.max(...(limit(i, j) === undefined ? [away(i), away(j)] : []), drops(i), drops(j)) < 0.01) continue;
    const cell = fluid.cells[i >> 2]!;
    const layer = Math.floor(cell / 256) - (lowest.get(cell)! < Math.floor(cell / 256) - 1 + STILL ? 1 : 0);
    let floor = Math.min(layer, Math.floor(Math.min(positions[i * 3 + 1]!, positions[j * 3 + 1]!, aPrev[i]!, aPrev[j]!) + STILL));
    // Entre deux colonnes d'une chute mince, seul ce qui dépasse est à découvert.
    if (lone(i)) floor = positions[i * 3 + 1]!;
    // Contre la face d'un bloc, elle ne part que du dessus de ce bloc : dessinées au même endroit, les deux se mêleraient.
    const out = against(i, j);
    const top = Math.max(positions[i * 3 + 1]!, positions[j * 3 + 1]!, moves(i) ? aPrev[i]! : 0, moves(j) ? aPrev[j]! : 0);
    if (out && Math.max(away(i), away(j)) < 0.01) while (floor < top && !around.open(out[0], floor, out[1])) floor++;
    if (floor < top - 0.01) veils.push([i, j, floor]);
  }
  for (const f of fluid.brief) if (!hidden(f)) expire(f, fluid, attributes);
  if (veils.length === 0) return { fluid, attributes, rims };

  const faces = veils.length;
  const extend = <T extends Float32Array | Uint32Array | Uint16Array>(old: T, size: number): T => {
    const next = new (old.constructor as new (length: number) => T)(old.length + size);
    next.set(old);
    return next;
  };
  const out: Fluid = {
    ...fluid,
    positions: extend(positions, faces * 12), normals: extend(fluid.normals, faces * 12), colors: extend(fluid.colors, faces * 16), pulls: extend(fluid.pulls, faces * 8), leans: extend(fluid.leans, faces * 8), indices: extend(fluid.indices, faces * 6),
    faceCount: fluid.faceCount + faces, tops: extend(fluid.tops, faces * 4), flows: extend(fluid.flows, faces * 12), traits: extend(fluid.traits, faces * 4),
    sheets: extend(fluid.sheets, faces * 4), full: extend(fluid.full, faces * 4), cells: extend(fluid.cells, faces),
  };
  const more: FluidAttributes = { aPrev: extend(aPrev, faces * 4), aBirth: extend(aBirth, faces * 4), aTop: extend(aTop, faces * 4), aSheet: extend(aSheet, faces * 4), aSlide: extend(aSlide, faces * 8) };
  veils.forEach(([a, b, floor], f) => {
    const first = n + f * 4;
    const [ex, ez] = span(a, b);
    const length = Math.hypot(ex, ez) || 1;
    const normal = [-ez / length, 0, ex / length] as const;
    const shade = 0.8 + 0.1 * normal[2] * Math.abs(normal[2]);
    [a, b, b, a].forEach((from, k) => {
      const to = first + k;
      const head = k < 2;
      out.positions.set([positions[from * 3]!, head ? positions[from * 3 + 1]! : floor, positions[from * 3 + 2]!], to * 3);
      out.normals.set(normal, to * 3);
      out.pulls.copyWithin(to * 2, from * 2, from * 2 + 2);
      if (head) out.leans.copyWithin(to * 2, from * 2, from * 2 + 2);
      out.colors.set([0, 1, 2].map((c) => fluid.colors[from * 4 + c]! * shade), to * 4);
      out.colors[to * 4 + 3] = fluid.colors[from * 4 + 3]!;
      out.tops[to] = -1;
      out.traits[to] = fluid.traits[from]!;
      out.sheets[to] = 1;
      more.aTop[to] = 1;
      more.aPrev[to] = head ? (aTop[from]! > 0 ? aPrev[from]! : positions[from * 3 + 1]!) : floor;
      more.aBirth[to] = aBirth[from]!;
      more.aSheet[to] = aSheet[from]!;
      more.aSlide.set([aSlide[from * 2]!, aSlide[from * 2 + 1]!], to * 2);
    });
    out.indices.set([0, 1, 2, 0, 2, 3].map((k) => first + k), (fluid.faceCount + f) * 6);
    out.cells[fluid.faceCount + f] = fluid.cells[a >> 2]!;
    expire(fluid.faceCount + f, out, more);
  });
  return { fluid: out, attributes: more, rims };
}
