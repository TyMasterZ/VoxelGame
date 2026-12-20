export type FrameFn = (dt: number) => void;

/** Images saines consécutives après lesquelles une même erreur est de nouveau signalée si elle revient. */
const QUIET_FRAMES = 120;

/**
 * Boucle de rendu : appelle `fn` à chaque frame avec dt en secondes (plafonné).
 * Une exception dans `fn` ne l'arrête pas : la frame suivante est déjà planifiée, et l'erreur est signalée
 * à `onError` une seule fois tant qu'elle se répète à l'identique.
 */
export function startLoop(
  fn: FrameFn,
  onError: (e: unknown) => void = (e) => console.error(e),
  raf: (cb: (now: number) => void) => number = (cb) => requestAnimationFrame(cb),
  caf: (id: number) => void = (id) => cancelAnimationFrame(id),
): () => void {
  let last = performance.now();
  let id = 0;
  let reported: string | null = null;
  let healthy = 0;
  const tick = (now: number) => {
    id = raf(tick);
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    try {
      fn(dt);
      if (reported !== null && ++healthy >= QUIET_FRAMES) reported = null;
    } catch (e) {
      healthy = 0;
      const key = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      if (key !== reported) {
        reported = key;
        try {
          onError(e);
        } catch {
          // le signalement lui-même ne doit pas arrêter la boucle
        }
      }
    }
  };
  id = raf(tick);
  return () => caf(id);
}
