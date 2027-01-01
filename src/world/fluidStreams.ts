/**
 * Chutes minces d'une nappe : une chute de deux blocs ou plus a l'épaisseur de son volume (voir `falls.ts`), plaquée contre la paroi d'où elle
 * tombe. Elle est maillée à part de l'eau : un corps fermé, du bord jusqu'au sol, qui traverse la flaque de son pied. L'eau, elle, est maillée sans la
 * chute. Ce module dit quelles cases en font partie, ce que voit chacun des deux maillages, et où va chaque coin de la chute.
 */
import { AIR, FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { CHUNK_SIZE } from "./chunk";
import { type Fall, fallLevel, fallSides, fallThickness, FULL_FALL } from "./falls";

/** Déplacement (x, z) d'un point d'une chute vers sa paroi. */
export type Pull = readonly [x: number, z: number];
export const NO_PULL: Pull = [0, 0];

type Read = (x: number, y: number, z: number) => number;
/** Rôle d'une case : le bord d'où l'eau tombe, ce qu'il en reste une fois à sec (plus dessiné), la chute, son pied sur un sol, ou l'eau où elle plonge. */
type Role = "bord" | "reste" | "chute" | "pied" | "plongeon";

export interface Streams {
  /** Bloc vu par le maillage de l'eau : sans les chutes minces. */
  calm: Read;
  /** Bloc vu par le maillage des chutes minces : pas d'autre eau. */
  thin: Read;
  /** Vrai pour le bord d'une chute mince, dessiné avec l'eau. */
  lip(x: number, y: number, z: number): boolean;
  /** Vrai si la chute mince passe par la case, sous son bord. */
  passes(x: number, y: number, z: number): boolean;
  /** Vrai pour une chute pleine. */
  full(x: number, y: number, z: number): boolean;
  /** Vrai si une chute mince ou son bord touche le coin (x, z) dans la couche y. */
  touches(x: number, y: number, z: number): boolean;
  /** Où va le coin (x, z) au plafond de la couche y - 1. */
  pull(x: number, y: number, z: number): Pull;
}

const SIDES = [[-1, 0], [1, 0], [0, -1], [0, 1]] as const;
/** Première couche dont les chutes sont inconnues (deux chunks plus haut) : une chute qui la touche continue au-dessus. */
const UNKNOWN = 2 * CHUNK_SIZE;

/** Cases retenues par `remembered` de chaque côté du chunk. */
const AROUND = 8;
const WIDTH = CHUNK_SIZE + 2 * AROUND;

/** La même lecture, faite une seule fois par case près du chunk : les mailleurs relisent beaucoup les mêmes. */
function remembered(read: Read): Read {
  const known = new Int32Array(WIDTH ** 3).fill(-1);
  return (x, y, z) => {
    const [a, b, c] = [x + AROUND, y + AROUND, z + AROUND];
    if (a < 0 || a >= WIDTH || b < 0 || b >= WIDTH || c < 0 || c >= WIDTH) return read(x, y, z);
    const i = (b * WIDTH + c) * WIDTH + a;
    const id = known[i]!;
    return id === -1 ? (known[i] = read(x, y, z)) : id;
  };
}

/** `fallAt` : volume de la chute qui passe par une case, 0 si elle est pleine ou inconnue. Coordonnées du chunk, voisins compris. */
export function createStreams(registry: BlockRegistry, blockAt: Read, fallAt: (x: number, y: number, z: number) => Fall): Streams {
  const waterAt = (x: number, y: number, z: number) => {
    const f = registry.get(blockAt(x, y, z)).fluid;
    return f && f.level > 0 && registry.fluidDef(f.fluid)?.sheet ? f : undefined;
  };
  const same = (x: number, y: number, z: number, fluid: string): boolean => waterAt(x, y, z)?.fluid === fluid;
  const vacant = (x: number, y: number, z: number): boolean => {
    const id = blockAt(x, y, z);
    const f = registry.get(id).fluid;
    return id === AIR || (f !== undefined && f.level === 0);
  };
  const posed = (x: number, y: number, z: number): boolean => {
    const id = blockAt(x, y - 1, z);
    return id !== AIR && registry.get(id).fluid === undefined;
  };
  const keyOf = (x: number, y: number, z: number): number => ((y + 64) * 256 + z + 64) * 256 + x + 64;

  const roles = new Map<number, { role: Role; fall: Fall } | null>();
  const roleOf = (x: number, y: number, z: number): { role: Role; fall: Fall } | null => {
    const key = keyOf(x, y, z);
    let known = roles.get(key);
    if (known === undefined) roles.set(key, (known = readRole(x, y, z)));
    return known;
  };
  const readRole = (x: number, y: number, z: number): { role: Role; fall: Fall } | null => {
    const here = waterAt(x, y, z);
    if (!here) return null;
    const own = here.source ? 0 : fallAt(x, y, z);
    if (y + 1 >= UNKNOWN || !same(x, y + 1, z, here.fluid)) {
      if (own === 0 || posed(x, y, z)) return null;
      // Le haut d'une chute coupée est plein ; un bord ne l'est pas.
      if (here.level === FLUID_LEVELS) return { role: "chute", fall: own };
      const under = waterAt(x, y - 1, z);
      // Un seul bloc plus bas, l'eau suit une pente.
      if (posed(x, y - 1, z) || (under ? under.source || under.fluid !== here.fluid || pooled(x, y - 1, z, here.fluid) : !vacant(x, y - 1, z))) return null;
      return { role: SIDES.some(([dx, dz]) => registry.get(blockAt(x + dx, y, z + dz)).fluid?.fluid === here.fluid && posed(x + dx, y, z + dz)) ? "bord" : "reste", fall: own };
    }
    const above = roleOf(x, y + 1, z);
    if (!above || above.role === "pied" || above.role === "plongeon") return null;
    const { fall } = above;
    if (here.source || pooled(x, y, z, here.fluid)) return { role: "plongeon", fall };
    return { role: posed(x, y, z) ? "pied" : "chute", fall };
  };
  /** Vrai pour une case à côté de la surface d'une eau profonde : la chute y plonge. Une eau qui descend elle-même, d'un ou plusieurs blocs, n'en est pas une. */
  const pooled = (x: number, y: number, z: number, fluid: string): boolean =>
    !posed(x, y, z) && SIDES.some(([dx, dz]) => same(x + dx, y, z + dz, fluid) && !same(x + dx, y + 1, z + dz, fluid) && !posed(x + dx, y, z + dz) && same(x + dx, y - 1, z + dz, fluid) && fallAt(x + dx, y, z + dz) === 0);

  const lip = (x: number, y: number, z: number): boolean => roleOf(x, y, z)?.role === "bord";
  const passes = (x: number, y: number, z: number): boolean => {
    const role = roleOf(x, y, z)?.role;
    return role !== undefined && role !== "bord" && role !== "reste";
  };
  const full = (x: number, y: number, z: number): boolean => {
    const here = waterAt(x, y, z);
    return here !== undefined && !here.source && here.level === FLUID_LEVELS && roleOf(x, y, z) === null && same(x, y + 1, z, here.fluid) && !pooled(x, y, z, here.fluid);
  };

  const calm = (x: number, y: number, z: number): number => {
    const id = blockAt(x, y, z);
    const here = waterAt(x, y, z);
    if (!here || here.source) return id;
    const role = roleOf(x, y, z);
    if (here.level < FLUID_LEVELS && role?.role !== "reste") return id;
    if (role?.role === "chute" || role?.role === "reste") return AIR;
    const fall = role?.role === "pied" ? role.fall : role === null && posed(x, y, z) && !same(x, y + 1, z, here.fluid) ? fallAt(x, y, z) : 0;
    if (fall === 0) return id;
    // Le pied n'est pas plus haut que la chute, ni que l'eau qui l'entoure.
    const around = SIDES.map(([dx, dz]) => (passes(x + dx, y, z + dz) ? 0 : (waterAt(x + dx, y, z + dz)?.fluid === here.fluid ? waterAt(x + dx, y, z + dz)!.level : 0)));
    return registry.fluidBlock(here.fluid, Math.min(FULL_FALL, Math.max(fallLevel(fall), ...around)));
  };
  const thin = (x: number, y: number, z: number): number => {
    const id = blockAt(x, y, z);
    const f = registry.get(id).fluid;
    if (!f) return id;
    const role = roleOf(x, y, z);
    return role && role.role !== "reste" ? registry.fluidBlock(f.fluid, FLUID_LEVELS) : AIR;
  };

  /** Rôle d'une case de chute mince dessinée. */
  const drawn = (x: number, y: number, z: number) => {
    const role = roleOf(x, y, z);
    return role?.role === "reste" ? null : role;
  };

  const touches = (x: number, y: number, z: number): boolean => [0, 1, 2, 3].some((k) => drawn(x - (k & 1), y, z - (k >> 1)) !== null);

  const pulls = new Map<number, Pull>();
  const pull = (x: number, y: number, z: number): Pull => {
    const key = keyOf(x, y, z);
    let known = pulls.get(key);
    if (!known) pulls.set(key, (known = readPull(x, y, z)));
    return known;
  };
  const readPull = (x: number, y: number, z: number): Pull => {
    /** Largeur que veulent les chutes qui touchent ce point, et leur nombre, vers -x, +x, -z et +z. */
    const wants = [0, 0, 0, 0];
    const askers = [0, 0, 0, 0];
    const parts: [k: number, layer: number][] = [];
    let lips = false;
    let ledge = false;
    for (let k = 0; k < 4; k++) for (const layer of [y - 1, y]) {
      const [cx, cz] = [x - (k & 1), z - (k >> 1)];
      const part = drawn(cx, layer, cz);
      if (!part) {
        // Une chute pleine garde sa place, et l'eau d'où part la chute aussi.
        if (full(cx, layer, cz)) return NO_PULL;
        if (layer === y && waterAt(cx, layer, cz) && !roleOf(cx, layer, cz)) ledge = true;
        continue;
      }
      if (part.role === "bord" && layer === y) lips = true;
      parts.push([k, layer]);
      const t = fallThickness(part.fall);
      for (const axis of [0, 1]) {
        // Le côté du point vu de la case : 0 vers x - 1 ou z - 1, 1 vers x + 1 ou z + 1.
        const side = axis === 0 ? k & 1 : k >> 1;
        const fed = (fallSides(part.fall) >> (2 * axis)) & 3;
        if (fed === 0) continue;
        // Alimentée des deux côtés, elle se resserre au milieu ; d'un seul, elle tient à sa paroi.
        if (fed === 1 << side) return NO_PULL;
        const to = 2 * axis + 1 - side;
        wants[to]! += fed === 3 ? (1 + t) / 2 : t;
        askers[to]!++;
      }
    }
    if (lips && ledge) return NO_PULL;
    const move = [0, 1].map((axis) => {
      const [less, more] = [askers[2 * axis]!, askers[2 * axis + 1]!];
      if (less > 0 === more > 0) return 0;
      return less > 0 ? wants[2 * axis]! / less - 1 : 1 - wants[2 * axis + 1]! / more;
    }) as [number, number];
    // Une face contre un bloc n'est pas dessinée : l'eau ne s'en écarte pas.
    for (const [k, layer] of parts) for (const [axis, across] of [k ^ 1, k ^ 2].entries()) {
      const [ox, oz] = [x - (across & 1), z - (across >> 1)];
      if (move[axis] !== 0 && !vacant(ox, layer, oz) && !waterAt(ox, layer, oz)) return NO_PULL;
    }
    return move;
  };

  return { calm: remembered(calm), thin: remembered(thin), lip, passes, full, touches, pull };
}
