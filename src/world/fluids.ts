import { FLUID_LEVELS } from "./blocks";
import { CHUNK_SIZE, WORLD_MIN_Y } from "./chunk";
import { nearest } from "./topology";
import type { World } from "./world";

/** Coordonnées horizontales dans [-2^18, 2^18[ (monde ≤ 10 000 chunks de 16 blocs) : clé numérique d'une cellule. */
const B = 1 << 19;
const BIAS = 1 << 18;
const keyOf = (x: number, y: number, z: number): number => ((y - WORLD_MIN_Y) * B + z + BIAS) * B + x + BIAS;
const decode = (key: number): [number, number, number] => {
  const rest = Math.floor(key / B);
  return [(key % B) - BIAS, Math.floor(rest / B) + WORLD_MIN_Y, (rest % B) - BIAS];
};

/** Cellule vue par la simulation : vide, fluide (nom + quantité) ou obstacle. */
interface Cell {
  kind: "empty" | "fluid" | "blocked";
  fluid: string;
  amount: number;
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

const HORIZONTAL: readonly (readonly [number, number])[] = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
];

/**
 * Simulation de fluides à volume conservé (automate cellulaire déterministe, pas fixe) :
 * chaque cellule contient 0..8 unités d'un seul fluide ; elle tombe d'abord dans la cellule du dessous, puis
 * s'égalise avec ses voisins horizontaux (écart ≥ 2). Seule la réaction lave/eau détruit du volume.
 * Le monde reste la source de vérité : on lit et écrit via getBlock/setBlock (murs, tore et journal inclus).
 */
export class FluidSim {
  private active = new Set<number>();
  /** Cellules actives mais trop loin de tout joueur : en attente de leur approche. */
  private dormant = new Set<number>();
  /** Chunks modifiés dont les fluides ont déjà été réveillés (et qui sont encore proches). */
  private awake = new Set<string>();
  private changes = new Map<number, number>();
  private applying = false;
  private tickCount = 0;

  constructor(private world: World) {
    world.addChangeListener((x, y, z) => {
      if (!this.applying) this.activateAround(x, y, z);
    });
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
   */
  step(maxCells = 4096, viewers?: readonly Viewer[]): number {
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
        this.flow(x, y, z, key);
      }
    } finally {
      this.applying = false;
    }
    return batch.length;
  }

  private read(x: number, y: number, z: number): Cell {
    const world = this.world;
    if (!world.contains(y)) return { kind: "blocked", fluid: "", amount: 0, source: false };
    const c = world.canon(x, z);
    if (!c) return { kind: "blocked", fluid: "", amount: 0, source: false };
    const id = world.getBlock(c.x, y, c.z);
    if (id === 0) return { kind: "empty", fluid: "", amount: 0, source: false };
    const fluid = world.registry.get(id).fluid;
    if (fluid) return { kind: "fluid", fluid: fluid.fluid, amount: fluid.level, source: fluid.source === true };
    return { kind: "blocked", fluid: "", amount: 0, source: false };
  }

  private write(x: number, y: number, z: number, fluid: string, amount: number): void {
    const c = this.world.canon(x, z)!;
    const id = amount <= 0 ? 0 : this.world.registry.fluidBlock(fluid, amount);
    if (this.world.setBlock(c.x, y, c.z, id)) {
      this.changes.set(keyOf(c.x, y, c.z), id);
      this.activateAround(c.x, y, c.z);
    }
  }

  /** Vrai si la cellule peut recevoir ce fluide (vide, ou même fluide pas encore plein). */
  private accepts(cell: Cell, fluid: string): boolean {
    return cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === fluid && cell.amount < FLUID_LEVELS);
  }

  private flow(x: number, y: number, z: number, key: number): void {
    const here = this.read(x, y, z);
    if (here.kind !== "fluid") return;
    const fluid = here.fluid;
    const def = this.world.registry.fluidDef(fluid)!;
    if (def.viscosity > 1 && this.tickCount % def.viscosity !== 0) {
      this.active.add(key); // trop visqueux pour ce pas : on y revient
      return;
    }
    if (this.react(x, y, z, here, def.hot)) return;

    // Une source n'est jamais décrémentée : ce qui en sort est créé.
    const infinite = here.source;
    let amount = here.amount;
    const below = this.read(x, y - 1, z);
    if (this.accepts(below, fluid)) {
      const moved = Math.min(amount, FLUID_LEVELS - below.amount);
      this.write(x, y - 1, z, fluid, below.amount + moved);
      if (!infinite) amount -= moved;
    }
    if (amount > 0) {
      for (const [dx, dz] of HORIZONTAL) {
        if (amount < 2) break;
        const side = this.read(x + dx, y, z + dz);
        if (!this.accepts(side, fluid)) continue;
        const moved = Math.floor((amount - side.amount) / 2);
        if (moved < 1) continue;
        this.write(x + dx, y, z + dz, fluid, side.amount + moved);
        if (!infinite) amount -= moved;
      }
    }
    if (!infinite && amount !== here.amount) this.write(x, y, z, fluid, amount);
  }

  /** Lave au contact de l'eau : la cellule de lave devient de l'obsidienne, l'eau voisine perd un niveau. */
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
      if (this.world.setBlock(c.x, lavaCell[1]!, c.z, obsidian)) {
        this.changes.set(keyOf(c.x, lavaCell[1]!, c.z), obsidian);
        this.activateAround(c.x, lavaCell[1]!, c.z);
      }
      if (!water.source) this.write(waterCell[0]!, waterCell[1]!, waterCell[2]!, water.fluid, water.amount - 1);
      return true;
    }
    return false;
  }
}
