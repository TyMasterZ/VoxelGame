import { CHUNK_SIZE } from "./chunk";

/** Nombre maximal de chunks distincts qu'un flux de modifications non fiable (accueil d'un hôte, sauvegarde importée) peut faire créer. */
export const MAX_EDIT_CHUNKS = 4096;

/** Borne la mémoire : 200 000 modifications aux quatre coins du monde créeraient autant de chunks. */
export class ChunkBudget {
  private seen = new Set<string>();

  constructor(private max = MAX_EDIT_CHUNKS) {}

  /** Vrai si une modification en (x, y, z) reste dans le budget (et l'y inscrit). */
  allows(x: number, y: number, z: number): boolean {
    const key = `${Math.floor(x / CHUNK_SIZE)},${Math.floor(y / CHUNK_SIZE)},${Math.floor(z / CHUNK_SIZE)}`;
    if (this.seen.has(key)) return true;
    if (this.seen.size >= this.max) return false;
    this.seen.add(key);
    return true;
  }
}
