import type { BlockDef } from "../world/blocks";
import type { World } from "../world/world";

export interface RayHit {
  /** Bloc touché. */
  x: number;
  y: number;
  z: number;
  /** Normale de la face touchée (0,0,0 si le rayon démarre dans le bloc). */
  nx: number;
  ny: number;
  nz: number;
  distance: number;
}

/** Lancer de rayon voxel (DDA d'Amanatides & Woo) jusqu'au premier bloc solide. */
export function raycast(
  world: World,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDistance: number,
  /** Blocs qui arrêtent le rayon : par défaut les solides (l'éditeur vise aussi les fluides). */
  stops: (def: BlockDef) => boolean = (def) => def.solid,
): RayHit | null {
  const len = Math.hypot(dx, dy, dz);
  if (len === 0) return null;
  dx /= len;
  dy /= len;
  dz /= len;

  let x = Math.floor(ox);
  let y = Math.floor(oy);
  let z = Math.floor(oz);
  const stepX = Math.sign(dx);
  const stepY = Math.sign(dy);
  const stepZ = Math.sign(dz);
  const deltaX = dx === 0 ? Infinity : Math.abs(1 / dx);
  const deltaY = dy === 0 ? Infinity : Math.abs(1 / dy);
  const deltaZ = dz === 0 ? Infinity : Math.abs(1 / dz);
  let maxX = dx === 0 ? Infinity : (dx > 0 ? x + 1 - ox : ox - x) * deltaX;
  let maxY = dy === 0 ? Infinity : (dy > 0 ? y + 1 - oy : oy - y) * deltaY;
  let maxZ = dz === 0 ? Infinity : (dz > 0 ? z + 1 - oz : oz - z) * deltaZ;

  let nx = 0;
  let ny = 0;
  let nz = 0;
  let t = 0;
  const registry = world.registry;

  for (;;) {
    const def = registry.get(world.getBlock(x, y, z));
    if (stops(def) && !def.barrier) {
      return { x, y, z, nx, ny, nz, distance: t };
    }
    if (maxX <= maxY && maxX <= maxZ) {
      t = maxX;
      maxX += deltaX;
      x += stepX;
      nx = -stepX;
      ny = nz = 0;
    } else if (maxY <= maxZ) {
      t = maxY;
      maxY += deltaY;
      y += stepY;
      ny = -stepY;
      nx = nz = 0;
    } else {
      t = maxZ;
      maxZ += deltaZ;
      z += stepZ;
      nz = -stepZ;
      nx = ny = 0;
    }
    if (t > maxDistance) return null;
  }
}
