/**
 * Repères de gravité : sur une planète cubique la gravité est toujours alignée sur un axe du monde.
 * Une orientation du « haut » est un index 0..5 (+X, -X, +Y, -Y, +Z, -Z) ; à chacune correspond un repère
 * canonique (haut, avant, droite) dans lequel yaw et pitch sont mesurés : l'état d'un joueur ne dépend
 * donc pas du chemin parcouru (réseau, sauvegarde).
 */
export type Vec3 = [number, number, number];
/** Index du « haut » : 2 * axe + (négatif ? 1 : 0), axes 0=x, 1=y, 2=z. */
export type UpIndex = number;

export const UP_X = 0;
export const UP_NX = 1;
export const UP_Y = 2;
export const UP_NY = 3;
export const UP_Z = 4;
export const UP_NZ = 5;

export const axisOf = (up: UpIndex): number => up >> 1;
export const signOf = (up: UpIndex): 1 | -1 => (up & 1 ? -1 : 1);
export const upIndexOf = (axis: number, negative: boolean): UpIndex => axis * 2 + (negative ? 1 : 0);

export interface Frame {
  up: Vec3;
  /** Direction du regard à yaw 0, à l'horizontale. */
  forward: Vec3;
  /** Droite du joueur à yaw 0 (avant × haut). */
  right: Vec3;
}

const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1] + 0, a[2] * b[0] - a[0] * b[2] + 0, a[0] * b[1] - a[1] * b[0] + 0];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const UPS: Vec3[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
// Le haut +Y garde le repère du jeu actuel (avant = -Z, droite = +X).
const FORWARDS: Vec3[] = [[0, 0, -1], [0, 0, -1], [0, 0, -1], [0, 0, -1], [0, 1, 0], [0, 1, 0]];

const FRAMES: Frame[] = UPS.map((up, i) => ({ up, forward: FORWARDS[i]!, right: cross(FORWARDS[i]!, up) }));

export const frameOf = (up: UpIndex): Frame => FRAMES[up]!;

/** Direction du regard (unitaire) pour un repère, un lacet et un tangage. */
export function lookVector(up: UpIndex, yaw: number, pitch: number): Vec3 {
  const { up: u, forward: f, right: r } = frameOf(up);
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  return [(f[0] * cy - r[0] * sy) * cp + u[0] * sp, (f[1] * cy - r[1] * sy) * cp + u[1] * sp, (f[2] * cy - r[2] * sy) * cp + u[2] * sp];
}

/**
 * Fait subir à un vecteur la rotation qui amène le haut `from` sur le haut `to` (90° autour de l'arête franchie,
 * ou 180° si les deux sont opposés) : le sol tourne autour du joueur, le regard garde la même inclinaison par rapport à lui.
 */
export function turnVector(from: UpIndex, to: UpIndex, v: Vec3): Vec3 {
  if (from === to) return [v[0], v[1], v[2]];
  const a = frameOf(from).up;
  const b = frameOf(to).up;
  const k = cross(a, b);
  if (Math.hypot(k[0], k[1], k[2]) < 0.5) {
    const f = frameOf(from).forward;
    const d = dot(f, v);
    return [2 * f[0] * d - v[0], 2 * f[1] * d - v[1], 2 * f[2] * d - v[2]];
  }
  const kv = cross(k, v);
  const d = dot(k, v);
  return [kv[0] + k[0] * d, kv[1] + k[1] * d, kv[2] + k[2] * d];
}

/** Lacet et tangage d'une direction dans le repère `up` (inverse de `lookVector`) ; `fallbackYaw` si on regarde droit vers le haut ou le bas. */
export function yawPitchOf(up: UpIndex, dir: Vec3, fallbackYaw = 0): { yaw: number; pitch: number } {
  const { up: u, forward: f, right: r } = frameOf(up);
  const sp = Math.max(-1, Math.min(1, dot(dir, u)));
  const h: Vec3 = [dir[0] - u[0] * sp, dir[1] - u[1] * sp, dir[2] - u[2] * sp];
  const horizontal = Math.hypot(h[0], h[1], h[2]);
  const yaw = horizontal < 1e-6 ? fallbackYaw : Math.atan2(-dot(h, r), dot(h, f));
  return { yaw, pitch: Math.asin(sp) };
}

/**
 * Orientation du haut au point (x, y, z) d'une planète cubique : l'axe de plus grande coordonnée.
 * L'hystérésis évite d'osciller sur une arête : on garde l'orientation courante tant qu'un autre axe
 * ne la dépasse pas de plus de `hysteresis` blocs.
 */
export function dominantUp(x: number, y: number, z: number, current: UpIndex, hysteresis = 1): UpIndex {
  const c = [x, y, z] as const;
  const a = axisOf(current);
  let best = a;
  for (let j = 0; j < 3; j++) if (Math.abs(c[j]!) > Math.abs(c[best]!)) best = j;
  if (best !== a && Math.abs(c[best]!) > Math.abs(c[a]!) + hysteresis) return upIndexOf(best, c[best]! < 0);
  if (c[a]! * signOf(current) < -hysteresis) return upIndexOf(a, c[a]! < 0); // passé de l'autre côté du centre
  return current;
}
