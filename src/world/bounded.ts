import { CHUNK_SIZE } from "./chunk";
import { IDENTITY, type ChunkRef, type Link, type Placement, type Topology } from "./topology";

/**
 * Monde plat borné : carré de `size × size` blocs, entouré d'un mur invisible infranchissable (au-delà, `World`
 * renvoie le bloc barrière : solide pour la physique, jamais visé ni dessiné).
 */
export class Bounded implements Topology {
  readonly size: number;
  readonly half: number;
  readonly period = 0;

  constructor(readonly faceChunks: number) {
    this.size = faceChunks * CHUNK_SIZE;
    this.half = this.size / 2;
  }

  canonical(x: number, z: number, out: { x: number; z: number }): boolean {
    out.x = x;
    out.z = z;
    return x >= 0 && x < this.size && z >= 0 && z < this.size;
  }

  chunk(ccx: number, ccz: number): ChunkRef | null {
    const n = this.faceChunks;
    return ccx >= 0 && ccx < n && ccz >= 0 && ccz < n ? { cx: ccx, cz: ccz, place: IDENTITY } : null;
  }

  placement(): Placement {
    return IDENTITY;
  }

  exit(): { x: number; z: number; link: Link } | null {
    return null;
  }
}
