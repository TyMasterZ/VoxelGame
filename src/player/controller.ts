import { axisOf, frameOf, lookVector, signOf, turnVector, UP_Y, type UpIndex, yawPitchOf } from "../world/frames";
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
/** Dans un fluide : vitesse horizontale réduite, montée (saut maintenu) et descente lentes. */
const SWIM_SLOWDOWN = 0.55;
const SWIM_UP = 3.5;
const SWIM_SINK = 1.5;
const SPRINT_SPEED = 7;
const TERMINAL_VELOCITY = 50;
const MAX_STEP = 0.25; // déplacement max par sous-pas (évite de traverser les blocs)
const EPS = 1e-4;
/** Hauteur du centre du corps au-dessus des pieds : sert à choisir l'orientation du haut. */
const BODY_CENTER = PLAYER_HEIGHT / 2;

/**
 * Joueur physique : boîte englobante alignée sur les axes contre les voxels. Les pieds sont en (x, y, z) ;
 * la boîte s'étend de `PLAYER_HEIGHT` vers le haut local (`upIndex`, +Y dans un monde plat) et de
 * `PLAYER_HALF_WIDTH` de chaque côté sur les deux autres axes. Aucune dépendance au DOM.
 */
export class Player {
  x = 0;
  y = 0;
  z = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  /** Lacet et tangage mesurés dans le repère de `upIndex` (yaw 0 regarde vers -Z quand le haut est +Y). */
  yaw = 0;
  pitch = 0;
  onGround = false;
  /** Orientation du haut (voir `world/frames.ts`). */
  upIndex: UpIndex = UP_Y;

  /** Appelé quand la gravité bascule (le rendu y accroche une animation de caméra). */
  onGravityTurn?: (from: UpIndex, to: UpIndex) => void;

  constructor(private world: World) {}

  setPosition(x: number, y: number, z: number): void {
    this.x = x;
    this.y = y;
    this.z = z;
    this.vx = this.vy = this.vz = 0;
    this.syncUp();
  }

  /** Vecteur unitaire du haut local. */
  up(): [number, number, number] {
    return frameOf(this.upIndex).up;
  }

  eye(): [number, number, number] {
    const u = this.up();
    return [this.x + u[0] * EYE_HEIGHT, this.y + u[1] * EYE_HEIGHT, this.z + u[2] * EYE_HEIGHT];
  }

  /** Direction du regard (yaw autour du haut, pitch vers le haut ; yaw 0 regarde vers -Z quand le haut est +Y). */
  lookDir(): [number, number, number] {
    return lookVector(this.upIndex, this.yaw, this.pitch);
  }

  look(dyaw: number, dpitch: number): void {
    this.yaw += dyaw;
    this.pitch = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, this.pitch + dpitch));
  }

  /** Nom du fluide dans la cellule située à `dy` au-dessus des pieds, ou null. */
  fluidIn(dy: number): string | null {
    const id = this.world.getBlock(Math.floor(this.x), Math.floor(this.y + dy), Math.floor(this.z));
    return this.world.registry.get(id).fluid?.fluid ?? null;
  }

  /** Vrai si la boîte du joueur chevauche le cube [bx,bx+1]×[by,by+1]×[bz,bz+1]. */
  intersectsBlock(bx: number, by: number, bz: number): boolean {
    const p = [this.x, this.y, this.z];
    const b = [bx, by, bz];
    for (let i = 0; i < 3; i++) {
      const [lo, hi] = this.extent(i);
      if (!(p[i]! + hi > b[i]! && p[i]! + lo < b[i]! + 1)) return false;
    }
    return true;
  }

  /**
   * Change l'orientation du haut : le monde tourne autour du joueur (par-dessus une arête, le sol suivant devient
   * le sol), donc le regard et la vitesse subissent la même rotation et le tangage par rapport au sol est conservé.
   */
  setUp(next: UpIndex): void {
    if (next === this.upIndex) return;
    const from = this.upIndex;
    const dir = turnVector(from, next, this.lookDir());
    const v = turnVector(from, next, [this.vx, this.vy, this.vz]);
    this.upIndex = next;
    const { yaw, pitch } = yawPitchOf(next, dir, this.yaw);
    this.yaw = yaw;
    this.pitch = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, pitch));
    [this.vx, this.vy, this.vz] = v;
    // Pas de poussée vers le haut au changement de sol.
    const a = axisOf(next);
    if (this.getV(a) * signOf(next) > 0) this.setV(a, 0);
    this.onGround = false;
    this.onGravityTurn?.(from, next);
  }

  /** Demande au monde l'orientation du haut à notre position (inchangée dans un monde plat). */
  private syncUp(): void {
    const u = this.up();
    const next = this.world.upAt(this.x + u[0] * BODY_CENTER, this.y + u[1] * BODY_CENTER, this.z + u[2] * BODY_CENTER, this.upIndex);
    if (next !== this.upIndex) this.setUp(next);
  }

  update(dt: number, input: MoveInput): void {
    dt = Math.min(dt, 0.05);
    this.syncUp();

    const a = axisOf(this.upIndex);
    const s = signOf(this.upIndex);
    const { forward: f, right: r } = frameOf(this.upIndex);

    let ix = input.strafe;
    let iz = input.forward;
    const len = Math.hypot(ix, iz);
    if (len > 1) {
      ix /= len;
      iz /= len;
    }
    const swimming = this.fluidIn(0.4) !== null;
    const speed = (input.sprint ? SPRINT_SPEED : WALK_SPEED) * (swimming ? SWIM_SLOWDOWN : 1);
    const cy = Math.cos(this.yaw);
    const sy = Math.sin(this.yaw);
    for (let i = 0; i < 3; i++) {
      if (i === a) continue;
      this.setV(i, (ix * (r[i]! * cy + f[i]! * sy) + iz * (f[i]! * cy - r[i]! * sy)) * speed);
    }

    let vUp = this.getV(a) * s;
    if (swimming) {
      // Dans un fluide : on monte en maintenant saut, sinon on coule doucement.
      const target = input.jump ? SWIM_UP : -SWIM_SINK;
      vUp += (target - vUp) * Math.min(1, 6 * dt);
      // Près de la surface (rien de fluide un bloc plus haut) : saut maintenu = vrai saut hors de l'eau, pour grimper sur la berge.
      if (input.jump && this.fluidIn(1) === null) vUp = Math.max(vUp, JUMP_SPEED);
      this.onGround = false;
    } else {
      if (input.jump && this.onGround) {
        vUp = JUMP_SPEED;
        this.onGround = false;
      }
      vUp = Math.max(vUp - GRAVITY * dt, -TERMINAL_VELOCITY);
    }
    this.setV(a, vUp * s);

    const d = [this.vx * dt, this.vy * dt, this.vz * dt];
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(d[0]!), Math.abs(d[1]!), Math.abs(d[2]!)) / MAX_STEP));
    this.onGround = false;
    const order = [0, 1, 2].filter((i) => i !== a).concat(a); // le haut en dernier, comme avant (x, z puis y)
    for (let n = 0; n < steps; n++) {
      for (const i of order) this.moveAxis(i, d[i]! / steps);
    }
  }

  private getP(i: number): number {
    return i === 0 ? this.x : i === 1 ? this.y : this.z;
  }

  private setP(i: number, v: number): void {
    if (i === 0) this.x = v;
    else if (i === 1) this.y = v;
    else this.z = v;
  }

  private getV(i: number): number {
    return i === 0 ? this.vx : i === 1 ? this.vy : this.vz;
  }

  private setV(i: number, v: number): void {
    if (i === 0) this.vx = v;
    else if (i === 1) this.vy = v;
    else this.vz = v;
  }

  /** Étendue de la boîte autour de la position sur un axe : [bas, haut] relatifs. */
  private extent(i: number): [number, number] {
    if (i !== axisOf(this.upIndex)) return [-PLAYER_HALF_WIDTH, PLAYER_HALF_WIDTH];
    return signOf(this.upIndex) > 0 ? [0, PLAYER_HEIGHT] : [-PLAYER_HEIGHT, 0];
  }

  private collides(x: number, y: number, z: number): boolean {
    const p = [x, y, z];
    const min: number[] = [];
    const max: number[] = [];
    for (let i = 0; i < 3; i++) {
      const [lo, hi] = this.extent(i);
      min.push(Math.floor(p[i]! + lo));
      max.push(Math.floor(p[i]! + hi - 1e-9));
    }
    const registry = this.world.registry;
    for (let by = min[1]!; by <= max[1]!; by++) {
      for (let bz = min[2]!; bz <= max[2]!; bz++) {
        for (let bx = min[0]!; bx <= max[0]!; bx++) {
          if (registry.get(this.world.getBlock(bx, by, bz)).solid) return true;
        }
      }
    }
    return false;
  }

  private moveAxis(i: number, d: number): void {
    if (d === 0) return;
    const np = this.getP(i) + d;
    const p = [this.x, this.y, this.z];
    p[i] = np;
    if (!this.collides(p[0]!, p[1]!, p[2]!)) {
      this.setP(i, np);
      return;
    }
    const [lo, hi] = this.extent(i);
    // Vers les pieds (la gravité) on se pose exactement sur le bloc ; ailleurs on garde une marge.
    const down = i === axisOf(this.upIndex) && d * signOf(this.upIndex) < 0;
    const eps = down ? 0 : EPS;
    this.setP(i, d > 0 ? Math.floor(np + hi) - hi - eps : Math.floor(np + lo) + 1 - lo + eps);
    this.setV(i, 0);
    if (down) this.onGround = true;
  }
}
