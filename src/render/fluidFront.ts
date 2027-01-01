/**
 * Animation de la surface des fluides, sans DOM ni three.js : hauteur et glissement de chaque sommet animé. D'un maillage au suivant, le bord d'une
 * nappe glisse de l'ancien contour affiché au nouveau : elle s'étale, se retire et s'ouvre sans à-coup. Une eau qui naît, ou un trou qui s'ouvre
 * loin de tout bord, part d'un point. Le calcul de l'eau n'y change rien.
 */
import { CHUNK_SIZE } from "../world/chunk";
import { DRAIN_KEY, FALLING, FOLLOW_KEY, HANG_HUB_KEY, HANG_KEY, HANG_STILL_KEY, HUB_KEY, RIM_TOP, type MeshData } from "../world/mesher";
import type { FluidRims } from "./fluidSeal";

/** État d'animation d'un sommet de surface : on glisse de `prev` à `cur` depuis `birth` (secondes). */
export interface FluidTop {
  prev: number;
  cur: number;
  birth: number;
  /** Allure du fluide : 1 pour l'eau, moins pour un fluide visqueux. */
  pace: number;
  /** Fluide en nappe : glissement linéaire, sur un battement ou sur `seconds`. */
  sheet: boolean;
  /** Durée du glissement d'une nappe qui change moins souvent qu'à chaque battement (cuve) ; absente : un battement. */
  seconds?: number;
  /** Décalage horizontal (x, z) au départ, par rapport à la place du sommet ; absent : nul. */
  from?: readonly [number, number];
}

const MORPH_SECONDS = 0.12;
/** Eau en nappe : la surface glisse pendant tout le battement, pour un mouvement continu. */
export const SHEET_MORPH_SECONDS = 0.25;
export const SHADER_SECONDS = { other: MORPH_SECONDS.toFixed(2) };
/** Au-delà de cet écart entre deux changements, la surface était au repos. */
const GLIDE_MAX = 1;

/**
 * Durée du glissement d'une surface en nappe : le temps écoulé depuis son changement précédent (`birth`), pour qu'elle bouge sans arrêt jusqu'au
 * suivant ; un battement si elle était au repos. En temps du fluide, comme `seconds` : `pace` est son allure.
 */
export const glideFor = (birth: number, now: number, pace = 1): number => {
  const since = (now - birth) * pace;
  return birth > 0 && since <= GLIDE_MAX ? Math.max(SHEET_MORPH_SECONDS, since) : SHEET_MORPH_SECONDS;
};

const progress = (t: FluidTop, now: number): number => {
  const u = Math.min(1, Math.max(0, ((now - t.birth) * t.pace) / (t.sheet ? (t.seconds ?? SHEET_MORPH_SECONDS) : MORPH_SECONDS)));
  return t.sheet ? u : u * u * (3 - 2 * u);
};
/** Hauteur affichée à l'instant `now` (secondes) ; le shader fait le même calcul. */
export const morphed = (t: FluidTop, now: number): number => t.prev + (t.cur - t.prev) * progress(t, now);
/** Décalage horizontal affiché à l'instant `now` ; le shader fait le même calcul. */
export const slid = (t: FluidTop, now: number): [number, number] => {
  const rest = 1 - progress(t, now);
  return [(t.from?.[0] ?? 0) * rest, (t.from?.[1] ?? 0) * rest];
};

type Fluid = NonNullable<MeshData["fluid"]>;

/** Un bord dessiné de l'eau dans une couche : ses deux bouts, leur hauteur et leur mouvement. */
interface Edge {
  /** Fluide brûlant (1) ou non (0) : l'un ne part jamais du bord de l'autre. */
  hot: number;
  layer: number;
  ax: number;
  az: number;
  ah: number;
  bx: number;
  bz: number;
  bh: number;
  /** Direction où le bord regarde, vers l'extérieur de l'eau. */
  nx: number;
  nz: number;
  a?: FluidTop;
  b?: FluidTop;
}

/** Ce que l'écran montre de l'eau d'un chunk, et ce qu'il montrait juste avant son dernier maillage. */
export interface FluidMotion {
  tops: Map<number, FluidTop>;
  edges: Edge[];
  /** Cases à surface libre (`blockIndex` × 2, plus 1 pour un fluide brûlant). */
  wet: ReadonlySet<number>;
  at: number;
  before: { edges: Edge[]; wet: ReadonlySet<number> };
  /** Sommets à la limite du chunk, une fois soudés (voir `fluidSeal.ts`). */
  rims?: FluidRims;
}

/** Attributs d'animation de chaque sommet, lus par le shader. */
export interface FluidAttributes {
  aPrev: Float32Array;
  aBirth: Float32Array;
  aTop: Float32Array;
  aSheet: Float32Array;
  aSlide: Float32Array;
}

/** Un chunk voisin a pu être remaillé quelques images plus tôt : pendant ce temps, c'est son bord d'avant qui compte. */
const RECENT = 0.2;
/** Distance maximale (cases) entre un point du nouveau contour et l'ancien bord dont il part. */
const REACH = 1.75;
/** Poids d'un départ du mauvais côté, face à un départ plus lointain. */
const AGAINST = 4;
/** Écart (case) entre les départs de deux points voisins du contour au-delà duquel ils ne viennent pas de la même rive. */
const TORN = 1;
/** Pente la plus forte du contour au départ. */
const STEEP = 0.5;
const LAYER = 17 * 17;
const NOWHERE: ReadonlySet<number> = new Set();
/** Clé d'un point du contour, au 1/1024 de case. */
const RIM_BASE = 2 ** 34;
const rimKey = (x: number, y: number, z: number): number => RIM_BASE + (y * 20_000 + Math.round(x * 1024)) * 20_000 + Math.round(z * 1024);

/** Les bords tels qu'ils sont affichés à l'instant `now`. */
const frozen = (edges: readonly Edge[], now: number): Edge[] =>
  edges.map((e) => {
    const [ax, az] = e.a ? slid(e.a, now) : [0, 0];
    const [bx, bz] = e.b ? slid(e.b, now) : [0, 0];
    return { ...e, ax: e.ax + ax, az: e.az + az, ah: e.a ? morphed(e.a, now) : e.ah, bx: e.bx + bx, bz: e.bz + bz, bh: e.b ? morphed(e.b, now) : e.bh };
  });

/** Départ d'un sommet neuf : où, à quelle hauteur, et l'heure du dernier mouvement de l'eau dont il part. */
interface Start {
  x: number;
  z: number;
  h: number;
  birth: number;
  /** Vrai si l'eau se retire jusqu'au point. */
  ebbs?: boolean;
}

/**
 * Anime le maillage `fluid` d'un chunk : relie chaque sommet à ce que l'écran montrait. `previous` : le mouvement du maillage précédent ;
 * `existed` : le chunk était déjà affiché, même sans eau ; `beside(dx, dz)` : le mouvement d'un chunk voisin ; `adjust` : retouche des états avant
 * leur écriture. `leads` : l'état que suit chaque sommet.
 */
export function animate(
  fluid: Fluid,
  previous: FluidMotion | undefined,
  existed: boolean,
  beside: (dx: number, dz: number) => FluidMotion | undefined,
  now: number,
  adjust?: (tops: Map<number, FluidTop>) => void,
): { motion: FluidMotion; attributes: FluidAttributes; leads: readonly (FluidTop | undefined)[] } {
  const n = fluid.tops.length;
  const { positions, normals } = fluid;
  const attributes: FluidAttributes = {
    aPrev: new Float32Array(n),
    aBirth: new Float32Array(n),
    aTop: new Float32Array(n),
    aSheet: fluid.sheets.map((sheet) => (sheet === 1 ? SHEET_MORPH_SECONDS : 0)),
    aSlide: new Float32Array(n * 2),
  };
  /** Couche de la case à laquelle appartient la face du sommet ; pour un point du contour, celle du sol où il est, même s'il touche le plafond de sa case. */
  const layerOf = (i: number): number => {
    const own = Math.floor(fluid.cells[i >> 2]! / (CHUNK_SIZE * CHUNK_SIZE));
    const y = positions[i * 3 + 1]!;
    return fluid.tops[i]! >= RIM_TOP && y !== own + 1 ? Math.floor(y) : own;
  };
  const tops = new Map<number, FluidTop>();
  const wet: ReadonlySet<number> = new Set(fluid.wet);
  const before = previous ? { edges: frozen(previous.edges, now), wet: previous.wet } : { edges: [], wet: NOWHERE };
  const hotOf = (i: number): number => (fluid.traits[i]! < 0 ? 1 : 0);

  const sides = new Map<number, FluidMotion["before"] | undefined>();
  /** Ce que montrait un chunk voisin. */
  const shownBeside = (dx: number, dz: number): FluidMotion["before"] | undefined => {
    if (dx === 0 && dz === 0) return before;
    const id = (dz + 1) * 3 + dx + 1;
    if (!sides.has(id)) {
      const m = beside(dx, dz);
      sides.set(id, m && (now - m.at < RECENT ? m.before : { edges: frozen(m.edges, now), wet: m.wet }));
    }
    return sides.get(id);
  };
  /** Le même coin, ou point du contour, dans un chunk voisin : l'eau y est peut-être déjà affichée, et bouge avec lui. */
  const twin = (x: number, z: number, keyAt: (x: number, z: number) => number, hot: number): FluidTop | undefined => {
    for (const dx of x === 0 ? [0, -1] : x === CHUNK_SIZE ? [0, 1] : [0])
      for (const dz of z === 0 ? [0, -1] : z === CHUNK_SIZE ? [0, 1] : [0]) {
        const top = dx === 0 && dz === 0 ? undefined : beside(dx, dz)?.tops.get(keyAt(x - dx * CHUNK_SIZE, z - dz * CHUNK_SIZE) * 2 + hot);
        if (top) return top;
      }
    return undefined;
  };

  /** Le point le plus proche de (x, z) sur le bord affiché de la couche, parmi ceux qui regardent du même côté que lui (`facing`, unitaire, si c'est un bord). */
  const nearest = (x: number, z: number, layer: number, hot: number, facing?: readonly [number, number]): Start | undefined => {
    const near: (Start & { distance: number; turned: number; out: number })[] = [];
    /** Le bord le plus proche, où qu'il regarde : le point était-il dans l'eau (elle se retire jusqu'à lui) ou dehors (elle arrive) ? */
    let closest = Infinity;
    let inside = false;
    for (let dx = x < REACH ? -1 : 0; dx <= (x > CHUNK_SIZE - REACH ? 1 : 0); dx++)
      for (let dz = z < REACH ? -1 : 0; dz <= (z > CHUNK_SIZE - REACH ? 1 : 0); dz++) {
        const [ox, oz] = [dx * CHUNK_SIZE, dz * CHUNK_SIZE];
        for (const e of shownBeside(dx, dz)?.edges ?? []) {
          const turned = facing ? 1 - e.nx * facing[0] - e.nz * facing[1] : 0;
          if (e.layer !== layer || e.hot !== hot) continue;
          const [ex, ez] = [e.bx - e.ax, e.bz - e.az];
          const length = ex * ex + ez * ez;
          const t = length > 0 ? Math.min(1, Math.max(0, ((x - ox - e.ax) * ex + (z - oz - e.az) * ez) / length)) : 0;
          const [px, pz] = [e.ax + ex * t + ox, e.az + ez * t + oz];
          const distance = Math.hypot(px - x, pz - z);
          if (distance >= REACH) continue;
          if (distance < closest) [closest, inside] = [distance, (x - px) * e.nx + (z - pz) * e.nz < 0];
          if (turned > 1) continue;
          near.push({ x: px, z: pz, h: e.ah + (e.bh - e.ah) * t, birth: Math.max(e.a?.birth ?? 0, e.b?.birth ?? 0), distance, turned, out: facing ? (px - x) * facing[0] + (pz - z) * facing[1] : 0 });
        }
      }
    let best: Start | undefined;
    let least = Infinity;
    for (const s of near) {
      // À peu près aussi loin, le tronçon qui regarde du même côté l'emporte : une pointe suit la pointe. Une eau qui se retire part de sa rive, une
      // eau qui avance de derrière : sinon deux points voisins viendraient de deux rives opposées.
      const cost = s.distance * (1 + 2 * s.turned) + AGAINST * Math.max(0, inside ? -s.out : s.out);
      if (cost >= least) continue;
      least = cost;
      best = { x: s.x, z: s.z, h: s.h, birth: s.birth, ebbs: inside };
    }
    return best;
  };
  const wasWet = (x: number, layer: number, z: number, hot: number): boolean => {
    const [dx, dz] = [Math.floor(x / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE)];
    return shownBeside(dx, dz)?.wet.has(((layer * CHUNK_SIZE + z - dz * CHUNK_SIZE) * CHUNK_SIZE + x - dx * CHUNK_SIZE) * 2 + hot) === true;
  };
  const isWet = (x: number, layer: number, z: number, hot: number): boolean =>
    x >= 0 && z >= 0 && x < CHUNK_SIZE && z < CHUNK_SIZE ? wet.has(((layer * CHUNK_SIZE + z) * CHUNK_SIZE + x) * 2 + hot) : beside(Math.floor(x / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE)) !== undefined && wasWet(x, layer, z, hot);
  /** Hauteur affichée d'un coin de la surface d'une couche ; le bas d'une pente a son état dans la couche du dessous. */
  const cornerAt = (x: number, layer: number, z: number, hot: number): number | undefined => {
    const at = ((layer * 17 + z) * 17 + x) * 2 + hot;
    const top = previous?.tops.get(at) ?? previous?.tops.get(at - LAYER * 2);
    return top && morphed(top, now);
  };
  /** Hauteur affichée de l'eau au milieu d'une case : son sommet du milieu, sinon ses coins (ceux que le contour coupe n'ont pas d'état). */
  const heightAt = (x: number, layer: number, z: number, hot: number): number | undefined => {
    const middle = x >= 0 && z >= 0 && x < CHUNK_SIZE && z < CHUNK_SIZE ? previous?.tops.get((HUB_KEY + (layer * CHUNK_SIZE + z) * CHUNK_SIZE + x) * 2 + hot) : undefined;
    if (middle) return morphed(middle, now);
    const seen = [0, 1, 2, 3].flatMap((k) => cornerAt(x + (k & 1), layer, z + (k >> 1), hot) ?? []);
    return seen.length > 0 ? seen.reduce((sum, h) => sum + h, 0) / seen.length : undefined;
  };
  const middles = new Map<number, readonly [number, number]>();
  /**
   * Milieu des cases du chunk qui ont changé en même temps que celle-ci et la touchent : elles s'ouvrent, ou se mouillent, d'un seul tenant.
   */
  const middle = (x: number, layer: number, z: number, hot: number): readonly [number, number] => {
    const changed = (cx: number, cz: number): boolean => wasWet(cx, layer, cz, hot) !== isWet(cx, layer, cz, hot);
    const at = (cx: number, cz: number): number => (layer * LAYER + cz * 17 + cx) * 2 + hot;
    const known = middles.get(at(x, z));
    if (known) return known;
    if (x < 0 || z < 0 || x >= CHUNK_SIZE || z >= CHUNK_SIZE) return [x + 0.5, z + 0.5];
    const was = wasWet(x, layer, z, hot);
    const group = [[x, z] as const];
    const seen = new Set([at(x, z)]);
    for (const [cx, cz] of group) {
      for (const [nx, nz] of [[cx + 1, cz], [cx - 1, cz], [cx, cz + 1], [cx, cz - 1]] as const) {
        if (nx < 0 || nz < 0 || nx >= CHUNK_SIZE || nz >= CHUNK_SIZE || seen.has(at(nx, nz)) || !changed(nx, nz) || wasWet(nx, layer, nz, hot) !== was) continue;
        seen.add(at(nx, nz));
        group.push([nx, nz]);
      }
    }
    const mean = [group.reduce((sum, [cx]) => sum + cx + 0.5, 0) / group.length, group.reduce((sum, [, cz]) => sum + cz + 0.5, 0) / group.length] as const;
    for (const key of seen) middles.set(key, mean);
    return mean;
  };
  /** D'où part un point du contour ou un coin neuf : du bord affiché, sinon du centre de la case voisine qui vient de se mouiller ou de sécher. */
  const start = (x: number, z: number, layer: number, hot: number, facing?: readonly [number, number]): Start | undefined => {
    // Sur un escalier, l'eau arrive de la marche du dessus.
    const edge = nearest(x, z, layer, hot, facing) ?? nearest(x, z, layer + 1, hot, facing);
    if (edge) return edge;
    let best: Start | undefined;
    let least = REACH;
    for (let cz = Math.floor(z - 0.51); cz <= z + 0.01; cz++)
      for (let cx = Math.floor(x - 0.51); cx <= x + 0.01; cx++) {
        const distance = Math.hypot(cx + 0.5 - x, cz + 0.5 - z);
        const was = wasWet(cx, layer, cz, hot);
        if (distance >= least || was === isWet(cx, layer, cz, hot)) continue;
        least = distance;
        const [mx, mz] = middle(cx, layer, cz, hot);
        best = { x: mx, z: mz, h: (was ? heightAt(cx, layer, cz, hot) : undefined) ?? layer, birth: 0 };
      }
    return best;
  };

  /** Coins qui portent une chute (elle n'a pas de front), et tous les coins de surface de ce maillage. */
  const curtains = new Set<number>();
  const present = new Set<number>();
  for (let i = 0; i < n; i++) {
    const k = fluid.tops[i]!;
    if (k < 0 || k >= FOLLOW_KEY) continue;
    if (k >= HANG_STILL_KEY) curtains.add((k - HANG_STILL_KEY) * 2 + hotOf(i));
    else if (k >= HANG_HUB_KEY) continue;
    else if (k >= HANG_KEY) curtains.add((k - HANG_KEY) * 2 + hotOf(i));
    else {
      present.add(k * 2 + hotOf(i));
      if (fluid.flows[i * 3 + 2] === FALLING) curtains.add(k * 2 + hotOf(i));
    }
  }

  /** Direction où regarde chaque point du contour. */
  const facings = new Map<number, readonly [number, number]>();
  for (let i = 0; i < n; i++) {
    if (fluid.tops[i] !== RIM_TOP || normals[i * 3 + 1] !== 0) continue;
    const key = rimKey(positions[i * 3]!, layerOf(i), positions[i * 3 + 2]!) * 2 + hotOf(i);
    const known = facings.get(key) ?? [0, 0];
    facings.set(key, [known[0]! + normals[i * 3]!, known[1]! + normals[i * 3 + 2]!]);
  }
  for (const [key, [fx, fz]] of facings) facings.set(key, [fx / (Math.hypot(fx, fz) || 1), fz / (Math.hypot(fx, fz) || 1)]);

  /** Vrai si une chute déjà affichée passait à ce coin. */
  const fell = (x: number, layer: number, z: number, hot: number): boolean =>
    [HANG_KEY, HANG_STILL_KEY].some((base) => {
      const keyAt = (cx: number, cz: number): number => (layer * 17 + cz) * 17 + cx + base;
      return previous?.tops.has(keyAt(x, z) * 2 + hot) || twin(x, z, keyAt, hot) !== undefined;
    });
  /** Points où l'eau se retire. */
  const ebbing = new Set<FluidTop>();
  /** État d'un sommet jamais vu : (x, y, z) sa place, `k` sa clé. */
  const born = (i: number, k: number, x: number, y: number, z: number): FluidTop => {
    const sheet = fluid.sheets[i] === 1;
    const hot = hotOf(i);
    const top: FluidTop = { prev: y, cur: y, birth: now, pace: Math.abs(fluid.traits[i]!), sheet };
    const layer = k >= HUB_KEY || (k >= HANG_HUB_KEY && k < FOLLOW_KEY) ? layerOf(i) : Math.floor((k % HANG_KEY) / LAYER);
    const from = (s: Start | undefined): boolean => {
      if (!s) return false;
      top.from = [s.x - x, s.z - z];
      top.prev = s.h;
      if (s.ebbs) ebbing.add(top);
      top.seconds = glideFor(s.birth, now, top.pace);
      return true;
    };
    if (k >= HUB_KEY) {
      // La case du milieu se lit dans sa clé, que portent aussi les coins du haut d'une chute mince.
      const cell = k >= RIM_TOP ? undefined : k - HUB_KEY;
      const [cx, cz] = cell === undefined ? [Math.floor(x), Math.floor(z)] : [cell % CHUNK_SIZE, Math.floor(cell / CHUNK_SIZE) % CHUNK_SIZE];
      // Le milieu d'une case déjà mouillée, ou d'une colonne dont la case du dessus vient de se vider.
      const height = k >= RIM_TOP ? undefined : wasWet(cx, layer, cz, hot) ? heightAt(cx, layer, cz, hot) : !isWet(cx, layer + 1, cz, hot) && wasWet(cx, layer + 1, cz, hot) ? heightAt(cx, layer + 1, cz, hot) : undefined;
      const facing = k >= RIM_TOP ? facings.get(rimKey(x, layer, z) * 2 + hot) : undefined;
      // L'eau qui passe au-dessus d'une surface la couvre d'emblée et monte depuis elle : en glissant, elle laisserait la case du dessous ouverte.
      const [ux, uz] = [Math.floor(x - 0.01 * (facing?.[0] ?? 0)), Math.floor(z - 0.01 * (facing?.[1] ?? 0))];
      if (k >= RIM_TOP && y === layer + 1 && Number.isInteger(x) && Number.isInteger(z) && fell(x, layer, z, hot)) return top;
      const covered = height === undefined && !wasWet(ux, layer, uz, hot) && wasWet(ux, layer - 1, uz, hot) && !isWet(ux, layer - 1, uz, hot) ? heightAt(ux, layer - 1, uz, hot) : undefined;
      if (height !== undefined) top.prev = height;
      // Une chute déjà là, qu'on vient de couper à son bord.
      else if (cell !== undefined && fluid.thin) return top;
      else if (covered !== undefined) top.prev = covered;
      else if (!from(start(x, z, layer, hot, facing))) top.prev = layer;
      return top;
    }
    if (k >= HANG_KEY) {
      // Le dessous d'une chute part du dessous affiché un bloc plus haut, sinon du plafond ; sous une case déjà mouillée, il est déjà en place.
      if (k < HANG_HUB_KEY ? previous?.tops.has((k - HANG_KEY) * 2 + hot) || previous?.tops.has((k - HANG_KEY + HANG_STILL_KEY) * 2 + hot) : previous?.wet.has((k - HANG_HUB_KEY) * 2 + hot)) return top;
      const above = previous?.tops.get((k + (k >= HANG_HUB_KEY ? CHUNK_SIZE * CHUNK_SIZE : LAYER)) * 2 + hot);
      top.prev = above ? morphed(above, now) : layer + 1;
      return top;
    }
    // Une surface qui descend d'une couche part de la hauteur affichée au-dessus.
    const over = sheet && !present.has((k + LAYER) * 2 + hot) ? previous?.tops.get((k + LAYER) * 2 + hot) : undefined;
    if (over) {
      top.prev = morphed(over, now);
      top.seconds = glideFor(over.birth, now, top.pace);
      return top;
    }
    // Une surface déjà au plafond (haut d'une chute qu'on coupe) y reste ; les autres montent depuis le fond de leur couche.
    if (sheet && fluid.full[i] === 1) return top;
    // Au coin d'une chute déjà affichée, la surface qui s'y joint est en place.
    if (sheet && y === layer + 1 && fell(x, layer, z, hot)) return top;
    top.prev = layer;
    if (!sheet) return top;
    // La surface qui passe à la couche au-dessus garde le rythme de celle du dessous, qu'elle couvre d'emblée : elle n'a pas de front.
    const under = previous?.tops.get((k - LAYER) * 2 + hot);
    if (under) top.seconds = glideFor(under.birth, now, top.pace);
    else if (!curtains.has(k * 2 + hot)) from(start(x, z, layer, hot));
    return top;
  };
  /** Le sommet du haut d'une paroi, d'après celui du bas qui est dessous. */
  const headOf = (i: number): number => (i | 3) - (i & 3);
  /** Le sommet dont un pied de paroi suit le glissement : celui qui est au-dessus de lui dans sa face. */
  const topOf = (i: number): number => (fluid.tops[i]! > RIM_TOP ? headOf(i) : i);

  /** État que suit chaque sommet. */
  const leads: (FluidTop | undefined)[] = new Array(n);
  /** Point d'une eau qui finit de se vider : il part de ce qui est affiché, et finit à la place que le mailleur lui donne. */
  const vanish = (i: number): void => {
    const [x, y, z] = [positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!];
    const [dx, dy, dz] = [fluid.flows[i * 3]!, fluid.flows[i * 3 + 1]!, fluid.flows[i * 3 + 2]!];
    const layer = Math.floor(y);
    const key = -(rimKey(x, layer, z) * 2 + hotOf(i));
    let top = tops.get(key) ?? previous?.tops.get(key);
    if (!top) {
      const [cx, cz] = [Math.floor(x), Math.floor(z)];
      const height = Number.isInteger(x) && Number.isInteger(z) ? cornerAt(x, layer, z, hotOf(i)) : x - cx === 0.5 && z - cz === 0.5 ? heightAt(cx, layer, cz, hotOf(i)) : undefined;
      top = { prev: height ?? y, cur: y + dy, birth: now, pace: Math.abs(fluid.traits[i]!), sheet: true, from: [-dx, -dz] };
    }
    tops.set(key, top);
    leads[i] = top;
    positions.set([x + dx, y + dy, z + dz], i * 3);
    fluid.flows.fill(0, i * 3, i * 3 + 3);
  };

  /** Clé d'état d'un sommet animé ; undefined s'il est fixe. */
  const stateKey = (i: number): number | undefined => {
    const k = fluid.tops[i]!;
    if (k < 0 || (k >= FOLLOW_KEY && k < HUB_KEY)) return undefined;
    return (k >= RIM_TOP ? rimKey(positions[i * 3]!, layerOf(topOf(i)), positions[i * 3 + 2]!) : k) * 2 + hotOf(i);
  };

  /** Bas de chute que d'autres cases prolongent : un sommet pour chaque clé. */
  const settled = new Map<number, number>();

  for (let i = 0; i < n; i++) {
      const k = fluid.tops[i]!;
      if (k > RIM_TOP) continue; // un pied de paroi suit le haut
      if (k === DRAIN_KEY) {
        vanish(i);
        continue;
      }
      const key = stateKey(i);
      if (key === undefined || tops.has(key) || settled.has(key)) continue;
      if (k >= HANG_STILL_KEY && k < FOLLOW_KEY) {
        settled.set(key, i);
        continue;
      }
      const [x, y, z] = [positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!];
      const sheet = fluid.sheets[i] === 1;
      const layer = k >= RIM_TOP ? layerOf(i) : 0;
      const old =
        previous?.tops.get(key) ??
        (!sheet || (k >= HANG_KEY && k < RIM_TOP) ? undefined : k >= RIM_TOP ? twin(x, z, (tx, tz) => rimKey(tx, layer, tz), hotOf(i)) : twin(x, z, (tx, tz) => Math.floor(k / LAYER) * LAYER + tz * 17 + tx, hotOf(i)));
      if (!previous && !(sheet && existed)) tops.set(key, { prev: y, cur: y, birth: 0, pace: Math.abs(fluid.traits[i]!), sheet }); // premier maillage du chunk
      else if (!old) tops.set(key, born(i, k, x, y, z));
      else if (Math.abs(old.cur - y) < 1e-6) tops.set(key, old); // inchangé : l'animation en cours continue
      // Repart de ce qui est réellement affiché.
      else tops.set(key, { prev: morphed(old, now), cur: y, birth: now, pace: Math.abs(fluid.traits[i]!), sheet, from: slid(old, now), ...(sheet ? { seconds: glideFor(old.birth, now, old.pace) } : {}) });
    }
  // Deux points voisins du contour partis de deux rives opposées tendraient une lame entre elles : leurs départs se rapprochent, de proche en proche.
  const pairs = new Map<number, readonly [FluidTop, FluidTop, number, number]>();
  for (let i = 2; i < n; i += 4) {
    if (fluid.tops[i] !== RIM_TOP || fluid.tops[i + 1] !== RIM_TOP || normals[i * 3 + 1] !== 0) continue;
    const [a, b] = [tops.get(stateKey(i)!), tops.get(stateKey(i + 1)!)];
    if (a && b && a !== b && a.birth === now && b.birth === now) pairs.set(i, [a, b, positions[i * 3 + 3]! - positions[i * 3]!, positions[i * 3 + 5]! - positions[i * 3 + 2]!]);
  }
  for (let round = 0, torn = true; torn && round < 12; round++) {
    torn = false;
    for (const [a, b, ex, ez] of pairs.values()) {
      const [ax, az] = a.from ?? [0, 0];
      const [bx, bz] = b.from ?? [0, 0];
      // De même en hauteur au retrait : un point parti du bord d'une chute, à côté d'un point parti du sol, ferait une pointe.
      const steep = !ebbing.has(a) || !ebbing.has(b) ? 0 : Math.abs(a.prev - b.prev) - STEEP * Math.hypot(ex + bx - ax, ez + bz - az) - 0.1;
      if (steep > 0.01) {
        torn = true;
        if (a.prev > b.prev) a.prev -= steep;
        else b.prev -= steep;
      }
      const apart = Math.hypot(ex + bx - ax, ez + bz - az) - Math.hypot(ex, ez);
      if (apart <= TORN) continue;
      torn = true;
      const share = (0.5 * (apart - 0.9 * TORN)) / Math.hypot(bx - ax, bz - az);
      a.from = [ax + (bx - ax) * share, az + (bz - az) * share];
      b.from = [bx - (bx - ax) * share, bz - (bz - az) * share];
    }
  }
  // Le bas d'une case de chute que d'autres prolongent finit de descendre à l'allure du nouveau bout, qui part du même endroit, puis ne bouge plus.
  for (const [key, i] of settled) {
    const y = positions[i * 3 + 1]!;
    const hang = key - (HANG_STILL_KEY - HANG_KEY) * 2;
    const top: FluidTop = { prev: y, cur: y, birth: now, pace: Math.abs(fluid.traits[i]!), sheet: true };
    const known = previous?.tops.get(key);
    const old = previous?.tops.get(hang);
    const tip = tops.get(hang - LAYER * 2);
    if (known) tops.set(key, known);
    else if (old) {
      top.prev = Math.max(y, morphed(old, now));
      const end = tip && tip.birth === now ? Math.min(y, tip.cur) : y;
      if (top.prev > y) top.seconds = ((tip?.seconds ?? SHEET_MORPH_SECONDS) * (top.prev - y)) / (top.prev - end);
      tops.set(key, top);
    } else {
      // Une chute qui tombe dans une eau déjà là.
      const above = previous?.tops.get(hang + LAYER * 2);
      if (previous || existed) top.prev = above ? Math.max(y, morphed(above, now)) : y + 1;
      tops.set(key, top);
    }
  }
  adjust?.(tops);
  for (let i = 0; i < n; i++) {
    const k = fluid.tops[i]!;
    const y = positions[i * 3 + 1]!;
    attributes.aPrev[i] = y;
    const key = stateKey(i);
    let lead = k === DRAIN_KEY ? leads[i] : key === undefined ? undefined : tops.get(key);
    let level = lead !== undefined;
    if (k >= FOLLOW_KEY && k < DRAIN_KEY) {
      // Un suiveur partage le départ et l'horaire du coin qu'il suit, s'il est animé dans ce maillage ; sinon il reste fixe.
      lead = tops.get((k - FOLLOW_KEY) * 2 + hotOf(i));
      level = true;
    } else if (k < 0 && fluid.sheets[i] === 1 && normals[i * 3 + 1] === 0 && (i & 3) < 2) {
      // Le bas d'une paroi suit le glissement du coin qui est au-dessus, sans changer de hauteur.
      const above = stateKey(headOf(i));
      lead = above === undefined ? undefined : tops.get(above);
      if (!lead?.from) lead = undefined;
    }
    if (k > RIM_TOP) level = false;
    if (!lead) continue;
    leads[i] = lead;
    attributes.aTop[i] = k >= HANG_KEY && k < HANG_STILL_KEY ? 2 : 1;
    if (level) attributes.aPrev[i] = lead.prev;
    attributes.aBirth[i] = lead.birth;
    if (lead.seconds !== undefined) attributes.aSheet[i] = lead.seconds;
    if (lead.from) attributes.aSlide.set(lead.from, i * 2);
  }

  const edges: Edge[] = [];
  for (let i = 0; i < n; i += 4) {
    const layer = positions[i * 3 + 1]!;
    // Les parois de l'eau, du sol à sa surface : les deux premiers sommets sont en bas.
    if (normals[i * 3 + 1] !== 0 || fluid.sheets[i] !== 1 || !Number.isInteger(layer) || fluid.tops[i]! >= FOLLOW_KEY && fluid.tops[i]! < DRAIN_KEY) continue;
    const [a, b] = [i + 3, i + 2];
    // Sur une marche, un bord peut descendre d'une couche : il compte pour les deux.
    const [low, high] = [Math.floor(Math.min(positions[a * 3 + 1]!, positions[b * 3 + 1]!)), Math.ceil(Math.max(positions[a * 3 + 1]!, positions[b * 3 + 1]!)) - 1];
    for (const on of fluid.tops[a]! < RIM_TOP || fluid.tops[b]! < RIM_TOP ? [layer] : high > low ? [low, high] : [low]) edges.push({
      hot: hotOf(i),
      layer: on,
      ax: positions[a * 3]!, az: positions[a * 3 + 2]!, ah: positions[a * 3 + 1]!, bx: positions[b * 3]!, bz: positions[b * 3 + 2]!, bh: positions[b * 3 + 1]!,
      nx: normals[i * 3]!, nz: normals[i * 3 + 2]!,
      ...(leads[a] ? { a: leads[a] } : {}), ...(leads[b] ? { b: leads[b] } : {}),
    });
  }
  return { motion: { tops, edges, wet, at: now, before }, attributes, leads };
}

/**
 * Accorde le mouvement mémorisé à ce que l'écran montre une fois les sommets soudés (`fluidSeal.ts`) : le maillage suivant repart de là. Un état peut
 * être partagé avec un chunk voisin : il est remplacé, jamais modifié.
 */
export function remember(motion: FluidMotion, leads: readonly (FluidTop | undefined)[], fluid: Fluid, attributes: FluidAttributes): void {
  const { aPrev, aBirth, aSheet, aSlide } = attributes;
  const shown = new Map<FluidTop, FluidTop>();
  leads.forEach((lead, i) => {
    const k = fluid.tops[i]!;
    // Seulement les sommets qui ont leur propre état et une seule place : coins, milieux et contour.
    if (!lead || fluid.sheets[i] !== 1 || k < 0 || (k >= HANG_KEY && k < HUB_KEY) || k > RIM_TOP || shown.has(lead)) return;
    const from = [aSlide[i * 2]!, aSlide[i * 2 + 1]!] as const;
    const same = (a: number, b: number): boolean => Math.abs(a - b) < 1e-4;
    if (same(lead.prev, aPrev[i]!) && Math.abs(lead.birth - aBirth[i]!) < 2e-3 && same(lead.seconds ?? SHEET_MORPH_SECONDS, aSheet[i]!) && same(lead.from?.[0] ?? 0, from[0]) && same(lead.from?.[1] ?? 0, from[1])) return;
    shown.set(lead, { ...lead, prev: aPrev[i]!, birth: aBirth[i]!, seconds: aSheet[i]!, from });
  });
  if (shown.size === 0) return;
  for (const [key, top] of motion.tops) {
    const now = shown.get(top);
    if (now) motion.tops.set(key, now);
  }
  for (const e of motion.edges) {
    if (e.a) e.a = shown.get(e.a) ?? e.a;
    if (e.b) e.b = shown.get(e.b) ?? e.b;
  }
}
