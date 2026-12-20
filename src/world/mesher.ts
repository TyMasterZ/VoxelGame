import { AIR, type BlockRegistry } from "./blocks";
import { atlasRows, tileUv } from "./atlasLayout";
import { CHUNK_SIZE, type Chunk } from "./chunk";
import { axisOf, frameOf, signOf } from "./frames";
import type { World } from "./world";

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  faceCount: number;
}

interface Face {
  dir: [number, number, number];
  corners: [number, number, number][];
  shade: number;
  part: "top" | "side" | "bottom";
}

/** Coins en sens anti-horaire vu de l'extérieur. */
const FACES: Face[] = [
  { dir: [1, 0, 0], shade: 0.8, part: "side", corners: [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]] },
  { dir: [-1, 0, 0], shade: 0.8, part: "side", corners: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]] },
  { dir: [0, 1, 0], shade: 1, part: "top", corners: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]] },
  { dir: [0, -1, 0], shade: 0.5, part: "bottom", corners: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  { dir: [0, 0, 1], shade: 0.9, part: "side", corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
  { dir: [0, 0, -1], shade: 0.7, part: "side", corners: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]] },
];

const srgbToLinear = (c: number) => Math.pow(c / 255, 2.2);

/**
 * Maille un chunk avec suppression des faces cachées. Les positions sont locales
 * au chunk (le mesh est placé à l'origine du chunk). Les chunks voisins sont lus
 * via le monde pour décider des faces de bordure.
 */
export function meshChunk(world: World, chunk: Chunk, registry: BlockRegistry = world.registry): MeshData {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const uvs: number[] = [];
  const rows = atlasRows(registry.textureCount);
  const indices: number[] = [];
  const baseX = chunk.cx * CHUNK_SIZE;
  const baseY = chunk.cy * CHUNK_SIZE;
  const baseZ = chunk.cz * CHUNK_SIZE;
  let faceCount = 0;

  const blockAt = (x: number, y: number, z: number): number => {
    if (x >= 0 && x < CHUNK_SIZE && y >= 0 && y < CHUNK_SIZE && z >= 0 && z < CHUNK_SIZE) return chunk.get(x, y, z);
    return world.getBlock(baseX + x, baseY + y, baseZ + z);
  };

  for (let y = 0; y < CHUNK_SIZE; y++) {
    for (let z = 0; z < CHUNK_SIZE; z++) {
      for (let x = 0; x < CHUNK_SIZE; x++) {
        const id = chunk.get(x, y, z);
        if (id === AIR) continue;
        const def = registry.get(id);
        // Planète : « dessus » est la face tournée vers l'extérieur de la planète, d'après le haut local du bloc.
        const localUp = world.blockUp ? world.blockUp(baseX + x, baseY + y, baseZ + z) : -1;
        const upVec = localUp >= 0 ? frameOf(localUp).up : null;
        for (const face of FACES) {
          const [dx, dy, dz] = face.dir;
          let part = face.part;
          if (upVec) {
            const d = dx * upVec[0] + dy * upVec[1] + dz * upVec[2];
            part = d > 0 ? "top" : d < 0 ? "bottom" : "side";
          }
          const ny = y + dy;
          // Sous le monde : jamais visible.
          if (baseY + ny < world.yMin) continue;
          const neighbor = blockAt(x + dx, ny, z + dz);
          if (neighbor === id || !registry.get(neighbor).transparent) continue;

          // Face texturée : la teinte est neutre (la texture porte la couleur) ; sinon couleur unie sur la tuile blanche.
          const tile = registry.tilesOf(id)[part];
          const color = tile === 0 ? def[part] : 0xffffff;
          const shade = upVec ? (part === "top" ? 1 : part === "bottom" ? 0.5 : face.shade) : face.shade;
          const r = srgbToLinear((color >> 16) & 255) * shade;
          const g = srgbToLinear((color >> 8) & 255) * shade;
          const b = srgbToLinear(color & 255) * shade;
          const first = positions.length / 3;
          for (let c = 0; c < 4; c++) {
            const [cx, cy, cz] = face.corners[c]!;
            positions.push(x + cx, y + cy, z + cz); // local au chunk : le maillage est placé à son origine
            normals.push(dx, dy, dz);
            colors.push(r, g, b);
            // Coins dans l'ordre bas-gauche, bas-droite, haut-droite, haut-gauche.
            let u = c === 1 || c === 2 ? 1 : 0;
            let v = c >= 2 ? 1 : 0;
            if (upVec && part === "side") {
              // Le haut de la texture suit le haut local : v mesure la position le long de l'axe du haut.
              const a = axisOf(localUp);
              const t = a === 0 ? (dy !== 0 ? 2 : 1) : a === 1 ? (dx !== 0 ? 2 : 0) : dx !== 0 ? 1 : 0;
              const cp = [cx, cy, cz];
              v = signOf(localUp) > 0 ? cp[a]! : 1 - cp[a]!;
              u = cp[t]!;
            }
            uvs.push(...tileUv(tile, rows, u, v));
          }
          indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
          faceCount++;
        }
      }
    }
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    uvs: new Float32Array(uvs),
    indices: new Uint32Array(indices),
    faceCount,
  };
}
