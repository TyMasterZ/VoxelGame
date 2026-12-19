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
/** Un saut de cette taille arrivant presque en même temps que l'événement précédent n'est pas un échantillon physique. */
export const SPIKE_HUGE_PX = 200;
export const SPIKE_SIMULTANEOUS_MS = 2;

export class MouseFilter {
  /** Amplitude du dernier événement accepté. */
  private prev = 0;
  private prevAt = -Infinity;
  /** Nombre d'événements écartés (diagnostic). */
  rejected = 0;

  /** Renvoie le déplacement à appliquer, ou null si l'événement est un faux saut. */
  filter(dx: number, dy: number, now = Infinity): { dx: number; dy: number } | null {
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    const afterQuiet = size >= SPIKE_MIN_PX && this.prev < SPIKE_PREV_MAX_PX;
    // Mesuré : certains faux sauts (≈ ±270) arrivent aussi juste après un vrai mouvement, avec 0 ms d'écart.
    const simultaneous = size >= SPIKE_HUGE_PX && now - this.prevAt < SPIKE_SIMULTANEOUS_MS;
    if (afterQuiet || simultaneous) {
      this.rejected++;
      return null; // `prev` inchangé : une série de faux sauts est écartée en entier
    }
    this.prev = size;
    this.prevAt = now;
    return { dx, dy };
  }

  /** À appeler quand la souris est relâchée ou recapturée : plus d'historique. */
  reset(): void {
    this.prev = 0;
    this.prevAt = -Infinity;
  }
}
