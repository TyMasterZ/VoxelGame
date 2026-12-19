/**
 * Filtre des faux événements souris du pointer lock.
 *
 * Constaté sous Chrome / Windows : lors de rotations brusques, le navigateur injecte de temps en temps
 * un déplacement isolé d'environ ±270 px (dans les deux sens) juste après des événements quasi nuls,
 * ce qui fait sauter ou « revenir en arrière » la caméra de plus de 30°. Un vrai mouvement rapide
 * accélère progressivement : un événement très grand n'arrive jamais juste après un événement presque nul.
 */
export const SPIKE_MIN_PX = 120;
export const SPIKE_PREV_MAX_PX = 25;

export class MouseFilter {
  /** Amplitude du dernier événement accepté. */
  private prev = 0;
  /** Nombre d'événements écartés (diagnostic). */
  rejected = 0;

  /** Renvoie le déplacement à appliquer, ou null si l'événement est un faux saut. */
  filter(dx: number, dy: number): { dx: number; dy: number } | null {
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    if (size >= SPIKE_MIN_PX && this.prev < SPIKE_PREV_MAX_PX) {
      this.rejected++;
      return null; // `prev` inchangé : une série de faux sauts est écartée en entier
    }
    this.prev = size;
    return { dx, dy };
  }

  /** À appeler quand la souris est relâchée ou recapturée : plus d'historique. */
  reset(): void {
    this.prev = 0;
  }
}
