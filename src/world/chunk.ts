export const CHUNK_SIZE = 16;
export const CHUNK_VOLUME = CHUNK_SIZE * CHUNK_SIZE * CHUNK_SIZE;
/** Fond du monde : la bedrock occupe y = WORLD_MIN_Y. */
export const WORLD_MIN_Y = -256;
/** Plafond du monde (exclu) : on ne peut ni aller ni construire à y ≥ WORLD_MAX_Y. Soit 32 chunks cubiques empilés. */
export const WORLD_MAX_Y = 256;
/** Plafond du relief généré, en blocs : au-dessus, le générateur ne produit que de l'air (le joueur peut y construire). */
export const FLAT_HEIGHT = 64;

/** Index linéaire d'un bloc local (x, y, z dans [0,16)). */
export function blockIndex(x: number, y: number, z: number): number {
  return (y * CHUNK_SIZE + z) * CHUNK_SIZE + x;
}

export function chunkKey(cx: number, cy: number, cz: number): string {
  return `${cx},${cy},${cz}`;
}

/**
 * Cube de 16×16×16 blocs ; (cx, cy, cz) sont ses coordonnées dans la grille de chunks.
 *
 * Les cellules stockent des indices dans une palette locale (indice → id de bloc global). Les ids globaux sont des
 * entiers sans borne ; un chunk n'a que 4096 cellules, donc au plus 4096 ids distincts utiles et les indices tiennent
 * toujours sur 16 bits. Tableau d'octets tant que la palette a ≤ 256 entrées (cas courant), promu en 16 bits ensuite ;
 * la palette est recompactée (ids réellement présents) avant de dépasser 4096 entrées.
 */
export class Chunk {
  private indices: Uint8Array | Uint16Array = new Uint8Array(CHUNK_VOLUME);
  private palette: number[] = [0];
  private lookup = new Map<number, number>([[0, 0]]);

  constructor(
    readonly cx: number,
    readonly cy: number,
    readonly cz: number,
  ) {}

  get(x: number, y: number, z: number): number {
    return this.palette[this.indices[blockIndex(x, y, z)]!]!;
  }

  set(x: number, y: number, z: number, id: number): void {
    this.setIndex(blockIndex(x, y, z), id);
  }

  getIndex(i: number): number {
    return this.palette[this.indices[i]!]!;
  }

  setIndex(i: number, id: number): void {
    let p = this.lookup.get(id);
    if (p === undefined) {
      if (this.palette.length >= MAX_PALETTE) this.compact();
      p = this.palette.length;
      this.palette.push(id);
      this.lookup.set(id, p);
      if (p === 256 && this.indices instanceof Uint8Array) this.indices = Uint16Array.from(this.indices);
    }
    this.indices[i] = p;
  }

  /** Faux si aucun de ces blocs n'est dans le chunk ; vrai s'ils y sont, ou y ont été. */
  mayHold(ids: ReadonlySet<number>): boolean {
    return this.palette.some((id) => ids.has(id));
  }

  /** Taille de la palette (tests, diagnostic). */
  get paletteSize(): number {
    return this.palette.length;
  }

  /** True tant que les indices tiennent sur un octet. */
  get compactStorage(): boolean {
    return this.indices instanceof Uint8Array;
  }

  /** Reconstruit la palette avec les seuls ids présents (l'air garde l'indice 0). */
  private compact(): void {
    const palette: number[] = [0];
    const lookup = new Map<number, number>([[0, 0]]);
    const next = new Uint16Array(CHUNK_VOLUME);
    for (let i = 0; i < CHUNK_VOLUME; i++) {
      const id = this.palette[this.indices[i]!]!;
      let p = lookup.get(id);
      if (p === undefined) {
        p = palette.length;
        palette.push(id);
        lookup.set(id, p);
      }
      next[i] = p;
    }
    this.palette = palette;
    this.lookup = lookup;
    this.indices = palette.length <= 256 ? Uint8Array.from(next) : next;
  }
}

/** Une palette ne dépasse jamais ce nombre d'entrées : elle est recompactée avant (≤ 4096 ids distincts dans 4096 cellules). */
const MAX_PALETTE = CHUNK_VOLUME;
