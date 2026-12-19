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

export class ChunkRenderer {
  private meshes = new Map<string, THREE.Mesh>();
  private material: THREE.MeshLambertMaterial;
  private remesh = new Set<string>();

  constructor(
    private scene: THREE.Scene,
    private world: World,
    private options: ChunkRendererOptions = { viewDistance: 7, meshBudget: 2 },
  ) {
    this.material = new THREE.MeshLambertMaterial({ vertexColors: true, map: options.atlas ?? null });
  }

  get loadedMeshes(): number {
    return this.meshes.size;
  }

  get viewDistance(): number {
    return this.options.viewDistance;
  }

  setViewDistance(chunks: number): void {
    this.options.viewDistance = Math.max(2, Math.min(16, Math.round(chunks)));
  }

  /** À appeler à chaque frame avec la position du point de vue (coordonnées monde). */
  update(px: number, pz: number): void {
    const pcx = Math.floor(px / CHUNK_SIZE);
    const pcz = Math.floor(pz / CHUNK_SIZE);
    const vd = this.options.viewDistance;

    for (const key of this.world.takeDirty()) this.remesh.add(key);

    // Décharge ce qui est trop loin (marge de 1 pour éviter les va-et-vient).
    for (const [key, mesh] of this.meshes) {
      const { cx, cz } = mesh.userData as { cx: number; cz: number };
      if (Math.hypot(cx - pcx, cz - pcz) > vd + 1) {
        this.disposeMesh(key, mesh);
        this.world.unloadChunk(cx, cz);
        this.remesh.delete(key);
      }
    }

    // File des chunks à (re)mailler, les plus proches d'abord ; les dirty visibles en priorité.
    const queue: { cx: number; cz: number; key: string; score: number }[] = [];
    for (let dz = -vd; dz <= vd; dz++) {
      for (let dx = -vd; dx <= vd; dx++) {
        const dist = Math.hypot(dx, dz);
        if (dist > vd) continue;
        const cx = pcx + dx;
        const cz = pcz + dz;
        const key = chunkKey(cx, cz);
        const dirty = this.remesh.has(key);
        if (this.meshes.has(key) && !dirty) continue;
        queue.push({ cx, cz, key, score: dirty ? dist - 1000 : dist });
      }
    }
    queue.sort((a, b) => a.score - b.score);

    const start = performance.now();
    const maxMs = this.options.meshBudgetMs ?? Infinity;
    let built = 0;
    for (const { cx, cz, key } of queue) {
      if (built >= this.options.meshBudget || (built > 0 && performance.now() - start > maxMs)) break;
      this.buildMesh(cx, cz, key);
      this.remesh.delete(key);
      built++;
    }
  }

  private buildMesh(cx: number, cz: number, key: string): void {
    const data = meshChunk(this.world, this.world.getChunk(cx, cz));
    const old = this.meshes.get(key);
    if (old) this.disposeMesh(key, old);
    if (data.faceCount === 0) return;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(data.normals, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(data.colors, 3));
    geometry.setAttribute("uv", new THREE.BufferAttribute(data.uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
    geometry.computeBoundingSphere();

    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.position.set(cx * CHUNK_SIZE, 0, cz * CHUNK_SIZE);
    mesh.userData = { cx, cz };
    this.scene.add(mesh);
    this.meshes.set(key, mesh);
  }

  private disposeMesh(key: string, mesh: THREE.Mesh): void {
    this.scene.remove(mesh);
    mesh.geometry.dispose();
    this.meshes.delete(key);
  }
}
