export const CHUNK_SIZE = 16;
export const CHUNK_HEIGHT = 64;
export const CHUNK_VOLUME = CHUNK_SIZE * CHUNK_HEIGHT * CHUNK_SIZE;

/** Index linéaire d'un bloc local (x,z dans [0,16), y dans [0,64)). */
export function blockIndex(x: number, y: number, z: number): number {
  return (y * CHUNK_SIZE + z) * CHUNK_SIZE + x;
}

export function chunkKey(cx: number, cz: number): string {
  return `${cx},${cz}`;
}

export class Chunk {
  readonly data = new Uint8Array(CHUNK_VOLUME);
  constructor(
    readonly cx: number,
    readonly cz: number,
  ) {}

  get(x: number, y: number, z: number): number {
    return this.data[blockIndex(x, y, z)]!;
  }

  set(x: number, y: number, z: number, id: number): void {
    this.data[blockIndex(x, y, z)] = id;
  }
}
