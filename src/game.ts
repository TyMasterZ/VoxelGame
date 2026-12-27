import { AIR } from "./world/blocks";
import { LAND_TOP } from "./world/rivers";
import type { World } from "./world/world";
import { type MoveInput, Player } from "./player/controller";
import { raycast, type RayHit } from "./player/raycast";
import { HOTBAR_SIZE, Inventory } from "./inventory";

export const REACH = 6;

/** État de jeu local : joueur, bloc visé, inventaire, actions poser/casser. Aucune dépendance au DOM ni à three.js. */
export class Game {
  readonly player: Player;
  /** Les 9 premiers emplacements forment la hotbar. Local au joueur : l'hôte ne le contrôle pas. */
  readonly inventory = new Inventory();
  selected = 0;
  /** Monde de test : poser ne consomme rien et casser ne ramasse rien (blocs en quantité infinie). */
  infiniteBlocks = false;
  target: RayHit | null = null;
  /** Point d'apparition (renvoi par la zone de sécurité). */
  readonly spawn: [number, number, number];
  /** Zone de téléportation : si elle renvoie vrai pour la position des pieds, le joueur est renvoyé au point d'apparition. */
  rescue: ((x: number, y: number, z: number) => boolean) | null = null;
  /** Appelé après chaque modification faite par le joueur local (pour le réseau). */
  onEdit?: (x: number, y: number, z: number, blockId: number) => void;

  constructor(
    readonly world: World,
    spawnX = 0.5,
    spawnZ = 0.5,
  ) {
    this.player = new Player(world);
    this.player.setPosition(spawnX, Game.surfaceY(world, spawnX, spawnZ) + 0.01, spawnZ);
    this.spawn = [this.player.x, this.player.y, this.player.z];
  }

  /** Hauteur des pieds posés sur le dessus de la colonne (x,z). */
  static surfaceY(world: World, x: number, z: number): number {
    const top = Math.min(world.yMax, LAND_TOP + 1); // le relief généré ne dépasse pas LAND_TOP
    for (let y = top - 1; y >= world.yMin; y--) {
      const def = world.registry.get(world.getBlock(Math.floor(x), y, Math.floor(z)));
      if (def.solid || def.fluid) return y + 1; // l'eau compte comme sol : on apparaît à sa surface
    }
    return world.yMin;
  }

  /** Colonne sèche la plus proche de (x, z), par anneaux de 8 blocs ; (x, z) si tout est sous l'eau à la ronde. */
  static dryNear(world: World, x: number, z: number): [number, number] {
    for (let ring = 0; ring <= 12; ring++) for (let k = -ring; k <= ring; k++) for (let i = -ring; i <= ring; i++) {
      if (Math.max(Math.abs(i), Math.abs(k)) !== ring) continue;
      const px = x + i * 8;
      const pz = z + k * 8;
      if (world.canon(Math.floor(px), Math.floor(pz)) && world.registry.get(world.getBlock(Math.floor(px), Game.surfaceY(world, px, pz) - 1, Math.floor(pz))).solid) return [px, pz];
    }
    return [x, z];
  }

  update(dt: number, input: MoveInput): void {
    this.player.update(dt, input);
    this.recenter();
    const p = this.player;
    if (p.y < this.world.yMin - 2 || this.inHotFluid() || this.rescue?.(p.x, p.y, p.z)) this.toSpawn();
    this.updateTarget();
  }

  /** Vrai si le corps du joueur est dans un fluide brûlant (lave). */
  inHotFluid(): boolean {
    const registry = this.world.registry;
    for (const dy of [0.1, 0.9]) {
      const f = this.player.fluidIn(dy);
      if (f && registry.fluidDef(f)?.hot) return true;
    }
    return false;
  }

  /** Téléporte le joueur sur le sol de la colonne (x, z), regard tourné vers `yaw`. */
  teleport(x: number, z: number, yaw: number): void {
    this.player.setPosition(x, Game.surfaceY(this.world, x, z) + 0.01, z);
    this.player.yaw = yaw;
    this.player.pitch = 0;
  }

  toSpawn(): void {
    const p = this.player;
    p.setPosition(this.spawn[0], this.spawn[1], this.spawn[2]);
    p.vx = p.vy = p.vz = 0;
  }

  /**
   * Tore : quand le joueur franchit un bord, on le recale de l'autre côté (translation pure : la vitesse et le
   * regard ne changent pas). Les autres mondes n'ont pas de recalage.
   */
  private recenter(): void {
    const topology = this.world.topology;
    if (!topology) return;
    const p = this.player;
    for (let i = 0; i < 3; i++) {
      const r = topology.exit(p.x, p.z);
      if (!r) return;
      const l = r.link;
      const vx = l.m00 * p.vx + l.m01 * p.vz;
      const vz = l.m10 * p.vx + l.m11 * p.vz;
      const dx = -Math.sin(p.yaw);
      const dz = -Math.cos(p.yaw);
      const nx = l.m00 * dx + l.m01 * dz;
      const nz = l.m10 * dx + l.m11 * dz;
      p.yaw = Math.atan2(-nx, -nz);
      p.vx = vx;
      p.vz = vz;
      p.x = r.x;
      p.z = r.z;
    }
  }

  updateTarget(): void {
    const [ex, ey, ez] = this.player.eye();
    const [dx, dy, dz] = this.player.lookDir();
    this.target = raycast(this.world, ex, ey, ez, dx, dy, dz, REACH);
  }

  /** Les coordonnées envoyées au réseau sont canoniques (tore : modulo la taille du monde). */
  private emitEdit(x: number, y: number, z: number, id: number): void {
    const c = this.world.canon(x, z);
    if (c) this.onEdit?.(c.x, y, c.z, id);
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
      if (!this.infiniteBlocks) this.inventory.add(id); // inventaire plein : le bloc est perdu
      this.emitEdit(t.x, t.y, t.z, AIR);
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
      if (!this.infiniteBlocks) this.inventory.takeOne(this.selected);
      this.emitEdit(x, y, z, id);
    }
    return changed;
  }
}
