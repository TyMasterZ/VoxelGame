import * as THREE from "three";
import type { BlockRegistry } from "../world/blocks";
import type { Vec3 } from "../world/testMap";
import { type Box, type Clip, type Face, sizeOf } from "./model";

/** Caméra qui tourne autour d'un point visé. */
export class OrbitCamera {
  target = new THREE.Vector3();
  yaw = 0.7;
  pitch = 0.65;
  distance = 38;

  constructor(readonly camera: THREE.PerspectiveCamera) {
    camera.far = 700;
    camera.updateProjectionMatrix();
  }

  place(): void {
    const c = Math.cos(this.pitch);
    this.camera.position.set(Math.sin(this.yaw) * c, Math.sin(this.pitch), Math.cos(this.yaw) * c).multiplyScalar(this.distance).add(this.target);
    this.camera.lookAt(this.target);
    this.camera.updateMatrixWorld();
  }

  turn(dx: number, dy: number): void {
    this.yaw -= dx * 0.006;
    this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch + dy * 0.006));
  }

  /** Déplace le point visé : droite, haut, avant (à plat), en blocs. */
  walk(right: number, up: number, forward: number): void {
    const s = Math.sin(this.yaw);
    const c = Math.cos(this.yaw);
    this.target.x += right * c - forward * s;
    this.target.z += -right * s - forward * c;
    this.target.y += up;
  }

  /** Fait glisser la vue dans le plan de l'écran, de `dx`, `dy` pixels. */
  pan(dx: number, dy: number): void {
    const k = (2 * this.distance * Math.tan((this.camera.fov * Math.PI) / 360)) / window.innerHeight;
    const m = this.camera.matrixWorld.elements;
    this.target.x += (-dx * m[0]! + dy * m[4]!) * k;
    this.target.y += (-dx * m[1]! + dy * m[5]!) * k;
    this.target.z += (-dx * m[2]! + dy * m[6]!) * k;
  }

  /** Zoom vers `at` (le point sous la souris reste en place). */
  zoom(factor: number, at: THREE.Vector3 | null): void {
    const next = Math.max(3, Math.min(160, this.distance * factor));
    if (at) this.target.lerp(at, 1 - next / this.distance);
    this.distance = next;
  }
}

const UNIT = new THREE.BoxGeometry(1, 1, 1);
const EDGES = new THREE.EdgesGeometry(UNIT);

/** Boîte translucide à arêtes, posée sur des cellules. */
export class BoxMark {
  private group = new THREE.Group();
  private face: THREE.MeshBasicMaterial;
  private line: THREE.LineBasicMaterial;

  constructor(scene: THREE.Scene, opacity: number, color = 0xffffff) {
    this.face = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
    this.line = new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true });
    const mesh = new THREE.Mesh(UNIT, this.face);
    const edges = new THREE.LineSegments(EDGES, this.line);
    mesh.renderOrder = 2;
    edges.renderOrder = 3;
    this.group.add(mesh, edges);
    this.group.visible = false;
    scene.add(this.group);
  }

  show(box: Box | null, offset: Vec3, face?: number, line?: number): void {
    this.group.visible = box !== null;
    if (!box) return;
    const s = sizeOf(box);
    this.group.scale.set(s[0] + 0.03, s[1] + 0.03, s[2] + 0.03);
    this.group.position.set(box.from[0] + s[0] / 2 + offset[0], box.from[1] + s[1] / 2 + offset[1], box.from[2] + s[2] / 2 + offset[2]);
    if (face !== undefined) this.face.color.setHex(face);
    if (line !== undefined) this.line.color.setHex(line);
  }
}

const AXIS_COLORS = [0xff6b5e, 0x7bd968, 0x5e9bff] as const;

/** Face de la sélection sous la souris, allumée à la couleur de son axe : c'est elle qu'un clic gauche tirera. */
export class FaceMark {
  private material = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.45, depthTest: false, depthWrite: false });
  private mesh = new THREE.Mesh(UNIT, this.material);

  constructor(scene: THREE.Scene) {
    this.mesh.renderOrder = 4;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  show(box: Box | null, face: Face | null, offset: Vec3): void {
    this.mesh.visible = box !== null && face !== null;
    if (!box || !face) return;
    const size = sizeOf(box);
    for (const i of [0, 1, 2] as const) {
      this.mesh.scale.setComponent(i, i === face.axis ? 0.04 : size[i]);
      this.mesh.position.setComponent(i, offset[i] + (i !== face.axis ? box.from[i] + size[i] / 2 : face.sign > 0 ? box.to[i] + 1 : box.from[i]));
    }
    this.material.color.setHex(AXIS_COLORS[face.axis]);
  }
}

/** Six poignées, une par face de la sélection, à tirer pour changer sa taille. */
export class Handles {
  private meshes: THREE.Mesh[] = [];

  constructor(scene: THREE.Scene) {
    const cone = new THREE.ConeGeometry(0.5, 1.2, 12);
    for (const axis of [0, 1, 2] as const)
      for (const sign of [1, -1] as const) {
        const m = new THREE.Mesh(cone, new THREE.MeshBasicMaterial({ color: AXIS_COLORS[axis], depthTest: false, transparent: true, fog: false }));
        const dir = new THREE.Vector3().setComponent(axis, sign);
        m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
        m.renderOrder = 5;
        m.userData = { axis, sign };
        m.visible = false;
        this.meshes.push(m);
        scene.add(m);
      }
  }

  show(box: Box | null, offset: Vec3, camera: THREE.Camera): void {
    for (const m of this.meshes) {
      m.visible = box !== null;
      if (!box) continue;
      const { axis, sign } = m.userData as Face;
      for (const i of [0, 1, 2] as const) m.position.setComponent(i, (box.from[i] + box.to[i] + 1) / 2 + offset[i]);
      const edge = (sign > 0 ? box.to[axis] + 1 : box.from[axis]) + offset[axis];
      m.position.setComponent(axis, edge);
      const scale = Math.max(0.35, m.position.distanceTo(camera.position) * 0.028);
      m.position.setComponent(axis, edge + sign * scale);
      m.scale.setScalar(scale);
      m.updateMatrixWorld();
    }
  }

  pick(ray: THREE.Raycaster): { face: Face; point: THREE.Vector3 } | null {
    const hit = ray.intersectObjects(this.meshes.filter((m) => m.visible))[0];
    return hit ? { face: hit.object.userData as Face, point: hit.point } : null;
  }
}

const MAX_GHOSTS = 5000;

/** Aperçu des blocs copiés, sous la souris avant de coller. */
export class ClipGhost {
  private mesh: THREE.InstancedMesh | null = null;

  constructor(
    private scene: THREE.Scene,
    private registry: BlockRegistry,
  ) {}

  set(clip: Clip | null): void {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.dispose();
      (this.mesh.material as THREE.Material).dispose();
      this.mesh = null;
    }
    if (!clip || clip.cells.length === 0 || clip.cells.length > MAX_GHOSTS) return; // au-delà, la boîte suffit
    const mesh = new THREE.InstancedMesh(UNIT, new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.65 }), clip.cells.length);
    const m = new THREE.Matrix4();
    const color = new THREE.Color();
    clip.cells.forEach(([x, y, z, id], i) => {
      mesh.setMatrixAt(i, m.makeTranslation(x + 0.5, y + 0.5, z + 0.5));
      mesh.setColorAt(i, color.setHex(this.registry.get(id).top));
    });
    mesh.frustumCulled = false;
    this.mesh = mesh;
    this.scene.add(mesh);
  }

  show(at: Vec3 | null, offset: Vec3): void {
    if (!this.mesh) return;
    this.mesh.visible = at !== null;
    if (at) this.mesh.position.set(at[0] + offset[0], at[1] + offset[1], at[2] + offset[2]);
  }
}
