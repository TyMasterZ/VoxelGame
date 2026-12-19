/**
 * Diagnostic de performance (dev uniquement) : décrit la machine une fois, puis envoie les mesures
 * à `/__perf` par lots (le serveur de développement les écrit dans sim/out/perf.log).
 */
export function startPerfReport(): (sample: Record<string, unknown>) => void {
  const queue: Record<string, unknown>[] = [];
  const send = (payload: unknown) => {
    void fetch("/__perf", { method: "POST", body: JSON.stringify(payload), keepalive: true }).catch(() => {});
  };

  let gpu = "inconnu";
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    if (gl && ext) gpu = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));
  } catch {
    /* ignoré */
  }
  const nav = navigator as Navigator & { deviceMemory?: number };
  send({
    kind: "env",
    gpu,
    userAgent: navigator.userAgent,
    cores: navigator.hardwareConcurrency,
    memoryGB: nav.deviceMemory,
    dpr: window.devicePixelRatio,
    screen: [screen.width, screen.height],
    window: [innerWidth, innerHeight],
    url: location.search,
  });

  setInterval(() => {
    if (queue.length > 0) send({ kind: "frames", samples: queue.splice(0) });
  }, 2000);
  return (sample) => {
    if (queue.length < 40) queue.push(sample);
  };
}
