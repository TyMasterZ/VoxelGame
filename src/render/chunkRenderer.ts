import * as THREE from "three";
import { CHUNK_SIZE, chunkKey } from "../world/chunk";
import { IDENTITY, type Placement } from "../world/topology";
import { FOLLOW_KEY, HANG_KEY, meshChunk } from "../world/mesher";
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
/** État d'animation d'un coin de surface : on glisse de `prev` à `cur` depuis `birth` (secondes). */
interface FluidTop {
  prev: number;
  cur: number;
  birth: number;
}

const MORPH_SECONDS = 0.12;
const morphed = (t: FluidTop, now: number): number => {
  const u = Math.min(1, Math.max(0, (now - t.birth) / MORPH_SECONDS));
  return t.prev + (t.cur - t.prev) * u * u * (3 - 2 * u);
};

interface Entry {
  cx: number;
  cy: number;
  cz: number;
  mesh: THREE.Mesh | null;
  /** Surface des fluides du chunk (translucide), s'il en contient. */
  fluid?: THREE.Mesh;
  /** Hauteur de chaque coin de surface au dernier maillage (clé du mesher → y local), pour animer le changement. */
  tops?: Map<number, FluidTop>;
  /** Placement actuel dans le repère du joueur (tore : change quand le joueur s'approche d'un bord). */
  place: Placement;
}

interface Wanted {
  cx: number;
  cy: number;
  cz: number;
  key: string;
  place: Placement;
  score: number;
}

export class ChunkRenderer {
  private entries = new Map<string, Entry>();
  private material: THREE.MeshLambertMaterial;
  private fluidMaterial: THREE.MeshLambertMaterial;
  private remesh = new Set<string>();
  private fluidUniforms = { uTime: { value: 0 } };

  constructor(
    private scene: THREE.Scene,
    private world: World,
    private options: ChunkRendererOptions = { viewDistance: 7, meshBudget: 2 },
  ) {
    this.material = new THREE.MeshLambertMaterial({ vertexColors: true, map: options.atlas ?? null });
    this.fluidMaterial = new THREE.MeshLambertMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide });
    // Les sommets de surface glissent de leur ancienne hauteur à la nouvelle (~0,12 s) et ondulent très légèrement.
    this.fluidMaterial.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.fluidUniforms.uTime;
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nattribute float aPrev;\nattribute float aBirth;\nattribute float aTop;\nuniform float uTime;")
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
          if (aTop > 0.5) {
            float k = clamp((uTime - aBirth) / ${MORPH_SECONDS.toFixed(2)}, 0.0, 1.0);
            transformed.y = mix(aPrev, transformed.y, k * k * (3.0 - 2.0 * k));
            vec4 wp = modelMatrix * vec4(transformed, 1.0);
            if (aTop < 1.5) {
              // L'ondulation s'éteint aux hauteurs entières (plafond / fond de case) : là, la surface rejoint des sommets fixes et ne doit pas s'en écarter.
              float fr = fract(transformed.y + 0.0005);
              float calm = smoothstep(0.0, 0.08, min(fr, 1.0 - fr));
              transformed.y += calm * 0.02 * (sin(wp.x * 1.7 + uTime * 1.3) + sin(wp.z * 2.1 - uTime * 1.7 + wp.x * 0.6));
            }
          }`,
        );
    };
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

  /** À appeler à chaque frame avec la position du point de vue (coordonnées du repère du joueur). */
  update(px: number, py: number, pz: number): void {
    this.fluidUniforms.uTime.value = performance.now() / 1000;
    const pcx = Math.floor(px / CHUNK_SIZE);
    const pcy = Math.floor(py / CHUNK_SIZE);
    const pcz = Math.floor(pz / CHUNK_SIZE);
    const vd = this.options.viewDistance;
    const topology = this.world.topology;
    // Sphère de chunks autour du joueur, limitée aux couches du monde (le sous-sol profond n'est chargé qu'à proximité).
    const distance = (dx: number, dy: number, dz: number) => Math.hypot(dx, dy, dz);

    for (const key of this.world.takeDirty()) this.remesh.add(key);

    const minCy = Math.max(pcy - vd - 1, Math.floor(this.world.yMin / CHUNK_SIZE));
    const maxCy = Math.min(pcy + vd + 1, Math.ceil(this.world.yMax / CHUNK_SIZE) - 1);
    // Chunks du champ de vision (marge de 1 pour éviter les va-et-vient) : clé canonique et placement dans le repère du joueur.
    const keep = new Set<string>();
    const queue: Wanted[] = [];
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let dz = -vd - 1; dz <= vd + 1; dz++) {
        for (let dx = -vd - 1; dx <= vd + 1; dx++) {
          const dist = distance(dx, cy - pcy, dz);
          if (dist > vd + 1) continue;
          let cx = pcx + dx;
          let cz = pcz + dz;
          let place = IDENTITY;
          if (topology) {
            const ref = topology.chunk(cx, cz);
            if (!ref) continue; // hors du monde borné : rien à voir
            cx = ref.cx;
            cz = ref.cz;
            place = ref.place;
          }
          const key = chunkKey(cx, cy, cz);
          keep.add(key);
          const entry = this.entries.get(key);
          const dirty = this.remesh.has(key);
          if (entry && !dirty) {
            if (entry.place.id !== place.id) this.setPlacement(entry, place);
            continue;
          }
          if (dist > vd) continue;
          queue.push({ cx, cy, cz, key, place, score: dirty ? dist - 1000 : dist });
        }
      }
    }

    // Décharge ce qui est sorti du champ de vision.
    for (const [key, e] of this.entries) {
      if (!keep.has(key)) {
        this.dispose(key, e);
        this.world.unloadChunk(e.cx, e.cy, e.cz);
        this.remesh.delete(key);
      }
    }

    // Les chunks à (re)mailler, les plus proches d'abord ; les dirty visibles en priorité.
    queue.sort((a, b) => a.score - b.score);
    const start = performance.now();
    const maxMs = this.options.meshBudgetMs ?? Infinity;
    let built = 0;
    for (const w of queue) {
      if (built >= this.options.meshBudget || (built > 0 && performance.now() - start > maxMs)) break;
      this.build(w);
      this.remesh.delete(w.key);
      built++;
    }
  }

  private setPlacement(e: Entry, place: Placement): void {
    e.place = place;
    if (e.mesh) this.place(e.mesh, e.cx, e.cy, e.cz, place);
    if (e.fluid) this.place(e.fluid, e.cx, e.cy, e.cz, place);
  }

  /** Matrice du maillage : placement (rotation de quarts de tour + translation) appliqué à l'origine du chunk. */
  private place(mesh: THREE.Mesh, cx: number, cy: number, cz: number, p: Placement): void {
    const ox = cx * CHUNK_SIZE;
    const oz = cz * CHUNK_SIZE;
    mesh.matrix.set(p.m00, 0, p.m01, p.m00 * ox + p.m01 * oz + p.tx, 0, 1, 0, cy * CHUNK_SIZE, p.m10, 0, p.m11, p.m10 * ox + p.m11 * oz + p.tz, 0, 0, 0, 1);
    mesh.matrixWorldNeedsUpdate = true;
  }

  private build({ cx, cy, cz, key, place }: Wanted): void {
    const old = this.entries.get(key);
    const data = meshChunk(this.world, this.world.getChunk(cx, cy, cz), undefined);
    const previous = old?.tops;
    if (old) this.dispose(key, old);
    let fluid: THREE.Mesh | undefined;
    let tops: Map<number, FluidTop> | undefined;
    if (data.fluid) {
      const n = data.fluid.tops.length;
      const aPrev = new Float32Array(n);
      const aBirth = new Float32Array(n);
      const aTop = new Float32Array(n);
      const now = performance.now() / 1000;
      tops = new Map();
      const followers: number[] = [];
      for (let i = 0; i < n; i++) {
        const k = data.fluid.tops[i]!;
        const y = data.fluid.positions[i * 3 + 1]!;
        if (k < 0) {
          aPrev[i] = y;
          continue;
        }
        if (k >= FOLLOW_KEY) {
          aPrev[i] = y;
          followers.push(i);
          continue;
        }
        const hung = k >= HANG_KEY;
        aTop[i] = hung ? 2 : 1;
        let top = tops.get(k);
        if (!top) {
          const old = previous?.get(k);
          if (!previous) top = { prev: y, cur: y, birth: 0 }; // premier maillage du chunk : pas d'animation
          else if (!old) top = { prev: Math.floor((hung ? k - HANG_KEY : k) / (17 * 17)) + (hung ? 1 : 0), cur: y, birth: now }; // coin nouveau : monte depuis le fond de sa couche (dessous d'une cellule suspendue : part du plafond)
          else if (old.cur === y) top = old; // inchangé : l'animation en cours continue
          else top = { prev: morphed(old, now), cur: y, birth: now }; // repart de la hauteur réellement affichée
          tops.set(k, top);
        }
        aPrev[i] = top.prev;
        aBirth[i] = top.birth;
      }
      // Les suiveurs partagent le départ et l'horaire du coin qu'ils suivent (s'il est animé dans ce maillage) ; sinon ils restent fixes.
      for (const i of followers) {
        const lead = tops.get(data.fluid.tops[i]! - FOLLOW_KEY);
        if (!lead) continue;
        aTop[i] = 1;
        aPrev[i] = lead.prev;
        aBirth[i] = lead.birth;
      }
      const fg = new THREE.BufferGeometry();
      fg.setAttribute("position", new THREE.BufferAttribute(data.fluid.positions, 3));
      fg.setAttribute("normal", new THREE.BufferAttribute(data.fluid.normals, 3));
      fg.setAttribute("color", new THREE.BufferAttribute(data.fluid.colors, 4));
      fg.setAttribute("aPrev", new THREE.BufferAttribute(aPrev, 1));
      fg.setAttribute("aBirth", new THREE.BufferAttribute(aBirth, 1));
      fg.setAttribute("aTop", new THREE.BufferAttribute(aTop, 1));
      fg.setIndex(new THREE.BufferAttribute(data.fluid.indices, 1));
      fg.computeBoundingSphere();
      fluid = new THREE.Mesh(fg, this.fluidMaterial);
      fluid.matrixAutoUpdate = false;
      fluid.renderOrder = 1;
      this.place(fluid, cx, cy, cz, place);
      this.scene.add(fluid);
    }
    if (data.faceCount === 0) {
      this.entries.set(key, { cx, cy, cz, mesh: null, ...(fluid ? { fluid } : {}), ...(tops ? { tops } : {}), place });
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
    mesh.matrixAutoUpdate = false;
    this.place(mesh, cx, cy, cz, place);
    this.scene.add(mesh);
    this.entries.set(key, { cx, cy, cz, mesh, ...(fluid ? { fluid } : {}), ...(tops ? { tops } : {}), place });
  }

  private dispose(key: string, e: Entry): void {
    if (e.mesh) {
      this.scene.remove(e.mesh);
      e.mesh.geometry.dispose();
    }
    if (e.fluid) {
      this.scene.remove(e.fluid);
      e.fluid.geometry.dispose();
    }
    this.entries.delete(key);
  }
}
