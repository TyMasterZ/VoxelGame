import * as THREE from "three";
import { WATER_TOP } from "../world/mesher";
import { springSurface } from "../world/springs";
import { WATER } from "../world/water/terrain";
import type { World } from "../world/world";
import { SPRING, SPRING_INDICES, SPRING_VERTICES, springRise, SpringTracker, writeSpring, type SpringBuffers, type SpringRead, type SpringVisit } from "./springShape";

const ATTRIBUTES = ["position", "normal", "color"] as const;

/** Résurgence : un seul maillage pour toutes les sources proches, réécrit à chaque image, avec la matière de l'eau (sans shader propre). */
export class SpringBumps {
  private tracker = new SpringTracker();
  private buffers: SpringBuffers = {
    positions: new Float32Array(SPRING.max * SPRING_VERTICES * 3),
    normals: new Float32Array(SPRING.max * SPRING_VERTICES * 3),
    colors: new Float32Array(SPRING.max * SPRING_VERTICES * 4),
  };
  private geometry = new THREE.BufferGeometry();
  private material = new THREE.MeshLambertMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide });
  private mesh = new THREE.Mesh(this.geometry, this.material);
  private rgb: number[];
  private last = 0;

  constructor(
    private scene: THREE.Scene,
    private world: World,
    private source: { readonly springCount: number; eachSpring(visit: SpringVisit): void },
  ) {
    const color = world.registry.fluidDef(WATER)?.color ?? 0;
    this.rgb = [(color >> 16) & 255, (color >> 8) & 255, color & 255].map((c) => Math.pow(c / 255, 2.2));
    for (const [name, array, size] of [["position", this.buffers.positions, 3], ["normal", this.buffers.normals, 3], ["color", this.buffers.colors, 4]] as const)
      this.geometry.setAttribute(name, new THREE.BufferAttribute(array, size).setUsage(THREE.DynamicDrawUsage));
    const indices = new Uint16Array(SPRING.max * SPRING_INDICES.length);
    for (let s = 0; s < SPRING.max; s++) indices.set(SPRING_INDICES.map((i) => i + s * SPRING_VERTICES), s * SPRING_INDICES.length);
    this.geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2; // après l'eau
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  /** À appeler à chaque frame, après le rendu des chunks, avec la position du point de vue. */
  update(ex: number, ey: number, ez: number): void {
    const now = performance.now() / 1000;
    const dt = Math.min(0.1, now - this.last);
    this.last = now;
    if (this.source.springCount === 0) {
      if (this.tracker.active.length > 0) this.tracker.clear();
      this.mesh.visible = false;
      return;
    }
    if (this.tracker.due(now, ex, ey, ez)) {
      // Positions relatives à un point proche du joueur : précision gardée très loin de l'origine.
      this.mesh.position.set(Math.floor(ex), Math.floor(ey), Math.floor(ez));
      this.tracker.refresh(now, ex, ey, ez, (visit) => this.source.eachSpring(visit), this.read);
    }
    this.tracker.step(dt);
    const o = this.mesh.position;
    let n = 0;
    for (const s of this.tracker.active) {
      if (s.strength < 0.005) continue;
      writeSpring(this.buffers, n++, s.wx - o.x, s.height - o.y, s.wz - o.z, s.strength, springRise(now - s.birth), now, s.seed, this.rgb);
    }
    this.mesh.visible = n > 0;
    if (n === 0) return;
    this.geometry.setDrawRange(0, n * SPRING_INDICES.length);
    for (const name of ATTRIBUTES) this.geometry.getAttribute(name).needsUpdate = true;
  }

  private read: SpringRead = (x, y, z) => {
    const fluid = this.world.registry.get(this.world.getBlock(x, y, z)).fluid;
    if (fluid?.fluid !== WATER || !fluid.source || this.natural(x, y, z)) return null;
    return springSurface(y, (cy) => this.level(x, cy, z), WATER_TOP);
  };

  /** Source d'une mer, d'un lac ou d'une rivière, ou posée contre une telle eau : elle ne bouillonne pas. */
  private natural(x: number, y: number, z: number): boolean {
    if (!this.world.wild) return false;
    for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      const fluid = this.world.registry.get(this.world.getBlock(x + dx, y + dy, z + dz)).fluid;
      if (fluid?.fluid === WATER && fluid.source && this.world.untouched(x + dx, y + dy, z + dz)) return true;
    }
    return false;
  }

  private level(x: number, y: number, z: number): number {
    const id = this.world.getBlock(x, y, z);
    const fluid = this.world.registry.get(id).fluid;
    return fluid?.fluid === WATER ? fluid.level : id === 0 || fluid?.level === 0 ? 0 : -1;
  }

  dispose(): void {
    this.scene.remove(this.mesh);
    this.geometry.dispose();
    this.material.dispose();
    this.tracker.clear();
  }
}
