import { FLUID_LEVELS } from "./blocks";
import { CHUNK_SIZE, WORLD_MIN_Y } from "./chunk";
import { nearest } from "./topology";
import type { World } from "./world";
import { SEA_LEVEL } from "./worldgen";

/** Coordonnées horizontales dans [-2^18, 2^18[ (monde ≤ 10 000 chunks de 16 blocs) : clé numérique d'une cellule. */
const B = 1 << 19;
const BIAS = 1 << 18;
const keyOf = (x: number, y: number, z: number): number => ((y - WORLD_MIN_Y) * B + z + BIAS) * B + x + BIAS;
const decode = (key: number): [number, number, number] => {
  const rest = Math.floor(key / B);
  return [(key % B) - BIAS, Math.floor(rest / B) + WORLD_MIN_Y, (rest % B) - BIAS];
};

/** Cellule vue par la simulation : vide, fluide (nom + volume, 1 = cellule pleine) ou obstacle. */
interface Cell {
  kind: "empty" | "fluid" | "blocked";
  fluid: string;
  /** Volume en fraction de la cellule (0..1). */
  v: number;
  /** Source naturelle : inépuisable, jamais écrasée. */
  source: boolean;
}

/** Position d'un joueur (x, y, z) : la simulation n'avance qu'autour d'eux. */
export type Viewer = readonly [number, number, number];

/** Rayon d'activité autour d'un joueur, en blocs. */
export const FLUID_RANGE = 96;
/** Pas entre deux mises à jour des cellules dormantes et des chunks réveillés. */
const REFRESH_EVERY = 10;

export interface FluidChange {
  x: number;
  y: number;
  z: number;
  id: number;
}

/** Distance maximale (en cases) à laquelle une cellule bloquée cherche un trou. */
const DROP_RADIUS = 8;
/** Volume (fraction de cellule) qu'une cellule déverse au plus vers le bas à chaque pas : une cellule se remplit en 16 pas (0,8 s). */
const FALL_RATE = 1 / FLUID_LEVELS;
/** Débit maximal de chute de l'eau libre (non source) par pas. */
const FALL_MAX = 4 / FLUID_LEVELS;
/** Le front d'une chute descend d'un bloc tous les 5 pas (4 blocs par seconde à 20 Hz, comme Minecraft). */
const FALL_FRONT_TICKS = 5;
/** Un filet qui n'a pas voulu tomber depuis plus de STREAM_GAP pas est considéré comme arrêté. */
const STREAM_GAP = 4;
/** Un bassin reçoit « une chute » pendant FED_TICKS pas après la dernière goutte (1 s). */
const FED_TICKS = 20;
/** Conductance horizontale : débit = K × différence de charge ; 0,2 = 1/(4 voisins + soi), sans dépassement ni oscillation. */
const K = 0.2;
/** Coefficient de débit d'une zone alimentée par une source : plus fort, la pente est plus douce et l'eau arrive plus fort au bord de la chute. */
const K_SOURCE = 0.3;
/** Différence de charge sous laquelle il n'y a plus d'écoulement : l'eau se met au repos (deux seizièmes : écart d'au plus 2 niveaux entre voisins, ce qui borne aussi l'étendue d'une source sur sol plat). */
const EPS = 2 / FLUID_LEVELS;
/** Un film plus mince que ça (en fraction de cellule) se dirige vers le trou le plus proche au lieu de caler. */
const FILM = 1 / 8;
/**
 * Une zone (cases communicantes de la couche de la cellule, cernées de solide) que l'eau qu'elle contient peut couvrir à `COVER_DEPTH` de
 * profondeur (ou qui contient une source) est remplie à plat : l'eau s'y égalise presque complètement, vite, et une source remplit jusqu'à
 * sa hauteur. Si la zone est plus grande, l'eau se propage seulement tant qu'elle garde une couche d'épaisseur minimale, et s'évapore sinon.
 */
const EPS_CONFINED = 1 / 1024;
/** Profondeur qu'une quantité d'eau finie recouvre : un bloc d'eau couvre 9 cases (un neuvième de bloc, soit 1,8 niveau, affiché 2). */
const COVER_DEPTH = 1 / 9;
/** Tolérance sur le nombre de cases qu'une quantité d'eau couvre (en cases). */
const COVER_SLACK = 0.5;
/** Taille maximale d'une zone explorée (au-delà : sol ouvert) ; borne le coût de l'exploration. */
const REGION_MAX = 4096;
/** Durée de validité d'une zone mémorisée, en pas. */
const REGION_TTL = 20;
/** Volume minimal d'une couche d'eau (un demi-niveau : en dessous le bloc serait de l'air) : une couche plus mince qui n'avance plus s'évapore, quelle que soit la taille de la zone. */
const MIN_VOLUME = 1 / (2 * FLUID_LEVELS);
/** Nombre de pas d'immobilité avant qu'une case du front s'évapore : l'évaporation recule d'une case au rythme dont l'eau avance. */
const EVAPORATE_AFTER = 2;
/** Délai de grâce après chaque pose d'un bloc de fluide : la nappe qui le contient ne s'évapore pas pendant 0,5 s (20 Hz) ; chaque nouvelle pose relance le délai. */
const GRACE_TICKS = 10;
/** Passes d'étalement par pas dans une cuvette fermée : l'égalisation sur de longues distances est sinon trop lente. */
const CONFINED_PASSES = 3;
const FULL = 1 - 1e-9;
const HORIZONTAL: readonly (readonly [number, number])[] = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
];

/**
 * Simulation de fluides à volume conservé (déterministe, pas fixe) selon un modèle hydraulique simplifié : chaque cellule contient
 * un volume fractionnaire d'un seul fluide ; la charge est « altitude + volume » (une cellule pleine sous du fluide prend la charge
 * de la colonne au-dessus : vases communicants) ; le débit entre deux cellules voisines est proportionnel à la différence de charge ;
 * tous les transferts d'un pas sont calculés sur un instantané, bornés par le volume disponible et la place restante, puis appliqués
 * ensemble. Le monde ne garde que 16 niveaux par bloc (réseau, sauvegarde) : le volume précis reste ici, le bloc en est l'arrondi.
 * Seule la réaction lave/eau détruit du volume. Le monde reste la source de vérité (murs, tore et journal inclus).
 */
export class FluidSim {
  private active = new Set<number>();
  /** Cellules actives mais trop loin de tout joueur : en attente de leur approche. */
  private dormant = new Set<number>();
  /** Chunks modifiés dont les fluides ont déjà été réveillés (et qui sont encore proches). */
  private awake = new Set<string>();
  private changes = new Map<number, number>();
  /** Volume précis des cellules dont le volume n'est pas exactement niveau/16 (y compris les films trop minces pour un bloc). */
  private precise = new Map<number, { fluid: string; v: number }>();
  private applying = false;
  /** Cellules trop minces et immobiles : nombre de pas consécutifs. */
  private thinTicks = new Map<number, { n: number; v: number }>();
  /** Cache de `confined` (clé de cellule → la couche y est-elle une cuvette fermée) ; vidé dès qu'un bloc change de l'extérieur. */
  private confinedCache = new Map<number, { fill: boolean; source: boolean; graced: boolean; until: number }>();
  /** Cellules où le joueur vient de poser du fluide → pas où le délai de grâce se termine. */
  private graceUntil = new Map<number, number>();
  /** Cellules qui viennent de recevoir une chute → pas où elles cessent d'être « alimentées » (un bassin fermé alimenté ne s'évapore pas). */
  private fedUntil = new Map<number, number>();
  private tickCount = 0;
  /** Chutes en cours : pas où elles peuvent franchir un bloc, et dernier pas où elles ont voulu tomber. */
  private streams = new Map<number, { readyAt: number; last: number }>();

  /**
   * `seaLevel` : hauteur (y) de la surface de la mer et des lacs. L'eau d'une case juste au-dessus (y = niveau + 1) qui repose sur de l'eau pleine
   * (source ou case pleine) est absorbée : les rivières et cascades se jettent dans le lac ou la mer sans les faire monter ni déborder.
   */
  constructor(private world: World, private seaLevel: number = SEA_LEVEL) {
    world.addChangeListener((x, y, z, previous, next) => {
      if (this.applying) return;
      this.confinedCache.clear();
      const key = keyOf(x, y, z);
      const old = this.volumeOf(key, previous);
      const placed = this.world.registry.get(next).fluid;
      if (placed && !placed.source) {
        if (this.graceUntil.size > 256) for (const [k, t] of this.graceUntil) if (t <= this.tickCount) this.graceUntil.delete(k);
        this.graceUntil.set(key, this.tickCount + GRACE_TICKS);
      }
      this.precise.delete(key); // modifié de l'extérieur (joueur, mod) : le bloc fait foi
      this.activateAround(x, y, z);
      if (old) this.merge(x, y, z, next, old);
    });
  }

  /** Volume (0..1) et fluide de l'eau finie que contenait la cellule avant la modification, ou null. */
  private volumeOf(key: number, previous: number): { fluid: string; v: number } | null {
    const precise = this.precise.get(key);
    const f = this.world.registry.get(previous).fluid;
    if (f && !f.source) return { fluid: f.fluid, v: precise && precise.fluid === f.fluid ? precise.v : f.level / FLUID_LEVELS };
    if (previous === 0 && precise && precise.v > 0) return { fluid: precise.fluid, v: precise.v };
    return null;
  }

  /**
   * Un bloc de fluide posé sur le même fluide s'y ajoute au lieu de le remplacer : la cellule se remplit (au plus 1) et le surplus
   * va aux cases voisines de la couche qui ont de la place (puis, à défaut, à la case du dessus).
   */
  private merge(x: number, y: number, z: number, next: number, old: { fluid: string; v: number }): void {
    const f = this.world.registry.get(next).fluid;
    if (!f || f.source || f.fluid !== old.fluid) return;
    const total = old.v + f.level / FLUID_LEVELS;
    this.applying = true;
    try {
      this.write(x, y, z, f.fluid, Math.min(1, total));
      let rest = total - 1;
      const seen = new Set<number>([keyOf(x, y, z)]);
      const queue: { x: number; z: number }[] = [{ x, z }];
      for (let i = 0; i < queue.length && rest > 1e-12 && queue.length < REGION_MAX; i++) {
        const node = queue[i]!;
        for (const [dx, dz] of HORIZONTAL) {
          const c = this.world.canon(node.x + dx, node.z + dz);
          if (!c) continue;
          const k = keyOf(c.x, y, c.z);
          if (seen.has(k)) continue;
          seen.add(k);
          const cell = this.read(c.x, y, c.z);
          if (!(cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === f.fluid && !cell.source))) continue;
          queue.push(c);
          const give = Math.min(1 - cell.v, rest);
          if (give > 1e-12) {
            this.write(c.x, y, c.z, f.fluid, cell.v + give);
            rest -= give;
            if (rest <= 1e-12) break;
          }
        }
      }
      if (rest > 1e-12) {
        const above = this.read(x, y + 1, z);
        if (this.world.contains(y + 1) && this.accepts(above, f.fluid)) this.write(x, y + 1, z, f.fluid, above.v + Math.min(1 - above.v, rest));
      }
    } finally {
      this.applying = false;
    }
  }

  /** Nombre de cellules en attente d'un traitement. */
  get activeCount(): number {
    return this.active.size;
  }

  /** Active la cellule et ses 6 voisines (le fluide peut devoir bouger). */
  activateAround(x: number, y: number, z: number): void {
    this.activate(x, y, z);
    this.activate(x, y + 1, z);
    this.activate(x, y - 1, z);
    for (const [dx, dz] of HORIZONTAL) this.activate(x + dx, y, z + dz);
  }

  activate(x: number, y: number, z: number): void {
    if (!this.world.contains(y)) return;
    const c = this.world.canon(x, z);
    if (c) this.active.add(keyOf(c.x, y, c.z));
  }

  /** Modifications faites par la simulation depuis le dernier appel (dernier état de chaque cellule), à diffuser. */
  drainChanges(): FluidChange[] {
    const out: FluidChange[] = [];
    for (const [key, id] of this.changes) {
      const [x, y, z] = decode(key);
      out.push({ x, y, z, id });
    }
    this.changes.clear();
    return out;
  }

  /** Cellules dormantes (loin des joueurs). */
  get dormantCount(): number {
    return this.dormant.size;
  }

  /** Volume précis d'une cellule, en niveaux (0..16, fractionnaire). */
  volumeAt(x: number, y: number, z: number): number {
    const cell = this.read(x, y, z);
    return cell.kind === "fluid" ? cell.v * FLUID_LEVELS : 0;
  }

  /** Volume total d'un fluide (ou de tous) dans une boîte, en niveaux ; les sources ne comptent pas. */
  totalVolume(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, fluid = ""): number {
    let total = 0;
    for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
      const cell = this.read(x, y, z);
      if (cell.kind === "fluid" && !cell.source && (fluid === "" || cell.fluid === fluid)) total += cell.v * FLUID_LEVELS;
    }
    return total;
  }

  private isNear(x: number, y: number, z: number, viewers: readonly Viewer[]): boolean {
    const period = this.world.topology?.period ?? 0;
    for (const v of viewers) {
      if (Math.abs(y - v[1]) <= FLUID_RANGE && Math.abs(nearest(x - v[0], period)) <= FLUID_RANGE && Math.abs(nearest(z - v[2], period)) <= FLUID_RANGE) return true;
    }
    return false;
  }

  /** Réveille les cellules dormantes qui sont devenues proches et les fluides des chunks modifiés entrés dans la zone. */
  private refresh(viewers: readonly Viewer[]): void {
    for (const key of [...this.dormant]) {
      const [x, y, z] = decode(key);
      if (this.isNear(x, y, z, viewers)) {
        this.dormant.delete(key);
        this.active.add(key);
      }
    }
    const world = this.world;
    for (const key of world.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      const near = this.isNear(cx * CHUNK_SIZE + CHUNK_SIZE / 2, cy * CHUNK_SIZE + CHUNK_SIZE / 2, cz * CHUNK_SIZE + CHUNK_SIZE / 2, viewers);
      if (!near) {
        this.awake.delete(key);
        continue;
      }
      if (this.awake.has(key)) continue;
      this.awake.add(key);
      for (const [index, id] of world.chunkEdits(key)) {
        if (!world.registry.get(id).fluid) continue;
        this.activateAround(cx * CHUNK_SIZE + (index % CHUNK_SIZE), cy * CHUNK_SIZE + Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE)), cz * CHUNK_SIZE + (Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE));
      }
    }
  }

  /**
   * Un pas : traite au plus `maxCells` cellules actives (les plus basses d'abord) ; renvoie le nombre traité.
   * Avec `viewers`, seules les cellules proches d'un joueur avancent ; les autres dorment jusqu'à son approche.
   * Chaque pas a deux phases : chute verticale (cellule par cellule, de bas en haut), puis étalement horizontal
   * calculé sur un instantané pour que tous les voisins reçoivent en même temps (pas de direction privilégiée).
   */
  step(maxCells = 2048, viewers?: readonly Viewer[]): number {
    this.tickCount++;
    let keys = [...this.active];
    if (viewers) {
      if (this.tickCount % REFRESH_EVERY === 1) this.refresh(viewers);
      keys = [...this.active].filter((key) => {
        const [x, y, z] = decode(key);
        if (this.isNear(x, y, z, viewers)) return true;
        this.dormant.add(key);
        return false;
      });
    }
    keys.sort((a, b) => a - b);
    this.active = new Set(keys.slice(maxCells));
    const batch = keys.length > maxCells ? keys.slice(0, maxCells) : keys;
    this.applying = true;
    try {
      for (const key of batch) {
        const [x, y, z] = decode(key);
        this.fall(x, y, z, key);
      }
      this.spread(batch, false);
      for (let pass = 1; pass < CONFINED_PASSES; pass++) this.spread(batch, true);
    } finally {
      this.applying = false;
    }
    return batch.length;
  }

  private read(x: number, y: number, z: number): Cell {
    const world = this.world;
    if (!world.contains(y)) return { kind: "blocked", fluid: "", v: 0, source: false };
    const c = world.canon(x, z);
    if (!c) return { kind: "blocked", fluid: "", v: 0, source: false };
    const id = world.getBlock(c.x, y, c.z);
    const precise = this.precise.get(keyOf(c.x, y, c.z));
    if (id === 0) return precise && precise.v > 0 ? { kind: "fluid", fluid: precise.fluid, v: precise.v, source: false } : { kind: "empty", fluid: "", v: 0, source: false };
    const fluid = world.registry.get(id).fluid;
    if (fluid) {
      if (fluid.source === true) return { kind: "fluid", fluid: fluid.fluid, v: 1, source: true };
      const v = precise && precise.fluid === fluid.fluid ? precise.v : fluid.level / FLUID_LEVELS;
      return { kind: "fluid", fluid: fluid.fluid, v, source: false };
    }
    return { kind: "blocked", fluid: "", v: 0, source: false };
  }

  /** Écrit le volume d'une cellule : le bloc en est l'arrondi à 16 niveaux, le volume précis est gardé à part. */
  private write(x: number, y: number, z: number, fluid: string, v: number): void {
    const c = this.world.canon(x, z)!;
    const key = keyOf(c.x, y, c.z);
    if (v <= 0) {
      this.precise.delete(key);
      v = 0;
    } else {
      v = Math.min(1, v);
      const level = Math.round(v * FLUID_LEVELS);
      if (Math.abs(v - level / FLUID_LEVELS) < 1e-12 && level > 0) this.precise.delete(key);
      else this.precise.set(key, { fluid, v });
    }
    const level = Math.round(v * FLUID_LEVELS);
    const id = level <= 0 ? 0 : this.world.registry.fluidBlock(fluid, level);
    if (this.world.getBlock(c.x, y, c.z) !== id && this.world.setBlock(c.x, y, c.z, id)) this.changes.set(key, id);
    this.activateAround(c.x, y, c.z);
  }

  /** Vrai si la cellule peut recevoir ce fluide (vide, ou même fluide pas encore plein ; jamais une source). */
  private accepts(cell: Cell, fluid: string): boolean {
    return cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === fluid && !cell.source && cell.v < FULL);
  }

  /** Charge hydraulique : altitude + volume ; une cellule pleine sous du même fluide prend la charge de la colonne au-dessus. */
  private head(x: number, y: number, z: number, cell: Cell, depth = 0): number {
    if (cell.kind !== "fluid") return y;
    if (cell.source) return y + 1;
    if (cell.v >= FULL && depth < 64) {
      const above = this.read(x, y + 1, z);
      if (above.kind === "fluid" && above.fluid === cell.fluid) return this.head(x, y + 1, z, above, depth + 1);
    }
    return y + cell.v;
  }

  /**
   * Vrai si la zone de la cellule est « à remplir à plat » : fermée (au plus `REGION_MAX` cases) et soit alimentée par une source, soit
   * assez petite pour que l'eau qu'elle contient la couvre à `COVER_DEPTH`. Mémorisé `REGION_TTL` pas pour toute la zone explorée.
   */
  private region(x: number, y: number, z: number): { fill: boolean; source: boolean; graced: boolean } {
    const start = this.world.canon(x, z);
    if (!start) return { fill: false, source: false, graced: false };
    const startKey = keyOf(start.x, y, start.z);
    const cached = this.confinedCache.get(startKey);
    if (cached && cached.until > this.tickCount) return cached;
    const seen = new Set<number>([startKey]);
    const queue: { x: number; z: number }[] = [start];
    let volume = 0;
    let source = false;
    let closed = true;
    let graced = false;
    let fedByFall = false;
    let drop = false; // une case de la zone a du vide (ou une cellule non pleine) dessous : l'eau peut y tomber
    for (let i = 0; i < queue.length && closed; i++) {
      const node = queue[i]!;
      if (!graced && this.graceUntil.size > 0 && (this.graceUntil.get(keyOf(node.x, y, node.z)) ?? 0) > this.tickCount) graced = true;
      if (!fedByFall && this.fedUntil.size > 0 && (this.fedUntil.get(keyOf(node.x, y, node.z)) ?? 0) > this.tickCount) fedByFall = true;
      // Alimentée par du fluide juste au-dessus (chute en cours) : la couche n'a pas encore reçu toute son eau, elle ne s'évapore pas.
      if (!graced && this.read(node.x, y + 1, node.z).kind === "fluid") graced = true;
      if (!drop) {
        const under = this.read(node.x, y - 1, node.z);
        drop = under.kind === "empty" || (under.kind === "fluid" && !under.source && under.v < FULL - 1e-9);
      }
      const cell = this.read(node.x, y, node.z);
      if (cell.kind === "fluid") {
        if (cell.source) source = true;
        else volume += cell.v;
      }
      for (const [dx, dz] of HORIZONTAL) {
        const c = this.world.canon(node.x + dx, node.z + dz);
        if (!c) continue;
        const k = keyOf(c.x, y, c.z);
        if (seen.has(k)) continue;
        seen.add(k);
        if (this.read(c.x, y, c.z).kind === "blocked") continue;
        if (queue.length >= REGION_MAX) {
          closed = false;
          break;
        }
        queue.push(c);
      }
    }
    // Demi-case de tolérance : l'eau venue d'une source s'approche de 1 bloc par case sans l'atteindre (écart d'un millième) ; 2 blocs couvrent bien 18 cases.
    // Une zone alimentée par une source ne se remplit à plat que si c'est un réservoir fermé sans chute ; dès qu'elle mène à un vide (cascade,
    // fosse) ou qu'elle est ouverte, l'eau suit la pente libre : la même qu'en terrain ouvert.
    const fill = closed && (source ? !drop : queue.length <= volume / COVER_DEPTH + COVER_SLACK);
    // Les cases explorées forment une même zone : elles partagent le résultat.
    const until = this.tickCount + REGION_TTL;
    // Un bassin fermé qui reçoit une chute reste alimenté : il ne s'évapore pas tant que l'eau y tombe (en terrain ouvert, il s'évapore comme avant).
    if (closed && fedByFall) graced = true;
    const entry = { fill, source, graced, until };
    for (const k of seen) this.confinedCache.set(k, entry);
    return entry;
  }

  /**
   * Une chute qui démarre (rien ne coulait de cette cellule depuis STREAM_GAP pas) attend FALL_FRONT_TICKS pas (× viscosité) avant de
   * franchir le bloc suivant ; un filet déjà établi continue sans délai, même si l'eau du dessous s'étale aussitôt.
   */
  private streamReady(key: number, viscosity: number): boolean {
    const now = this.tickCount;
    let s = this.streams.get(key);
    if (!s || now - s.last > STREAM_GAP * viscosity) {
      if (this.streams.size > 512) for (const [k, v] of this.streams) if (now - v.last > STREAM_GAP * 8) this.streams.delete(k);
      s = { readyAt: now + FALL_FRONT_TICKS * viscosity, last: now };
      this.streams.set(key, s);
    }
    s.last = now;
    return now >= s.readyAt;
  }

  /** Phase verticale : réaction lave/eau, puis chute dans la cellule du dessous. */
  private fall(x: number, y: number, z: number, key: number): void {
    const here = this.read(x, y, z);
    if (here.kind !== "fluid") return;
    const fluid = here.fluid;
    const def = this.world.registry.fluidDef(fluid)!;
    if (def.viscosity > 1 && this.tickCount % def.viscosity !== 0) {
      this.active.add(key); // trop visqueux pour ce pas : on y revient
      return;
    }
    if (this.react(x, y, z, here, def.hot)) return;
    const below = this.read(x, y - 1, z);
    if (!this.accepts(below, fluid)) return;
    // Rideau : une cellule traversée par la chute laisse passer son débit sans attendre d'être pleine (1/16 par pas).
    // Seul le front, la cellule dont le dessous est vide, avance d'un bloc tous les FALL_FRONT_TICKS pas, comme une
    // cascade de Minecraft ; il attend son tour en gardant ce qu'il reçoit (le stock se vide avec le débit).
    const belowV = below.kind === "fluid" ? below.v : 0;
    if (belowV === 0 && !this.streamReady(key, def.viscosity)) {
      this.active.add(key);
      return;
    }
    const room = 1 - belowV;
    // Une source ne verse qu'un filet (1/16 par pas) ; l'eau libre passe jusqu'à 4/16 par pas, plus que ce qu'un canal apporte :
    // la colonne ne se remplit pas jusqu'à pulser, le débit est celui de l'amont.
    const moved = Math.min(here.source ? FALL_RATE : here.v, room, here.source ? FALL_RATE : FALL_MAX);
    if (moved <= 0) return;
    this.write(x, y - 1, z, fluid, belowV + moved);
    if (this.fedUntil.size > 256) for (const [k, t] of this.fedUntil) if (t <= this.tickCount) this.fedUntil.delete(k);
    this.fedUntil.set(keyOf(x, y - 1, z), this.tickCount + FED_TICKS);
    // Une source n'est jamais décrémentée : ce qui en sort est créé.
    if (!here.source) this.write(x, y, z, fluid, here.v - moved);
    this.active.add(key); // le rideau coule tant qu'il y a de quoi tomber
  }

  /** Phase horizontale : débits simultanés vers les 4 voisins (instantané), bornés puis appliqués dans un ordre fixe. */
  private spread(batch: readonly number[], confinedOnly: boolean): void {
    interface Transfer {
      from: number;
      to: number;
      fx: number;
      fz: number;
      tx: number;
      tz: number;
      y: number;
      flow: number;
      /** Étalement hors zone à remplir à plat : le donneur ne cède que ce qui dépasse `COVER_DEPTH`. */
      keep?: boolean;
    }
    const transfers: Transfer[] = [];
    const vanish: { x: number; y: number; z: number; fluid: string }[] = [];
    for (const key of batch) {
      const [x, y, z] = decode(key);
      const here = this.read(x, y, z);
      if (here.kind !== "fluid") continue;
      const def = this.world.registry.fluidDef(here.fluid)!;
      const hereBelow = this.read(x, y - 1, z);
      // Au-dessus d'un lac ou de la mer, plein jusqu'au niveau de la mer : l'eau en trop est absorbée au lieu de déborder.
      if (!confinedOnly && !here.source && y === this.seaLevel + 1 && hereBelow.kind === "fluid" && hereBelow.fluid === here.fluid && (hereBelow.source || hereBelow.v >= FULL)) {
        vanish.push({ x, y, z, fluid: here.fluid });
        continue;
      }
      if (this.accepts(hereBelow, here.fluid)) continue; // il va tomber : pas d'étalement
      // Posé sur du solide, le fluide peut couler par-dessus un bord ; posé sur du fluide (une colonne qui se remplit), il ne
      // s'écarte que vers des cases elles-mêmes soutenues : la couche du dessous se remplit d'abord, sans éclaboussures.
      const onSolid = hereBelow.kind === "blocked";
      const zone = this.region(x, y, z);
      const conf = zone.fill;
      // Eau finie (sans source) : elle avance aussi vite qu'en zone remplie à plat, jusqu'à ce que la zone ne puisse plus la couvrir.
      const fast = conf || !zone.source;
      if (confinedOnly && !fast) continue;
      const hereHead = this.head(x, y, z, here);
      // Sol ouvert alimenté par une source : la pente de 2 niveaux borne l'étendue (sinon la source inonderait tout) ; sinon l'eau finie s'égalise.
      const eps = fast ? EPS_CONFINED : EPS;
      const options: { tx: number; tz: number; dh: number }[] = [];
      const drops: { tx: number; tz: number }[] = [];
      let waiting = false;
      let dryFront = false;
      for (const [dx, dz] of HORIZONTAL) {
        const side = this.read(x + dx, y, z + dz);
        if (!this.accepts(side, here.fluid)) continue;
        const sideBelowAccepts = this.accepts(this.read(x + dx, y - 1, z + dz), here.fluid);
        if (!onSolid && sideBelowAccepts) {
          waiting = true; // case voisine pas encore soutenue : on attend (et on revient voir au pas suivant)
          continue;
        }
        // Un vide au bord d'un trou : tout ce qui arrive là tombe aussitôt, donc le fluide s'y déverse même sans écart de charge.
        if (side.kind === "empty" && sideBelowAccepts) {
          const c = this.world.canon(x + dx, z + dz)!;
          drops.push({ tx: c.x, tz: c.z });
          continue;
        }
        if (side.kind === "empty") dryFront = true;
        const dh = hereHead - this.head(x + dx, y, z + dz, side);
        // Hors zone à remplir à plat, seule une couche d'au moins `COVER_DEPTH` de profondeur avance : l'eau finie ne s'étale pas en fond d'eau infime.
        if (dh > eps && (conf || zone.source || here.v > COVER_DEPTH + 1e-9 || here.source)) {
          const c = this.world.canon(x + dx, z + dz)!;
          options.push({ tx: c.x, tz: c.z, dh });
        }
      }
      if (waiting) this.active.add(key);
      if (drops.length === 0 && (options.length === 0 || (!here.source && onSolid && here.v < FILM))) {
        // Film mince : s'il existe un trou à proximité, la cellule s'y dirige (elle ne s'étale pas en couche toujours plus fine).
        // Pas pour une zone alimentée par une source : l'eau y suit la pente jusqu'au bord, sans palier de film puis marche vers la chute.
        const dir = here.source || zone.source || !onSolid || here.v >= FILM ? null : this.towardDrop(x, y, z, here.fluid);
        if (dir) drops.push(dir);
      }
      // Couche trop mince pour exister, qui ne va pas vers un trou : si elle le reste (même alimentée), elle s'évapore. Étaler trop peu
      // d'eau sur trop de surface la fait donc disparaître par le bord : l'eau ne couvre que ce qu'elle peut couvrir à épaisseur minimale.
      // Une case ne compte son immobilité qu'aux pas où elle peut agir (un fluide visqueux avance plus lentement : il s'évapore aussi plus lentement).
      const acts = this.tickCount % (def.viscosity * (fast || zone.source ? 1 : 2)) === 0;
      if (!confinedOnly && !acts) {
        if (this.thinTicks.has(key)) this.active.add(key);
      } else if (!confinedOnly) {
        // Hors zone à remplir à plat, une couche plus mince que `COVER_DEPTH` qui n'avance pas s'évapore aussi (sauf si elle continue de se remplir).
        // Front de l'eau finie : une case au bord de la zone couverte, qui ne peut plus avancer, s'évapore ; la suivante devient le front.
        const stuckThin = !conf && !zone.source && !waiting && options.length === 0 && (dryFront ? here.v <= COVER_DEPTH + 1e-9 : here.v < COVER_DEPTH - 1e-6);
        if (!here.source && drops.length === 0 && (here.v < MIN_VOLUME || stuckThin) && zone.graced) {
          this.thinTicks.delete(key);
          this.active.add(key); // délai de grâce : l'évaporation reprendra à son terme
        } else if (!here.source && drops.length === 0 && (here.v < MIN_VOLUME || stuckThin)) {
          const prev = this.thinTicks.get(key);
          const n = prev && here.v <= prev.v + 1e-9 ? prev.n + 1 : 1;
          if (n >= EVAPORATE_AFTER) {
            this.thinTicks.delete(key);
            vanish.push({ x, y, z, fluid: here.fluid });
            continue;
          }
          this.thinTicks.set(key, { n, v: here.v });
          this.active.add(key);
        } else if (this.thinTicks.size > 0) this.thinTicks.delete(key);
      }
      if (options.length === 0 && drops.length === 0) continue;
      // L'étalement va deux fois moins vite que la chute (et la viscosité le ralentit encore).
      if (this.tickCount % (def.viscosity * (fast || zone.source ? 1 : 2)) !== 0) {
        this.active.add(key);
        continue;
      }
      if (drops.length > 0) {
        // Priorité à la chute : une cellule se vide vers le trou (une source en envoie sans compter), les autres voisins attendent.
        const per = here.source ? 0.5 : here.v / drops.length;
        for (const o of drops) transfers.push({ from: key, to: keyOf(o.tx, y, o.tz), fx: x, fz: z, tx: o.tx, tz: o.tz, y, flow: per });
        continue;
      }
      for (const o of options) transfers.push({ from: key, to: keyOf(o.tx, y, o.tz), fx: x, fz: z, tx: o.tx, tz: o.tz, y, flow: (zone.source ? K_SOURCE : K) * o.dh, ...(conf || zone.source || here.source ? {} : { keep: true }) });
    }
    for (const c of vanish) this.write(c.x, c.y, c.z, c.fluid, 0);
    if (transfers.length === 0) return;
    transfers.sort((a, b) => a.to - b.to || a.from - b.from);

    // Bornage (instantané) : une cellule ne donne pas plus qu'elle n'a, ne reçoit pas plus que sa place ; chaque transfert est réduit
    // par le plus contraignant des deux, ce qui garde la conservation exacte.
    interface State extends Cell {
      x: number;
      y: number;
      z: number;
      dirty: boolean;
      out: number;
      inn: number;
      keep: boolean;
    }
    const states = new Map<number, State>();
    const stateOf = (x: number, y: number, z: number): State => {
      const k = keyOf(x, y, z);
      let st = states.get(k);
      if (!st) states.set(k, (st = { ...this.read(x, y, z), x, y, z, dirty: false, out: 0, inn: 0, keep: false }));
      return st;
    };
    const usable: { src: State; dst: State; flow: number }[] = [];
    for (const t of transfers) {
      const src = stateOf(t.fx, t.y, t.fz);
      const dst = stateOf(t.tx, t.y, t.tz);
      if (src.kind !== "fluid" || !this.accepts(dst, src.fluid)) continue;
      usable.push({ src, dst, flow: t.flow });
      if (t.keep) src.keep = true;
      src.out += t.flow;
      dst.inn += t.flow;
    }
    const snap = new Map<State, number>();
    for (const st of states.values()) snap.set(st, st.kind === "fluid" ? st.v : 0);
    const outScale = (s: State): number => {
      if (s.source) return 1;
      const have = s.keep ? Math.max(0, snap.get(s)! - COVER_DEPTH) : snap.get(s)!;
      return s.out <= have ? 1 : have / s.out;
    };
    const inScale = (s: State): number => {
      const room = 1 - snap.get(s)!;
      return s.inn <= room ? 1 : room / s.inn;
    };
    for (const u of usable) {
      const moved = u.flow * Math.min(outScale(u.src), inScale(u.dst));
      if (moved <= 0) continue;
      if (u.dst.kind === "empty") {
        u.dst.kind = "fluid";
        u.dst.fluid = u.src.fluid;
        u.dst.v = 0;
      }
      u.dst.v += moved;
      u.dst.dirty = true;
      if (!u.src.source) {
        u.src.v -= moved;
        u.src.dirty = true;
      }
    }
    for (const st of states.values()) {
      if (!st.dirty) continue;
      if (st.kind === "fluid" && st.v < 1e-12) st.v = 0;
      this.write(st.x, st.y, st.z, st.fluid, st.kind === "fluid" ? st.v : 0);
    }
  }

  /** Premier pas (case voisine) du plus court chemin horizontal vers une case qui surplombe un vide (rayon limité), ou null. */
  private towardDrop(x: number, y: number, z: number, fluid: string): { tx: number; tz: number } | null {
    const start = this.world.canon(x, z)!;
    const seen = new Set<number>([keyOf(start.x, y, start.z)]);
    let frontier: { x: number; z: number; first: { tx: number; tz: number } | null }[] = [{ x: start.x, z: start.z, first: null }];
    for (let depth = 0; depth < DROP_RADIUS && frontier.length > 0; depth++) {
      const next: typeof frontier = [];
      for (const node of frontier) {
        for (const [dx, dz] of HORIZONTAL) {
          const c = this.world.canon(node.x + dx, node.z + dz);
          if (!c) continue;
          const k = keyOf(c.x, y, c.z);
          if (seen.has(k)) continue;
          seen.add(k);
          const cell = this.read(c.x, y, c.z);
          if (!(cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === fluid))) continue;
          const first = node.first ?? { tx: c.x, tz: c.z };
          if (this.accepts(this.read(c.x, y - 1, c.z), fluid)) {
            const step = this.read(first.tx, y, first.tz);
            return this.accepts(step, fluid) ? first : null;
          }
          next.push({ x: c.x, z: c.z, first });
        }
      }
      frontier = next;
    }
    return null;
  }

  /** Lave au contact de l'eau : la cellule de lave devient de l'obsidienne, l'eau voisine perd 1/16 de volume. */
  private react(x: number, y: number, z: number, here: Cell, hot: boolean): boolean {
    const neighbors: [number, number, number][] = [[x, y + 1, z], [x, y - 1, z], ...HORIZONTAL.map(([dx, dz]): [number, number, number] => [x + dx, y, z + dz])];
    for (const [nx, ny, nz] of neighbors) {
      const cell = this.read(nx, ny, nz);
      if (cell.kind !== "fluid" || cell.fluid === here.fluid) continue;
      const other = this.world.registry.fluidDef(cell.fluid)!;
      if (other.hot === hot) continue;
      const lavaCell = hot ? [x, y, z] : [nx, ny, nz];
      const waterCell = hot ? [nx, ny, nz] : [x, y, z];
      const water = hot ? cell : here;
      const c = this.world.canon(lavaCell[0]!, lavaCell[2]!)!;
      const obsidian = this.world.registry.require("base:obsidian");
      this.precise.delete(keyOf(c.x, lavaCell[1]!, c.z));
      if (this.world.setBlock(c.x, lavaCell[1]!, c.z, obsidian)) {
        this.changes.set(keyOf(c.x, lavaCell[1]!, c.z), obsidian);
        this.activateAround(c.x, lavaCell[1]!, c.z);
      }
      if (!water.source) this.write(waterCell[0]!, waterCell[1]!, waterCell[2]!, water.fluid, Math.max(0, water.v - 1 / FLUID_LEVELS));
      return true;
    }
    return false;
  }
}
