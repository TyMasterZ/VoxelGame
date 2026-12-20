/** Bruit de valeur 2D déterministe (pur, indépendant de la plateforme). */

export function hash2(seed: number, x: number, y: number): number {
  let h = (seed ^ Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Hachage déterministe 3D dans [0,1) (placement des minerais). */
export function hash3(seed: number, x: number, y: number, z: number): number {
  return hash2((seed + Math.imul(z, 0x632be5ab)) | 0, x, y);
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Résultat dans [0,1). */
export function valueNoise2(seed: number, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = smooth(x - x0);
  const fy = smooth(y - y0);
  const a = hash2(seed, x0, y0);
  const b = hash2(seed, x0 + 1, y0);
  const c = hash2(seed, x0, y0 + 1);
  const d = hash2(seed, x0 + 1, y0 + 1);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

/** Somme d'octaves normalisée, résultat dans [0,1). */
export function fbm2(seed: number, x: number, y: number, octaves = 4): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let freq = 1;
  for (let o = 0; o < octaves; o++) {
    sum += valueNoise2(seed + o * 1013, x * freq, y * freq) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

/** Bruit de valeur 3D déterministe, résultat dans [0,1). */
export function valueNoise3(seed: number, x: number, y: number, z: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const z0 = Math.floor(z);
  const fx = smooth(x - x0);
  const fy = smooth(y - y0);
  const fz = smooth(z - z0);
  const h = (dx: number, dy: number, dz: number) => hash3(seed, x0 + dx, y0 + dy, z0 + dz);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const x00 = lerp(h(0, 0, 0), h(1, 0, 0), fx);
  const x10 = lerp(h(0, 1, 0), h(1, 1, 0), fx);
  const x01 = lerp(h(0, 0, 1), h(1, 0, 1), fx);
  const x11 = lerp(h(0, 1, 1), h(1, 1, 1), fx);
  return lerp(lerp(x00, x10, fy), lerp(x01, x11, fy), fz);
}

/** Somme d'octaves 3D normalisée, résultat dans [0,1). */
export function fbm3(seed: number, x: number, y: number, z: number, octaves = 3): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let freq = 1;
  for (let o = 0; o < octaves; o++) {
    sum += valueNoise3(seed + o * 1013, x * freq, y * freq, z * freq) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

/** Bruit de valeur 4D déterministe, résultat dans [0,1). */
export function valueNoise4(seed: number, x: number, y: number, z: number, w: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const z0 = Math.floor(z);
  const w0 = Math.floor(w);
  const fx = smooth(x - x0);
  const fy = smooth(y - y0);
  const fz = smooth(z - z0);
  const fw = smooth(w - w0);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const h = (dx: number, dy: number, dz: number, dw: number) => hash3((seed + Math.imul(w0 + dw, 0x2c1b3c6d)) | 0, x0 + dx, y0 + dy, z0 + dz);
  const slab = (dw: number) => {
    const x00 = lerp(h(0, 0, 0, dw), h(1, 0, 0, dw), fx);
    const x10 = lerp(h(0, 1, 0, dw), h(1, 1, 0, dw), fx);
    const x01 = lerp(h(0, 0, 1, dw), h(1, 0, 1, dw), fx);
    const x11 = lerp(h(0, 1, 1, dw), h(1, 1, 1, dw), fx);
    return lerp(lerp(x00, x10, fy), lerp(x01, x11, fy), fz);
  };
  return lerp(slab(0), slab(1), fw);
}

/** Somme d'octaves 4D normalisée, résultat dans [0,1). */
export function fbm4(seed: number, x: number, y: number, z: number, w: number, octaves = 3): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let freq = 1;
  for (let o = 0; o < octaves; o++) {
    sum += valueNoise4(seed + o * 1013, x * freq, y * freq, z * freq, w * freq) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}
