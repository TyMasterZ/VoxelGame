/**
 * Maillage des fluides d'un chunk : une surface translucide à part, dont chaque sommet porte de quoi l'animer (voir `render/fluidFront.ts`).
 * L'eau posée peu profonde suit un contour lissé (`fluidOutline.ts`) au lieu du bord des cases.
 */
import { FLUID_LEVELS, type BlockRegistry, type FluidDef } from "./blocks";
import { blockIndex, CHUNK_SIZE } from "./chunk";
import { CORNERS, DRY, NONE, outline, OUTLINE_SIDES, SOON, WET, type OutlinePiece, type OutlinePoint } from "./fluidOutline";
import { createSurface, EDGE_HEIGHT, FALLING, RIM_HEIGHT, type ShownFluid, WATER_TOP } from "./fluidSurface";
import { NO_PULL, type Pull, type Streams } from "./fluidStreams";
import { FACES, Floats, Indices, srgbToLinear } from "./meshBuffers";
import { isSpring, type SpringCell } from "./springs";
import { sheetProfile } from "./water/sheet";
import { WATER } from "./water/terrain";

/** Surfaces des fluides d'un chunk : quatre sommets et deux triangles par face. */
export interface FluidMesh {
  positions: Float32Array;
  normals: Float32Array;
  /** Couleurs RGBA. */
  colors: Float32Array;
  indices: Uint32Array;
  faceCount: number;
  /** Présent pour les chutes minces : un haut nouveau y est celui d'une chute déjà là. */
  thin?: true;
  /** Par sommet : son déplacement (x, z) vers la paroi d'une chute mince, à ajouter une fois le reste calculé : les autres places sont sans lui. */
  pulls: Float32Array;
  /** Par sommet : ce déplacement change de tant (x, z) par bloc au-dessus de lui ; un sommet qui descend suit ainsi l'arête de la chute. */
  leans: Float32Array;
  /** Par sommet : ce qui l'anime, une clé stable d'un maillage à l'autre (coin de surface, ou une des clés ci-dessous), ou -1 s'il est fixe. */
  tops: Float32Array;
  /** Par sommet : courant (x, z ; longueur 0 à 1) et écume (0 à 1), ou `FALLING` sur la paroi d'une chute. */
  flows: Float32Array;
  /** Par sommet : allure de l'animation (1 = l'eau, 1/c² pour un fluide visqueux), négative pour un fluide brûlant. */
  traits: Float32Array;
  /** Par sommet : 1 pour un fluide en nappe (la hauteur glisse sur un battement), 0 sinon. */
  sheets: Float32Array;
  /** Par sommet : 1 pour un coin du haut d'une surface qui remplit sa case (dessinée au plafond, ou à `WATER_TOP`). */
  full: Float32Array;
  /** Par face : sa case (`blockIndex`). */
  cells: Uint16Array;
  /** Cases (`blockIndex`) d'une nappe à surface libre. */
  wet: Uint16Array;
  /** Faces dessinées seulement tant qu'elles bougent : sous une chute qui n'est pas arrivée, et contre elle. */
  brief: Uint32Array;
}

/** Les clés de sommets du dessous d'une cellule suspendue sont décalées de cette valeur (au-delà de toute clé de dessus). */
export const HANG_KEY = 8192;
/** Un sommet « suiveur » partage l'animation du coin dont la clé est (valeur - FOLLOW_KEY), mais garde sa hauteur fixe : il glisse avec lui au lieu de sauter. */
export const FOLLOW_KEY = 1 << 20;
/** Milieu du dessous d'une chute : sa case est (valeur - HANG_HUB_KEY). */
export const HANG_HUB_KEY = 2 * HANG_KEY;
/** Décalage de clé du bas d'une case de chute que d'autres prolongent : il est déjà en place, et ne bouge plus. */
export const HANG_STILL_KEY = 4 * HANG_KEY;
/** Point de la dernière eau d'une nappe, qui se vide : il est décrit à sa place de départ, et `flows` porte son déplacement (x, y, z) jusqu'à la fin. */
export const DRAIN_KEY = 1 << 21;
/** Centre d'une case au bord de l'eau : sa case est (valeur - HUB_KEY). */
export const HUB_KEY = 1 << 22;
/** Point du contour de l'eau, en haut du bord et à son pied : repéré par sa position. */
export const RIM_TOP = 1 << 23;
export const RIM_FOOT = RIM_TOP + 1;

/** Angle libre d'une colonne d'eau : son rayon, et le nombre de facettes de son arrondi (case). */
const PILLAR_RADIUS = 0.3;
const PILLAR_FACETS = 4;
/** Part la plus grande de l'épaisseur d'une chute que prend un arrondi. */
const ROUNDNESS = 0.4;
/** Bas et haut d'une chute : retrait de ses angles libres, et des angles partagés avec une colonne plus longue ou plus courte d'un bloc. */
const TIP = 0.3;
const STAGGER = 0.5;

/** De combien le dernier film d'une eau qui sèche finit sous la surface du sol, qui le cache (case). */
const SUNK = 0.01;

/** Coins d'une case, rangés par z puis x. */
const CORNERS_ZX = [[0, 0], [1, 0], [0, 1], [1, 1]] as const;

const AROUND = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]] as const;

/**
 * `beside(dx, dz)` : vrai si de l'eau a pu couler dans le chunk voisin de ce côté ; les autres ne sont pas lus. `streams` : les chutes minces des
 * environs, s'il y en a ; elles ont leur propre maillage, et `blockAt` est ce que voit celui-ci. `water` : pour ce maillage-là, celui de l'eau d'où
 * elles partent.
 */
export function createFluidMesher(registry: BlockRegistry, blockAt: (x: number, y: number, z: number) => number, beside: (dx: number, dz: number) => boolean, streams?: Streams, water?: { settled(x: number, y: number, z: number, fluid: string): number }) {
  const thin = water !== undefined;
  const surface = createSurface(registry, blockAt);
  const { fluidAt, vacant, posed, cornerHeight, crossing, drawnHeight, slack, draining, cornerFlow } = surface;
  const positions = new Floats(384);
  const normals = new Floats(384);
  const colors = new Floats(512);
  const pulls = new Floats(256);
  const leans = new Floats(256);
  const indices = new Indices(192);
  const tops = new Floats(128);
  const flows = new Floats(384);
  const traits = new Floats(128);
  const sheets = new Floats(128);
  const full = new Floats(128);
  const cells: number[] = [];
  const wet: number[] = [];
  const brief: number[] = [];
  const springs: number[] = [];
  /** Cases sèches, au bord d'une nappe, dont un angle est peut-être couvert : leur fluide. */
  const shore = new Map<number, string>();

  /** Contenu d'une case pour le repérage des sources qui bouillonnent. */
  const springCell = (x: number, y: number, z: number): SpringCell => {
    if (vacant(x, y, z)) return "vide";
    const f = fluidAt(x, y, z);
    return f?.fluid !== WATER ? "bloc" : f.source ? "source" : "eau";
  };

  /** Couleur (linéaire) d'un fluide, et son allure, négative s'il est brûlant ; calculées une fois. */
  const looks = new Map<FluidDef, { r: number; g: number; b: number; trait: number }>();
  const lookOf = (def: FluidDef) => {
    let look = looks.get(def);
    if (!look) {
      const [r, g, b] = [16, 8, 0].map((shift) => srgbToLinear((def.color >> shift) & 255)) as [number, number, number];
      looks.set(def, (look = { r, g, b, trait: (def.hot ? -1 : 1) / Math.cbrt(def.viscosity) ** 2 }));
    }
    return look;
  };

  /** Hauteur affichée d'un coin (x, z) placé en y : au bord d'une marche, il descend à l'épaisseur de l'eau. */
  const settled = (x: number, y: number, z: number, fluid: string): number => (Number.isInteger(y) && Number.isInteger(x) && Number.isInteger(z) ? y - slack(x, y, z, fluid) : y);

  /**
   * Déplacement du point (x, z) d'une chute mince à la hauteur `y`, entre ceux des deux coins de case qui l'encadrent sur la même arête. Au-dessus
   * d'une chute coupée il n'y a plus rien à suivre : celui de son dernier coin vaut encore.
   */
  const along = (x: number, y: number, z: number): Pull => {
    if (!streams) return NO_PULL;
    const low = Math.floor(y);
    const [a, b] = [streams.pull(x, low, z), y > low && (streams.touches(x, low, z) || streams.touches(x, low + 1, z)) ? streams.pull(x, low + 1, z) : undefined];
    return !b ? a : [a[0] + (b[0] - a[0]) * (y - low), a[1] + (b[1] - a[1]) * (y - low)];
  };

  /** `edge` : le coin (x, y, z) de la chute mince que suit le sommet, s'il n'est pas à cette place même. */
  const vertex = (x: number, y: number, z: number, normal: readonly [number, number, number], shade: number, key: number, flow: readonly [number, number, number], def: FluidDef, brim = false, edge?: readonly [number, number, number]): void => {
    const [ex, ey, ez] = edge ?? [x, y, z];
    const layer = Math.floor(ey);
    const lips = streams !== undefined && Number.isInteger(ex) && Number.isInteger(ez) && [0, 1, 2, 3].some((k) => streams.lip(ex - (k & 1), layer, ez - (k >> 1)));
    const brink = lips && ey === layer;
    // L'eau ne suit que le bord d'où part la chute, et la chute y est à la hauteur de l'eau ; ailleurs, chacune est à sa place.
    const shown = thin ? (brink ? water.settled(ex, ey, ez, def.name) : y) : settled(x, y, z, def.name);
    const follows = lips || (thin && Number.isInteger(ex) && Number.isInteger(ez));
    const own = follows ? along(ex, thin ? ey : layer, ez) : NO_PULL;
    const over = follows && thin && streams!.touches(ex, layer, ez) ? along(ex, ey + 1, ez) : own;
    pulls.push(own[0]);
    pulls.push(own[1]);
    leans.push(over[0] - own[0]);
    leans.push(over[1] - own[1]);
    brim &&= shown === y;
    positions.push3(x, shown, z);
    normals.push3(...normal);
    const { r, g, b, trait } = lookOf(def);
    colors.push3(r * shade, g * shade, b * shade);
    colors.push(def.alpha);
    tops.push(key);
    flows.push3(...flow);
    traits.push(trait);
    sheets.push(def.sheet ? 1 : 0);
    full.push(brim ? 1 : 0);
  };
  /** Ferme la face des quatre derniers sommets. */
  const face = (cell: number, turned = false): void => {
    indices.quad(positions.n / 3 - 4, turned);
    cells.push(cell);
  };

  const STILL = [0, 0, 0] as const;
  const UP = [0, 1, 0] as const;

  const same = (x: number, y: number, z: number, fluid: string): boolean => fluidAt(x, y, z)?.fluid === fluid;
  /** Eau d'une nappe posée sur un sol, à surface libre : son bord suit le contour lissé. */
  const shallow = (x: number, y: number, z: number, fluid: string): boolean => same(x, y, z, fluid) && !same(x, y + 1, z, fluid) && posed(x, y, z);
  /**
   * Eau qui descend une marche : suspendue, peu profonde, juste au-dessus de son pied ou du sol qu'elle va mouiller. Son bord suit le même
   * contour, et rejoint le sol une couche plus bas. Au-dessus du sol sec, seulement l'eau d'une nappe : un jet sort d'un canal, et reste en l'air.
   */
  const sloped = (x: number, y: number, z: number, fluid: string): boolean => {
    const here = fluidAt(x, y, z);
    if (here?.fluid !== fluid || here.source || here.level === FLUID_LEVELS || same(x, y + 1, z, fluid) || !posed(x, y - 1, z)) return false;
    if (same(x, y - 1, z, fluid)) return true;
    // Le pied de la marche du dessus verse comme une nappe.
    const feeders = OUTLINE_SIDES.filter(([dx, dz]) => shallow(x + dx, y, z + dz, fluid) || (same(x + dx, y, z + dz, fluid) && posed(x + dx, y, z + dz) && sloped(x + dx, y + 1, z + dz, fluid)));
    return vacant(x, y - 1, z) && feeders.length > 0 && !feeders.some(([dx, dz]) => registry.get(blockAt(x + dx, y - 1, z + dz)).canal);
  };
  const inside = (x: number, z: number): boolean => x >= 0 && z >= 0 && x < CHUNK_SIZE && z < CHUNK_SIZE;
  /** Sol à l'air libre. */
  const dry = (x: number, y: number, z: number): boolean => vacant(x, y, z) && posed(x, y, z);
  /** Une eau pleine qui touche un vide où l'eau n'est pas encore n'a pas coulé : elle garde la forme de son bloc. */
  const block = (x: number, y: number, z: number, fluid: string): boolean => {
    const here = fluidAt(x, y, z)!;
    return here.level === FLUID_LEVELS && OUTLINE_SIDES.some(([dx, dz]) => vacant(x + dx, y, z + dz) && !same(x + dx, y - 1, z + dz, fluid));
  };

  /** Vrai si l'eau de la case avance encore : assez haute, et pas un bloc qui vient d'être posé. */
  const spreads = (x: number, y: number, z: number, fluid: string): boolean => {
    const f = fluidAt(x, y, z);
    return f?.fluid === fluid && (f.source === true || f.level > sheetProfile(registry.fluidDef(fluid)!.viscosity).slope) && !block(x, y, z, fluid);
  };
  /** Valeur d'une case pour le contour de la couche y (voir `fluidOutline.ts`). */
  const stake = (x: number, y: number, z: number, fluid: string, steps = 2): number => {
    if (fluidAt(x, y, z)?.fluid === fluid) return WET;
    if (!vacant(x, y, z)) return NONE;
    // Au-dessus d'une marche, c'est l'eau de la couche du dessous qui compte.
    if (!posed(x, y, z)) return steps > 0 ? stake(x, y - 1, z, fluid, steps - 1) : DRY;
    if (sloped(x, y + 1, z, fluid)) return WET;
    if (draining(x, y, z, fluid)) return DRY;
    const [east, west, south, north] = [spreads(x + 1, y, z, fluid), spreads(x - 1, y, z, fluid), spreads(x, y, z + 1, fluid), spreads(x, y, z - 1, fluid)];
    return (east || west) && (south || north) ? SOON : DRY;
  };

  /**
   * Clé du coin (x, z) de la surface de la couche y, ou -1 s'il ne bouge pas. Au passage d'une couche à l'autre, les deux surfaces sont le même
   * coin : un seul et même mouvement, sinon une marche le temps qu'il dure. À la limite de deux chunks, qui n'animent pas ensemble, il est fixe.
   */
  const cornerKey = (x: number, y: number, z: number, fluid: string): { corner: number; fixed: boolean } => {
    const height = cornerHeight(x, y, z, fluid);
    const joined = height === 0 && crossing(x, y - 1, z, fluid);
    return { corner: ((joined ? y - 1 : y) * 17 + z) * 17 + x, fixed: (joined && y === 0) || (y === CHUNK_SIZE - 1 && height === 1 && crossing(x, y, z, fluid)) };
  };

  /** Contour de l'eau dans la case, ou undefined si elle est entière et garde sa face simple. */
  const contour = (x: number, y: number, z: number, fluid: string): OutlinePiece[] | undefined => {
    const values = AROUND.map(([dx, dz]) => stake(x + dx, y, z + dz, fluid));
    if (!values.some((v) => v === DRY || v === SOON) || (posed(x, y, z) && block(x, y, z, fluid))) return undefined;
    const list = outline((dx, dz) => (dx === 0 && dz === 0 ? WET : values[AROUND.findIndex(([ax, az]) => ax === dx && az === dz)]!));
    return list.some(({ points }) => points.some((p) => !p.corner)) || values.some((v, i) => i % 2 === 0 && v === SOON) ? list : undefined;
  };

  /** Vrai si le dessus de la case, à l'air libre, va jusqu'à ses quatre coins. */
  const whole = (x: number, y: number, z: number, fluid: string): boolean =>
    same(x, y, z, fluid) && !same(x, y + 1, z, fluid) && !((posed(x, y, z) || sloped(x, y, z, fluid)) && contour(x, y, z, fluid) !== undefined);
  /**
   * Côté (sx, sz) du coin où une pente touche l'angle de la nappe du dessous, vu de la case vide (x, y, z) au-dessus de cette nappe, ou undefined :
   * entre deux pentes voisines, ou entre une pente et la berge. La nappe monte jusqu'à ce coin : sans ce pan d'angle, la pente finirait sur le côté
   * par une paroi verticale.
   */
  const ridge = (x: number, y: number, z: number, fluid: string): readonly [number, number] | undefined => {
    if (!vacant(x, y, z) || !same(x, y - 1, z, fluid)) return undefined;
    const raised = CORNERS.filter(([cx, cz]) => drawnHeight(x + cx, y, z + cz, fluid) > 1e-3);
    if (raised.length !== 1) return undefined;
    const [cx, cz] = raised[0]!;
    const [sx, sz] = [2 * cx - 1, 2 * cz - 1];
    if (vacant(x + sx, y, z + sz)) return undefined;
    let slopes = 0;
    for (const [dx, dz, ex, ez] of [[sx, 0, cx, 1 - cz], [0, sz, 1 - cx, cz]] as const) {
      if (same(x + dx, y, z + dz, fluid)) {
        if (!whole(x + dx, y, z + dz, fluid) || drawnHeight(x + ex, y - 1, z + ez, fluid) < 1 - 1e-3) return undefined;
        slopes++;
      } else {
        const bank = registry.get(blockAt(x + dx, y, z + dz));
        if (bank.transparent || bank.fluid) return undefined;
      }
    }
    return slopes > 0 && whole(x, y - 1, z, fluid) ? [sx, sz] : undefined;
  };

  /** Case sèche au bord de l'eau de la couche y : posée, ou une couche au-dessus d'un sol. */
  const bank = (x: number, y: number, z: number): boolean => vacant(x, y, z) && (posed(x, y, z) || dry(x, y - 1, z));

  /**
   * Dessine les morceaux d'eau de la case, en éventail, et les parois de leur bord. `foot` : couche du sol de la case, celle du dessous sur une
   * marche ; le bord de l'eau y descend.
   */
  const pieces = (x: number, y: number, z: number, def: FluidDef, list: readonly OutlinePiece[], foot = y): void => {
    const cell = blockIndex(x, y, z);
    const touched = (cx: number, cy: number, cz: number): boolean => [0, 1, 2, 3].some((k) => same(x + cx - (k & 1), cy, z + cz - (k >> 1), def.name));
    /** Hauteur des quatre coins de la case dans la couche, pour les points entre eux. */
    const heightOf = (cx: number, cz: number): number => {
      if (touched(cx, y, cz)) return drawnHeight(x + cx, y, z + cz, def.name);
      if (foot === y) return RIM_HEIGHT;
      return foot >= 0 && touched(cx, foot, cz) ? drawnHeight(x + cx, foot, z + cz, def.name) - 1 : 0;
    };
    const h = CORNERS_ZX.map(([cx, cz]) => settled(x + cx, y + heightOf(cx, cz), z + cz, def.name) - y);
    const flow = [cornerFlow(x, y, z, def.name), cornerFlow(x + 1, y, z, def.name), cornerFlow(x, y, z + 1, def.name), cornerFlow(x + 1, y, z + 1, def.name)];
    const mix = (px: number, pz: number, of: (i: number) => number): number => (of(0) * (1 - px) + of(1) * px) * (1 - pz) + (of(2) * (1 - px) + of(3) * px) * pz;
    /** Vrai si le point est sur un côté que la case partage avec le haut de la marche. */
    const lip = (p: OutlinePoint): boolean =>
      OUTLINE_SIDES.some(([sx, sz]) => (sx !== 0 ? p.x === (sx + 1) / 2 : p.z === (sz + 1) / 2) && posed(x + sx, y, z + sz) && (vacant(x + sx, y, z + sz) || same(x + sx, y, z + sz, def.name)));
    const height = (p: OutlinePoint): number => {
      if (p.corner) return h[p.z * 2 + p.x]!;
      // Contre une colonne pleine, l'eau monte aussi haut qu'elle.
      if (OUTLINE_SIDES.some(([sx, sz]) => (sx !== 0 ? p.x === (sx + 1) / 2 : p.z === (sz + 1) / 2) && same(x + sx, y, z + sz, def.name) && same(x + sx, y + 1, z + sz, def.name) && !sloped(x + sx, y + 1, z + sz, def.name))) return mix(p.x, p.z, (i) => h[i]!);
      return foot === y || lip(p) ? Math.min(RIM_HEIGHT, mix(p.x, p.z, (i) => h[i]!)) : foot - y + RIM_HEIGHT;
    };
    const keyOf = (p: OutlinePoint): number => {
      if (!p.corner) return RIM_TOP;
      const { corner, fixed } = cornerKey(x + p.x, y, z + p.z, def.name);
      return fixed ? -1 : corner;
    };
    const foams = def.viscosity === 1;
    const surfaceVertex = (p: OutlinePoint, hub: boolean): void => {
      const key = hub && !p.corner ? HUB_KEY + cell : keyOf(p);
      const top = hub && !p.corner ? mix(0.5, 0.5, (i) => h[i]!) : height(p);
      vertex(
        x + p.x, y + top, z + p.z, UP, 1, key,
        [mix(p.x, p.z, (i) => flow[i]![0]), mix(p.x, p.z, (i) => flow[i]![1]), foams ? mix(p.x, p.z, (i) => flow[i]![2]) : 0],
        def, p.corner && cornerHeight(x + p.x, y, z + p.z, def.name) === 1,
      );
    };
    for (const { hub, closed, points, side, edge } of list) {
      const n = points.length;
      const last = closed ? n : n - 1;
      for (let i = 0; i < last; i += 2) {
        surfaceVertex(hub, true);
        surfaceVertex(points[i]!, false);
        surfaceVertex(points[(i + 1) % n]!, false);
        surfaceVertex(points[Math.min(i + 2, last) % n]!, false);
        face(cell);
      }
      // Un angle rentrant touche deux côtés de sa case, de part et d'autre de son coin.
      const along = (p: OutlinePoint): number => OUTLINE_SIDES.findIndex(([sx, sz]) => (sx !== 0 ? p.x === hub.x && p.x === (sx + 1) / 2 : p.z === hub.z && p.z === (sz + 1) / 2));
      const segments: [a: OutlinePoint, b: OutlinePoint, side: number, edge: boolean][] = closed ? [] : [[hub, points[0]!, along(points[0]!), false], [points[n - 1]!, hub, along(points[n - 1]!), false]];
      for (let i = 0; i < last; i++) segments.push([points[i]!, points[(i + 1) % n]!, side[i]!, edge[i]!]);
      for (const [a, b, on, ends] of segments) {
        /** Hauteur du pied de la paroi : le sol, ou l'eau d'à côté. */
        let base = (_: OutlinePoint): number => foot;
        // Au bord d'une marche où l'eau s'arrête, la paroi est de hauteur nulle : elle dit d'où l'eau repart, et la ferme pendant qu'elle avance.
        let brink = false;
        if (on >= 0) {
          const [sx, sz] = OUTLINE_SIDES[on]!;
          const [nx, nz] = [x + sx, z + sz];
          if (same(nx, y, nz, def.name)) continue;
          const beside = registry.get(blockAt(nx, y, nz));
          if (!beside.transparent || beside.barrier) continue;
          // Le sol voisin prolonge l'eau, sauf là où elle s'arrête au bord de la case.
          brink = foot === y && !posed(nx, y, nz) && Math.max(height(a), height(b)) < 1e-2;
          if (!ends && !brink && bank(nx, y, nz)) continue;
          if (foot < y && foot >= 0 && same(nx, foot, nz, def.name)) {
            const [low, high] = sx !== 0 ? [[(sx + 1) / 2, 0], [(sx + 1) / 2, 1]] : [[0, (sz + 1) / 2], [1, (sz + 1) / 2]];
            // Là où le bord de cette eau passe par le coin, elle y est à la hauteur d'un bord.
            const rims = contour(nx, foot, nz, def.name)?.flatMap(({ points }) => points.filter((p) => !p.corner)) ?? [];
            const [h0, h1] = [low!, high!].map(([cx, cz]) => {
              const h = settled(x + cx!, foot + drawnHeight(x + cx!, foot, z + cz!, def.name), z + cz!, def.name) - foot;
              return rims.some((p) => p.x === cx! - sx && p.z === cz! - sz) ? Math.min(RIM_HEIGHT, h) : h;
            }) as [number, number];
            base = (p) => foot + h0 + (h1 - h0) * (sx !== 0 ? p.z : p.x);
          }
        }
        const length = Math.hypot(b.x - a.x, b.z - a.z);
        const [ha, hb] = [height(a), height(b)];
        if (length < 1e-6 || (!brink && ha < base(a) - y + 1e-3 && hb < base(b) - y + 1e-3)) continue;
        const normal = [-(b.z - a.z) / length, 0, (b.x - a.x) / length] as const;
        const shade = 0.8 + 0.1 * normal[2] * Math.abs(normal[2]);
        vertex(x + a.x, Math.min(base(a), y + ha), z + a.z, normal, shade, a.corner ? -1 : RIM_FOOT, STILL, def);
        vertex(x + b.x, Math.min(base(b), y + hb), z + b.z, normal, shade, b.corner ? -1 : RIM_FOOT, STILL, def);
        vertex(x + b.x, y + hb, z + b.z, normal, shade, keyOf(b), STILL, def);
        vertex(x + a.x, y + ha, z + a.z, normal, shade, keyOf(a), STILL, def);
        face(cell);
      }
    }
  };

  /** Note les cases sèches autour d'une nappe : leur angle rentrant est peut-être couvert. */
  const wade = (x: number, y: number, z: number, fluid: string): void => {
    for (const [dx, dz] of AROUND) {
      const [nx, nz] = [x + dx, z + dz];
      if (inside(nx, nz) && bank(nx, y, nz)) shore.set(blockIndex(nx, y, nz), fluid);
    }
  };
  /** De même au bord du chunk, pour une nappe du chunk voisin. */
  const wadeAcross = (): void => {
    for (const [cx, cz] of AROUND) {
      if (!beside(cx, cz)) continue;
      // Les cases du voisin qui touchent ce chunk : un côté, ou un coin.
      const span = (c: number): readonly [number, number] => (c < 0 ? [-1, -1] : c > 0 ? [CHUNK_SIZE, CHUNK_SIZE] : [0, CHUNK_SIZE - 1]);
      const [[x0, x1], [z0, z1]] = [span(cx), span(cz)];
      for (let y = 0; y < CHUNK_SIZE; y++)
        for (let z = z0; z <= z1; z++)
          for (let x = x0; x <= x1; x++) {
            const fluid = fluidAt(x, y, z)?.fluid;
            if (fluid && registry.fluidDef(fluid)?.sheet && (shallow(x, y, z, fluid) || sloped(x, y, z, fluid))) wade(x, y, z, fluid);
          }
    }
  };

  /** Vrai si aucune eau ne reste au contact des cases qui se vident avec celle-ci : sinon c'est le bord de cette eau qui les découvre. */
  const alone = new Map<number, boolean>();
  const isolated = (x: number, y: number, z: number, fluid: string): boolean => {
    const at = (cx: number, cz: number): number => (y * 32 + cz + 8) * 32 + cx + 8;
    const known = alone.get(at(x, z));
    if (known !== undefined) return known;
    const group = [[x, z] as const];
    const seen = new Set([at(x, z)]);
    let result = true;
    for (const [cx, cz] of group) {
      for (const [dx, dz] of AROUND) {
        const [nx, nz] = [cx + dx, cz + dz];
        if (same(nx, y, nz, fluid)) result = false;
        if (nx < -2 || nz < -2 || nx > CHUNK_SIZE + 1 || nz > CHUNK_SIZE + 1 || seen.has(at(nx, nz)) || !draining(nx, y, nz, fluid)) continue;
        seen.add(at(nx, nz));
        group.push([nx, nz]);
      }
    }
    for (const key of seen) alone.set(key, result);
    return result;
  };
  /** Une case qui se vide : l'eau qui reste à côté se retire d'elle-même ; la dernière bande s'amincit jusqu'à la ligne de ses centres, et disparaît. */
  const drained = (x: number, y: number, z: number, def: FluidDef): void => {
    const floating = !posed(x, y, z);
    // Sur une pente, elle finit sur la marche du dessous, pas en l'air.
    const step = floating && posed(x, y - 1, z);
    if (floating ? same(x, y - 1, z, def.name) || (step && !isolated(x, y - 1, z, def.name)) : !isolated(x, y, z, def.name)) return;
    // Son pied, sur la marche, se vide avec elle : un seul film pour les deux.
    if (!floating && draining(x, y + 1, z, def.name)) return;
    const gone = (dx: number, dz: number): boolean => draining(x + dx, y, z + dz, def.name);
    const value = (dx: number, dz: number): number => (gone(dx, dz) ? WET : vacant(x + dx, y, z + dz) ? DRY : NONE);
    const beside = AROUND.map(([dx, dz]) => gone(dx, dz));
    // Une eau large (plusieurs cases qui se vident en même temps) descend sur place.
    const wide = floating || [1, 3, 5, 7].some((i) => beside[i - 1] && beside[i] && beside[(i + 1) % 8]);
    // Une eau qui descend sur place passe juste sous le sol : rien n'y reste affiché.
    const drop = (step ? 1 : 0) + (step || (wide && !floating) ? SUNK : 0);
    const ways = AROUND.filter((_, i) => beside[i] && (i % 2 === 0 || (!beside[i - 1] && !beside[(i + 1) % 8])));
    /** Où finit un point de la case. */
    const end = (p: OutlinePoint): readonly [number, number] => {
      if (wide) return [p.x, p.z];
      let best: readonly [number, number] = [0.5, 0.5];
      let least = Infinity;
      for (const [dx, dz] of ways) {
        const across = dx !== 0 && dz !== 0;
        const t = across && (p.x % 1 === 0 || p.z % 1 === 0) ? 1 : Math.min(1, Math.max(0, (2 * ((p.x - 0.5) * dx + (p.z - 0.5) * dz)) / (dx * dx + dz * dz)));
        const [ex, ez] = [0.5 + (dx * t) / 2, 0.5 + (dz * t) / 2];
        const distance = Math.hypot(ex - p.x, ez - p.z);
        if (distance < least) [least, best] = [distance, [ex, ez]];
      }
      return best;
    };
    const fan = (cx: number, cz: number, { hub, closed, points }: OutlinePiece, to: (p: OutlinePoint) => readonly [number, number]): void => {
      const n = points.length;
      const last = closed ? n : n - 1;
      const put = (p: OutlinePoint, thick: boolean): void => {
        const [ex, ez] = to(p);
        const top = thick || p.corner ? EDGE_HEIGHT : RIM_HEIGHT;
        vertex(cx + p.x, y + top, cz + p.z, UP, 1, DRAIN_KEY, [ex - p.x, -top - drop, ez - p.z], def);
      };
      for (let i = 0; i < last; i += 2) {
        put(hub, true);
        for (const j of [i, i + 1, Math.min(i + 2, last)]) put(points[j % n]!, false);
        face(blockIndex(x, y, z));
      }
    };
    for (const piece of outline(value)) fan(x, z, piece, end);
    // Le passage entre deux cases en diagonale déborde sur leurs voisines sèches : une seule des deux le dessine.
    for (const [dx, dz] of ways) {
      if (dx === 0 || dz !== 1) continue;
      for (const [sx, sz] of [[dx, 0], [0, dz]] as const) {
        const [hx, hz] = [(dx + 1) / 2 - sx, (dz + 1) / 2 - sz];
        for (const piece of outline((ox, oz) => value(sx + ox, sz + oz))) if (piece.hub.x === hx && piece.hub.z === hz) fan(x + sx, z + sz, piece, () => [hx, hz]);
      }
    }
  };

  /** Vrai si la case, vide, est juste sous le bout d'une chute. */
  const hangsOver = (x: number, y: number, z: number, fluid: string): boolean => vacant(x, y, z) && ending(x, y + 1, z, fluid);
  /**
   * Rayon, au plan de hauteur `plane`, de l'arrondi d'un coin de la colonne (x, z) ; (sx, sz) : le côté du coin. Seulement si aucune autre eau ni
   * aucun bloc ne le touche, dans la couche du dessus comme dans celle du dessous : une colonne s'élargit d'elle-même là où elle rejoint de l'eau.
   */
  const radius = (x: number, plane: number, z: number, sx: number, sz: number, fluid: string): number => {
    if (streams && [plane - 1, plane].some((y) => streams.lip(x, y, z) || [[sx, 0], [0, sz], [sx, sz]].some(([dx, dz]) => (thin ? streams.full : streams.passes)(x + dx!, y, z + dz!)))) return 0;
    for (const y of [plane - 1, plane]) {
      const own = same(x, y, z, fluid);
      if (same(x + sx, y, z, fluid) || same(x, y, z + sz, fluid) || same(x + sx, y, z + sz, fluid)) return 0;
      if (own && (!vacant(x + sx, y, z) || !vacant(x, y, z + sz))) return 0;
    }
    // L'angle rentrant d'une nappe voisine couvre la case d'à côté, et touche ce coin.
    if ((dry(x + sx, plane, z) && same(x + sx, plane, z - sz, fluid)) || (dry(x, plane, z + sz) && same(x - sx, plane, z + sz, fluid))) return 0;
    // De même deux couches plus bas, pour une nappe en diagonale : son angle rentrant monte le long de la colonne.
    if (same(x + sx, plane - 2, z + sz, fluid) && (dry(x + sx, plane - 2, z) || dry(x, plane - 2, z + sz))) return 0;
    // Le bout incliné d'une chute voisine descend encore d'un bloc le long de celle-ci.
    if (hangsOver(x + sx, plane, z, fluid) || hangsOver(x, plane, z + sz, fluid)) return 0;
    // De même vers le haut, pour une colonne voisine coupée un ou deux blocs plus bas.
    for (const [nx, nz] of [[x + sx, z], [x, z + sz]] as const)
      for (const cy of [plane - 2, plane - 3]) if (same(nx, cy, nz, fluid) && severed(nx, cy, nz, fluid)) return 0;
    if (!thin) return PILLAR_RADIUS;
    const [a, b, c, d] = CORNERS_ZX.map(([cx, cz]) => along(x + cx, plane, z + cz)) as [Pull, Pull, Pull, Pull];
    return Math.min(PILLAR_RADIUS, ROUNDNESS * (1 + Math.min(b[0] - a[0], d[0] - c[0], c[1] - a[1], d[1] - b[1])));
  };
  /** De combien de cases pleines la colonne (x, z) dépasse la case y dans le sens `way` (0, 1 ou 2), ou -1 si elle ne va pas jusqu'à elle. */
  const beyond = (x: number, y: number, z: number, way: number, fluid: string): number => {
    const filled = (cy: number): boolean => same(x, cy, z, fluid) && (fluidAt(x, cy, z)!.level === FLUID_LEVELS || same(x, cy + 1, z, fluid));
    return !filled(y) ? -1 : !filled(y + way) ? 0 : filled(y + 2 * way) ? 2 : 1;
  };
  /**
   * Décalage d'un coin du bout d'une colonne par rapport à sa case, vers l'extérieur du bout. `way` : -1 pour le bas, 1 pour le haut. Le bout est
   * continu d'une colonne à sa voisine, et se retire à ses extrémités.
   */
  const reach = (x: number, y: number, z: number, sx: number, sz: number, way: number, fluid: string): number => {
    const beside = [[x + sx, z], [x, z + sz]] as const;
    const longest = Math.max(...beside.map(([nx, nz]) => beyond(nx, y, nz, way, fluid)));
    if (longest >= 0) return longest * STAGGER;
    if (beside.some(([nx, nz]) => same(nx, y, nz, fluid))) return 0;
    const open = beside.filter(([nx, nz]) => vacant(nx, y, nz));
    for (const back of [1, 2]) if (open.some(([nx, nz]) => beyond(nx, y - back * way, nz, way, fluid) === 0)) return -back * STAGGER;
    return open.length > 0 ? -TIP : 0;
  };
  /** Vrai pour la dernière case d'une chute, dont le bas descend encore quand elle vient d'apparaître. */
  const ending = (x: number, y: number, z: number, fluid: string): boolean => {
    const here = fluidAt(x, y, z);
    if (here?.fluid !== fluid || here.source || here.level !== FLUID_LEVELS || !same(x, y + 1, z, fluid) || sloped(x, y + 1, z, fluid)) return false;
    if (vacant(x, y - 1, z)) return true;
    const under = fluidAt(x, y - 1, z);
    if (under?.fluid === fluid && !under.source && under.level === FLUID_LEVELS && !posed(x, y - 1, z)) return false;
    return AROUND.some(([dx, dz]) => vacant(x + dx, y, z + dz));
  };
  /** Haut d'une chute coupée : une case pleine suspendue, à l'air libre, que rien n'alimente de côté. */
  const severed = (x: number, y: number, z: number, fluid: string): boolean => {
    const here = fluidAt(x, y, z)!;
    if (here.source || here.level !== FLUID_LEVELS || !vacant(x, y + 1, z) || posed(x, y, z)) return false;
    return !OUTLINE_SIDES.some(([dx, dz]) => {
      const beside = fluidAt(x + dx, y, z + dz);
      return beside?.fluid === fluid ? beside.source === true || beside.level < FLUID_LEVELS || posed(x + dx, y, z + dz) : same(x + dx, y + 1, z + dz, fluid);
    });
  };

  /** Vrai si la case, en haut d'une chute coupée, borde de ce côté une colonne coupée un ou deux blocs plus bas. */
  const joinsCut = (x: number, y: number, z: number, dx: number, dz: number, fluid: string): boolean => {
    if (!vacant(x + dx, y, z + dz)) return false;
    const top = same(x, y + 1, z, fluid) ? y + 1 : y;
    if (!severed(x, top, z, fluid)) return false;
    return [y - 1, y - 2].some((cy) => top - cy <= 2 && same(x + dx, cy, z + dz, fluid) && severed(x + dx, cy, z + dz, fluid));
  };

  /** Maille la case (x, y, z), qui contient le fluide `fl`. */
  const cell = (x: number, y: number, z: number, fl: ShownFluid): void => {
    if (fl.source && fl.fluid === WATER && isSpring(x, y, z, springCell)) springs.push(blockIndex(x, y, z));
    const def = registry.fluidDef(fl.fluid)!;
    if (fl.level === 0) return streams?.passes(x, y - 1, z) ? undefined : drained(x, y, z, def);
    const owner = blockIndex(x, y, z);
    const aboveSame = fluidAt(x, y + 1, z)?.fluid === fl.fluid;
    const belowSame = fluidAt(x, y - 1, z)?.fluid === fl.fluid;
    const foams = def.viscosity === 1; // la lave a un courant, sans écume
    const hangs = def.sheet === true && !fl.source && fl.level === FLUID_LEVELS && aboveSame;
    if (def.sheet && !aboveSame) wet.push(owner * 2 + (def.hot ? 1 : 0));
    // Au bord d'une nappe posée, le dessus et les parois suivent le contour lissé.
    let outlined = false;
    let foot = y;
    if (def.sheet && !aboveSame) {
      foot = sloped(x, y, z, fl.fluid) ? y - 1 : y;
      if (foot < y || posed(x, y, z)) {
        wade(x, y, z, fl.fluid);
        const list = contour(x, y, z, fl.fluid);
        outlined = list !== undefined;
        if (list) pieces(x, y, z, def, list, foot);
      }
    }
    // Le pied d'une marche : ses côtés à l'air libre sont le bord de l'eau du dessus.
    const stepped = def.sheet === true && aboveSame && sloped(x, y + 1, z, fl.fluid) && contour(x, y + 1, z, fl.fluid) !== undefined;
    // Une colonne ou une chute d'une nappe a ses angles libres arrondis ; son bas descend, et son haut coupé, d'un seul tenant avec ses voisines.
    const pillar = def.sheet === true && !stepped && !outlined && !shallow(x, y, z, fl.fluid);
    const radii = CORNERS.map(([cx, cz]) => {
      if (!pillar) return [0, 0];
      const [low, high] = [0, 1].map((cy) => radius(x, y + cy, z, 2 * cx - 1, 2 * cz - 1, fl.fluid)) as [number, number];
      // Là où la surface descend au fond de la case, elle rejoint l'eau de la couche du dessous.
      return [low, !aboveSame && drawnHeight(x + cx, y, z + cz, fl.fluid) === 0 ? low : high];
    });
    const last = hangs && ending(x, y, z, fl.fluid);
    const prolonged = belowSame && fluidAt(x, y - 1, z)!.level === FLUID_LEVELS;
    const tip = pillar && hangs && vacant(x, y - 1, z);
    // Au-dessus d'un sol ou d'une eau, son bas doit être fermé jusqu'à son arrivée.
    const landing = pillar && last && !tip;
    const cut = pillar && !thin && severed(x, y, z, fl.fluid);
    const reaches = CORNERS.map(([cx, cz]) => (tip || cut ? reach(x, y, z, 2 * cx - 1, 2 * cz - 1, cut ? 1 : -1, fl.fluid) : 0));
    const peak = def.sheet && !aboveSame ? ridge(x, y + 1, z, fl.fluid) : undefined;
    const peaks = (cx: number, cz: number): boolean => peak !== undefined && cx === (peak[0] + 1) / 2 && cz === (peak[1] + 1) / 2;
    const cornerIndex = (cx: number, cz: number): number => CORNERS.findIndex(([x0, z0]) => x0 === cx && z0 === cz);
    /** Hauteur dans la case, et clé, d'un sommet au coin (cx, cz), en haut (`cy` = 1) ou en bas d'une face. */
    const place = (cx: number, cy: number, cz: number, exposed: boolean): [top: number, key: number] => {
      const { corner, fixed } = cornerKey(x + cx, y, z + cz, fl.fluid);
      // Bande de paroi : du niveau de la surface voisine (coin partagé, qu'elle suit) jusqu'au plafond de la case.
      if (exposed) return cy ? [1, -1] : [Math.min(1, drawnHeight(x + cx, y, z + cz, fl.fluid)), corner];
      if (cy) {
        // Sommet de paroi au plafond d'une cellule sous du fluide : il suit le coin de surface voisin au lieu de sauter.
        if (aboveSame) return [1, fixed ? -1 : FOLLOW_KEY + corner];
        // Le haut d'une chute mince coupée descend à plat et d'un bloc : des coins partagés avec des voisines d'une autre hauteur feraient des pointes.
        if (thin) return [1, HUB_KEY + owner];
        if (peaks(cx, cz)) {
          // D'une couche de chunks à l'autre, les deux coins ne s'animent pas ensemble : il est fixe.
          const over = y + 1 < CHUNK_SIZE ? cornerKey(x + cx, y + 1, z + cz, fl.fluid) : { corner: -1, fixed: true };
          return [1 + drawnHeight(x + cx, y + 1, z + cz, fl.fluid), over.fixed ? -1 : over.corner];
        }
        const height = drawnHeight(x + cx, y, z + cz, fl.fluid);
        if (!cut) return [height, fixed ? -1 : corner];
        // Une chute coupée n'a plus rien qui la penche ; vers une colonne plus haute, elle part de la même hauteur qu'elle.
        const lean = reaches[cornerIndex(cx, cz)]!;
        return [(lean > 0 ? WATER_TOP : Math.max(height, WATER_TOP)) + lean, fixed ? -1 : corner];
      }
      // Chute en nappe : son bas descend du plafond de la case quand elle apparaît.
      if (hangs) return [tip ? -reaches[cornerIndex(cx, cz)]! : 0, (last && !prolonged ? HANG_KEY : HANG_STILL_KEY) + corner];
      // Pied de paroi posé sur une surface du dessous qui monte jusqu'au plafond de sa case : il la suit.
      if (y >= 1 && belowSame && drawnHeight(x + cx, y - 1, z + cz, fl.fluid) >= 1 - 1e-3) return [0, FOLLOW_KEY + ((y - 1) * 17 + z + cz) * 17 + x + cx];
      return [0, -1];
    };
    const flowOf = (cx: number, cz: number): [number, number, number] => {
      const [fx, fz, foam] = cornerFlow(x + cx, y, z + cz, fl.fluid);
      return [fx, fz, foams ? foam : 0];
    };
    const fallFlow = [0, 0, !fl.source && (aboveSame || belowSame) ? FALLING : 0] as const;
    /** Point de l'arrondi du coin i, de rayon `r`, à la facette `f`, et la direction où il regarde. */
    const bend = (i: number, r: number, f: number): { px: number; pz: number; nx: number; nz: number } => {
      const [cx, cz] = CORNERS[i]!;
      const angle = (f / PILLAR_FACETS) * (Math.PI / 2);
      const [[ax, az], [bx, bz]] = [OUTLINE_SIDES[(i + 3) % 4]!, OUTLINE_SIDES[i]!];
      const nx = ax * Math.cos(angle) + bx * Math.sin(angle);
      const nz = az * Math.cos(angle) + bz * Math.sin(angle);
      return { px: x + cx - r * (ax + bx) + r * nx, pz: z + cz - r * (az + bz) + r * nz, nx, nz };
    };
    /** Dessus ou dessous d'une colonne, en éventail depuis son milieu. */
    const lid = (cy: 0 | 1, shade: number): void => {
      const normal = cy ? UP : ([0, -1, 0] as const);
      const ring = CORNERS.flatMap(([cx, cz], i) => {
        const r = radii[i]![cy]!;
        const [top, key] = place(cx, cy, cz, false);
        const edge = [x + cx, y + top, z + cz] as const;
        return Array.from({ length: r > 0 ? PILLAR_FACETS + 1 : 1 }, (_, f) => ({ ...bend(i, r, f), top, key, cx, cz, edge }));
      });
      if (!cy) ring.reverse();
      const n = ring.length;
      // Le milieu garde l'avance que ses angles libres perdent.
      const base = CORNERS.reduce((sum, [cx, cz], i) => sum + settled(x + cx, y + place(cx, cy, cz, false)[0], z + cz, fl.fluid) - y + ((cy ? cut : tip) && reaches[i]! === -TIP ? (cy ? TIP : -TIP) : 0), 0) / 4;
      const middle = CORNERS.map(([cx, cz]) => along(x + cx, y + place(cx, cy, cz, false)[0], z + cz)).reduce<[number, number]>((sum, p) => [sum[0] + p[0] / 4, sum[1] + p[1] / 4], [0, 0]);
      const put = (i: number): void => {
        const p = ring[i % n]!;
        vertex(p.px, y + p.top, p.pz, normal, shade, p.key, cy ? flowOf(p.cx, p.cz) : fallFlow, def, cy === 1 && cornerHeight(x + p.cx, y, z + p.cz, fl.fluid) === 1, p.edge);
      };
      for (let i = 0; i < n; i += 2) {
        vertex(x + 0.5, y + base, z + 0.5, normal, shade, cy ? HUB_KEY + owner : hangs ? HANG_HUB_KEY + owner : -1, cy ? flowOf(0, 0) : fallFlow, def);
        if (thin) pulls.a.set(middle, pulls.n - 2);
        put(i);
        put(i + 1);
        put(Math.min(i + 2, n));
        face(owner);
      }
    };
    // Une cellule sous du même fluide est une colonne pleine (rideau) : plus de cellule suspendue, un trou et une cascade se dessinent pareil.
    for (const { dir, corners, shade } of FACES) {
      const [dx, dy, dz] = dir;
      // Entre deux colonnes coupées à des hauteurs voisines, le haut de la plus courte monte déjà jusqu'à la plus longue.
      if (pillar && !thin && dy === 0 && fl.level === FLUID_LEVELS && joinsCut(x, y, z, dx, dz, fl.fluid)) continue;
      if ((outlined && (dy >= 0 || foot < y)) || (stepped && dy === 0 && vacant(x + dx, y, z + dz))) continue;
      const nd = registry.get(blockAt(x + dx, y + dy, z + dz));
      const sameSide = same(x + dx, y + dy, z + dz, fl.fluid) && !(thin && dy === 0 && streams!.lip(x + dx, y, z + dz));
      // La chute mince prolonge son bord.
      if (!thin && dy < 0 && streams?.lip(x, y, z) && streams.passes(x, y - 1, z)) continue;
      // Un pan d'angle couvre déjà ce côté.
      if (def.sheet && dy === 0 && !aboveSame && !sameSide) {
        const side = ridge(x + dx, y, z + dz, fl.fluid);
        if (side && (dx !== 0 ? side[0] === -dx : side[1] === -dz)) continue;
      }
      // Une cellule sous du fluide dont la voisine est moins remplie (et sans fluide au-dessus d'elle) a une paroi à l'air libre
      // au-dessus de la surface voisine : cette bande est dessinée, sinon la cellule paraît vide.
      let exposed = false;
      if (sameSide && dy === 0 && aboveSame) {
        const side = fluidAt(x + dx, y, z + dz)!;
        exposed = !side.source && side.level < FLUID_LEVELS && !same(x + dx, y + 1, z + dz, fl.fluid);
      }
      // Sous un plafond solide, la surface de l'eau reste visible quand elle n'atteint pas ce plafond : sinon la cellule paraît vide.
      const openTop = dy === 1 && !sameSide && corners.some(([cx, , cz]) => drawnHeight(x + cx, y, z + cz, fl.fluid) < 1 - 1e-3);
      if (!exposed && !openTop && (sameSide || !nd.transparent || nd.barrier)) continue;
      if (exposed && corners.every(([cx, cy, cz]) => cy === 1 || drawnHeight(x + cx, y, z + cz, fl.fluid) >= 1 - 1e-3)) continue;
      if (dy !== 0 && ((dy > 0 ? cut : tip) || radii.some((r) => r[dy > 0 ? 1 : 0]! > 0))) {
        lid(dy > 0 ? 1 : 0, shade);
        continue;
      }
      const base = positions.n / 3;
      // Sous le bout d'une chute voisine, la paroi ne monte que jusqu'à lui, et le suit.
      const under = def.sheet === true && dy === 0 && hangsOver(x + dx, y, z + dz, fl.fluid);
      for (const [cx, cy, cz] of corners) {
        let [top, key] = place(cx, cy, cz, exposed);
        if (under && cy) [top, key] = [1 - reach(x + dx, y + 1, z + dz, dx !== 0 ? -dx : 2 * cx - 1, dz !== 0 ? -dz : 2 * cz - 1, -1, fl.fluid), HANG_KEY + ((y + 1) * 17 + z + cz) * 17 + x + cx];
        // Sur un bloc, le pied d'une paroi ne suit pas l'eau de la couche du dessous.
        if (dy === 0 && !cy && !exposed && key >= FOLLOW_KEY && posed(x + dx, y, z + dz)) key = -1;
        // Les parois s'arrêtent à l'arrondi de leurs angles.
        const r = dy === 0 ? radii[cornerIndex(cx, cz)]![cy]! : 0;
        vertex(x + cx + (dx === 0 ? r * (1 - 2 * cx) : 0), y + top, z + cz + (dz === 0 ? r * (1 - 2 * cz) : 0), dir, shade, key, dy === 1 ? flowOf(cx, cz) : dy === 0 ? fallFlow : STILL, def, cy === 1 && cornerHeight(x + cx, y, z + cz, fl.fluid) === 1, [x + cx, y + top, z + cz]);
      }
      // Dessus d'une nappe : coupé par la diagonale la plus haute, pour que les bords descendent pareil de tous les côtés, sans replat en l'air.
      const at = (corner: number): number => positions.a[(base + corner) * 3 + 1]!;
      const crest = peak && dy === 1 ? corners.findIndex(([cx, , cz]) => peaks(cx, cz)) : -1;
      face(owner, crest >= 0 ? crest % 2 === 1 : dy === 1 && def.sheet === true && at(1) + at(3) > at(0) + at(2) + 1e-4);
    }
    if (landing) {
      const first = cells.length;
      lid(0, 0.5);
      for (let f = first; f < cells.length; f++) brief.push(f);
    }
    // Contre une chute voisine qui descend encore, la paroi se découvre sous elle ; sur une marche, jusqu'au sol de la couche du dessous.
    if (def.sheet) for (const layer of foot < y ? [y, foot] : [y]) for (const { dir: [dx, dy, dz], corners, shade } of FACES) {
      if (dy !== 0 || !ending(x + dx, layer, z + dz, fl.fluid) || (vacant(x + dx, layer - 1, z + dz) && same(x, layer - 1, z, fl.fluid))) continue;
      const falls = vacant(x + dx, layer - 1, z + dz);
      for (const [cx, cy, cz] of corners) {
        const [sx, sz] = [dx !== 0 ? -dx : 2 * cx - 1, dz !== 0 ? -dz : 2 * cz - 1];
        const key = cy ? HANG_KEY + (layer * 17 + z + cz) * 17 + x + cx : -1;
        const height = layer - (cy && falls ? reach(x + dx, layer, z + dz, sx, sz, -1, fl.fluid) : 0);
        vertex(x + cx, height, z + cz, [dx, 0, dz], shade, key, fallFlow, def);
      }
      brief.push(cells.length);
      face(owner);
    }
    // Arrondi des angles libres, d'un côté à l'autre.
    radii.forEach(([low, high], i) => {
      if (!low && !high) return;
      const [cx, cz] = CORNERS[i]!;
      const [foot, head] = [place(cx, 0, cz, false), place(cx, 1, cz, false)];
      for (let f = 0; f < PILLAR_FACETS; f++) {
        for (const [at, cy] of [[f, 0], [f + 1, 0], [f + 1, 1], [f, 1]] as const) {
          const { px, pz, nx, nz } = bend(i, (cy ? high : low)!, at);
          const [top, key] = cy ? head : foot;
          vertex(px, y + top, pz, [nx, 0, nz], 0.8 + 0.1 * nz * Math.abs(nz), key, fallFlow, def, false, [x + cx, y + top, z + cz]);
        }
        face(owner);
      }
    });
  };

  /** Couvre les angles rentrants des nappes sur les cases sèches, puis rend le maillage. */
  const finish = (): { springs?: Uint16Array; fluid?: FluidMesh } => {
    wadeAcross();
    for (const [index, fluid] of shore) {
      const [x, y, z] = [index % CHUNK_SIZE, Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE)), Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE];
      // Au pied d'une marche, l'eau de la couche du dessus couvre déjà cette case.
      if (posed(x, y, z) && (sloped(x, y + 1, z, fluid) || AROUND.some(([dx, dz]) => sloped(x + dx, y + 1, z + dz, fluid)))) continue;
      pieces(x, y, z, registry.fluidDef(fluid)!, outline((dx, dz) => stake(x + dx, y, z + dz, fluid)), posed(x, y, z) ? y : y - 1);
    }
    return {
      ...(springs.length > 0 ? { springs: Uint16Array.from(springs) } : {}),
      ...(cells.length > 0
        ? {
            fluid: {
              positions: positions.done(), normals: normals.done(), colors: colors.done(), pulls: pulls.done(), leans: leans.done(), indices: indices.done(), faceCount: cells.length, ...(thin ? { thin } : {}), tops: tops.done(), flows: flows.done(),
              traits: traits.done(), sheets: sheets.done(), full: full.done(), cells: Uint16Array.from(cells), wet: Uint16Array.from(wet), brief: Uint32Array.from(brief),
            },
          }
        : {}),
    };
  };

  return { cell, finish, settled };
}
