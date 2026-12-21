import { CHUNK_SIZE } from "./chunk";
import type { WorldProfile } from "./profile";

/** Directions des bords et des coins : x croît vers l'est, z croît vers le sud (le regard « yaw 0 » va vers le nord). */
const DIRECTIONS: Record<string, [number, number]> = {
  nord: [0, -1],
  sud: [0, 1],
  est: [1, 0],
  ouest: [-1, 0],
  "nord-est": [1, -1],
  "nord-ouest": [-1, -1],
  "sud-est": [1, 1],
  "sud-ouest": [-1, 1],
};
export const EDGE_NAMES = ["nord", "sud", "est", "ouest"];
export const CORNER_NAMES = ["nord-est", "nord-ouest", "sud-est", "sud-ouest"];

/** Distance au bord d'arrivée : devant le mur invisible (monde borné) ou juste à côté de la jonction (tore). */
const INSET: Record<WorldProfile["kind"], number> = { bounded: 1.5, torus: 0.5, test: 1.5 };

/**
 * Point d'arrivée au milieu d'un bord ou dans un coin du monde, regard tourné vers ce bord ; null si le monde
 * n'a pas de bords (dalle infinie) ou si la direction est inconnue.
 */
export function edgeTarget(profile: WorldProfile | null, direction: string): { x: number; z: number; yaw: number } | null {
  if (!profile) return null;
  const d = DIRECTIONS[direction.toLowerCase()];
  if (!d) return null;
  const size = profile.faceChunks * CHUNK_SIZE;
  const inset = INSET[profile.kind];
  const at = (s: number) => (s < 0 ? inset : s > 0 ? size - inset : size / 2);
  return { x: at(d[0]), z: at(d[1]), yaw: Math.atan2(-d[0], -d[1]) };
}
