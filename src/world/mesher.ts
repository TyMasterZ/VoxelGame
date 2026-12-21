import { AIR, FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { atlasCols, atlasRows, tileUv } from "./atlasLayout";
import { CHUNK_SIZE, type Chunk } from "./chunk";
import type { World } from "./world";

/** Fluide présent dans une cellule : nom, niveau (1..FLUID_LEVELS) et source naturelle. */
interface ShownFluid {
  fluid: string;
  level: number;
  source: boolean;
}

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  faceCount: number;
  /** Surfaces des fluides (couleurs RGBA, maillage translucide à part) ; absent si le chunk n'en contient pas. */
  fluid?: { positions: Float32Array; normals: Float32Array; colors: Float32Array; indices: Uint32Array; faceCount: number; /** Par sommet : clé du coin de surface (stable d'un maillage à l'autre, pour animer les hauteurs) ou -1 si le sommet n'est pas en surface. */ tops: Float32Array };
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

/** Les clés de sommets du dessous d'une cellule suspendue sont décalées de cette valeur (au-delà de toute clé de dessus). */
export const HANG_KEY = 8192;
/** Un sommet « suiveur » partage l'animation du coin dont la clé est (valeur - FOLLOW_KEY), mais garde sa hauteur fixe : il glisse avec lui au lieu de sauter. */
export const FOLLOW_KEY = 1 << 20;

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
  const cols = atlasCols(registry.textureCount);
  const rows = atlasRows(registry.textureCount);
  const indices: number[] = [];
  const fPositions: number[] = [];
  const fNormals: number[] = [];
  const fColors: number[] = [];
  const fIndices: number[] = [];
  const fTops: number[] = [];
  let fluidFaces = 0;
  const baseX = chunk.cx * CHUNK_SIZE;
  const baseY = chunk.cy * CHUNK_SIZE;
  const baseZ = chunk.cz * CHUNK_SIZE;
  let faceCount = 0;

  const blockAt = (x: number, y: number, z: number): number => {
    if (x >= 0 && x < CHUNK_SIZE && y >= 0 && y < CHUNK_SIZE && z >= 0 && z < CHUNK_SIZE) return chunk.get(x, y, z);
    return world.getBlock(baseX + x, baseY + y, baseZ + z);
  };

  /** Fluide présent dans une cellule (coordonnées locales au chunk, voisins compris), d'après le monde. */
  const fluidAt = (x: number, y: number, z: number): ShownFluid | undefined => {
    const f = registry.get(blockAt(x, y, z)).fluid;
    return f ? { fluid: f.fluid, level: f.level, source: f.source === true } : undefined;
  };

  /**
   * Hauteur de la surface d'un fluide au coin (x, z) de la couche y : moyenne des cellules qui touchent ce coin
   * (les cellules vides et les solides ne comptent pas : une cellule isolée garde sa hauteur) ; 1 si du même fluide se trouve au-dessus d'une d'elles. Deux cellules voisines
   * partagent donc la même hauteur sur leur coin commun : la surface est continue, sans marches.
   */
  const cornerHeight = (x: number, y: number, z: number, fluid: string): number => {
    let sum = 0;
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid) {
        // Une cellule sous du même fluide est une colonne : elle va jusqu'au plafond de sa case, quel que soit son niveau.
        const fed = fluidAt(cx, y + 1, cz)?.fluid === fluid;
        const passing = fed;
        sum += passing || here.level === FLUID_LEVELS ? 1 : here.level / FLUID_LEVELS;
        n++;
      }
    }
    return n > 0 ? sum / n : 0;
  };

  for (let y = 0; y < CHUNK_SIZE; y++) {
    for (let z = 0; z < CHUNK_SIZE; z++) {
      for (let x = 0; x < CHUNK_SIZE; x++) {
        const id = chunk.get(x, y, z);
        const fl = fluidAt(x, y, z);
        if (!fl && id === AIR) continue;
        const def = registry.get(id);
        if (fl) {
          const fdef = registry.fluidDef(fl.fluid)!;
          const aboveSame = fluidAt(x, y + 1, z)?.fluid === fl.fluid;
          // Cellule en train de se remplir sous du fluide : l'eau est accrochée au plafond de la cellule et s'allonge vers le bas,
          // jusqu'à la remplir ; ensuite seulement la cellule du dessous commence.
          const belowSame = fluidAt(x, y - 1, z)?.fluid === fl.fluid;
          const shown = fl.level;
          // Sur un sol plein, l'eau s'accumule depuis le sol (colonne pleine sous le fluide du dessus) : elle ne pend pas.
          const belowDef = registry.get(blockAt(x, y - 1, z));
          const floored = !belowSame && (!belowDef.transparent || belowDef.barrier);
          const hanging = aboveSame && !belowSame && !floored && shown < FLUID_LEVELS && !fl.source;
          const hangBottom = 1 - shown / FLUID_LEVELS;
          for (const face of FACES) {
            const [dx, dy, dz] = face.dir;
            const nd = registry.get(blockAt(x + dx, y + dy, z + dz));
            // Le dessous d'une cellule suspendue est la surface visible de l'eau, même avec de la pierre dessous (l'eau est plus haut que le sol).
            const sameSide = fluidAt(x + dx, y + dy, z + dz)?.fluid === fl.fluid;
            const hangFace = hanging && dy === -1 && !sameSide;
            // Une cellule sous du fluide dont la voisine est moins remplie (et sans fluide au-dessus d'elle) a une paroi à l'air libre
            // au-dessus de la surface voisine : cette bande est dessinée, sinon la cellule paraît vide.
            let exposed = false;
            if (sameSide && dy === 0 && aboveSame) {
              const side = fluidAt(x + dx, y, z + dz)!;
              exposed = !side.source && side.level < FLUID_LEVELS && fluidAt(x + dx, y + 1, z + dz)?.fluid !== fl.fluid;
            }
            // Sous un plafond solide, la surface de l'eau reste visible quand elle n'atteint pas ce plafond : sinon la cellule paraît vide.
            const openTop = dy === 1 && !sameSide && face.corners.some(([cx, , cz]) => cornerHeight(x + cx, y, z + cz, fl.fluid) < 1 - 1e-3);
            if (!hangFace && !exposed && !openTop && (sameSide || !nd.transparent || nd.barrier)) continue;
            if (exposed && !hanging && face.corners.every(([cx, cy, cz]) => cy === 1 || cornerHeight(x + cx, y, z + cz, fl.fluid) >= 1 - 1e-3)) continue;
            const base = fPositions.length / 3;
            const shade = face.shade;
            const r = srgbToLinear((fdef.color >> 16) & 255) * shade;
            const g = srgbToLinear((fdef.color >> 8) & 255) * shade;
            const b = srgbToLinear(fdef.color & 255) * shade;
            for (const [cx, cy, cz] of face.corners) {
              const corner = (y * 17 + z + cz) * 17 + x + cx;
              if (exposed) {
                // Bande de paroi : du niveau de la surface voisine (coin partagé) jusqu'au plafond de la case.
                const low = Math.max(hanging ? hangBottom : 0, cornerHeight(x + cx, y, z + cz, fl.fluid));
                fPositions.push(x + cx, y + (cy ? 1 : Math.min(1, low)), z + cz);
                // Le bas de la bande suit le coin de la surface voisine (même clé) : sans cela il resterait fixe pendant que la surface bouge, d'où des interstices.
                fTops.push(cy || hanging ? -1 : corner);
              } else if (hanging) {
                fPositions.push(x + cx, y + (cy ? 1 : hangBottom), z + cz);
                fTops.push(cy ? -1 : HANG_KEY + corner); // seule la face du bas, qui descend, est animée
              } else {
                fPositions.push(x + cx, y + (cy ? (aboveSame ? 1 : cornerHeight(x + cx, y, z + cz, fl.fluid)) : 0), z + cz);
                if (cy) {
                  // Sommet de paroi au plafond d'une cellule sous du fluide : il suit le coin de surface voisin au lieu de sauter.
                  fTops.push(aboveSame ? FOLLOW_KEY + corner : corner);
                } else if (y >= 1 && belowSame && cornerHeight(x + cx, y - 1, z + cz, fl.fluid) >= 1 - 1e-3) {
                  // Pied de paroi posé sur une surface du dessous qui monte jusqu'au plafond de sa case : il la suit.
                  fTops.push(FOLLOW_KEY + ((y - 1) * 17 + z + cz) * 17 + x + cx);
                } else fTops.push(-1);
              }
              fNormals.push(dx, dy, dz);
              fColors.push(r, g, b, fdef.alpha);
            }
            fIndices.push(base, base + 1, base + 2, base, base + 2, base + 3);
            fluidFaces++;
          }
          continue;
        }
        for (const face of FACES) {
          const [dx, dy, dz] = face.dir;
          const ny = y + dy;
          // Sous le monde : jamais visible.
          if (baseY + ny < world.yMin) continue;
          const neighbor = blockAt(x + dx, ny, z + dz);
          if (neighbor === id || !registry.get(neighbor).transparent) continue;

          // Face texturée : la teinte est neutre (la texture porte la couleur) ; sinon couleur unie sur la tuile blanche.
          const tile = registry.tilesOf(id)[face.part];
          const color = tile === 0 ? def[face.part] : 0xffffff;
          const shade = face.shade;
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
            uvs.push(...tileUv(tile, cols, rows, c === 1 || c === 2 ? 1 : 0, c >= 2 ? 1 : 0));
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
    ...(fluidFaces > 0
      ? { fluid: { positions: new Float32Array(fPositions), normals: new Float32Array(fNormals), colors: new Float32Array(fColors), indices: new Uint32Array(fIndices), faceCount: fluidFaces, tops: new Float32Array(fTops) } }
      : {}),
  };
}
