/** Outils communs aux maillages des blocs et des fluides : tableaux qui grandissent, faces d'un cube. */

export interface Face {
  dir: [number, number, number];
  corners: [number, number, number][];
  shade: number;
  part: "top" | "side" | "bottom";
}

/** Coins en sens anti-horaire vu de l'extérieur. */
export const FACES: Face[] = [
  { dir: [1, 0, 0], shade: 0.8, part: "side", corners: [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]] },
  { dir: [-1, 0, 0], shade: 0.8, part: "side", corners: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]] },
  { dir: [0, 1, 0], shade: 1, part: "top", corners: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]] },
  { dir: [0, -1, 0], shade: 0.5, part: "bottom", corners: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  { dir: [0, 0, 1], shade: 0.9, part: "side", corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
  { dir: [0, 0, -1], shade: 0.7, part: "side", corners: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]] },
];
/** Composante de couleur sRGB (0 à 255) vers l'espace linéaire (0 à 1). */
export const srgbToLinear = (c: number) => Math.pow(c / 255, 2.2);

/** Tableau de flottants qui grandit par doublement (au lieu d'un `number[]` recopié à la fin). */
export class Floats {
  a: Float32Array;
  n = 0;
  constructor(capacity: number) {
    this.a = new Float32Array(capacity);
  }
  /** Garantit la place pour `k` valeurs de plus. */
  room(k: number): void {
    if (this.n + k <= this.a.length) return;
    let size = this.a.length * 2;
    while (size < this.n + k) size *= 2;
    const next = new Float32Array(size);
    next.set(this.a.subarray(0, this.n));
    this.a = next;
  }
  push3(x: number, y: number, z: number): void {
    this.room(3);
    const a = this.a;
    const n = this.n;
    a[n] = x;
    a[n + 1] = y;
    a[n + 2] = z;
    this.n = n + 3;
  }
  push(v: number): void {
    this.room(1);
    this.a[this.n++] = v;
  }
  done(): Float32Array {
    return this.a.slice(0, this.n);
  }
}

export class Indices {
  a: Uint32Array;
  n = 0;
  constructor(capacity: number) {
    this.a = new Uint32Array(capacity);
  }
  /** Les deux triangles d'une face carrée dont le premier sommet est `base`, coupée du sommet 0 au 2, ou du 1 au 3 si `turned`. */
  quad(base: number, turned = false): void {
    if (this.n + 6 > this.a.length) {
      const next = new Uint32Array(this.a.length * 2);
      next.set(this.a);
      this.a = next;
    }
    const a = this.a;
    const n = this.n;
    a[n] = base;
    a[n + 1] = base + 1;
    a[n + 2] = base + 2;
    a[n + 3] = base;
    a[n + 4] = base + 2;
    a[n + 5] = base + 3;
    if (turned) {
      a[n + 2] = base + 3;
      a[n + 3] = base + 1;
    }
    this.n = n + 6;
  }
  done(): Uint32Array {
    return this.a.slice(0, this.n);
  }
}
