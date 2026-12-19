import { describe, expect, test } from "vitest";
import { type FrameStats, summarize } from "../src/ui/perf";

const f = (frameMs: number, extra: Partial<FrameStats> = {}): FrameStats => ({ frameMs, chunksMs: 1, renderMs: 2, calls: 10, triangles: 5000, meshes: 7, ...extra });

describe("synthèse des mesures de frame", () => {
  test("FPS, pire frame et moyennes", () => {
    const s = summarize([f(10), f(10), f(10), f(10)]);
    expect(s.fps).toBeCloseTo(100, 5);
    expect(s.worstMs).toBe(10);
    expect(s.slow).toBe(0);
    expect(s.chunksMs).toBe(1);
    expect(s.renderMs).toBe(2);
  });

  test("compte les sauts : frames bien plus longues que la moyenne et visibles (> 12 ms)", () => {
    const frames = [...Array(20).fill(0).map(() => f(7)), f(40), f(9), f(25)];
    const s = summarize(frames);
    expect(s.worstMs).toBe(40);
    expect(s.slow).toBe(2);
    // un jeu à 15 ms constants n'a pas de saut : seules les ruptures comptent
    expect(summarize(Array(30).fill(0).map(() => f(15))).slow).toBe(0);
  });

  test("compteurs graphiques de la dernière frame ; fenêtre vide sans plantage", () => {
    expect(summarize([f(10, { calls: 3 }), f(10, { calls: 99, triangles: 123000, meshes: 41 })])).toMatchObject({ calls: 99, triangles: 123000, meshes: 41 });
    expect(summarize([])).toMatchObject({ fps: 0, worstMs: 0, slow: 0, calls: 0 });
  });
});
