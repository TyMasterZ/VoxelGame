import { AIR, FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { atlasCols, atlasRows, tileUv } from "./atlasLayout";
import { CHUNK_SIZE, type Chunk } from "./chunk";
import type { World } from "./world";

/** Mémoire d'une cellule de fluide entre deux maillages : niveau affiché et dernier instant où elle existait vraiment (secondes). */
export interface FluidMemory {
  fluid: string;
  level: number;
  seen: number;
}

/** Une cellule de fluide qui vient de se vider reste affichée ce temps-là : si elle se remplit à nouveau, elle reprend sans repartir de zéro. */
export const GHOST_SECONDS = 0.4;

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  faceCount: number;
  /** Surfaces des fluides (couleurs RGBA, maillage translucide à part) ; absent si le chunk n'en contient pas. */
  fluid?: { positions: Float32Array; normals: Float32Array; colors: Float32Array; indices: Uint32Array; faceCount: number; /** Par sommet : clé du coin de surface (stable d'un maillage à l'autre, pour animer les hauteurs) ou -1 si le sommet n'est pas en surface. */ tops: Float32Array };
  /** Cellules de ce chunk affichées « pleines et alimentées » : à repasser au maillage suivant (voir `meshChunk`). */
  latched?: Map<number, FluidMemory>;
  /** Instant (secondes) où la dernière cellule fantôme expire : le maillage est à refaire à ce moment-là. */
  ghostUntil?: number;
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

const srgbToLinear = (c: number) => Math.pow(c / 255, 2.2);

/**
 * Maille un chunk avec suppression des faces cachées. Les positions sont locales
 * au chunk (le mesh est placé à l'origine du chunk). Les chunks voisins sont lus
 * via le monde pour décider des faces de bordure.
 */
export function meshChunk(world: World, chunk: Chunk, registry: BlockRegistry = world.registry, latchedBefore?: ReadonlyMap<number, FluidMemory>, now = 0): MeshData {
  const latchedNow = new Map<number, FluidMemory>();
  let ghostUntil = 0;
  /**
   * Niveau affiché d'une cellule de fluide : il ne suit pas les petits va-et-vient du niveau réel, pour que l'eau garde un aspect
   * fixe tant qu'il n'y a pas de raison de changer. Alimentée par le haut, une cellule ne redescend jamais (elle se remplit de façon
   * continue) ; sinon l'affichage ne bouge que si le niveau réel s'écarte d'au moins 3/16 de ce qui est montré. Une source, ou une
   * cellule hors du chunk, montre son niveau réel.
   */
  const shownLevel = (x: number, y: number, z: number, fluid: string): number => {
    const f = registry.get(blockAt(x, y, z)).fluid;
    if (f?.fluid !== fluid) return 0;
    if (f.source || x < 0 || x >= CHUNK_SIZE || y < 0 || y >= CHUNK_SIZE || z < 0 || z >= CHUNK_SIZE) return f.level;
    const prev = latchedBefore?.get((y * CHUNK_SIZE + z) * CHUNK_SIZE + x)?.level;
    if (prev === undefined) return f.level;
    if (registry.get(blockAt(x, y + 1, z)).fluid?.fluid === fluid) return Math.min(FLUID_LEVELS, Math.max(f.level, prev));
    return Math.abs(f.level - prev) >= 3 ? f.level : prev;
  };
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

  /**
   * Hauteur de la surface d'un fluide au coin (x, z) de la couche y : moyenne des cellules qui touchent ce coin
   * (les cellules vides et les solides ne comptent pas : une cellule isolée garde sa hauteur) ; 1 si du même fluide se trouve au-dessus d'une d'elles. Deux cellules voisines
   * partagent donc la même hauteur sur leur coin commun : la surface est continue, sans marches.
   */
  /** Cellule de ce chunk qui vient de se vider mais reste affichée (voir GHOST_SECONDS), si elle est du fluide demandé. */
  const ghostAt = (x: number, y: number, z: number, fluid: string): FluidMemory | undefined => {
    if (x < 0 || x >= CHUNK_SIZE || y < 0 || y >= CHUNK_SIZE || z < 0 || z >= CHUNK_SIZE || chunk.get(x, y, z) !== AIR) return undefined;
    const g = latchedBefore?.get((y * CHUNK_SIZE + z) * CHUNK_SIZE + x);
    return g && g.fluid === fluid && now >= g.seen && now - g.seen < GHOST_SECONDS ? g : undefined;
  };

  const cornerHeight = (x: number, y: number, z: number, fluid: string): number => {
    let sum = 0;
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const d = registry.get(blockAt(cx, y, cz));
      const gh = ghostAt(cx, y, cz, fluid);
      if (d.fluid?.fluid === fluid || gh) {
        // Une cellule alimentée par le haut ne laisse passer que si elle est pleine : si elle a déjà du fluide dessous, elle s'affiche
        // pleine, sans suivre les petits va-et-vient de son niveau réel. Sinon elle monte, un huitième après l'autre.
        const fed = registry.get(blockAt(cx, y + 1, cz)).fluid?.fluid === fluid;
        const passing = fed && registry.get(blockAt(cx, y - 1, cz)).fluid?.fluid === fluid;
        const shown = gh ? gh.level : shownLevel(cx, y, cz, fluid);
        sum += passing || shown === FLUID_LEVELS ? 1 : shown / FLUID_LEVELS;
        n++;
      }
    }
    return n > 0 ? sum / n : 0;
  };

  for (let y = 0; y < CHUNK_SIZE; y++) {
    for (let z = 0; z < CHUNK_SIZE; z++) {
      for (let x = 0; x < CHUNK_SIZE; x++) {
        const id = chunk.get(x, y, z);
        const idx = (y * CHUNK_SIZE + z) * CHUNK_SIZE + x;
        let ghost: FluidMemory | undefined;
        if (id === AIR) {
          const g = latchedBefore?.get(idx);
          if (!g || now < g.seen || now - g.seen >= GHOST_SECONDS) continue;
          ghost = g; // cellule de fluide qui vient de se vider : on la garde affichée un instant
        }
        const def = registry.get(id);
        const fl = ghost ? { fluid: ghost.fluid, level: ghost.level, source: false } : def.fluid;
        if (fl) {
          const fdef = registry.fluidDef(fl.fluid)!;
          const aboveSame = registry.get(blockAt(x, y + 1, z)).fluid?.fluid === fl.fluid;
          // Cellule en train de se remplir sous du fluide : l'eau est accrochée au plafond de la cellule et s'allonge vers le bas
          // (un seizième à la fois), jusqu'à la remplir ; ensuite seulement la cellule du dessous commence.
          const belowSame = registry.get(blockAt(x, y - 1, z)).fluid?.fluid === fl.fluid;
          const shown = ghost ? ghost.level : shownLevel(x, y, z, fl.fluid);
          if (!fl.source) latchedNow.set(idx, { fluid: fl.fluid, level: shown, seen: ghost ? ghost.seen : now });
          if (ghost) ghostUntil = Math.max(ghostUntil, ghost.seen + GHOST_SECONDS);
          const hanging = aboveSame && !belowSame && shown < FLUID_LEVELS && !fl.source;
          const hangBottom = 1 - shown / FLUID_LEVELS;
          for (const face of FACES) {
            const [dx, dy, dz] = face.dir;
            const nd = registry.get(blockAt(x + dx, y + dy, z + dz));
            // Le dessous d'une cellule suspendue est la surface visible de l'eau, même avec de la pierre dessous (l'eau est plus haut que le sol).
            const hangFace = hanging && dy === -1 && nd.fluid?.fluid !== fl.fluid;
            if (!hangFace && (nd.fluid?.fluid === fl.fluid || !nd.transparent || nd.barrier)) continue;
            const base = fPositions.length / 3;
            const shade = face.shade;
            const r = srgbToLinear((fdef.color >> 16) & 255) * shade;
            const g = srgbToLinear((fdef.color >> 8) & 255) * shade;
            const b = srgbToLinear(fdef.color & 255) * shade;
            for (const [cx, cy, cz] of face.corners) {
              const corner = (y * 17 + z + cz) * 17 + x + cx;
              if (hanging) {
                fPositions.push(x + cx, y + (cy ? 1 : hangBottom), z + cz);
                fTops.push(cy ? -1 : HANG_KEY + corner); // seule la face du bas, qui descend, est animée
              } else {
                fPositions.push(x + cx, y + (cy ? cornerHeight(x + cx, y, z + cz, fl.fluid) : 0), z + cz);
                fTops.push(cy && !aboveSame ? corner : -1);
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
      ? { fluid: { positions: new Float32Array(fPositions), normals: new Float32Array(fNormals), colors: new Float32Array(fColors), indices: new Uint32Array(fIndices), faceCount: fluidFaces, tops: new Float32Array(fTops) }, latched: latchedNow, ...(ghostUntil > 0 ? { ghostUntil } : {}) }
      : {}),
  };
}
