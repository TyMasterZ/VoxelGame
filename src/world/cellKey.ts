import { WORLD_MIN_Y } from "./chunk";

/** Coordonnées horizontales dans [-2^18, 2^18[ (monde ≤ 10 000 chunks de 16 blocs) : clé numérique d'une cellule. */
const B = 1 << 19;
const BIAS = 1 << 18;

export const keyOf = (x: number, y: number, z: number): number => ((y - WORLD_MIN_Y) * B + z + BIAS) * B + x + BIAS;

export const decode = (key: number): [number, number, number] => {
  const rest = Math.floor(key / B);
  return [(key % B) - BIAS, Math.floor(rest / B) + WORLD_MIN_Y, (rest % B) - BIAS];
};

/** Les 4 voisines horizontales. */
export const HORIZONTAL: readonly (readonly [number, number])[] = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
];
