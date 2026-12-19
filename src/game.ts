import { AIR } from "./world/blocks";
import { CHUNK_HEIGHT } from "./world/chunk";
import type { World } from "./world/world";
import { type MoveInput, Player } from "./player/controller";
import { raycast, type RayHit } from "./player/raycast";

export const REACH = 6;
export const HOTBAR_SIZE = 9;

/** État de jeu local : joueur, bloc visé, hotbar, actions poser/casser. Aucune dépendance au DOM ni à three.js. */
export class Game {
  readonly player: Player;
  readonly hotbar: number[] = [];
  selected = 0;
  target: RayHit | null = null;
  /** Appelé après chaque modification faite par le joueur local (pour le réseau). */
  onEdit?: (x: number, y: number, z: number, blockId: number) => void;

  constructor(
    readonly world: World,
    spawnX = 0.5,
    spawnZ = 0.5,
  ) {
    this.player = new Player(world);
    this.player.setPosition(spawnX, Game.surfaceY(world, spawnX, spawnZ) + 0.01, spawnZ);

    for (let id = 1; id < world.registry.size && this.hotbar.length < HOTBAR_SIZE; id++) {
      if (world.registry.get(id).solid) this.hotbar.push(id);
    }
  }

  /** Hauteur des pieds posés sur le dessus de la colonne (x,z). */
  static surfaceY(world: World, x: number, z: number): number {
    for (let y = CHUNK_HEIGHT - 1; y >= 0; y--) {
      if (world.registry.get(world.getBlock(Math.floor(x), y, Math.floor(z))).solid) return y + 1;
    }
    return 0;
  }

  update(dt: number, input: MoveInput): void {
    this.player.update(dt, input);
    this.updateTarget();
  }

  updateTarget(): void {
    const [ex, ey, ez] = this.player.eye();
    const [dx, dy, dz] = this.player.lookDir();
    this.target = raycast(this.world, ex, ey, ez, dx, dy, dz, REACH);
  }

  selectedBlock(): number {
    return this.hotbar[this.selected] ?? AIR;
  }

  select(slot: number): void {
    if (this.hotbar.length === 0) return;
    this.selected = ((slot % this.hotbar.length) + this.hotbar.length) % this.hotbar.length;
  }

  breakTarget(): boolean {
    const t = this.target;
    if (!t) return false;
    const changed = this.world.setBlock(t.x, t.y, t.z, AIR);
    if (changed) this.onEdit?.(t.x, t.y, t.z, AIR);
    return changed;
  }

  placeTarget(): boolean {
    const t = this.target;
    if (!t || (t.nx === 0 && t.ny === 0 && t.nz === 0)) return false;
    const id = this.selectedBlock();
    if (id === AIR) return false;
    const x = t.x + t.nx;
    const y = t.y + t.ny;
    const z = t.z + t.nz;
    if (this.world.registry.get(this.world.getBlock(x, y, z)).solid) return false;
    if (this.player.intersectsBlock(x, y, z)) return false;
    const changed = this.world.setBlock(x, y, z, id);
    if (changed) this.onEdit?.(x, y, z, id);
    return changed;
  }
}
