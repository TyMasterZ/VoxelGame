import { AIR, FLUID_LEVELS, type BlockRegistry } from "./blocks";
import { atlasCols, atlasRows, tileUv } from "./atlasLayout";
import { blockIndex, CHUNK_SIZE, type Chunk } from "./chunk";
import { isSpring, type SpringCell } from "./springs";
import { WATER } from "./water/terrain";
import type { World } from "./world";

/** Fluide présent dans une cellule : nom, niveau (1..FLUID_LEVELS) et source naturelle. */
interface ShownFluid {
  readonly fluid: string;
  readonly level: number;
  readonly source?: boolean;
}

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  faceCount: number;
  /** Surfaces des fluides (couleurs RGBA, maillage translucide à part) ; absent si le chunk n'en contient pas. */
  fluid?: { positions: Float32Array; normals: Float32Array; colors: Float32Array; indices: Uint32Array; faceCount: number; /** Par sommet : clé du coin de surface (stable d'un maillage à l'autre, pour animer les hauteurs) ou -1 si le sommet n'est pas en surface. */ tops: Float32Array; /** Par sommet : courant (x, z ; longueur 0 à 1) et écume (0 à 1), ou `FALLING` sur la paroi d'une chute. */ flows: Float32Array; /** Par sommet : allure de l'animation (1 = l'eau, 1/c² pour un fluide visqueux), négative pour un fluide brûlant. */ traits: Float32Array; /** Par sommet : 1 pour un fluide en nappe (la hauteur glisse sur un battement), 0 sinon. */ sheets: Float32Array; /** Par sommet : 1 pour un coin du haut d'une surface qui remplit sa case (dessinée au plafond, ou à `WATER_TOP`). */ full: Float32Array };
  /** Cases (`blockIndex`) des sources d'eau qui bouillonnent ; absent s'il n'y en a pas. */
  springs?: Uint16Array;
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
/** Sommet d'une case qui se vide : il part de la hauteur du coin dont la clé est (valeur - DRAIN_KEY) et glisse jusqu'au sol, sans toucher à ce coin. */
export const DRAIN_KEY = 1 << 21;
/** Ajouté à la clé d'un sommet d'une case qui se vide quand son coin touche encore de l'eau : il y reste joint. */
export const HELD_KEY = 8192;
/** Hauteur de surface (fraction de case) à partir de laquelle un coin qui touche de l'eau posée au-dessus la rejoint ; plus bas, une paroi est dessinée. */
const JOIN_HEIGHT = 0.6;

/** Hauteur maximale d'une nappe à un coin qui touche l'air : celle de sa dernière case sur sol plat. Le bord finit en biseau, sans paroi. */
const EDGE_HEIGHT = 2 / FLUID_LEVELS;

/** Hauteur dessinée (fraction de case) de la surface libre d'une nappe qui remplit sa case : un peu sous le plafond. Rendu seulement. */
export const WATER_TOP = 14 / 16;

/** Bout d'un jet : de combien le dessus de la première case de la colonne descend, du côté du jet à l'autre (case). Rendu seulement. */
export const JET_DROP = 10 / 16;

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/** Troisième composante de `flows` sur la paroi d'une chute : l'eau y descend. */
export const FALLING = -1;
/** Pente (en niveaux, sommée sur deux rangées de cases) à partir de laquelle le courant est dessiné à pleine force. */
const FULL_CURRENT = 3;

const srgbToLinear = (c: number) => Math.pow(c / 255, 2.2);

/** Tableau de flottants qui grandit par doublement (au lieu d'un `number[]` recopié à la fin). */
class Floats {
  a: Float32Array;
  n = 0;
  constructor(capacity: number) {
    this.a = new Float32Array(capacity);
  }
  /** Garantit la place pour `k` valeurs de plus. */
  room(k: number): void {
    if (this.n + k <= this.a.length) return;
    let size = this.a.length * 2;
    while (size < this.n + k) size *= 2;
    const next = new Float32Array(size);
    next.set(this.a.subarray(0, this.n));
    this.a = next;
  }
  push3(x: number, y: number, z: number): void {
    this.room(3);
    const a = this.a;
    const n = this.n;
    a[n] = x;
    a[n + 1] = y;
    a[n + 2] = z;
    this.n = n + 3;
  }
  push(v: number): void {
    this.room(1);
    this.a[this.n++] = v;
  }
  done(): Float32Array {
    return this.a.slice(0, this.n);
  }
}

class Indices {
  a: Uint32Array;
  n = 0;
  constructor(capacity: number) {
    this.a = new Uint32Array(capacity);
  }
  /** Les deux triangles d'une face carrée dont le premier sommet est `base`, coupée du sommet 0 au 2, ou du 1 au 3 si `turned`. */
  quad(base: number, turned = false): void {
    if (this.n + 6 > this.a.length) {
      const next = new Uint32Array(this.a.length * 2);
      next.set(this.a);
      this.a = next;
    }
    const a = this.a;
    const n = this.n;
    a[n] = base;
    a[n + 1] = base + 1;
    a[n + 2] = base + 2;
    a[n + 3] = base;
    a[n + 4] = base + 2;
    a[n + 5] = base + 3;
    if (turned) {
      a[n + 2] = base + 3;
      a[n + 3] = base + 1;
    }
    this.n = n + 6;
  }
  done(): Uint32Array {
    return this.a.slice(0, this.n);
  }
}

/** Côté du tableau de lecture : le chunk et une couche de chaque voisin. */
const PAD = CHUNK_SIZE + 2;
const padIndex = (x: number, y: number, z: number): number => ((y + 1) * PAD + z + 1) * PAD + x + 1;
/** Tableau de lecture, réutilisé d'un maillage à l'autre (le maillage est synchrone). */
const pad = new Float64Array(PAD * PAD * PAD);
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
  const fPositions = new Floats(384);
  const fNormals = new Floats(384);
  const fColors = new Floats(512);
  const fIndices = new Indices(192);
  const fTops = new Floats(128);
  const fFlows = new Floats(384);
  const fTraits = new Floats(128);
  const fSheets = new Floats(128);
  const fFull = new Floats(128);
  let fluidFaces = 0;
  const springs: number[] = [];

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

  // Copie du chunk et des faces de ses 6 voisins (bordure d'un bloc) dans un tableau 18³ : chaque lecture devient un accès indexé.
  // Une face voisine n'est copiée que si la couche du chunk qui la touche n'est pas vide (sinon elle n'est jamais lue et son chunk n'a
  // pas à être généré) ; les arêtes, les coins et le reste (NaN) sont lus à la demande, comme avant.
  pad.fill(NaN);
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
  if (!solid) return { positions: new Float32Array(0), normals: new Float32Array(0), colors: new Float32Array(0), uvs: new Float32Array(0), indices: new Uint32Array(0), faceCount: 0 };
  for (const [axis, side] of SLABS) {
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
    if (x >= -1 && x <= CHUNK_SIZE && y >= -1 && y <= CHUNK_SIZE && z >= -1 && z <= CHUNK_SIZE) {
      const i = padIndex(x, y, z);
      const id = pad[i]!;
      if (id === id) return id;
      return (pad[i] = shown(x, y, z));
    }
    return shown(x, y, z);
  };

  /** Fluide présent dans une cellule (coordonnées locales au chunk, voisins compris), d'après le monde. Une case qui se vide n'en a plus. */
  const fluidAt = (x: number, y: number, z: number): ShownFluid | undefined => {
    const f = registry.get(blockAt(x, y, z)).fluid;
    return f?.level === 0 ? undefined : f;
  };

  /** Vide où l'eau peut aller : l'air (ou une case qui se vide). Un bloc transparent (vitre) la retient comme un autre. */
  const vacant = (x: number, y: number, z: number): boolean => blockAt(x, y, z) === AIR || registry.get(blockAt(x, y, z)).fluid?.level === 0;
  /** Posée sur un sol : ni fluide ni vide dessous. */
  const posed = (x: number, y: number, z: number): boolean => !vacant(x, y - 1, z) && !fluidAt(x, y - 1, z);

  /**
   * Niveau dessiné d'une cellule. Le haut d'une chute (rien au-dessus, pas de sol dessous) n'est jamais plus haut que la cellule amont qui
   * l'alimente : la surface descend jusqu'au bord et continue vers le bas, elle ne remonte pas à cause des oscillations du niveau.
   */
  const levelOf = (x: number, y: number, z: number, here: ShownFluid): number => {
    if (here.source || here.level === FLUID_LEVELS) return here.level;
    if (fluidAt(x, y + 1, z)?.fluid === here.fluid) return here.level;
    if (posed(x, y, z)) return here.level; // posé sur un sol : sa vraie hauteur
    let level = here.level;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const side = fluidAt(x + dx, y, z + dz);
      if (side?.fluid !== here.fluid || side.source) continue;
      if (fluidAt(x + dx, y + 1, z + dz)?.fluid === here.fluid) continue; // une colonne voisine ne limite rien
      level = Math.min(level, side.level);
    }
    return level;
  };

  /**
   * Hauteur de la surface d'un fluide au coin (x, z) de la couche y : moyenne, pondérée par leur quantité d'eau, des cellules qui touchent ce coin
   * (les cellules vides et les solides ne comptent pas : une cellule isolée garde sa hauteur) ; 1 si elle atteint `JOIN_HEIGHT` et que du même fluide touche ce coin dans la couche au-dessus. Deux cellules voisines
   * partagent donc la même hauteur sur leur coin commun : la surface est continue, sans marches.
   * Mémorisée par fluide : la même hauteur est demandée par chaque face et chaque cellule qui touchent ce coin.
   */
  const corners = new Map<string, Float64Array>();
  const cornerHeight = (x: number, y: number, z: number, fluid: string): number => {
    let memo = corners.get(fluid);
    if (!memo) corners.set(fluid, (memo = new Float64Array(CHUNK_SIZE * 17 * 17).fill(NaN)));
    const at = (y * 17 + z) * 17 + x;
    const known = memo[at]!;
    if (known === known) return known; // déjà calculée (NaN : pas encore)
    return (memo[at] = cornerHeightOf(x, y, z, fluid));
  };
  /** Eau suspendue versée de côté par une case posée : le bout d'un lit qui se jette dans un bassin, un lac ou un vide. */
  const poured = (x: number, y: number, z: number, fluid: string): boolean =>
    [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => {
      const side = fluidAt(x + dx!, y, z + dz!);
      if (side?.fluid !== fluid || !posed(x + dx!, y, z + dz!)) return false;
      // En nappe, une source ou un pied de chute versent aussi : l'eau penche dès sa sortie, et un escalier devient une seule pente.
      return registry.fluidDef(fluid)?.sheet === true || (!side.source && fluidAt(x + dx!, y + 1, z + dz!)?.fluid !== fluid);
    });
  /**
   * Vrai si l'eau se jette à ce coin : toutes les cases de fluide qui le touchent sont suspendues (partielles, rien au-dessus, pas de sol),
   * l'une au moins est versée de côté, et l'eau n'est pas enfermée là (une case ouverte). La surface y descend au ras de ce qui est dessous.
   */
  const spills = (x: number, y: number, z: number, fluid: string): boolean => {
    let open = false;
    let wet = 0;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid) {
        if (here.source || here.level === FLUID_LEVELS || fluidAt(cx, y + 1, cz)?.fluid === fluid || posed(cx, y, cz)) return false;
        wet |= 1 << k;
      } else if (vacant(cx, y, cz)) open = true;
    }
    if (!open) return false;
    for (let k = 0; k < 4; k++) if (wet & (1 << k) && poured(x - (k & 1), y, z - (k >> 1), fluid)) return true;
    return false;
  };
  /**
   * Vrai si ce coin est au bord d'un vide ou d'une eau en contrebas : une case posée le touche, et une case vide sans sol aussi. Toute la largeur
   * d'un cours descend ainsi au ras du bord, au lieu de s'y arrêter par une paroi. Une source garde sa hauteur, et une nappe aussi basse
   * que son bord aussi : à plat sur le sol, elle clignoterait avec lui.
   */
  const brink = (x: number, y: number, z: number, fluid: string): boolean => {
    let ends = false;
    let edge = false;
    let high = registry.fluidDef(fluid)?.sheet !== true;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid) {
        if (here.source || here.level === FLUID_LEVELS || fluidAt(cx, y + 1, cz)?.fluid === fluid) return false;
        ends ||= posed(cx, y, cz);
        high ||= here.level > EDGE_HEIGHT * FLUID_LEVELS;
      } else if (!edge) edge = vacant(cx, y, cz) && !posed(cx, y, cz);
    }
    return ends && edge && high;
  };
  /**
   * Vrai si, à ce coin, une nappe passe le bord d'un vide entre deux parois : une case posée et une case suspendue s'y touchent, sans sol à
   * découvert à côté. L'eau garde sa hauteur jusque-là : c'est la case au-dessus de la chute qui penche.
   */
  const crossesLip = (x: number, y: number, z: number, fluid: string): boolean => {
    if (registry.fluidDef(fluid)?.sheet !== true) return false;
    let ends = false;
    let hangs = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y, cz)?.fluid === fluid) {
        if (posed(cx, y, cz)) ends = true;
        else hangs = true;
      } else if (vacant(cx, y, cz) && posed(cx, y, cz)) return false;
    }
    return ends && hangs;
  };
  /**
   * Vrai si, à ce coin, une surface penchée passe de la couche y à celle du dessus : d'un côté une eau peu profonde posée sur de l'eau, de
   * l'autre une eau de la couche y sans eau au-dessus (à l'air ou sous un bloc). Une chute, dont la case du haut est pleine, n'en est pas une.
   */
  const crossing = (x: number, y: number, z: number, fluid: string): boolean => {
    let over = false;
    let open = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y, cz)?.fluid !== fluid) continue;
      const above = fluidAt(cx, y + 1, cz);
      if (above?.fluid !== fluid) open = true;
      else over ||= !above.source && above.level < FLUID_LEVELS && fluidAt(cx, y + 2, cz)?.fluid !== fluid;
    }
    return over && open;
  };
  /** Vrai pour le haut d'une chute sortie d'un bloc : une case pleine, suspendue, sous un solide. */
  const gushes = (x: number, y: number, z: number, fluid: string): boolean => {
    const here = fluidAt(x, y, z);
    return here?.fluid === fluid && !here.source && here.level === FLUID_LEVELS && !posed(x, y, z) && !vacant(x, y + 1, z) && !fluidAt(x, y + 1, z);
  };
  /**
   * Vrai pour un trou noyé : une case pleine posée, sous un solide, à côté d'une eau qui monte plus haut qu'elle. Elle est pleine jusqu'au bloc du
   * dessus, sans les 2/16 d'air d'une surface libre.
   */
  const drowned = (x: number, y: number, z: number, fluid: string): boolean => {
    const here = fluidAt(x, y, z);
    if (here?.fluid !== fluid || here.source || here.level !== FLUID_LEVELS || vacant(x, y + 1, z) || fluidAt(x, y + 1, z)) return false;
    return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => fluidAt(x + dx!, y, z + dz!)?.fluid === fluid && fluidAt(x + dx!, y + 1, z + dz!)?.fluid === fluid);
  };
  /**
   * Vrai si ce coin est au pied de la langue d'un jet : d'un côté une eau peu profonde sans rien au-dessus, de l'autre une eau de la couche du
   * dessus au-dessus du vide. La colonne qui la reçoit monte jusqu'à elle.
   */
  const lands = (x: number, y: number, z: number, fluid: string): boolean =>
    registry.fluidDef(fluid)?.sheet === true &&
    [0, 1, 2, 3].some((k) => {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid !== fluid || here.source || here.level === FLUID_LEVELS || fluidAt(cx, y + 1, cz)?.fluid === fluid) return false;
      return [k ^ 1, k ^ 2].some((j) => {
        const ox = x - (j & 1);
        const oz = z - (j >> 1);
        return vacant(ox, y, oz) && fluidAt(ox, y + 1, oz)?.fluid === fluid;
      });
    });
  /**
   * Vrai au milieu d'une langue de jet : deux cases suspendues s'y touchent, dont une que rien de posé n'alimente. Leur surface continue, au lieu
   * de retomber au ras comme au bord d'une chute.
   */
  const arches = (x: number, y: number, z: number, fluid: string): boolean => {
    if (registry.fluidDef(fluid)?.sheet !== true) return false;
    let wet = 0;
    let far = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid) {
        if (here.source || here.level === FLUID_LEVELS || fluidAt(cx, y + 1, cz)?.fluid === fluid || !vacant(cx, y - 1, cz)) return false;
        wet++;
        far ||= !poured(cx, y, cz, fluid);
      } else if (vacant(cx, y, cz) && posed(cx, y, cz)) return false;
    }
    return wet >= 2 && far;
  };
  /** Vrai pour la première case de la colonne qui reçoit un jet allant vers (dx, dz) : la langue suspendue finit à son bord. */
  const receives = (x: number, y: number, z: number, fluid: string, dx: number, dz: number): boolean => {
    const here = fluidAt(x, y, z);
    if (here?.fluid !== fluid || here.source || here.level !== FLUID_LEVELS || posed(x, y, z) || fluidAt(x, y + 1, z)) return false;
    const [ux, uz] = [x - dx, z - dz];
    const tongue = fluidAt(ux, y + 1, uz);
    return tongue?.fluid === fluid && !tongue.source && tongue.level < FLUID_LEVELS && !posed(ux, y + 1, uz) && fluidAt(ux, y + 2, uz)?.fluid !== fluid;
  };
  /** Vrai si la langue d'un jet finit à ce coin : elle y descend jusqu'au sol de sa case, où commence la pente de la colonne. */
  const arrives = (x: number, y: number, z: number, fluid: string): boolean =>
    registry.fluidDef(fluid)?.sheet === true &&
    [0, 1, 2, 3].some((k) =>
      SIDES.some(([dx, dz]) => (dx !== 0 ? k & 1 : k >> 1) === (dx + dz > 0 ? 0 : 1) && receives(x - (k & 1), y - 1, z - (k >> 1), fluid, dx, dz)),
    );
  /** Vrai si ce coin est au bord opposé au jet d'une telle case : le dessus y plonge, dans le sens du jet. */
  const dips = (x: number, y: number, z: number, fluid: string): boolean => {
    if (registry.fluidDef(fluid)?.sheet !== true) return false;
    let far = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y + 1, cz)?.fluid === fluid) return false;
      for (const [dx, dz] of SIDES) {
        if (!receives(cx, y, cz, fluid, dx, dz)) continue;
        // Le coin est du côté (dx, dz) de la case ; sinon c'est le bord d'arrivée, qui reste en haut.
        if ((dx !== 0 ? k & 1 : k >> 1) !== (dx + dz > 0 ? 1 : 0)) return false;
        far = true;
      }
    }
    return far;
  };
  const cornerHeightOf = (x: number, y: number, z: number, fluid: string): number => {
    // Elle touche le bloc à ses quatre coins : sa surface ne s'arrête pas à la hauteur de ses voisines.
    if ([0, 1, 2, 3].some((k) => gushes(x - (k & 1), y, z - (k >> 1), fluid) || drowned(x - (k & 1), y, z - (k >> 1), fluid))) return 1;
    if (lands(x, y, z, fluid)) return 1;
    if (dips(x, y, z, fluid)) return 1 - JET_DROP;
    if (arrives(x, y, z, fluid)) return 0;
    const lip = crossesLip(x, y, z, fluid) || arches(x, y, z, fluid);
    if (!lip && (spills(x, y, z, fluid) || brink(x, y, z, fluid))) return 0;
    // Les deux couches se rejoignent au plafond de la case du bas : ni marche ni fente. Au bord d'une chute, l'eau étalée dessous, sous une
    // paroi, n'y change rien : la pente reste au-dessus de la chute, sur le côté comme au bout.
    if (crossing(x, y, z, fluid)) return 1;
    if (!lip && crossing(x, y - 1, z, fluid)) return 0;
    let sum = 0;
    let squares = 0;
    let n = 0;
    let air = false;
    let full = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid) {
        // Une cellule sous du même fluide est une colonne : elle va jusqu'au plafond de sa case, quel que soit son niveau.
        const fed = fluidAt(cx, y + 1, cz)?.fluid === fluid;
        const h = fed || here.level === FLUID_LEVELS ? 1 : levelOf(cx, y, cz, here) / FLUID_LEVELS;
        // Chaque case pèse selon sa quantité d'eau : celle qui commence à se mouiller ou finit de se vider ne fait pas sauter la surface.
        squares += h * h;
        sum += h;
        n++;
        full ||= h === 1;
      } else air ||= vacant(cx, y, cz);
    }
    const mean = n > 0 ? sum / n : 0;
    const height = sum > 0 ? squares / sum : 0;
    const sheet = registry.fluidDef(fluid)?.sheet === true;
    if (air && !full && !lip && sheet) return Math.min(height, EDGE_HEIGHT);
    // Une couche d'eau posée au-dessus commence au plafond de cette case : la surface la rejoint, sans vide entre les deux. En nappe, toujours au
    // pied d'une chute : même au bord d'une marche, où l'eau est basse.
    if ((mean >= JOIN_HEIGHT || (sheet && full)) && mean < 1) for (let k = 0; k < 4; k++) if (fluidAt(x - (k & 1), y + 1, z - (k >> 1))?.fluid === fluid) return 1;
    return height;
  };

  /**
   * Hauteur dessinée d'un coin : celle de `cornerHeight`, sauf pour la surface libre d'une nappe, abaissée à `WATER_TOP`. Un coin que touche une
   * eau posée au-dessus garde le plafond (colonne, chute, passage d'une couche à l'autre), à moins qu'elle repose sur un sol : ni marche ni fente.
   */
  const drawnHeight = (x: number, y: number, z: number, fluid: string): number => {
    const height = cornerHeight(x, y, z, fluid);
    if (height <= WATER_TOP || registry.fluidDef(fluid)?.sheet !== true) return height;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (gushes(cx, y, cz, fluid) || drowned(cx, y, cz, fluid)) return height;
      if (fluidAt(cx, y + 1, cz)?.fluid === fluid && (vacant(cx, y, cz) || fluidAt(cx, y, cz)?.fluid === fluid)) return height;
    }
    return WATER_TOP;
  };

  /** Vrai si de l'eau touche ce coin : une case qui se vide à côté y reste jointe. */
  const wetAt = (x: number, y: number, z: number, fluid: string): boolean => [0, 1, 2, 3].some((k) => fluidAt(x - (k & 1), y, z - (k >> 1))?.fluid === fluid);
  /** Vrai si la case se vide. */
  const draining = (x: number, y: number, z: number, fluid: string): boolean => {
    const f = registry.get(blockAt(x, y, z)).fluid;
    return f?.level === 0 && f.fluid === fluid;
  };
  /**
   * Côtés par où une case qui se vide se replie : un côté resté sec, face à un côté qui ne l'est pas. C'est son bord arrière : depuis la source
   * vers le bout, ou vers le trou d'une cuve percée.
   */
  const rears = (x: number, y: number, z: number, fluid: string): (readonly [number, number])[] => {
    const dry = (dx: number, dz: number) => vacant(x + dx, y, z + dz) && !draining(x + dx, y, z + dz, fluid);
    return SIDES.filter(([dx, dz]) => dry(dx, dz) && !dry(-dx, -dz));
  };
  /**
   * Devenir d'un coin d'une case qui se vide. Sur un bord arrière : il glisse d'une case vers le bord opposé (en diagonale au coin de deux bords), `fold` = [décalage x, décalage z,
   * hauteur d'arrivée]. Sinon `held` s'il reste joint à l'eau, ou il descend sur place. Tiré du monde, c'est le même pour toutes les cases et
   * tous les chunks qui partagent ce coin : pas de fente.
   */
  const leaving = (x: number, y: number, z: number, fluid: string): { held: boolean; fold: [number, number, number] } => {
    const ways: (readonly [number, number])[] = [];
    let folding = false;
    for (let k = 0; k < 4; k++) {
      const [cx, cz] = [x - (k & 1), z - (k >> 1)];
      // Au-dessus de l'eau, la case descend sur place : repliée, elle découvrirait la surface du dessous avant qu'elle soit là.
      if (!draining(cx, y, cz, fluid) || fluidAt(cx, y - 1, cz)?.fluid === fluid) continue;
      for (const [dx, dz] of rears(cx, y, cz, fluid)) {
        folding = true;
        if (dx === 0 ? (dz > 0) === (k >> 1 === 1) : (dx > 0) === ((k & 1) === 1)) ways.push([-dx, -dz]);
      }
    }
    if (ways.length === 0) return { held: folding && wetAt(x, y, z, fluid), fold: [0, 0, 0] };
    // Axe par axe : au coin de deux bords arrière, il part en diagonale et les deux cases se referment tout à fait.
    const [dx, dz] = [0, 1].map((axis) => {
      const along = ways.map((w) => w[axis]!).filter((d) => d !== 0);
      return along.length > 0 ? along.reduce((s, d) => s + d, 0) / along.length : 0;
    }) as [number, number];
    return { held: false, fold: [dx, dz, wetAt(x + dx, y, z + dz, fluid) ? drawnHeight(x + dx, y, z + dz, fluid) : 0] };
  };

  /** Niveau d'une case pour le courant : 0 au bord d'une chute, null si l'eau n'y va pas. */
  const slopeLevel = (x: number, y: number, z: number, fluid: string): number | null => {
    const here = fluidAt(x, y, z);
    if (here) return here.fluid !== fluid ? null : fluidAt(x, y + 1, z)?.fluid === fluid ? FLUID_LEVELS : here.level;
    return registry.get(blockAt(x, y, z)).solid || fluidAt(x, y - 1, z)?.fluid !== fluid ? null : 0;
  };
  /** Courant (x, z) et écume au coin (x, z) de la surface de la couche y : l'eau suit la pente, et mousse là où elle arrive du dessus. */
  const flows = new Map<string, Map<number, readonly [number, number, number]>>();
  const cornerFlow = (x: number, y: number, z: number, fluid: string): readonly [number, number, number] => {
    const at = (y * 17 + z) * 17 + x;
    let flowsAt = flows.get(fluid);
    if (!flowsAt) flows.set(fluid, (flowsAt = new Map()));
    const known = flowsAt.get(at);
    if (known) return known;
    let foam = 0;
    let still = true;
    let slides = false;
    for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y + 1, cz)?.fluid === fluid) foam = 1;
      const here = fluidAt(cx, y, cz);
      if (here?.fluid === fluid && here.level < FLUID_LEVELS) still = false;
      slides ||= here?.fluid === fluid && !here.source && fluidAt(cx, y - 1, cz)?.fluid === fluid && !fluidAt(cx, y - 1, cz)!.source && fluidAt(cx, y + 1, cz)?.fluid !== fluid;
    }
    // Nappe qui glisse d'une marche à l'autre : le courant se voit sur toute la pente, la mousse reste au pied.
    slides &&= registry.fluidDef(fluid)?.sheet === true;
    if (slides) foam = 0;
    // Le bout d'un cours, au ras du bassin où il se jette, mousse comme l'eau qui l'entoure.
    if (!foam && !slides && (spills(x, y, z, fluid) || brink(x, y, z, fluid))) for (let k = 0; k < 4; k++) {
      const cx = x - (k & 1);
      const cz = z - (k >> 1);
      if (fluidAt(cx, y, cz)?.fluid === fluid && fluidAt(cx, y - 1, cz)?.fluid === fluid) foam = 1;
    }
    let fx = 0;
    let fz = 0;
    // Quatre cases en ligne de part et d'autre du coin : la pente d'un cours d'eau ne baisse que d'un niveau toutes les deux ou trois cases.
    if (!still || foam) for (let side = -1; side <= 0; side++) for (let i = -2; i <= 0; i++) {
      const a = slopeLevel(x + i, y, z + side, fluid);
      const b = slopeLevel(x + i + 1, y, z + side, fluid);
      if (a !== null && b !== null) fx += a - b;
      const c = slopeLevel(x + side, y, z + i, fluid);
      const d = slopeLevel(x + side, y, z + i + 1, fluid);
      if (c !== null && d !== null) fz += c - d;
    }
    const scale = 1 / Math.max(FULL_CURRENT, Math.hypot(fx, fz));
    const flow = [fx * scale, fz * scale, foam] as const;
    flowsAt.set(at, flow);
    return flow;
  };

  /** Contenu d'une case pour le repérage des sources qui bouillonnent. */
  const springCell = (x: number, y: number, z: number): SpringCell => {
    if (vacant(x, y, z)) return "vide";
    const f = fluidAt(x, y, z);
    return f?.fluid !== WATER ? "bloc" : f.source ? "source" : "eau";
  };

  for (let y = 0; y < CHUNK_SIZE; y++) {
    for (let z = 0; z < CHUNK_SIZE; z++) {
      const row = padIndex(0, y, z);
      for (let x = 0; x < CHUNK_SIZE; x++) {
        const p = row + x;
        const id = pad[p]!;
        if (id === AIR) continue;
        const fl = registry.get(id).fluid;
        if (fl) {
          if (fl.source && fl.fluid === WATER && isSpring(x, y, z, springCell)) springs.push(blockIndex(x, y, z));
          const fdef = registry.fluidDef(fl.fluid)!;
          const aboveSame = fluidAt(x, y + 1, z)?.fluid === fl.fluid;
          const belowSame = fluidAt(x, y - 1, z)?.fluid === fl.fluid;
          const foams = fdef.viscosity === 1; // la lave a un courant, sans écume
          const trait = (fdef.hot ? -1 : 1) / Math.cbrt(fdef.viscosity) ** 2;
          // Une case qui se vide ne compte pour personne : ses voisines se dessinent déjà sans elle, et sa surface (avec ses parois à
          // l'air libre) descend seule jusqu'au sol. Elle peut donc disparaître sans que rien ne saute.
          const drained = fl.level === 0;
          const hangs = fdef.sheet === true && !fl.source && fl.level === FLUID_LEVELS && aboveSame;
          // Une cellule sous du même fluide est une colonne pleine (rideau) : plus de cellule suspendue, un trou et une cascade se dessinent pareil.
          for (const face of FACES) {
            const [dx, dy, dz] = face.dir;
            if (drained) {
              if (dy < 0 || (dy === 0 && !vacant(x + dx, y, z + dz))) continue;
              const base = fPositions.n / 3;
              for (const [cx, cy, cz] of face.corners) {
                const { held, fold }: { held: boolean; fold: readonly [number, number, number] } = cy === 1 ? leaving(x + cx, y, z + cz, fl.fluid) : { held: false, fold: [0, 0, 0] as const };
                fPositions.push3(x + cx, held ? y + drawnHeight(x + cx, y, z + cz, fl.fluid) : y, z + cz);
                fTops.push(cy ? DRAIN_KEY + (held ? HELD_KEY : 0) + (y * 17 + z + cz) * 17 + x + cx : -1);
                // Pas de courant sur une case qui se vide : ici, vers où le rendu replie ce coin.
                fFlows.push3(...fold);
                fTraits.push(trait);
                fSheets.push(1);
                fFull.push(0);
                fNormals.push3(dx, dy, dz);
                fColors.push3(srgbToLinear((fdef.color >> 16) & 255) * face.shade, srgbToLinear((fdef.color >> 8) & 255) * face.shade, srgbToLinear(fdef.color & 255) * face.shade);
                fColors.push(fdef.alpha);
              }
              fIndices.quad(base);
              fluidFaces++;
              continue;
            }
            const nd = registry.get(blockAt(x + dx, y + dy, z + dz));
            const sameSide = fluidAt(x + dx, y + dy, z + dz)?.fluid === fl.fluid;
            // Une cellule sous du fluide dont la voisine est moins remplie (et sans fluide au-dessus d'elle) a une paroi à l'air libre
            // au-dessus de la surface voisine : cette bande est dessinée, sinon la cellule paraît vide.
            let exposed = false;
            if (sameSide && dy === 0 && aboveSame) {
              const side = fluidAt(x + dx, y, z + dz)!;
              exposed = !side.source && side.level < FLUID_LEVELS && fluidAt(x + dx, y + 1, z + dz)?.fluid !== fl.fluid;
            }
            // Sous un plafond solide, la surface de l'eau reste visible quand elle n'atteint pas ce plafond : sinon la cellule paraît vide.
            const openTop = dy === 1 && !sameSide && face.corners.some(([cx, , cz]) => drawnHeight(x + cx, y, z + cz, fl.fluid) < 1 - 1e-3);
            if (!exposed && !openTop && (sameSide || !nd.transparent || nd.barrier)) continue;
            if (exposed && face.corners.every(([cx, cy, cz]) => cy === 1 || drawnHeight(x + cx, y, z + cz, fl.fluid) >= 1 - 1e-3)) continue;
            const base = fPositions.n / 3;
            const falling = dy === 0 && !fl.source && (aboveSame || belowSame);
            const shade = face.shade;
            const r = srgbToLinear((fdef.color >> 16) & 255) * shade;
            const g = srgbToLinear((fdef.color >> 8) & 255) * shade;
            const b = srgbToLinear(fdef.color & 255) * shade;
            for (const [cx, cy, cz] of face.corners) {
              // Au passage d'une couche à l'autre, les deux surfaces sont le même coin : un seul et même mouvement, sinon une marche le temps qu'il dure.
              // À la limite de deux chunks, qui n'animent pas ensemble, ce coin ne glisse pas.
              const height = cornerHeight(x + cx, y, z + cz, fl.fluid);
              const joined = height === 0 && crossing(x + cx, y - 1, z + cz, fl.fluid);
              const corner = ((joined ? y - 1 : y) * 17 + z + cz) * 17 + x + cx;
              const fixed = (joined && y === 0) || (y === CHUNK_SIZE - 1 && height === 1 && crossing(x + cx, y, z + cz, fl.fluid));
              if (exposed) {
                // Bande de paroi : du niveau de la surface voisine (coin partagé) jusqu'au plafond de la case.
                const low = drawnHeight(x + cx, y, z + cz, fl.fluid);
                fPositions.push3(x + cx, y + (cy ? 1 : Math.min(1, low)), z + cz);
                // Le bas de la bande suit le coin de la surface voisine (même clé) : sans cela il resterait fixe pendant que la surface bouge, d'où des interstices.
                fTops.push(cy ? -1 : corner);
              } else {
                fPositions.push3(x + cx, y + (cy ? (aboveSame ? 1 : drawnHeight(x + cx, y, z + cz, fl.fluid)) : 0), z + cz);
                // Chute en nappe : son bas descend du plafond de la case quand elle apparaît.
                if (!cy && hangs) {
                  fTops.push(HANG_KEY + corner);
                } else if (cy && fixed) fTops.push(-1);
                else if (cy) {
                  // Sommet de paroi au plafond d'une cellule sous du fluide : il suit le coin de surface voisin au lieu de sauter.
                  fTops.push(aboveSame ? FOLLOW_KEY + corner : corner);
                } else if (y >= 1 && belowSame && drawnHeight(x + cx, y - 1, z + cz, fl.fluid) >= 1 - 1e-3) {
                  // Pied de paroi posé sur une surface du dessous qui monte jusqu'au plafond de sa case : il la suit.
                  fTops.push(FOLLOW_KEY + ((y - 1) * 17 + z + cz) * 17 + x + cx);
                } else fTops.push(-1);
              }
              if (dy === 1) {
                const [fx, fz, foam] = cornerFlow(x + cx, y, z + cz, fl.fluid);
                fFlows.push3(fx, fz, foams ? foam : 0);
              } else fFlows.push3(0, 0, falling ? FALLING : 0);
              fTraits.push(trait);
              fSheets.push(fdef.sheet ? 1 : 0);
              fFull.push(cy && height === 1 ? 1 : 0);
              fNormals.push3(dx, dy, dz);
              fColors.push3(r, g, b);
              fColors.push(fdef.alpha);
            }
            // Dessus d'une nappe : coupé par la diagonale la plus haute, pour que les bords descendent pareil de tous les côtés, sans replat en l'air.
            const at = (corner: number): number => fPositions.a[(base + corner) * 3 + 1]!;
            fIndices.quad(base, dy === 1 && fdef.sheet === true && at(1) + at(3) > at(0) + at(2) + 1e-4);
            fluidFaces++;
          }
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
          if (neighbor !== neighbor) neighbor = blockAt(x + dx, ny, z + dz); // face voisine non copiée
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

  return {
    positions: positions.done(),
    normals: normals.done(),
    colors: colors.done(),
    uvs: uvs.done(),
    indices: indices.done(),
    faceCount,
    ...(springs.length > 0 ? { springs: Uint16Array.from(springs) } : {}),
    ...(fluidFaces > 0
      ? { fluid: { positions: fPositions.done(), normals: fNormals.done(), colors: fColors.done(), indices: fIndices.done(), faceCount: fluidFaces, tops: fTops.done(), flows: fFlows.done(), traits: fTraits.done(), sheets: fSheets.done(), full: fFull.done() } }
      : {}),
  };
}
