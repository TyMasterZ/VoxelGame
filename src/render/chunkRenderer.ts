import * as THREE from "three";
import { AIR } from "../world/blocks";
import { CHUNK_SIZE, chunkKey } from "../world/chunk";
import { IDENTITY, type ChunkRef, type Placement } from "../world/topology";
import { HANG_KEY, meshChunk, type MeshData } from "../world/mesher";
import type { AreaChunk } from "../world/meshJob";
import type { World } from "../world/world";
import { animate, morphed, remember, SHADER_SECONDS, type FluidMotion, type FluidTop } from "./fluidFront";
import { seal, type SealAround, VEIL } from "./fluidSeal";
import { PuddleSheet } from "./puddleSheet";
import type { MeshPool } from "./meshPool";

export interface ChunkRendererOptions {
  /** Rayon de chargement en chunks. */
  viewDistance: number;
  /** Nombre maximal de chunks (re)maillés par frame. */
  meshBudget: number;
  /** Temps maximal (ms) consacré au maillage par frame ; au moins un chunk est toujours traité. */
  meshBudgetMs?: number;
  /** Atlas de textures ; sans lui les faces gardent leurs couleurs unies. */
  atlas?: THREE.Texture;
  /** Workers de maillage : génération et maillage hors du fil principal. Absent (ou arrêté) : tout se fait ici. */
  pool?: MeshPool;
}

/** Un chunk traité : son maillage, ou `null` s'il n'a aucune face visible (air, roche pleine). */
interface Entry {
  cx: number;
  cy: number;
  cz: number;
  mesh: THREE.Mesh | null;
  /** Surface des fluides du chunk (translucide), s'il en contient. */
  fluid?: THREE.Mesh;
  /** Chutes minces du chunk, s'il en contient. */
  stream?: THREE.Mesh;
  /** Mouvement de l'eau affichée, puis celui des chutes minces, pour enchaîner sur le maillage suivant. */
  motion?: FluidMotion;
  streamMotion?: FluidMotion;
  /** Sources d'eau qui bouillonnent (`blockIndex`). */
  springs?: Uint16Array;
  /** Placement actuel dans le repère du joueur (tore : change quand le joueur s'approche d'un bord). */
  place: Placement;
}

/** Clé d'un chunk dans le rendu : numérique (|cx|, |cz| < 2^20, |cy| < 2^9), texte au-delà (monde plat infini, très loin de l'origine). */
type Key = number | string;
const KEY_XZ = 1 << 20;
const KEY_Y = 1 << 9;
const renderKey = (cx: number, cy: number, cz: number): Key =>
  cx >= -KEY_XZ && cx < KEY_XZ && cz >= -KEY_XZ && cz < KEY_XZ && cy >= -KEY_Y && cy < KEY_Y
    ? ((cx + KEY_XZ) * (2 * KEY_XZ) + (cz + KEY_XZ)) * (2 * KEY_Y) + (cy + KEY_Y)
    : chunkKey(cx, cy, cz);

/** Chunk du champ de vision : clé canonique, placement dans le repère du joueur et distance (en chunks) au chunk du joueur. */
interface Visible {
  cx: number;
  cy: number;
  cz: number;
  key: Key;
  place: Placement;
  dist: number;
}

/** Décalage (en chunks) depuis le chunk du joueur, dans la sphère de rayon vue + 1. */
interface Offset {
  dx: number;
  dy: number;
  dz: number;
  dist: number;
}

/** Poids d'une nouvelle mesure dans les moyennes glissantes de coût (génération, maillage). */
const COST_WEIGHT = 0.2;
/** Le chunk lui-même et ses 6 voisins par face (le maillage lit les bords des voisins). */
const NEIGHBORS: readonly (readonly [number, number, number])[] = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

/**
 * Rides, filets et écume, calculés dans le shader à partir du courant de chaque sommet. Les rides glissent dans le sens du courant : deux copies
 * décalées d'une demi-période se relaient, pour que le motif ne s'étire jamais là où le courant tourne. Une eau sans courant reste calme.
 * `vTrait` : allure du fluide (valeur absolue), négative s'il est brûlant : croûte sombre, veines claires et reflets orangés.
 */
const CURRENT_GLSL = `
varying vec3 vFlow;
varying vec3 vWater;
varying float vTrait;
uniform float uTime;
float waterHash(vec2 p) {
  return fract(sin(dot(mod(p, 64.0), vec2(12.9898, 78.233))) * 43758.5453);
}
float waterNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(waterHash(i), waterHash(i + vec2(1.0, 0.0)), f.x), mix(waterHash(i + vec2(0.0, 1.0)), waterHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
// Bruit étiré dans le sens du courant.
float waterStreak(vec2 p, vec2 dir) {
  return (waterNoise((p - dir * 0.22) * 5.0) + waterNoise(p * 5.0) + waterNoise((p + dir * 0.22) * 5.0)) / 3.0;
}
vec4 withCurrent(vec4 color) {
  float pace = abs(vTrait);
  vec3 tint = vec3(0.9, 0.96, 1.0);
  if (vTrait < 0.0) {
    float n = waterNoise((vWater.xz + vec2(vWater.y, -vWater.y)) * 1.7 + uTime * 0.04);
    color.rgb *= mix(0.45, 1.35, 1.0 - smoothstep(0.03, 0.16, abs(n - 0.5)));
    tint = vec3(1.0, 0.7, 0.25);
  }
  float light = 0.0;
  if (vFlow.z < -0.5) {
    light = 0.4 * smoothstep(0.5, 0.9, waterNoise(vec2((vWater.x + vWater.z) * 6.0, vWater.y * 1.2 + uTime * 5.0 * pace)));
  } else {
    float speed = length(vFlow.xy);
    if (speed > 0.02) {
      vec2 dir = vFlow.xy / speed;
      float a = fract(uTime * 0.6 * pace);
      float b = fract(uTime * 0.6 * pace + 0.5);
      float ripple = mix(waterStreak(vWater.xz - vFlow.xy * a * 2.0, dir), waterStreak(vWater.xz - vFlow.xy * b * 2.0 + 7.3, dir), abs(1.0 - 2.0 * a));
      light = 0.36 * speed * smoothstep(0.5, 0.75, ripple);
    }
    float foam = vFlow.z * vFlow.z;
    if (foam > 0.01) light = max(light, 0.75 * foam * smoothstep(0.3, 0.7, waterNoise(vWater.xz * 7.0 + vec2(sin(uTime * 1.1), uTime * 0.9))));
  }
  return vec4(mix(color.rgb, tint, light), mix(color.a, 1.0, light * 0.6));
}
`;

/** Range les faces opaques après les translucides ; renvoie le nombre d'indices de ces dernières. */
function opaqueLast(fluid: NonNullable<MeshData["fluid"]>): number {
  const { colors, indices, faceCount } = fluid;
  const isOpaque = (face: number): boolean => colors[face * 16 + 3] === 1;
  let clear = 0;
  for (let f = 0; f < faceCount; f++) if (!isOpaque(f)) clear++;
  if (clear === 0 || clear === faceCount) return clear * 6;
  const from = indices.slice();
  let [low, high] = [0, clear * 6];
  for (let f = 0; f < faceCount; f++) {
    const face = from.subarray(f * 6, f * 6 + 6);
    indices.set(face, isOpaque(f) ? high : low);
    if (isOpaque(f)) high += 6;
    else low += 6;
  }
  return clear * 6;
}

export class ChunkRenderer {
  private entries = new Map<Key, Entry>();
  /** Les seuls chunks qui ont des sources à faire bouillonner. */
  private springEntries = new Map<Key, Entry>();
  private material: THREE.MeshLambertMaterial;
  /** Matières des fluides translucides, et des opaques (la lave) : celles-ci cachent ce qui est derrière elles. */
  private fluidMaterials: [clear: THREE.MeshLambertMaterial, opaque: THREE.MeshLambertMaterial];
  private remesh = new Set<Key>();
  private fluidUniforms = { uTime: { value: 0 } };
  /** Chutes et flaques des blocs posés, dessinées à part, un par fluide en nappe. */
  private readonly puddles: PuddleSheet[];
  /** Champ de vision (sphère de rayon vue + 1), recalculé seulement quand le joueur change de chunk ou de distance de vue. */
  private visible = new Map<Key, Visible>();
  private center: { cx: number; cy: number; cz: number; vd: number } | null = null;
  /** Décalages de la sphère de vue, du plus proche au plus lointain ; recalculés seulement quand la distance de vue change. */
  private offsets: Offset[] = [];
  private offsetsVd = -1;
  /** Chunks à construire pour la première fois, du plus proche au plus lointain ; `cursor` avance à mesure. */
  private pending: Visible[] = [];
  private cursor = 0;
  /** Coûts moyens mesurés (ms) : génération d'un chunk, maillage + envoi d'un chunk. Servent à ne pas dépasser le budget de l'image. */
  private genMs = 1;
  private meshMs = 1;
  /** Coût moyen (ms) de la pose dans la scène d'un maillage reçu d'un Worker. */
  private applyMs = 0.3;
  private pool: MeshPool | null;
  /** Numéro de la dernière demande envoyée au Worker, par chunk : une réponse plus ancienne (chunk modifié depuis, sorti du champ) est ignorée. */
  private asked = new Map<Key, number>();
  /** Réponses des Workers, à poser dans la scène au rythme du budget de l'image. */
  private ready: { key: Key; seq: number; data: MeshData }[] = [];

  constructor(
    private scene: THREE.Scene,
    private world: World,
    private options: ChunkRendererOptions = { viewDistance: 7, meshBudget: 2 },
  ) {
    this.pool = options.pool && !options.pool.failed ? options.pool : null;
    if (this.pool) this.pool.onFailure = (reason) => this.dropPool(reason);
    this.material = new THREE.MeshLambertMaterial({ vertexColors: true, map: options.atlas ?? null });
    this.fluidMaterials = [this.fluidMaterial(false), this.fluidMaterial(true)];
    const { registry } = world;
    this.puddles = registry.fluidNames.filter((name) => registry.fluidDef(name)!.sheet).map((name) => new PuddleSheet(scene, world, this.fluidMaterials[registry.fluidDef(name)!.alpha < 1 ? 0 : 1], name));
  }

  private fluidMaterial(opaque: boolean): THREE.MeshLambertMaterial {
    const material = new THREE.MeshLambertMaterial({ vertexColors: true, transparent: !opaque, depthWrite: opaque, side: THREE.DoubleSide });
    // Les sommets de surface glissent de leur ancienne hauteur à la nouvelle (~0,12 s) et ondulent très légèrement.
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.fluidUniforms.uTime;
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nattribute float aPrev;\nattribute float aBirth;\nattribute float aTop;\nattribute vec3 aFlow;\nattribute float aTrait;\nattribute float aSheet;\nattribute vec2 aSlide;\nvarying vec3 vFlow;\nvarying vec3 vWater;\nvarying float vTrait;\nuniform float uTime;")
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
          vFlow = aFlow;
          vTrait = aTrait;
          float pace = abs(aTrait);
          // aSheet : durée du glissement d'une nappe, 0 pour les autres fluides.
          float k = clamp((uTime - aBirth) * pace / (aSheet > 0.0 ? aSheet : ${SHADER_SECONDS.other}), 0.0, 1.0);
          // Front d'une nappe : le sommet glisse aussi à l'horizontale.
          if (aTop > 0.5) transformed.xz += aSlide * (1.0 - k);
          vWater = (modelMatrix * vec4(transformed, 1.0)).xyz;
          if (aTop > 0.5) {
            transformed.y = mix(aPrev, transformed.y, aSheet > 0.0 ? k : k * k * (3.0 - 2.0 * k));
            vec4 wp = modelMatrix * vec4(transformed, 1.0);
            if (aTop < 1.5 || abs(aTop - ${VEIL.toFixed(1)}) < 0.5) {
              // L'ondulation s'éteint aux hauteurs entières (plafond / fond de case) : là, la surface rejoint des sommets fixes et ne doit pas s'en écarter.
              float fr = fract(transformed.y + 0.0005);
              float calm = smoothstep(0.0, 0.08, min(fr, 1.0 - fr));
              transformed.y += calm * 0.02 * (sin(wp.x * 1.7 + uTime * 1.3 * pace) + sin(wp.z * 2.1 - uTime * 1.7 * pace + wp.x * 0.6));
            }
          }`,
        )
        // Une face provisoire disparaît quand ses sommets sont arrivés : ils passent tous derrière l'œil.
        .replace("#include <project_vertex>", `#include <project_vertex>\nif (aTop > ${(VEIL - 0.5).toFixed(1)}) {\n  vFlow = vec3(0.0);\n  if (uTime >= aFlow.x) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);\n}`);
      shader.fragmentShader = shader.fragmentShader.replace("#include <common>", `#include <common>\n${CURRENT_GLSL}`).replace("#include <color_fragment>", "#include <color_fragment>\ndiffuseColor = withCurrent(diffuseColor);")
        // La lave luit : sa couleur s'ajoute à la lumière reçue.
        .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\nif (vTrait < 0.0) totalEmissiveRadiance += 0.6 * diffuseColor.rgb;");
    };
    return material;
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

  /** Nombre de chunks affichés qui ont des sources à faire bouillonner. */
  get springCount(): number {
    return this.springEntries.size;
  }

  /** Sources des chunks affichés : case canonique et centre (x, z) dans le repère du joueur. */
  eachSpring(visit: (x: number, y: number, z: number, wx: number, wz: number) => void): void {
    for (const e of this.springEntries.values()) {
      const p = e.place;
      for (const i of e.springs!) {
        const x = e.cx * CHUNK_SIZE + (i % CHUNK_SIZE);
        const z = e.cz * CHUNK_SIZE + (Math.floor(i / CHUNK_SIZE) % CHUNK_SIZE);
        const y = e.cy * CHUNK_SIZE + Math.floor(i / (CHUNK_SIZE * CHUNK_SIZE));
        visit(x, y, z, p.m00 * (x + 0.5) + p.m01 * (z + 0.5) + p.tx, p.m10 * (x + 0.5) + p.m11 * (z + 0.5) + p.tz);
      }
    }
  }

  setViewDistance(chunks: number): void {
    this.options.viewDistance = Math.max(2, Math.min(16, Math.round(chunks)));
  }

  /** À appeler à chaque frame avec la position du point de vue (coordonnées du repère du joueur). */
  update(px: number, py: number, pz: number): void {
    this.refresh(px, py, pz);
    // Après les maillages de l'image : une flaque est dessinée dès que ses blocs sont masqués.
    const now = performance.now() / 1000;
    const placeOf = (x: number, y: number, z: number): Placement | undefined => this.visible.get(renderKey(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE)))?.place;
    for (const [x, y, z] of this.puddles.flatMap((p) => p.update(now, placeOf))) {
      const key = renderKey(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE));
      if (this.visible.has(key)) this.remesh.add(key);
    }
  }

  private refresh(px: number, py: number, pz: number): void {
    // Le budget de l'image court dès maintenant : le recalcul du champ de vision (changement de chunk) en fait partie.
    const start = performance.now();
    this.fluidUniforms.uTime.value = start / 1000;
    const pcx = Math.floor(px / CHUNK_SIZE);
    const pcy = Math.floor(py / CHUNK_SIZE);
    const pcz = Math.floor(pz / CHUNK_SIZE);
    const vd = this.options.viewDistance;
    const c = this.center;
    const recomputed = !c || c.cx !== pcx || c.cy !== pcy || c.cz !== pcz || c.vd !== vd;
    if (recomputed) this.recompute(pcx, pcy, pcz, vd);

    // Un chunk modifié n'est à refaire que s'il est affiché ou dans le champ de vision ; les autres seront construits à leur entrée.
    for (const name of this.world.takeDirty()) {
      const [x, y, z] = name.split(",").map(Number) as [number, number, number];
      const key = renderKey(x, y, z);
      if (this.visible.has(key)) this.remesh.add(key);
    }

    // D'abord les chunks modifiés (les plus proches en premier ; ceux de la marge attendent d'être à portée), puis les nouveaux.
    const dirty: Visible[] = [];
    for (const key of this.remesh) {
      const v = this.visible.get(key)!;
      if (v.dist <= vd) dirty.push(v);
    }
    dirty.sort((a, b) => a.dist - b.dist);

    // Budget de l'image : au plus `meshBudget` chunks, et on ne lance un chunk que si son coût estimé tient dans le temps restant
    // (sinon un chunk coûteux, lancé juste avant la limite, fait déborder l'image). Au moins un chunk par image pour que le chargement
    // avance, sauf dans l'image où le recalcul du champ de vision a déjà pris le temps : le chunk attend alors l'image suivante.
    const maxMs = this.options.meshBudgetMs ?? Infinity;
    let built = 0;
    const fits = (cost: number): boolean => built < this.options.meshBudget && !((built > 0 || recomputed) && performance.now() - start + cost > maxMs);
    const tryBuild = (v: Visible): boolean => {
      if (!fits(this.estimate(v))) return false;
      this.build(v);
      this.remesh.delete(v.key);
      built++;
      return true;
    };

    // Maillages reçus des Workers : posés dans la scène (seul coût restant ici), dans le budget.
    while (this.ready.length > 0) {
      const r = this.ready[0]!;
      const v = this.visible.get(r.key);
      if (!v || this.asked.get(r.key) !== r.seq) {
        this.ready.shift(); // périmé : chunk sorti du champ, ou redemandé depuis
        continue;
      }
      if (!fits(this.applyMs)) return;
      this.ready.shift();
      this.asked.delete(r.key);
      const t = performance.now();
      this.apply(v.cx, v.cy, v.cz, v.key, v.place, r.data);
      this.applyMs += COST_WEIGHT * (performance.now() - t - this.applyMs);
      built++;
    }

    for (const v of dirty) {
      const sent = this.send(v);
      if (sent === "full") break;
      if (sent === "sent") this.remesh.delete(v.key);
      else if (!tryBuild(v)) return;
    }
    while (this.cursor < this.pending.length) {
      const v = this.pending[this.cursor]!;
      if (this.entries.has(v.key) || this.asked.has(v.key)) {
        this.cursor++; // déjà construit (modifié entre-temps) ou demandé
        continue;
      }
      const sent = this.send(v);
      if (sent === "full") return;
      if (sent === "local" && !tryBuild(v)) return;
      this.cursor++;
    }
  }

  /**
   * Confie `v` à un Worker. « full » : tous occupés, à reprendre à l'image suivante ; « local » : à mailler ici (pas de Worker, ou un
   * fantôme de filet dans le voisinage : cet état visuel passager n'existe que sur le fil principal).
   */
  private send(v: Visible): "sent" | "full" | "local" {
    const pool = this.pool;
    if (!pool) return "local";
    if (!pool.free) return "full";
    const { chunks, keys } = this.area(v);
    if (this.world.ghostCount > 0 && this.world.hasGhostIn(keys)) return "local";
    const key = v.key;
    let seq = 0;
    seq = pool.request({ cx: v.cx, cy: v.cy, cz: v.cz, area: chunks }, (data) => this.ready.push({ key, seq, data }));
    if (seq === 0) return "full";
    this.asked.set(key, seq);
    return "sent";
  }

  /** Le chunk et ses 26 voisins (canoniques, dans le monde) avec leur journal : tout ce que le maillage lit. */
  private area(v: Visible): { chunks: AreaChunk[]; keys: Set<string> } {
    const chunks: AreaChunk[] = [];
    const keys = new Set<string>();
    const topology = this.world.topology;
    for (let dy = -1; dy <= 1; dy++) {
      const cy = v.cy + dy;
      if (!this.world.contains(cy * CHUNK_SIZE)) continue;
      for (let dz = -1; dz <= 1; dz++)
        for (let dx = -1; dx <= 1; dx++) {
          let cx = v.cx + dx;
          let cz = v.cz + dz;
          if (topology) {
            const ref = topology.chunk(cx, cz);
            if (!ref) continue;
            cx = ref.cx;
            cz = ref.cz;
          }
          const key = chunkKey(cx, cy, cz);
          if (keys.has(key)) continue; // petit tore : un même chunk de plusieurs côtés
          keys.add(key);
          // Les cases qui se vident passent après le journal : le Worker les dessine à leur place.
          chunks.push({ cx, cy, cz, edits: [...this.world.chunkEdits(key), ...this.world.drainingCells(key)], falls: this.world.streams.list(cx, cy, cz) });
        }
    }
    return { chunks, keys };
  }

  /** Les Workers se sont arrêtés : tout repasse ici ; ce qui était demandé et pas encore reçu est refait. */
  private dropPool(reason: string): void {
    console.warn(`[rendu] ${reason} ; maillage sur le fil principal.`);
    this.pool = null;
    for (const key of this.asked.keys()) if (this.entries.has(key)) this.remesh.add(key);
    this.asked.clear();
    this.center = null; // la liste des chunks à construire sera refaite (ceux qui étaient demandés y reviennent)
  }

  /** Arrête les Workers de maillage (fin de partie). */
  stopWorkers(): void {
    this.pool?.dispose();
    this.pool = null;
  }

  /**
   * Recalcule le champ de vision autour du chunk du joueur : sphère limitée aux couches du monde (marge de 1 pour éviter les va-et-vient),
   * placements dans le repère du joueur, déchargement de ce qui en sort et liste des chunks à construire.
   */
  private recompute(pcx: number, pcy: number, pcz: number, vd: number): void {
    this.center = { cx: pcx, cy: pcy, cz: pcz, vd };
    const R = vd + 1;
    if (this.offsetsVd !== vd) {
      // Sphère de rayon vue + 1 (marge pour éviter les va-et-vient), triée une fois pour toutes : plus de tri à chaque changement de chunk.
      const offsets: Offset[] = [];
      for (let dy = -R; dy <= R; dy++) for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) {
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 <= R * R) offsets.push({ dx, dy, dz, dist: Math.sqrt(d2) });
      }
      offsets.sort((a, b) => a.dist - b.dist);
      this.offsets = offsets;
      this.offsetsVd = vd;
    }
    // Tore ou monde borné : la cellule canonique ne dépend que de la colonne (x, z), résolue une seule fois par colonne.
    const topology = this.world.topology;
    const W = 2 * R + 1;
    const columns: (ChunkRef | null)[] | null = topology ? new Array<ChunkRef | null>(W * W) : null;
    if (topology && columns) for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) columns[(dz + R) * W + dx + R] = topology.chunk(pcx + dx, pcz + dz);
    const minCy = Math.floor(this.world.yMin / CHUNK_SIZE);
    const maxCy = Math.ceil(this.world.yMax / CHUNK_SIZE) - 1;
    const visible = new Map<Key, Visible>();
    const pending: Visible[] = [];
    for (const o of this.offsets) {
      const cy = pcy + o.dy;
      if (cy < minCy || cy > maxCy) continue; // limité aux couches du monde
      let cx = pcx + o.dx;
      let cz = pcz + o.dz;
      let place = IDENTITY;
      if (columns) {
        const ref = columns[(o.dz + R) * W + o.dx + R];
        if (!ref) continue; // hors du monde borné : rien à voir
        cx = ref.cx;
        cz = ref.cz;
        place = ref.place;
      }
      const key = renderKey(cx, cy, cz);
      // Petit tore : un même chunk peut être vu deux fois ; les décalages étant triés, la première copie est la plus proche.
      if (visible.has(key)) continue;
      const v: Visible = { cx, cy, cz, key, place, dist: o.dist };
      visible.set(key, v);
      if (o.dist <= vd && !this.entries.has(key)) pending.push(v);
    }
    this.visible = visible;

    // Décharge ce qui est sorti du champ de vision ; replace ce qui reste (tore : la copie la plus proche change près d'un bord).
    for (const [key, e] of this.entries) {
      const v = visible.get(key);
      if (!v) {
        this.dispose(key, e);
        this.world.unloadChunk(e.cx, e.cy, e.cz);
      } else if (e.place.id !== v.place.id) this.setPlacement(e, v.place);
    }
    for (const key of this.remesh) if (!visible.has(key)) this.remesh.delete(key);
    for (const key of this.asked.keys()) if (!visible.has(key)) this.asked.delete(key); // sa réponse sera ignorée

    this.pending = pending; // déjà dans l'ordre des distances
    this.cursor = 0;
  }

  /** Chunks à générer (le chunk et ses 6 voisins, que le maillage lit) pour construire `v`, en coordonnées canoniques. */
  private missing(v: Visible): [number, number, number][] {
    const out: [number, number, number][] = [];
    const topology = this.world.topology;
    for (const [dx, dy, dz] of NEIGHBORS) {
      const cy = v.cy + dy;
      if (!this.world.contains(cy * CHUNK_SIZE)) continue;
      let cx = v.cx + dx;
      let cz = v.cz + dz;
      if (topology) {
        const ref = topology.chunk(cx, cz);
        if (!ref) continue;
        cx = ref.cx;
        cz = ref.cz;
      }
      if (!this.world.hasChunk(cx, cy, cz)) out.push([cx, cy, cz]);
    }
    return out;
  }

  /** Coût estimé (ms) de la construction de `v` : chunks à générer + maillage et envoi. */
  private estimate(v: Visible): number {
    return this.missing(v).length * this.genMs + this.meshMs;
  }

  private setPlacement(e: Entry, place: Placement): void {
    e.place = place;
    if (e.mesh) this.place(e.mesh, e.cx, e.cy, e.cz, place);
    for (const mesh of [e.fluid, e.stream]) if (mesh) this.place(mesh, e.cx, e.cy, e.cz, place);
  }

  /** Matrice du maillage : placement (rotation de quarts de tour + translation) appliqué à l'origine du chunk. */
  private place(mesh: THREE.Mesh, cx: number, cy: number, cz: number, p: Placement): void {
    const ox = cx * CHUNK_SIZE;
    const oz = cz * CHUNK_SIZE;
    mesh.matrix.set(p.m00, 0, p.m01, p.m00 * ox + p.m01 * oz + p.tx, 0, 1, 0, cy * CHUNK_SIZE, p.m10, 0, p.m11, p.m10 * ox + p.m11 * oz + p.tz, 0, 0, 0, 1);
    mesh.matrixWorldNeedsUpdate = true;
  }

  private build(v: Visible): void {
    const { cx, cy, cz, key, place } = v;
    // Génère d'abord ce qui manque (mesuré à part : le coût de génération varie selon le nombre de voisins nouveaux).
    const t0 = performance.now();
    const missing = this.missing(v);
    for (const [x, y, z] of missing) this.world.getChunk(x, y, z);
    const t1 = performance.now();
    if (missing.length > 0) this.genMs += COST_WEIGHT * ((t1 - t0) / missing.length - this.genMs);
    this.mesh(cx, cy, cz, key, place);
    this.meshMs += COST_WEIGHT * (performance.now() - t1 - this.meshMs);
  }

  private mesh(cx: number, cy: number, cz: number, key: Key, place: Placement): void {
    this.asked.delete(key); // une réponse de Worker encore en route serait plus ancienne que ce maillage
    this.apply(cx, cy, cz, key, place, meshChunk(this.world, this.world.getChunk(cx, cy, cz), undefined));
  }

  /** Pose (ou remplace) dans la scène le maillage d'un chunk. */
  private apply(cx: number, cy: number, cz: number, key: Key, place: Placement, data: MeshData): void {
    const old = this.entries.get(key);
    const previous = old?.motion?.tops;
    if (old) this.dispose(key, old);
    const posed = this.puddles.filter((p) => p.size > 0);
    for (const p of posed) {
      p.applied(cx, cy, cz, performance.now() / 1000);
      for (const [x, y, z] of p.sunk(cx, cy, cz))
        for (let i = 0; i < 4; i++) {
          const corner = ((y * 17 + z + (i >> 1)) * 17 + x + (i & 1)) * 2 + (p.hot ? 1 : 0);
          if (previous?.has(corner)) previous.set(corner, { prev: y, cur: y, birth: 0, pace: 1, sheet: true });
        }
    }
    const now = performance.now() / 1000;
    if (data.fluid) for (const p of posed) this.calm(p, data.fluid, cx, cy, cz);
    const water = data.fluid && this.flowing(data.fluid, "motion", old, posed, cx, cy, cz, now, posed.length > 0 ? (tops) => posed.forEach((p) => this.delayRises(p, tops, previous, cx, cy, cz, now)) : undefined);
    const thin = data.streams && this.flowing(data.streams, "streamMotion", old, posed, cx, cy, cz, now, undefined, (dy) => (dy === 0 ? water?.motion : this.motionOf(cx, cy + 1, cz))?.rims);
    for (const mesh of [water?.mesh, thin?.mesh]) {
      if (!mesh) continue;
      this.place(mesh, cx, cy, cz, place);
      this.scene.add(mesh);
    }
    const flows = { ...(water ? { fluid: water.mesh, motion: water.motion } : {}), ...(thin ? { stream: thin.mesh, streamMotion: thin.motion } : {}) };
    if (data.faceCount === 0) {
      this.store(key, { cx, cy, cz, mesh: null, ...flows, place }, data.springs);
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
    this.store(key, { cx, cy, cz, mesh, ...flows, place }, data.springs);
  }

  /** Anime et ferme un maillage de fluide, à la suite de celui qu'il remplace (`which` : l'eau, ou les chutes minces). */
  private flowing(data: NonNullable<MeshData["fluid"]>, which: "motion" | "streamMotion", old: Entry | undefined, posed: readonly PuddleSheet[], cx: number, cy: number, cz: number, now: number, adjust?: (tops: Map<number, FluidTop>) => void, lips?: SealAround["lips"]): { mesh: THREE.Mesh; motion: FluidMotion } {
    const { attributes: moving, motion, leads } = animate(data, old?.[which], old !== undefined, (dx, dz) => this.motionOf(cx + dx, cy, cz + dz, which), now, adjust);
    const blockOf = (x: number, y: number, z: number) => this.world.registry.get(this.world.getBlock(cx * CHUNK_SIZE + x, cy * CHUNK_SIZE + y, cz * CHUNK_SIZE + z));
    const { fluid: surface, attributes, rims } = seal(data, moving, now, {
      rims: (dx, dz, dy = 0) => this.motionOf(cx + dx, cy + dy, cz + dz, which)?.rims,
      open: (x, y, z) => blockOf(x, y, z).transparent,
      wet: (x, y, z) => blockOf(x, y, z).fluid !== undefined,
      ...(lips ? { lips } : {}),
    });
    motion.rims = rims;
    remember(motion, leads, data, attributes);
    const { aPrev, aBirth, aTop, aSheet, aSlide } = attributes;
    if (posed.length > 0) this.hidePuddles(posed, surface, cx, cy, cz);
    // L'animation et la soudure ont travaillé sur des colonnes pleines ; une chute mince se serre maintenant contre sa paroi.
    const { positions, pulls, leans } = surface;
    for (let i = 0; i < aTop.length; i++) {
      const above = aTop[i]! > 0 ? Math.min(1, Math.max(0, aPrev[i]! - positions[i * 3 + 1]!)) : 0;
      for (const a of [0, 1]) {
        aSlide[i * 2 + a]! += leans[i * 2 + a]! * above;
        positions[i * 3 + a * 2]! += pulls[i * 2 + a]!;
      }
    }
    const fg = new THREE.BufferGeometry();
    fg.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    fg.setAttribute("normal", new THREE.BufferAttribute(surface.normals, 3));
    fg.setAttribute("color", new THREE.BufferAttribute(surface.colors, 4));
    fg.setAttribute("aPrev", new THREE.BufferAttribute(aPrev, 1));
    fg.setAttribute("aBirth", new THREE.BufferAttribute(aBirth, 1));
    fg.setAttribute("aTop", new THREE.BufferAttribute(aTop, 1));
    fg.setAttribute("aFlow", new THREE.BufferAttribute(surface.flows, 3));
    fg.setAttribute("aTrait", new THREE.BufferAttribute(surface.traits, 1));
    fg.setAttribute("aSheet", new THREE.BufferAttribute(aSheet, 1));
    fg.setAttribute("aSlide", new THREE.BufferAttribute(aSlide, 2));
    fg.setIndex(new THREE.BufferAttribute(surface.indices, 1));
    fg.computeBoundingSphere();
    const clear = opaqueLast(surface);
    const total = surface.indices.length;
    if (clear > 0 && clear < total) {
      fg.addGroup(0, clear, 0);
      fg.addGroup(clear, total - clear, 1);
    }
    const mesh = new THREE.Mesh(fg, clear === total ? this.fluidMaterials[0] : clear === 0 ? this.fluidMaterials[1] : this.fluidMaterials);
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 1;
    return { mesh, motion };
  }

  /** Sous un bloc qui tombe dans de l'eau, la surface garde sa hauteur jusqu'à son entrée. */
  private calm(posed: PuddleSheet, fluid: NonNullable<MeshData["fluid"]>, cx: number, cy: number, cz: number): void {
    for (let i = 0; i < fluid.tops.length; i++) {
      const k = fluid.tops[i]!;
      const y = fluid.positions[i * 3 + 1]!;
      if (k < 0 || k >= HANG_KEY || !Number.isInteger(y) || fluid.traits[i]! < 0 !== posed.hot) continue;
      const height = posed.calm(cx * CHUNK_SIZE + fluid.positions[i * 3]!, cy * CHUNK_SIZE + y, cz * CHUNK_SIZE + fluid.positions[i * 3 + 2]!);
      if (height !== undefined) fluid.positions[i * 3 + 1] = height - cy * CHUNK_SIZE;
    }
  }

  /** Près d'un bloc qui s'enfonce, les surfaces qui changent suivent son entrée dans l'eau. */
  private delayRises(posed: PuddleSheet, tops: Map<number, FluidTop>, previous: ReadonlyMap<number, FluidTop> | undefined, cx: number, cy: number, cz: number, now: number): void {
    for (const [key, top] of tops) {
      if (top.birth !== now || (key % 2 === 1) !== posed.hot) continue;
      const corner = Math.floor(key / 2);
      const rise = posed.rise(cx * CHUNK_SIZE + (corner % 17), cy * CHUNK_SIZE + Math.floor(corner / (17 * 17)), cz * CHUNK_SIZE + (Math.floor(corner / 17) % 17), now);
      if (!rise) continue;
      top.birth = rise.birth;
      top.seconds = rise.seconds;
      // En attendant le contact, une couche neuve reste à la hauteur que montrait la surface du dessous.
      const under = previous?.get(key - 17 * 17 * 2);
      if (under && under.cur < top.prev) top.prev = morphed(under, now);
    }
  }

  /** Les faces d'eau d'une chute ou d'une flaque ne sont pas dessinées (triangles nuls) : leur maillage animé les remplace. */
  private hidePuddles(posed: readonly PuddleSheet[], fluid: NonNullable<MeshData["fluid"]>, cx: number, cy: number, cz: number): void {
    const hidden = (hot: boolean, x: number, y: number, z: number): boolean => posed.some((p) => p.hot === hot && p.hide(cx * CHUNK_SIZE + x, cy * CHUNK_SIZE + y, cz * CHUNK_SIZE + z));
    fluid.cells.forEach((cell, i) => {
      const [x, y, z] = [cell % CHUNK_SIZE, Math.floor(cell / (CHUNK_SIZE * CHUNK_SIZE)), Math.floor(cell / CHUNK_SIZE) % CHUNK_SIZE];
      // Un angle rentrant, sur une case sèche, suit l'eau qu'il borde : elle est au coin d'où part son éventail, derrière ses parois.
      const [hx, hz] = [0, 2].map((axis) => Math.round((fluid.normals[i * 12 + 1] === 1 ? fluid.positions[i * 12 + axis]! : (fluid.positions[i * 12 + axis]! + fluid.positions[i * 12 + 3 + axis]!) / 2 - 0.3 * fluid.normals[i * 12 + axis]!))) as [number, number];
      const hot = fluid.traits[i * 4]! < 0;
      const shore = this.world.shownBlock(cx * CHUNK_SIZE + x, cy * CHUNK_SIZE + y, cz * CHUNK_SIZE + z) === AIR;
      if (shore ? [0, 1, 2, 3].some((k) => [y, y - 1].some((cy) => hidden(hot, hx - (k & 1), cy, hz - (k >> 1)))) : hidden(hot, x, y, z)) fluid.indices.fill(i * 4, i * 6, i * 6 + 6);
    });
  }

  private store(key: Key, e: Entry, springs: Uint16Array | undefined): void {
    this.entries.set(key, e);
    if (!springs) return;
    e.springs = springs;
    this.springEntries.set(key, e);
  }

  /** Mouvement de l'eau affichée d'un chunk (coordonnées quelconques), s'il y en a. */
  private motionOf(cx: number, cy: number, cz: number, which: "motion" | "streamMotion" = "motion"): FluidMotion | undefined {
    const ref = this.world.topology ? this.world.topology.chunk(cx, cz) : { cx, cz };
    return ref ? this.entries.get(renderKey(ref.cx, cy, ref.cz))?.[which] : undefined;
  }

  private dispose(key: Key, e: Entry): void {
    if (e.mesh) {
      this.scene.remove(e.mesh);
      e.mesh.geometry.dispose();
    }
    for (const mesh of [e.fluid, e.stream]) {
      if (!mesh) continue;
      this.scene.remove(mesh);
      mesh.geometry.dispose();
    }
    this.entries.delete(key);
    this.springEntries.delete(key);
  }
}
