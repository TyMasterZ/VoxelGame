/** Mesures d'une frame, en millisecondes (sauf compteurs). */
export interface FrameStats {
  frameMs: number;
  chunksMs: number;
  renderMs: number;
  calls: number;
  triangles: number;
  meshes: number;
}

/** Résume une fenêtre de mesures : FPS moyen, pire frame, temps moyens par poste. */
export function summarize(samples: FrameStats[]): { fps: number; worstMs: number; slow: number; chunksMs: number; renderMs: number; calls: number; triangles: number; meshes: number } {
  const n = Math.max(1, samples.length);
  const total = samples.reduce((s, f) => s + f.frameMs, 0);
  const last = samples[samples.length - 1];
  return {
    fps: total > 0 ? (samples.length * 1000) / total : 0,
    worstMs: samples.reduce((m, f) => Math.max(m, f.frameMs), 0),
    // frames qui ont dépassé 1,5× la durée moyenne : ce sont les « sauts » visibles
    slow: samples.filter((f) => f.frameMs > (total / n) * 1.5 && f.frameMs > 12).length,
    chunksMs: samples.reduce((s, f) => s + f.chunksMs, 0) / n,
    renderMs: samples.reduce((s, f) => s + f.renderMs, 0) / n,
    calls: last?.calls ?? 0,
    triangles: last?.triangles ?? 0,
    meshes: last?.meshes ?? 0,
  };
}

/** Panneau de diagnostic des performances (touche F3), masqué par défaut. */
export class PerfOverlay {
  private el: HTMLElement;
  private samples: FrameStats[] = [];
  private since = performance.now();
  private visible = false;

  constructor(
    parent: HTMLElement,
    private extra: () => string,
    /** Reçoit un résumé toutes les 500 ms (diagnostic). */
    private sink?: (summary: ReturnType<typeof summarize>, top: number[]) => void,
  ) {
    this.el = document.createElement("div");
    this.el.style.cssText =
      "position:fixed;right:10px;bottom:10px;display:none;color:#0f0;font:12px monospace;background:rgba(0,0,0,.7);padding:6px 8px;border-radius:6px;white-space:pre;pointer-events:none;z-index:5";
    parent.appendChild(this.el);
    document.addEventListener("keydown", (e) => {
      if (e.key !== "F3") return;
      e.preventDefault();
      this.visible = !this.visible;
      this.el.style.display = this.visible ? "block" : "none";
    });
  }

  /** À appeler une fois par frame. */
  frame(stats: FrameStats): void {
    this.samples.push(stats);
    const now = performance.now();
    if (now - this.since < 500) return;
    const s = summarize(this.samples);
    this.sink?.(s, this.samples.map((f) => +f.frameMs.toFixed(1)).sort((a, b) => b - a).slice(0, 5));
    if (this.visible) {
      this.el.textContent =
        `${s.fps.toFixed(0)} FPS · pire frame ${s.worstMs.toFixed(1)} ms · ${s.slow} saut(s)\n` +
        `chunks ${s.chunksMs.toFixed(2)} ms · rendu (CPU) ${s.renderMs.toFixed(2)} ms\n` +
        `${s.calls} appels · ${(s.triangles / 1000).toFixed(0)}k triangles · ${s.meshes} chunks\n` +
        this.extra();
    }
    this.samples = [];
    this.since = now;
  }
}
