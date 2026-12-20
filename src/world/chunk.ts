export const CHUNK_SIZE = 16;
export const CHUNK_VOLUME = CHUNK_SIZE * CHUNK_SIZE * CHUNK_SIZE;
/** Hauteur du monde plat, en blocs : y ∈ [0, 64[ (soit 4 chunks cubiques empilés). */
export const FLAT_HEIGHT = 64;

/** Index linéaire d'un bloc local (x, y, z dans [0,16)). */
export function blockIndex(x: number, y: number, z: number): number {
  return (y * CHUNK_SIZE + z) * CHUNK_SIZE + x;
}

export function chunkKey(cx: number, cy: number, cz: number): string {
  return `${cx},${cy},${cz}`;
}

/** Cube de 16×16×16 blocs ; (cx, cy, cz) sont ses coordonnées dans la grille de chunks. */
export class Chunk {
  readonly data = new Uint8Array(CHUNK_VOLUME);
  constructor(
    readonly cx: number,
    readonly cy: number,
    readonly cz: number,
  ) {}

  get(x: number, y: number, z: number): number {
    return this.data[blockIndex(x, y, z)]!;
  }

  set(x: number, y: number, z: number, id: number): void {
    this.data[blockIndex(x, y, z)] = id;
  }
}
