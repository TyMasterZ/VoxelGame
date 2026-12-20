import { CHUNK_SIZE } from "./chunk";
import { dominantUp, type UpIndex, upIndexOf } from "./frames";
import { fbm3 } from "./noise";
import { planetHalf } from "./profile";

/** Une zone de chunks : vide, pleine de roche, ou à générer bloc par bloc. */
export const ChunkKind = { Air: 0, Solid: 1, Mixed: 2 } as const;
export type ChunkKind = (typeof ChunkKind)[keyof typeof ChunkKind];

/** Rayon (en blocs) du noyau de bedrock au centre. */
export const CORE_RADIUS = 3;

/** « Couche » d'un bloc le long d'un axe : 1 pour le bloc contre le centre, jusqu'à H au bord (symétrique). */
const layer = (i: number): number => (i >= 0 ? i + 1 : -i);

/**
 * Géométrie d'une planète cubique centrée sur l'origine : cube de côté 2H (H = demi-côté), couches
 * emboîtées ρ = max(|x|,|y|,|z|). La surface est à ρ = H + h(q), h étant un bruit 3D échantillonné au
 * point projeté sur la face (continu à travers les arêtes). Pure : aucune dépendance au monde.
 */
export class Planet {
  readonly half: number;
  /** Amplitude du relief en blocs : le sol est entre H − amp et H + amp. */
  readonly amp: number;

  constructor(readonly faceChunks: number) {
    this.half = planetHalf(faceChunks);
    this.amp = Math.min(18, Math.floor(this.half / 4));
  }

  /** Couche ρ d'un bloc (1..H) : indice entier, sans demi-bloc. */
  rho(x: number, y: number, z: number): number {
    return Math.max(layer(x), layer(y), layer(z));
  }

  /** Orientation du haut au point continu (x,y,z), avec hystérésis. */
  upAt = (x: number, y: number, z: number, current: UpIndex): UpIndex => dominantUp(x, y, z, current);

  /** Haut local d'un bloc (sans hystérésis : l'axe dominant de son centre). */
  blockUp(x: number, y: number, z: number): UpIndex {
    const lx = layer(x), ly = layer(y), lz = layer(z);
    if (lx >= ly && lx >= lz) return upIndexOf(0, x < 0);
    if (ly >= lz) return upIndexOf(1, y < 0);
    return upIndexOf(2, z < 0);
  }

  /** Point du bloc projeté sur la face du cube de demi-côté H (coordonnées continues). */
  project(x: number, y: number, z: number): [number, number, number] {
    const cx = x + 0.5;
    const cy = y + 0.5;
    const cz = z + 0.5;
    const r = Math.max(Math.abs(cx), Math.abs(cy), Math.abs(cz)) || 1;
    const k = this.half / r;
    return [cx * k, cy * k, cz * k];
  }

  /** Décalage de la surface (−amp..amp) au point projeté q. */
  surfaceOffset(seed: number, q: readonly [number, number, number]): number {
    const n = fbm3(seed, q[0] / 64, q[1] / 64, q[2] / 64, 3);
    return Math.floor(n * (2 * this.amp + 1)) - this.amp;
  }

  /** Point d'apparition : équateur, milieu de la face +Z, sur le sol ; renvoie les pieds du joueur et son haut (+Z). */
  spawn(seed: number): { x: number; y: number; z: number; up: UpIndex } {
    for (let z = this.half + this.amp; z >= 0; z--) {
      if (this.rho(0, 0, z) <= this.half + this.surfaceOffset(seed, this.project(0, 0, z))) return { x: 0.5, y: 0.5, z: z + 1.01, up: upIndexOf(2, false) };
    }
    return { x: 0.5, y: 0.5, z: this.half + this.amp + 2, up: upIndexOf(2, false) };
  }

  /** Latitude en degrés (−90 au pôle sud, 0 à l'équateur, +90 au pôle nord ; pôles = centres des faces ±Y). */
  latitude(q: readonly [number, number, number]): number {
    const len = Math.hypot(q[0], q[1], q[2]) || 1;
    return (Math.asin(q[1] / len) * 180) / Math.PI;
  }

  /** Les trois bornes de ρ d'un chunk : [min, max] des couches de ses blocs. */
  private rhoRange(cx: number, cy: number, cz: number): [number, number] {
    let lo = 0;
    let hi = 0;
    for (const c of [cx, cy, cz]) {
      const a = c * CHUNK_SIZE;
      const b = a + CHUNK_SIZE - 1;
      const la = layer(a);
      const lb = layer(b);
      const crosses = a < 0 && b >= 0;
      lo = Math.max(lo, crosses ? 1 : Math.min(la, lb));
      hi = Math.max(hi, la, lb);
    }
    return [lo, hi];
  }

  /** Classe un chunk d'après les bornes de ρ : vide, plein de roche, ou à générer (noyau et couche de surface). */
  classify(cx: number, cy: number, cz: number): ChunkKind {
    const [lo, hi] = this.rhoRange(cx, cy, cz);
    if (lo > this.half + this.amp) return ChunkKind.Air;
    // Marge : les voisins d'un chunk plein sont eux aussi sous la surface, donc aucune face visible entre eux.
    if (hi < this.half - this.amp - 1 && lo > CORE_RADIUS) return ChunkKind.Solid;
    return ChunkKind.Mixed;
  }
}
