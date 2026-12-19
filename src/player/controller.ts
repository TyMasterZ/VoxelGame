import type { World } from "../world/world";

export interface MoveInput {
  /** +1 avant, -1 arrière. */
  forward: number;
  /** +1 droite, -1 gauche. */
  strafe: number;
  jump: boolean;
  sprint: boolean;
}

export const NO_INPUT: MoveInput = { forward: 0, strafe: 0, jump: false, sprint: false };

export const PLAYER_HALF_WIDTH = 0.3;
export const PLAYER_HEIGHT = 1.8;
export const EYE_HEIGHT = 1.62;

const GRAVITY = 28;
const JUMP_SPEED = 8.5;
const WALK_SPEED = 4.5;
const SPRINT_SPEED = 7;
const TERMINAL_VELOCITY = 50;
const MAX_STEP = 0.25; // déplacement max par sous-pas (évite de traverser les blocs)
const EPS = 1e-4;

/** Joueur physique : boîte englobante (x,z centrés, y = pieds) contre les voxels. Aucune dépendance au DOM. */
export class Player {
  x = 0;
  y = 0;
  z = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  yaw = 0;
  pitch = 0;
  onGround = false;

  constructor(private world: World) {}

  setPosition(x: number, y: number, z: number): void {
    this.x = x;
    this.y = y;
    this.z = z;
    this.vx = this.vy = this.vz = 0;
  }

  eye(): [number, number, number] {
    return [this.x, this.y + EYE_HEIGHT, this.z];
  }

  /** Direction du regard (yaw autour de Y, pitch vers le haut ; yaw 0 regarde vers -Z). */
  lookDir(): [number, number, number] {
    const cp = Math.cos(this.pitch);
    return [-Math.sin(this.yaw) * cp, Math.sin(this.pitch), -Math.cos(this.yaw) * cp];
  }

  look(dyaw: number, dpitch: number): void {
    this.yaw += dyaw;
    this.pitch = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, this.pitch + dpitch));
  }

  /** Vrai si la boîte du joueur chevauche le cube [bx,bx+1]×[by,by+1]×[bz,bz+1]. */
  intersectsBlock(bx: number, by: number, bz: number): boolean {
    return (
      this.x + PLAYER_HALF_WIDTH > bx &&
      this.x - PLAYER_HALF_WIDTH < bx + 1 &&
      this.y + PLAYER_HEIGHT > by &&
      this.y < by + 1 &&
      this.z + PLAYER_HALF_WIDTH > bz &&
      this.z - PLAYER_HALF_WIDTH < bz + 1
    );
  }

  update(dt: number, input: MoveInput): void {
    dt = Math.min(dt, 0.05);

    let ix = input.strafe;
    let iz = input.forward;
    const len = Math.hypot(ix, iz);
    if (len > 1) {
      ix /= len;
      iz /= len;
    }
    const speed = input.sprint ? SPRINT_SPEED : WALK_SPEED;
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    this.vx = (ix * cos - iz * sin) * speed;
    this.vz = (-ix * sin - iz * cos) * speed;

    if (input.jump && this.onGround) {
      this.vy = JUMP_SPEED;
      this.onGround = false;
    }
    this.vy = Math.max(this.vy - GRAVITY * dt, -TERMINAL_VELOCITY);

    const dx = this.vx * dt;
    const dy = this.vy * dt;
    const dz = this.vz * dt;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) / MAX_STEP));
    this.onGround = false;
    for (let i = 0; i < steps; i++) {
      this.moveX(dx / steps);
      this.moveZ(dz / steps);
      this.moveY(dy / steps);
    }
  }

  private collides(x: number, y: number, z: number): boolean {
    const x0 = Math.floor(x - PLAYER_HALF_WIDTH);
    const x1 = Math.floor(x + PLAYER_HALF_WIDTH - 1e-9);
    const y0 = Math.floor(y);
    const y1 = Math.floor(y + PLAYER_HEIGHT - 1e-9);
    const z0 = Math.floor(z - PLAYER_HALF_WIDTH);
    const z1 = Math.floor(z + PLAYER_HALF_WIDTH - 1e-9);
    const registry = this.world.registry;
    for (let by = y0; by <= y1; by++) {
      for (let bz = z0; bz <= z1; bz++) {
        for (let bx = x0; bx <= x1; bx++) {
          if (registry.get(this.world.getBlock(bx, by, bz)).solid) return true;
        }
      }
    }
    return false;
  }

  private moveX(d: number): void {
    if (d === 0) return;
    const nx = this.x + d;
    if (!this.collides(nx, this.y, this.z)) {
      this.x = nx;
      return;
    }
    this.x = d > 0 ? Math.floor(nx + PLAYER_HALF_WIDTH) - PLAYER_HALF_WIDTH - EPS : Math.floor(nx - PLAYER_HALF_WIDTH) + 1 + PLAYER_HALF_WIDTH + EPS;
    this.vx = 0;
  }

  private moveZ(d: number): void {
    if (d === 0) return;
    const nz = this.z + d;
    if (!this.collides(this.x, this.y, nz)) {
      this.z = nz;
      return;
    }
    this.z = d > 0 ? Math.floor(nz + PLAYER_HALF_WIDTH) - PLAYER_HALF_WIDTH - EPS : Math.floor(nz - PLAYER_HALF_WIDTH) + 1 + PLAYER_HALF_WIDTH + EPS;
    this.vz = 0;
  }

  private moveY(d: number): void {
    if (d === 0) return;
    const ny = this.y + d;
    if (!this.collides(this.x, ny, this.z)) {
      this.y = ny;
      return;
    }
    if (d < 0) {
      this.y = Math.floor(ny) + 1;
      this.onGround = true;
    } else {
      this.y = Math.floor(ny + PLAYER_HEIGHT) - PLAYER_HEIGHT - EPS;
    }
    this.vy = 0;
  }
}
