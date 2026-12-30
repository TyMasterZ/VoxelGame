import { CHUNK_VOLUME } from "./chunk";

/** Au-delà de ce nombre de cellules, le journal d'un chunk passe en tableau dense (≤ 8 Kio) : plus compact qu'une table. */
const DENSE_AT = 512;

/**
 * Journal des modifications d'un chunk : cellule (index 0..4095) → id de bloc. Creux (table) tant que peu de
 * cellules sont modifiées, puis dense (id + 1 sur 32 bits ; 0 = non modifiée) pour qu'un chunk très modifié reste borné.
 */
export class EditLog {
  private sparse: Map<number, number> | null = new Map();
  private dense: Uint32Array | null = null;
  private count = 0;

  get size(): number {
    return this.count;
  }

  /** Valeur inscrite pour une cellule, ou undefined si elle n'est pas modifiée. */
  get(index: number): number | undefined {
    if (this.sparse) return this.sparse.get(index);
    const stored = this.dense![index]!;
    return stored === 0 ? undefined : stored - 1;
  }

  /** Inscrit la valeur d'une cellule ; vrai si la cellule n'était pas encore modifiée. */
  set(index: number, id: number): boolean {
    if (this.sparse) {
      const isNew = !this.sparse.has(index);
      this.sparse.set(index, id);
      if (isNew) {
        this.count++;
        if (this.count >= DENSE_AT) this.densify();
      }
      return isNew;
    }
    const d = this.dense!;
    const isNew = d[index] === 0;
    d[index] = id + 1;
    if (isNew) this.count++;
    return isNew;
  }

  *[Symbol.iterator](): Generator<[number, number]> {
    if (this.sparse) {
      yield* this.sparse;
      return;
    }
    const d = this.dense!;
    for (let i = 0; i < CHUNK_VOLUME; i++) if (d[i] !== 0) yield [i, d[i]! - 1];
  }

  private densify(): void {
    const d = new Uint32Array(CHUNK_VOLUME);
    for (const [i, id] of this.sparse!) d[i] = id + 1;
    this.dense = d;
    this.sparse = null;
  }
}
