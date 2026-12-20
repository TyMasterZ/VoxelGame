import * as THREE from "three";
import { CHUNK_SIZE, chunkKey } from "../world/chunk";
import { meshChunk } from "../world/mesher";
import type { World } from "../world/world";

export interface ChunkRendererOptions {
  /** Rayon de chargement en chunks. */
  viewDistance: number;
  /** Nombre maximal de chunks (re)maillés par frame. */
  meshBudget: number;
  /** Temps maximal (ms) consacré au maillage par frame ; au moins un chunk est toujours traité. */
  meshBudgetMs?: number;
  /** Atlas de textures ; sans lui les faces gardent leurs couleurs unies. */
  atlas?: THREE.Texture;
}

/** Un chunk traité : son maillage, ou `null` s'il n'a aucune face visible (air, roche pleine). */
interface Entry {
  cx: number;
  cy: number;
  cz: number;
  mesh: THREE.Mesh | null;
}

export class ChunkRenderer {
  private entries = new Map<string, Entry>();
  private material: THREE.MeshLambertMaterial;
  private remesh = new Set<string>();

  constructor(
    private scene: THREE.Scene,
    private world: World,
    private options: ChunkRendererOptions = { viewDistance: 7, meshBudget: 2 },
  ) {
    this.material = new THREE.MeshLambertMaterial({ vertexColors: true, map: options.atlas ?? null });
  }

  /** Nombre de chunks qui ont un maillage affiché. */
  get loadedMeshes(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.mesh) n++;
    return n;
  }

  get viewDistance(): number {
    return this.options.viewDistance;
  }

  setViewDistance(chunks: number): void {
    this.options.viewDistance = Math.max(2, Math.min(16, Math.round(chunks)));
  }

  /** À appeler à chaque frame avec la position du point de vue (coordonnées monde). */
  update(px: number, py: number, pz: number): void {
    const pcx = Math.floor(px / CHUNK_SIZE);
    const pcy = Math.floor(py / CHUNK_SIZE);
    const pcz = Math.floor(pz / CHUNK_SIZE);
    const vd = this.options.viewDistance;
    // Un monde borné en hauteur (dalle) charge des colonnes entières ; sans bornes, une sphère autour du joueur.
    const bounded = Number.isFinite(this.world.yMin) && Number.isFinite(this.world.yMax);
    const distance = (dx: number, dy: number, dz: number) => (bounded ? Math.hypot(dx, dz) : Math.hypot(dx, dy, dz));

    for (const key of this.world.takeDirty()) this.remesh.add(key);

    // Décharge ce qui est trop loin (marge de 1 pour éviter les va-et-vient).
    for (const [key, e] of this.entries) {
      if (distance(e.cx - pcx, e.cy - pcy, e.cz - pcz) > vd + 1) {
        this.dispose(key, e);
        this.world.unloadChunk(e.cx, e.cy, e.cz);
        this.remesh.delete(key);
      }
    }

    // File des chunks à (re)mailler, les plus proches d'abord ; les dirty visibles en priorité.
    const minCy = bounded ? Math.floor(this.world.yMin / CHUNK_SIZE) : pcy - vd;
    const maxCy = bounded ? Math.ceil(this.world.yMax / CHUNK_SIZE) - 1 : pcy + vd;
    const queue: { cx: number; cy: number; cz: number; key: string; score: number }[] = [];
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let dz = -vd; dz <= vd; dz++) {
        for (let dx = -vd; dx <= vd; dx++) {
          const dist = distance(dx, cy - pcy, dz);
          if (dist > vd) continue;
          const cx = pcx + dx;
          const cz = pcz + dz;
          const key = chunkKey(cx, cy, cz);
          const dirty = this.remesh.has(key);
          if (this.entries.has(key) && !dirty) continue;
          queue.push({ cx, cy, cz, key, score: dirty ? dist - 1000 : dist });
        }
      }
    }
    queue.sort((a, b) => a.score - b.score);

    const start = performance.now();
    const maxMs = this.options.meshBudgetMs ?? Infinity;
    let built = 0;
    for (const { cx, cy, cz, key } of queue) {
      if (built >= this.options.meshBudget || (built > 0 && performance.now() - start > maxMs)) break;
      this.build(cx, cy, cz, key);
      this.remesh.delete(key);
      built++;
    }
  }

  private build(cx: number, cy: number, cz: number, key: string): void {
    // Chunk vide ou enfoui dans la roche, que rien n'a touché : aucune face visible, inutile de le générer.
    const kind = this.world.classifyChunk?.(cx, cy, cz) ?? 2;
    if (kind !== 2 && !this.world.editedNear(cx, cy, cz)) {
      const old = this.entries.get(key);
      if (old) this.dispose(key, old);
      this.entries.set(key, { cx, cy, cz, mesh: null });
      return;
    }
    const data = meshChunk(this.world, this.world.getChunk(cx, cy, cz));
    const old = this.entries.get(key);
    if (old) this.dispose(key, old);
    if (data.faceCount === 0) {
      this.entries.set(key, { cx, cy, cz, mesh: null });
      return;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(data.normals, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(data.colors, 3));
    geometry.setAttribute("uv", new THREE.BufferAttribute(data.uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
    geometry.computeBoundingSphere();

    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.position.set(cx * CHUNK_SIZE, cy * CHUNK_SIZE, cz * CHUNK_SIZE);
    this.scene.add(mesh);
    this.entries.set(key, { cx, cy, cz, mesh });
  }

  private dispose(key: string, e: Entry): void {
    if (e.mesh) {
      this.scene.remove(e.mesh);
      e.mesh.geometry.dispose();
    }
    this.entries.delete(key);
  }
}
