// Résurgence : suivi des sources proches et forme animée de la bosse et des bulles. Pur (sans DOM ni three.js).
import { springStrength } from "../world/springs";

/** Réglages à ajuster en jeu (longueurs en blocs, durées en secondes, opacités de 0 à 1). */
export const SPRING = {
  /** Portée autour du joueur, fondu sur les derniers blocs, et nombre de sources dessinées. */
  range: 32,
  rangeFade: 8,
  max: 32,
  /** Intervalle de relecture des hauteurs d'eau, et saut du joueur qui force une relecture (bord du tore). */
  refresh: 0.25,
  jump: 8,
  /** Montée depuis le ras de l'eau à l'apparition. */
  riseSeconds: 0.5,
  /** Vitesse à laquelle hauteur et force rejoignent leur nouvelle valeur. */
  follow: 10,
  /** Dôme : rayon, hauteur moyenne au plus fort, amplitude de l'ondulation (fraction de la hauteur), vitesse, opacité, éclaircissement. */
  radius: 0.45,
  height: 0.14,
  wobble: 0.25,
  speed: 1,
  alpha: 0.5,
  white: 0.6,
  /** Bulles : nombre, taille, durée d'une montée, profondeur de départ, hauteur d'arrivée, opacité, éclaircissement. */
  bubbles: 6,
  bubbleSize: 0.05,
  bubbleSeconds: 1.4,
  bubbleDepth: 0.2,
  bubbleLift: 0.06,
  bubbleAlpha: 0.7,
  bubbleWhite: 0.85,
};

const RINGS = 4;
const SEGMENTS = 12;
const DOME_VERTICES = 1 + RINGS * SEGMENTS;
export const SPRING_VERTICES = DOME_VERTICES + SPRING.bubbles * 6;

/** Triangles d'une source (faces vers le haut ou l'extérieur), à partir du sommet 0. */
export const SPRING_INDICES: readonly number[] = (() => {
  const out: number[] = [];
  const at = (ring: number, s: number): number => 1 + (ring - 1) * SEGMENTS + (s % SEGMENTS);
  for (let s = 0; s < SEGMENTS; s++) out.push(0, at(1, s + 1), at(1, s));
  for (let r = 1; r < RINGS; r++)
    for (let s = 0; s < SEGMENTS; s++) out.push(at(r, s), at(r + 1, s + 1), at(r + 1, s), at(r, s), at(r, s + 1), at(r + 1, s + 1));
  // Bulles : octaèdres (+x, -x, +y, -y, +z, -z).
  for (let b = 0; b < SPRING.bubbles; b++) {
    const base = DOME_VERTICES + b * 6;
    for (const i of [2, 4, 0, 2, 0, 5, 2, 5, 1, 2, 1, 4, 3, 0, 4, 3, 5, 0, 3, 1, 5, 3, 4, 1]) out.push(base + i);
  }
  return out;
})();

const OCTA = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;

/** Une source suivie : case canonique, centre dans le repère du joueur, surface affichée et visée. */
export interface Spring {
  x: number;
  y: number;
  z: number;
  wx: number;
  wz: number;
  birth: number;
  height: number;
  goalHeight: number;
  strength: number;
  goalStrength: number;
  seed: number;
}

const hash = (n: number): number => {
  const v = Math.sin(n * 12.9898) * 43758.5453;
  return v - Math.floor(v);
};

/** Montée de la bosse depuis le ras de l'eau, de 0 à 1. */
export const springRise = (age: number): number => {
  const k = Math.max(0, Math.min(1, age / SPRING.riseSeconds));
  return k * k * (3 - 2 * k);
};

export type SpringVisit = (x: number, y: number, z: number, wx: number, wz: number) => void;
export type SpringRead = (x: number, y: number, z: number) => { height: number; depth: number } | null;

/** Petite liste des sources proches, relue peu souvent et lissée à chaque image. */
export class SpringTracker {
  active: Spring[] = [];
  private known = new Map<string, Spring>();
  private next = 0;
  private eye: [number, number, number] = [0, 0, 0];

  /** Vrai s'il est temps de relire les sources (intervalle écoulé, ou joueur déplacé d'un coup). */
  due(now: number, ex: number, ey: number, ez: number): boolean {
    return now >= this.next || Math.abs(ex - this.eye[0]) + Math.abs(ey - this.eye[1]) + Math.abs(ez - this.eye[2]) > SPRING.jump;
  }

  clear(): void {
    this.known.clear();
    this.active.length = 0;
    this.next = 0;
  }

  refresh(now: number, ex: number, ey: number, ez: number, sources: (visit: SpringVisit) => void, read: SpringRead): void {
    this.next = now + SPRING.refresh;
    this.eye = [ex, ey, ez];
    const near: { x: number; y: number; z: number; wx: number; wz: number; d: number }[] = [];
    sources((x, y, z, wx, wz) => {
      const d = Math.hypot(wx - ex, y - ey, wz - ez);
      if (d < SPRING.range) near.push({ x, y, z, wx, wz, d });
    });
    near.sort((a, b) => a.d - b.d);
    const kept = new Map<string, Spring>();
    for (const n of near) {
      if (kept.size >= SPRING.max) break;
      const key = `${n.x},${n.y},${n.z}`;
      const old = this.known.get(key);
      const surface = read(n.x, n.y, n.z);
      // Couverte ou trop profonde : la bosse s'efface sur place.
      if (!surface && !old) continue;
      const fade = Math.min(1, (SPRING.range - n.d) / SPRING.rangeFade);
      const goalStrength = surface ? springStrength(surface.depth) * fade : 0;
      const goalHeight = surface ? surface.height : old!.goalHeight;
      const s = old ?? { x: n.x, y: n.y, z: n.z, wx: 0, wz: 0, birth: now, height: goalHeight, goalHeight, strength: goalStrength, goalStrength, seed: hash(n.x * 7 + n.y * 13 + n.z * 31) * 100 };
      s.wx = n.wx;
      s.wz = n.wz;
      s.goalHeight = goalHeight;
      s.goalStrength = goalStrength;
      kept.set(key, s);
    }
    this.known = kept;
    this.active = [...kept.values()];
  }

  /** Rapproche hauteur et force de leur visée, sans saut. */
  step(dt: number): void {
    const k = 1 - Math.exp(-dt * SPRING.follow);
    for (const s of this.active) {
      s.height += (s.goalHeight - s.height) * k;
      s.strength += (s.goalStrength - s.strength) * k;
    }
  }
}

/** Tableaux de sommets réutilisés d'une image à l'autre (couleurs RGBA). */
export interface SpringBuffers {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
}

function vertex(out: SpringBuffers, i: number, x: number, y: number, z: number, nx: number, ny: number, nz: number, rgb: readonly number[], white: number, alpha: number): void {
  out.positions[i * 3] = x;
  out.positions[i * 3 + 1] = y;
  out.positions[i * 3 + 2] = z;
  out.normals[i * 3] = nx;
  out.normals[i * 3 + 1] = ny;
  out.normals[i * 3 + 2] = nz;
  for (let c = 0; c < 3; c++) out.colors[i * 4 + c] = rgb[c]! + (1 - rgb[c]!) * white;
  out.colors[i * 4 + 3] = alpha;
}

/**
 * Écrit à la place `slot` la bosse et les bulles d'une source dont le centre, sur la surface, est (cx, cy, cz). `rgb` : couleur de l'eau (linéaire).
 * Tout reste dans la case ; le bord du dôme est au ras de l'eau et transparent.
 */
export function writeSpring(out: SpringBuffers, slot: number, cx: number, cy: number, cz: number, strength: number, rise: number, time: number, seed: number, rgb: readonly number[]): void {
  const first = slot * SPRING_VERTICES;
  const amount = strength * rise;
  const t = time * SPRING.speed;
  const height = SPRING.height * amount;
  // Ondulation : trois sinus sans période commune visible ; le dernier déforme le pourtour sans déplacer le sommet.
  const pulse = SPRING.wobble * (0.48 * Math.sin(t * 2.3 + seed) + 0.2 * Math.sin(t * 3.7 + seed * 1.3));
  vertex(out, first, cx, cy + height * (1 + pulse), cz, 0, 1, 0, rgb, SPRING.white, SPRING.alpha * amount);
  for (let r = 1, i = first + 1; r <= RINGS; r++) {
    const u = r / RINGS;
    const fall = 1 - u * u;
    for (let s = 0; s < SEGMENTS; s++, i++) {
      const a = (s / SEGMENTS) * Math.PI * 2;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const w = 1 + pulse + SPRING.wobble * 0.32 * u * Math.sin(a * 3 - t * 3.1 + seed * 2);
      const slope = (4 * height * u * fall) / SPRING.radius;
      const len = Math.hypot(slope, 1);
      vertex(out, i, cx + cos * u * SPRING.radius, cy + height * fall * fall * w, cz + sin * u * SPRING.radius, (slope * cos) / len, 1 / len, (slope * sin) / len, rgb, SPRING.white * fall, SPRING.alpha * amount * fall);
    }
  }
  for (let b = 0; b < SPRING.bubbles; b++) {
    const clock = time / SPRING.bubbleSeconds + b / SPRING.bubbles + hash(seed + b);
    const cycle = Math.floor(clock);
    const k = clock - cycle;
    // Nouvelle place à chaque montée, au moment où la bulle est invisible.
    const a = hash(seed + b * 17 + cycle * 3.1) * Math.PI * 2;
    const d = (0.08 + 0.2 * hash(seed + b * 5 + cycle * 7.7)) * SPRING.radius * 2;
    const size = SPRING.bubbleSize * (0.6 + 0.4 * k) * amount;
    const x = cx + Math.cos(a) * d;
    const y = cy - SPRING.bubbleDepth + (SPRING.bubbleDepth + SPRING.bubbleLift * amount) * k;
    const z = cz + Math.sin(a) * d;
    const alpha = SPRING.bubbleAlpha * amount * Math.sin(Math.PI * k);
    for (let v = 0; v < 6; v++) {
      const [nx, ny, nz] = OCTA[v]!;
      vertex(out, first + DOME_VERTICES + b * 6 + v, x + nx * size, y + ny * size * 0.6, z + nz * size, nx, ny, nz, rgb, SPRING.bubbleWhite, alpha);
    }
  }
}
