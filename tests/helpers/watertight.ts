/**
 * Contrôle d'étanchéité de l'eau et de la lave affichées : le vrai rendu tourne image par image sur une horloge simulée, et chaque bord de face doit
 * toucher une autre face du fluide ou un bloc. Un bord libre laisse voir l'intérieur : un vide.
 */
import * as THREE from "three";
import { vi } from "vitest";
import { ChunkRenderer } from "../../src/render/chunkRenderer";
import { SHADER_SECONDS } from "../../src/render/fluidFront";
import { VEIL } from "../../src/render/fluidSeal";
import { createDefaultRegistry } from "../../src/world/blocks";
import { CHUNK_SIZE } from "../../src/world/chunk";
import { FluidEngine } from "../../src/world/fluidEngine";
import { type ChunkGenerator, World } from "../../src/world/world";

/** Sommet du sol. */
export const GROUND = 8;
export const TICK_MS = 50;

export interface Gap {
  x: number;
  y: number;
  z: number;
  /** Longueur de bord libre (case). */
  length: number;
  /** Face d'où vient le bord. */
  kind: string;
}

type Triangle = [number, number, number, number, number, number, number, number, number] & { kind?: string; rest?: number[] };

/** `land` : relief à la place du sol plat, et le point d'où il est vu. */
export function stage(land?: { generate: ChunkGenerator; topology: World["topology"]; openSources: World["openSources"]; eye: readonly [number, number, number] }) {
  let ms = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => ms);
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, land?.generate ?? ((chunk) => {
    if (chunk.cy !== 0) return;
    for (let y = 0; y < GROUND; y++) for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, y, z, stone);
  }));
  if (land) world.topology = land.topology;
  if (land) world.openSources = land.openSources;
  const eye = land?.eye ?? ([16, 16, 16] as const);
  world.ghostClock = () => ms;
  const engine = new FluidEngine(world, { cuveSpeed: 1 });
  const scene = new THREE.Scene();
  const renderer = new ChunkRenderer(scene, world, { viewDistance: 2, meshBudget: 10_000 });
  const draw = () => renderer.update(...eye);
  for (let i = 0; i < 30; i++) draw();
  let steps = 0;
  /** Avance d'une image de `dt` ms (au plus un pas de simulation). */
  const frame = (dt = 25) => {
    ms += dt;
    while ((steps + 1) * TICK_MS <= ms - 1000) {
      if (land) engine.step(2048, [eye]);
      else engine.step();
      steps++;
    }
    draw();
  };
  const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, id: number) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) world.setBlock(x, y, z, id);
  };

  /** Triangles de fluide tels que le shader les affiche à l'instant, ou une fois leur mouvement fini (`settled`). */
  const shown = (settled = false): Triangle[] => {
    const now = settled ? 1e9 : ms / 1000;
    const out: Triangle[] = [];
    for (const mesh of scene.children as THREE.Mesh[]) {
      const g = mesh.geometry;
      if (!mesh.visible || !g?.getAttribute("aTrait") || !g.index) continue;
      const [pos, prev, birth, top, trait, sheet, slide] = ["position", "aPrev", "aBirth", "aTop", "aTrait", "aSheet", "aSlide"].map((n) => g.getAttribute(n) as THREE.BufferAttribute | undefined);
      mesh.updateMatrixWorld();
      const m = mesh.matrixAutoUpdate ? { x: mesh.position.x, y: mesh.position.y, z: mesh.position.z } : { x: mesh.matrix.elements[12]!, y: mesh.matrix.elements[13]!, z: mesh.matrix.elements[14]! };
      const at = (i: number): [number, number, number] => {
        let [x, y, z] = [pos!.getX(i), pos!.getY(i), pos!.getZ(i)];
        if (prev && top!.getX(i) > 0.5) {
          const seconds = sheet!.getX(i);
          const k = Math.min(1, Math.max(0, ((now - birth!.getX(i)) * Math.abs(trait!.getX(i))) / (seconds > 0 ? seconds : Number(SHADER_SECONDS.other))));
          x += slide!.getX(i) * (1 - k);
          z += slide!.getY(i) * (1 - k);
          const p = prev.getX(i);
          y = p + (y - p) * (seconds > 0 ? k : k * k * (3 - 2 * k));
        }
        return [x + m.x, y + m.y, z + m.z];
      };
      const normal = g.getAttribute("normal") as THREE.BufferAttribute;
      const rest = (i: number) => [pos!.getX(i) + m.x, pos!.getY(i) + m.y, pos!.getZ(i) + m.z];
      const count = Math.min(g.index.count, g.drawRange.count);
      for (let i = g.drawRange.start; i + 2 < count; i += 3) {
        if (top && top.getX(g.index.getX(i)) >= VEIL && now >= g.getAttribute("aFlow").getX(g.index.getX(i))) continue;
        const [a, b, c] = [at(g.index.getX(i)), at(g.index.getX(i + 1)), at(g.index.getX(i + 2))];
        const [u, v] = [[b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]] as [number[], number[]];
        const area = Math.hypot(u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!);
        if (area <= 1e-5) continue;
        const [i0, i1, i2] = [0, 1, 2].map((n) => g.index!.getX(i + n)) as [number, number, number];
        const up = normal.getY(i0);
        out.push(Object.assign([...a, ...b, ...c] as Triangle, { kind: `${prev ? "chunk" : "flaque"} ${up > 0.6 ? "dessus" : up < -0.6 ? "dessous" : "paroi"}`, rest: [...rest(i0), ...rest(i1), ...rest(i2)] }));
      }
    }
    return out;
  };

  const solid = (x: number, y: number, z: number): boolean => {
    const def = registry.get(world.getBlock(x, y, z));
    return !def.transparent && !def.fluid;
  };
  /** Vrai si le point touche un bloc plein. */
  const onSolid = (x: number, y: number, z: number, eps: number): boolean => {
    for (let cy = Math.floor(y - eps); cy <= y + eps; cy++)
      for (let cz = Math.floor(z - eps); cz <= z + eps; cz++) for (let cx = Math.floor(x - eps); cx <= x + eps; cx++) if (solid(cx, cy, cz)) return true;
    return false;
  };

  /** Vrai si le point est dans le fluide : une surface ou un plafond au-dessus de lui, un sol ou un dessous de fluide sous lui. */
  const within = (list: readonly Triangle[], x: number, y: number, z: number, skip: number): boolean => {
    let [up, down] = [Infinity, -Infinity];
    let [over, under] = [false, false];
    list.forEach((t, n) => {
      if (n === skip || t.kind!.endsWith("paroi")) return;
      const h = heightIn(t, x, z);
      if (h === undefined) return;
      if (h > y && h < up) [up, over] = [h, t.kind!.endsWith("dessus")];
      if (h <= y && h > down) [down, under] = [h, t.kind!.endsWith("dessous")];
    });
    const [cx, cz] = [Math.floor(x), Math.floor(z)];
    for (let cy = Math.floor(y); cy >= Math.floor(y) - 12 && cy >= down - 1; cy--) if (solid(cx, cy, cz)) { if (cy + 1 > down) under = true; break; }
    for (let cy = Math.floor(y); cy <= Math.floor(y) + 3 && cy <= up; cy++) if (solid(cx, cy, cz)) { over = true; break; }
    return over && under;
  };
  /** Directions d'où l'on regarde : tout autour, d'en haut comme d'en bas. */
  const looks = [-0.75, -0.3, 0.15, 0.5, 0.9].flatMap((y) => [0, 1, 2, 3, 4, 5, 6, 7].map((k): [number, number, number] => {
    const [angle, flat] = [((k + 0.37) * Math.PI) / 4, Math.sqrt(1 - y * y)];
    return [Math.cos(angle) * flat, y, Math.sin(angle) * flat];
  }));
  /** Vrai si, juste à côté du bord libre en `p` (dirigé selon `edge`), quelqu'un voit l'intérieur du fluide : l'envers d'une face, ou un bloc noyé. */
  const seen = (list: readonly Triangle[], p: readonly [number, number, number], edge: readonly [number, number, number]): boolean => {
    const near = list.filter((t) => [0, 1, 2].every((a) => Math.min(t[a]!, t[a + 3]!, t[a + 6]!) < p[a]! + 4 && Math.max(t[a]!, t[a + 3]!, t[a + 6]!) > p[a]! - 4));
    for (const d of looks) {
      const cross = [d[1] * edge[2] - d[2] * edge[1], d[2] * edge[0] - d[0] * edge[2], d[0] * edge[1] - d[1] * edge[0]];
      const l = Math.hypot(...cross);
      if (l < 0.3) continue;
      for (const side of [-0.02, 0.02]) {
        // Du regard vers le bord : de 3 cases en avant à 3 cases en arrière.
        const from = [0, 1, 2].map((a) => p[a]! + d[a]! * 3 + (cross[a]! / l) * side) as [number, number, number];
        let first = 6;
        let back = false;
        for (const t of near) {
          const hit = pierce(from, d, t);
          if (hit !== undefined && hit.at < first) [first, back] = [hit.at, hit.back];
        }
        let block = false;
        for (let s = 0; s < first; s += 0.02) {
          if (!solid(Math.floor(from[0] - d[0] * s), Math.floor(from[1] - d[1] * s), Math.floor(from[2] - d[2] * s))) continue;
          [first, block] = [s, true];
          break;
        }
        if (first < 2.9) continue; // autre chose le cache
        if (within(list, ...from, -1)) continue; // le regard est lui-même dans le fluide
        const q = [0, 1, 2].map((a) => from[a]! - d[a]! * (first - 0.03)) as [number, number, number];
        if (block ? within(near, ...q, -1) : back) return true;
      }
    }
    return false;
  };
  let last: { print: number; out: Gap[] } | undefined;
  /** Bords de face qui ne touchent ni une autre face, ni un bloc. */
  const gaps = (settled = false, eps = 0.012): Gap[] => {
    const list = shown(settled);
    // La même image que la précédente : rien à revoir.
    let print = list.length + Math.round(eps * 1e6);
    for (const t of list) for (let i = 0; i < 9; i++) print = (Math.imul(print, 31) + Math.round(t[i]! * 1e4)) | 0;
    if (last?.print === print) return last.out;
    const cells = new Map<number, number[]>();
    const cellOf = (x: number, y: number, z: number): number => ((x + 200) * 1000 + y + 200) * 1000 + z + 200;
    list.forEach((t, n) => {
      const low = [0, 1, 2].map((a) => Math.floor((Math.min(t[a]!, t[a + 3]!, t[a + 6]!) - eps) * 2));
      const high = [0, 1, 2].map((a) => Math.floor((Math.max(t[a]!, t[a + 3]!, t[a + 6]!) + eps) * 2));
      for (let x = low[0]!; x <= high[0]!; x++) for (let y = low[1]!; y <= high[1]!; y++) for (let z = low[2]!; z <= high[2]!; z++) {
        const key = cellOf(x, y, z);
        const known = cells.get(key);
        if (known) known.push(n);
        else cells.set(key, [n]);
      }
    });
    const out: Gap[] = [];
    list.forEach((t, n) => {
      for (let e = 0; e < 3; e++) {
        const [i, j] = [e * 3, ((e + 1) % 3) * 3];
        const length = Math.hypot(t[j]! - t[i]!, t[j + 1]! - t[i + 1]!, t[j + 2]! - t[i + 2]!);
        if (length < 0.04) continue;
        const parts = Math.max(3, Math.ceil(length / 0.15));
        for (let s = 0; s < parts; s++) {
          const k = (s + 0.5) / parts;
          const p = [0, 1, 2].map((a) => t[i + a]! + (t[j + a]! - t[i + a]!) * k) as [number, number, number];
          if (onSolid(...p, eps)) continue;
          const near = cells.get(cellOf(Math.floor(p[0] * 2), Math.floor(p[1] * 2), Math.floor(p[2] * 2))) ?? [];
          if (!near.some((o) => o !== n && distance(p, list[o]!) < eps)) {
            const across = [t[j]! - t[i]!, t[j + 1]! - t[i + 1]!, t[j + 2]! - t[i + 2]!].map((v) => v / length) as [number, number, number];
            if (!seen(list, p, across)) continue;
            const r = [0, 1, 2].map((a) => t.rest![i + a]! + (t.rest![j + a]! - t.rest![i + a]!) * k) as [number, number, number];
            const still = Math.hypot(r[0] - p[0], r[1] - p[1], r[2] - p[2]) < eps;
            const why = still ? "immobile" : onSolid(...r, eps) ? "finit-contre-bloc" : list.some((o, m) => m !== n && Math.abs(o[0]! - r[0]) < 3 && Math.abs(o[2]! - r[2]) < 3 && distance(r, o.rest!) < eps) ? "jumeau-ailleurs" : "ouvert-au-repos";
            out.push({ x: p[0], y: p[1], z: p[2], length: length / parts, kind: `${t.kind} ${Math.abs(t[i + 1]! - t[j + 1]!) > 0.7 * length ? "vertical" : "bord"} ${why}` });
          }
        }
      }
    });
    last = { print, out };
    return out;
  };
  return { world, registry, engine, scene, renderer, stone, box, frame, shown, gaps, solid, now: () => ms };
}

/** Hauteur du triangle à la verticale de (x, z), s'il y passe. */
export function heightIn(t: ArrayLike<number>, x: number, z: number): number | undefined {
  const [ax, az, bx, bz, cx, cz] = [t[0]!, t[2]!, t[3]!, t[5]!, t[6]!, t[8]!];
  const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
  if (Math.abs(d) < 1e-9) return undefined;
  const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
  const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
  return u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6 ? undefined : t[1]! * u + t[4]! * v + t[7]! * (1 - u - v);
}

/** Où le rayon parti de `o`, vers l'opposé de `d`, perce le triangle, et si c'est par l'envers. */
function pierce(o: readonly [number, number, number], d: readonly [number, number, number], t: ArrayLike<number>): { at: number; back: boolean } | undefined {
  const [e1x, e1y, e1z, e2x, e2y, e2z] = [t[3]! - t[0]!, t[4]! - t[1]!, t[5]! - t[2]!, t[6]! - t[0]!, t[7]! - t[1]!, t[8]! - t[2]!];
  const [dx, dy, dz] = [-d[0], -d[1], -d[2]];
  const [hx, hy, hz] = [dy * e2z - dz * e2y, dz * e2x - dx * e2z, dx * e2y - dy * e2x];
  const det = e1x * hx + e1y * hy + e1z * hz;
  if (Math.abs(det) < 1e-9) return undefined;
  const [sx, sy, sz] = [o[0] - t[0]!, o[1] - t[1]!, o[2] - t[2]!];
  const u = (sx * hx + sy * hy + sz * hz) / det;
  const [qx, qy, qz] = [sy * e1z - sz * e1y, sz * e1x - sx * e1z, sx * e1y - sy * e1x];
  const v = (dx * qx + dy * qy + dz * qz) / det;
  const at = (e2x * qx + e2y * qy + e2z * qz) / det;
  return u < 0 || v < 0 || u + v > 1 || at < 0 ? undefined : { at, back: det < 0 };
}

/** Distance d'un point à un triangle (Ericson, « Real-Time Collision Detection », 5.1.5). */
function distance(p: readonly [number, number, number], t: ArrayLike<number>): number {
  const [ax, ay, az, bx, by, bz, cx, cy, cz] = [t[0]!, t[1]!, t[2]!, t[3]!, t[4]!, t[5]!, t[6]!, t[7]!, t[8]!];
  const [px, py, pz] = p;
  const to = (u: number, v: number): number => Math.hypot(ax + (bx - ax) * u + (cx - ax) * v - px, ay + (by - ay) * u + (cy - ay) * v - py, az + (bz - az) * u + (cz - az) * v - pz);
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
  const d1 = abx * (px - ax) + aby * (py - ay) + abz * (pz - az);
  const d2 = acx * (px - ax) + acy * (py - ay) + acz * (pz - az);
  if (d1 <= 0 && d2 <= 0) return to(0, 0);
  const d3 = abx * (px - bx) + aby * (py - by) + abz * (pz - bz);
  const d4 = acx * (px - bx) + acy * (py - by) + acz * (pz - bz);
  if (d3 >= 0 && d4 <= d3) return to(1, 0);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return to(d1 / (d1 - d3), 0);
  const d5 = abx * (px - cx) + aby * (py - cy) + abz * (pz - cz);
  const d6 = acx * (px - cx) + acy * (py - cy) + acz * (pz - cz);
  if (d6 >= 0 && d5 <= d6) return to(0, 1);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return to(0, d2 / (d2 - d6));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return to(1 - w, w);
  }
  const sum = va + vb + vc;
  return to(vb / sum, vc / sum);
}
