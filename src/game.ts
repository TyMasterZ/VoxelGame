import { AIR } from "./world/blocks";
import { FLAT_HEIGHT } from "./world/chunk";
import type { World } from "./world/world";
import { type MoveInput, Player } from "./player/controller";
import { raycast, type RayHit } from "./player/raycast";
import { HOTBAR_SIZE, Inventory } from "./inventory";
import type { UpIndex } from "./world/frames";

export const REACH = 6;

/** État de jeu local : joueur, bloc visé, inventaire, actions poser/casser. Aucune dépendance au DOM ni à three.js. */
export class Game {
  readonly player: Player;
  /** Les 9 premiers emplacements forment la hotbar. Local au joueur : l'hôte ne le contrôle pas. */
  readonly inventory = new Inventory();
  selected = 0;
  target: RayHit | null = null;
  /** Appelé après chaque modification faite par le joueur local (pour le réseau). */
  onEdit?: (x: number, y: number, z: number, blockId: number) => void;

  constructor(
    readonly world: World,
    spawnX = 0.5,
    spawnZ = 0.5,
    /** Planète : position et haut d'apparition (pas de colonne verticale à chercher). */
    spawn?: { x: number; y: number; z: number; up: UpIndex },
  ) {
    this.player = new Player(world);
    if (spawn) {
      this.player.setUp(spawn.up);
      this.player.setPosition(spawn.x, spawn.y, spawn.z);
    } else this.player.setPosition(spawnX, Game.surfaceY(world, spawnX, spawnZ) + 0.01, spawnZ);
  }

  /** Hauteur des pieds posés sur le dessus de la colonne (x,z). */
  static surfaceY(world: World, x: number, z: number): number {
    const top = Math.min(world.yMax, FLAT_HEIGHT); // monde plat : la dalle de 64 blocs
    for (let y = top - 1; y >= world.yMin; y--) {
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
    return this.inventory.slots[this.selected]?.id ?? AIR;
  }

  select(slot: number): void {
    this.selected = ((slot % HOTBAR_SIZE) + HOTBAR_SIZE) % HOTBAR_SIZE;
  }

  breakTarget(): boolean {
    const t = this.target;
    if (!t) return false;
    const id = this.world.getBlock(t.x, t.y, t.z);
    const changed = this.world.setBlock(t.x, t.y, t.z, AIR);
    if (changed) {
      this.inventory.add(id); // inventaire plein : le bloc est perdu
      this.onEdit?.(t.x, t.y, t.z, AIR);
    }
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
    if (changed) {
      this.inventory.takeOne(this.selected);
      this.onEdit?.(x, y, z, id);
    }
    return changed;
  }
}
