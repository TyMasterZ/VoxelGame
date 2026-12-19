export type FrameFn = (dt: number) => void;

/** Boucle de rendu : appelle `fn` à chaque frame avec dt en secondes (plafonné). */
export function startLoop(fn: FrameFn): () => void {
  let last = performance.now();
  let id = 0;
  const tick = (now: number) => {
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    fn(dt);
    id = requestAnimationFrame(tick);
  };
  id = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(id);
}
