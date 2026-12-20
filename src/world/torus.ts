import { CHUNK_SIZE } from "./chunk";
import { IDENTITY, type ChunkRef, type Link, type Placement, type Topology } from "./topology";

/**
 * Tore : monde plat carré de `size × size` blocs dont les bords opposés se rejoignent (est ↔ ouest, nord ↔ sud).
 * Coordonnées canoniques x, z ∈ [0, size) ; au-delà, on revient par modulo. Franchir un bord est une simple
 * translation de ±size : jamais de rotation, le regard et la vitesse ne changent pas.
 */
const mod = (a: number, n: number) => ((a % n) + n) % n;

export class Torus implements Topology {
  readonly size: number;
  readonly half: number;
  readonly period: number;
  /** Indice 1 + (kx+1)·3 + (kz+1) pour une copie décalée de (kx·size, kz·size) ; (0,0) est IDENTITY. */
  private placements: Placement[] = [IDENTITY];

  constructor(readonly faceChunks: number) {
    this.size = faceChunks * CHUNK_SIZE;
    this.half = this.size / 2;
    this.period = this.size;
    for (let kx = -1; kx <= 1; kx++) {
      for (let kz = -1; kz <= 1; kz++) {
        this.placements.push({ id: 1 + (kx + 1) * 3 + (kz + 1), m00: 1, m01: 0, m10: 0, m11: 1, tx: kx * this.size, tz: kz * this.size });
      }
    }
  }

  canonical(x: number, z: number, out: { x: number; z: number }): boolean {
    out.x = mod(x, this.size);
    out.z = mod(z, this.size);
    return true;
  }

  chunk(ccx: number, ccz: number): ChunkRef | null {
    const n = this.faceChunks;
    const kx = Math.floor(ccx / n);
    const kz = Math.floor(ccz / n);
    const cx = ccx - kx * n;
    const cz = ccz - kz * n;
    if (kx === 0 && kz === 0) return { cx, cz, place: IDENTITY };
    return { cx, cz, place: this.placements[1 + (kx + 1) * 3 + (kz + 1)]! };
  }

  placement(id: number): Placement {
    return this.placements[id]!;
  }

  exit(x: number, z: number): { x: number; z: number; link: Link } | null {
    const S = this.size;
    if (x >= 0 && x < S && z >= 0 && z < S) return null;
    const nx = mod(x, S);
    const nz = mod(z, S);
    return { x: nx, z: nz, link: { to: 0, m00: 1, m01: 0, m10: 0, m11: 1, tx: nx - x, tz: nz - z } };
  }
}
