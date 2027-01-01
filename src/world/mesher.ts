import { AIR, FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { atlasCols, atlasRows, tileUv } from "./atlasLayout";
import { CHUNK_SIZE, type Chunk } from "./chunk";
import type { Fall } from "./falls";
import { createFluidMesher, type FluidMesh } from "./fluidMesh";
import { createStreams } from "./fluidStreams";
import { FACES, Floats, Indices, srgbToLinear } from "./meshBuffers";
import { FLUID_REACH, type World } from "./world";

export { DRAIN_KEY, FOLLOW_KEY, HANG_HUB_KEY, HANG_KEY, HANG_STILL_KEY, HUB_KEY, RIM_FOOT, RIM_TOP } from "./fluidMesh";
export { FALLING, JET_DROP, WATER_TOP } from "./fluidSurface";

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  faceCount: number;
  /** Surfaces des fluides (maillage translucide à part) ; absent si le chunk n'en contient pas. */
  fluid?: FluidMesh;
  /** Chutes minces (voir `fluidStreams.ts`), maillées et animées à part de l'eau ; absent s'il n'y en a pas. */
  streams?: FluidMesh;
  /** Cases (`blockIndex`) des sources d'eau qui bouillonnent ; absent s'il n'y en a pas. */
  springs?: Uint16Array;
}

/** Cases des chunks voisins gardées dans le tableau de lecture, de chaque côté. */
const MARGIN = FLUID_REACH;
/** Côté du tableau de lecture. */
const PAD = CHUNK_SIZE + 2 * MARGIN;
const padIndex = (x: number, y: number, z: number): number => ((y + MARGIN) * PAD + z + MARGIN) * PAD + x + MARGIN;
/** Case du tableau pas encore lue. */
const UNREAD = -1;
/** Tableau de lecture, réutilisé d'un maillage à l'autre (le maillage est synchrone). */
const pad = new Int32Array(PAD * PAD * PAD);
/** Faces voisines : axe (0 x, 1 y, 2 z) et côté. */
const SLABS: [number, number][] = [[0, -1], [0, 1], [1, -1], [1, 1], [2, -1], [2, 1]];
/** Décalage, dans le tableau de lecture, du voisin de chaque face (ordre de FACES). */
const FACE_STEP = [1, -1, PAD * PAD, -PAD * PAD, PAD, -PAD];

/** Ce que le maillage doit savoir d'un bloc, calculé une fois par bloc et par chunk : couleurs et UV de chaque face. */
interface Look {
  /** Par face (ordre de FACES) : r, g, b déjà ombrés. */
  rgb: Float64Array;
  /** Par face : u, v des 4 coins (bas-gauche, bas-droite, haut-droite, haut-gauche). */
  uv: Float64Array;
}

/**
 * Maille un chunk avec suppression des faces cachées. Les positions sont locales
 * au chunk (le mesh est placé à l'origine du chunk). Les chunks voisins sont lus
 * via le monde pour décider des faces de bordure.
 */
export function meshChunk(world: World, chunk: Chunk, registry: BlockRegistry = world.registry): MeshData {
  const positions = new Floats(3072);
  const normals = new Floats(3072);
  const colors = new Floats(3072);
  const uvs = new Floats(2048);
  const cols = atlasCols(registry.textureCount);
  const rows = atlasRows(registry.textureCount);
  const indices = new Indices(1536);
  /** Couleurs et UV par face d'un bloc : calculés à la première rencontre du bloc dans ce chunk. */
  const looks: Look[] = []; // indexé par id, comme le registre
  const lookOf = (id: number): Look => {
    let look = looks[id];
    if (look) return look;
    const def = registry.get(id);
    const tiles = registry.tilesOf(id);
    const rgb = new Float64Array(FACES.length * 3);
    const uv = new Float64Array(FACES.length * 8);
    for (let f = 0; f < FACES.length; f++) {
      const face = FACES[f]!;
      // Face texturée : la teinte est neutre (la texture porte la couleur) ; sinon couleur unie sur la tuile blanche.
      const tile = tiles[face.part];
      const color = tile === 0 ? def[face.part] : 0xffffff;
      rgb[f * 3] = srgbToLinear((color >> 16) & 255) * face.shade;
      rgb[f * 3 + 1] = srgbToLinear((color >> 8) & 255) * face.shade;
      rgb[f * 3 + 2] = srgbToLinear(color & 255) * face.shade;
      for (let c = 0; c < 4; c++) {
        const [u, v] = tileUv(tile, cols, rows, c === 1 || c === 2 ? 1 : 0, c >= 2 ? 1 : 0);
        uv[f * 8 + c * 2] = u;
        uv[f * 8 + c * 2 + 1] = v;
      }
    }
    looks[id] = look = { rgb, uv };
    return look;
  };
  const baseX = chunk.cx * CHUNK_SIZE;
  const baseY = chunk.cy * CHUNK_SIZE;
  const baseZ = chunk.cz * CHUNK_SIZE;
  let faceCount = 0;

  const ghosts = world.ghostCount > 0;
  /** Bloc tel qu'il est dessiné, lu dans le monde : une cellule de rideau qui se vide un instant reste un filet (persistance visuelle). */
  const shown = (x: number, y: number, z: number): number => {
    const id = x >= 0 && x < CHUNK_SIZE && y >= 0 && y < CHUNK_SIZE && z >= 0 && z < CHUNK_SIZE ? chunk.get(x, y, z) : world.getBlock(baseX + x, baseY + y, baseZ + z);
    return ghosts ? world.ghostOver(baseX + x, baseY + y, baseZ + z, id) : id;
  };

  // Copie du chunk et des faces de ses 6 voisins (bordure d'un bloc) dans un tableau : chaque lecture devient un accès indexé.
  // Une face voisine n'est copiée que si la couche du chunk qui la touche n'est pas vide (sinon elle n'est jamais lue et son chunk n'a
  // pas à être généré) ; le reste est lu à la demande.
  pad.fill(UNREAD);
  let solid = false;
  for (let y = 0, i = 0; y < CHUNK_SIZE; y++)
    for (let z = 0; z < CHUNK_SIZE; z++) {
      let p = padIndex(0, y, z);
      for (let x = 0; x < CHUNK_SIZE; x++, i++, p++) {
        let id = chunk.getIndex(i); // même ordre que blockIndex
        if (ghosts) id = world.ghostOver(baseX + x, baseY + y, baseZ + z, id);
        pad[p] = id;
        if (id !== AIR) solid = true;
      }
    }
  if (solid) for (const [axis, side] of SLABS) {
    const inner = side < 0 ? 0 : CHUNK_SIZE - 1;
    const outer = side < 0 ? -1 : CHUNK_SIZE;
    // Cellule (a, b) de la couche `at` le long de l'axe.
    const cell = (at: number, a: number, b: number): number => (axis === 0 ? padIndex(at, a, b) : axis === 1 ? padIndex(a, at, b) : padIndex(a, b, at));
    let used = false;
    for (let a = 0; a < CHUNK_SIZE && !used; a++) for (let b = 0; b < CHUNK_SIZE && !used; b++) used = pad[cell(inner, a, b)] !== AIR;
    if (!used) continue;
    for (let a = 0; a < CHUNK_SIZE; a++)
      for (let b = 0; b < CHUNK_SIZE; b++) {
        if (axis === 0) pad[cell(outer, a, b)] = shown(outer, a, b);
        else if (axis === 1) pad[cell(outer, a, b)] = shown(a, outer, b);
        else pad[cell(outer, a, b)] = shown(a, b, outer);
      }
  }
  const blockAt = (x: number, y: number, z: number): number => {
    if (x < -MARGIN || x >= CHUNK_SIZE + MARGIN || y < -MARGIN || y >= CHUNK_SIZE + MARGIN || z < -MARGIN || z >= CHUNK_SIZE + MARGIN) return shown(x, y, z);
    const i = padIndex(x, y, z);
    const id = pad[i]!;
    return id === UNREAD ? (pad[i] = shown(x, y, z)) : id;
  };

  // Chutes qui ne remplissent pas leurs cases, dans le chunk et ses voisins.
  const falls = new Map<number, Fall>();
  const cellKey = (x: number, y: number, z: number): number => ((y + 64) * 256 + z + 64) * 256 + x + 64;
  if (solid) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
    const c = world.canon(baseX + dx * CHUNK_SIZE, baseZ + dz * CHUNK_SIZE);
    if (!c || !world.contains(baseY + dy * CHUNK_SIZE)) continue;
    for (const [i, fall] of world.streams.list(c.x / CHUNK_SIZE, chunk.cy + dy, c.z / CHUNK_SIZE))
      falls.set(cellKey(dx * CHUNK_SIZE + (i % CHUNK_SIZE), dy * CHUNK_SIZE + Math.floor(i / (CHUNK_SIZE * CHUNK_SIZE)), dz * CHUNK_SIZE + (Math.floor(i / CHUNK_SIZE) % CHUNK_SIZE)), fall);
  }
  const streams = falls.size > 0 ? createStreams(registry, blockAt, (x, y, z) => falls.get(cellKey(x, y, z)) ?? 0) : undefined;
  const fluids = createFluidMesher(registry, streams?.calm ?? blockAt, (dx, dz) => world.editsIn(baseX + dx * CHUNK_SIZE, baseY, baseZ + dz * CHUNK_SIZE) > 0, streams);
  const thin = streams && createFluidMesher(registry, streams.thin, () => false, streams, fluids);

  if (solid) for (let y = 0; y < CHUNK_SIZE; y++) {
    for (let z = 0; z < CHUNK_SIZE; z++) {
      const row = padIndex(0, y, z);
      for (let x = 0; x < CHUNK_SIZE; x++) {
        const p = row + x;
        const id = pad[p]!;
        if (id === AIR) continue;
        const fl = registry.get(id).fluid;
        if (fl) {
          const calm = streams ? registry.get(streams.calm(x, y, z)).fluid : fl;
          if (calm) fluids.cell(x, y, z, calm);
          if (streams?.passes(x, y, z)) thin!.cell(x, y, z, { fluid: fl.fluid, level: FLUID_LEVELS });
          continue;
        }
        const look = lookOf(id);
        for (let f = 0; f < FACES.length; f++) {
          const face = FACES[f]!;
          const [dx, dy, dz] = face.dir;
          const ny = y + dy;
          // Sous le monde : jamais visible.
          if (baseY + ny < world.yMin) continue;
          let neighbor = pad[p + FACE_STEP[f]!]!;
          if (neighbor === UNREAD) neighbor = blockAt(x + dx, ny, z + dz); // face voisine non copiée
          if (neighbor === id || !registry.get(neighbor).transparent) continue;

          const first = positions.n / 3;
          const r = look.rgb[f * 3]!;
          const g = look.rgb[f * 3 + 1]!;
          const b = look.rgb[f * 3 + 2]!;
          for (let c = 0; c < 4; c++) {
            const [cx, cy, cz] = face.corners[c]!;
            positions.push3(x + cx, y + cy, z + cz); // local au chunk : le maillage est placé à son origine
            normals.push3(dx, dy, dz);
            colors.push3(r, g, b);
            // Coins dans l'ordre bas-gauche, bas-droite, haut-droite, haut-gauche (UV de la tuile, calculés une fois par bloc).
            uvs.push(look.uv[f * 8 + c * 2]!);
            uvs.push(look.uv[f * 8 + c * 2 + 1]!);
          }
          indices.quad(first);
          faceCount++;
        }
      }
    }
  }

  const streamed = thin?.finish().fluid;
  return {
    positions: positions.done(),
    normals: normals.done(),
    colors: colors.done(),
    uvs: uvs.done(),
    indices: indices.done(),
    faceCount,
    ...fluids.finish(),
    ...(streamed ? { streams: streamed } : {}),
  };
}
