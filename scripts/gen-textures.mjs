// Génère les textures PNG 16×16 du jeu de base et du mod exemple (déterministe).
// Usage : node scripts/gen-textures.mjs
import { deflateSync, crc32 } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";

const N = 16;

function png(rgb) {
  const raw = Buffer.alloc((N * 3 + 1) * N);
  for (let y = 0; y < N; y++) {
    raw[y * (N * 3 + 1)] = 0; // filtre « aucun »
    for (let x = 0; x < N; x++) rgb(x, y).forEach((v, i) => (raw[y * (N * 3 + 1) + 1 + x * 3 + i] = v));
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(N, 0);
  ihdr.writeUInt32BE(N, 4);
  ihdr[8] = 8; // profondeur
  ihdr[9] = 2; // RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

// Bruit déterministe par pixel.
const noise = (x, y, s) => {
  let h = (Math.imul(x + 1, 374761393) ^ Math.imul(y + 1, 668265263) ^ Math.imul(s + 1, 2147483647)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
};
const hex = (c) => [(c >> 16) & 255, (c >> 8) & 255, c & 255];
const shade = (c, k) => hex(c).map((v) => Math.max(0, Math.min(255, Math.round(v * k))));
const speckle = (base, seed, amp = 0.18) => (x, y) => shade(base, 1 - amp + noise(x, y, seed) * 2 * amp);

const textures = {
  grass_top: speckle(0x5aa83c, 1, 0.16),
  dirt: speckle(0x6b4f2f, 2, 0.16),
  stone: (x, y) => {
    const patch = noise(x >> 2, y >> 2, 3) > 0.55 ? 0.88 : 1;
    return shade(0x7d7d80, patch * (0.9 + noise(x, y, 4) * 0.2));
  },
  // Galets : chaque pixel appartient au plus proche de 9 centres (la tuile se répète) ; joint sombre entre deux, lumière en haut à gauche.
  cobblestone: (x, y) => {
    const near = [];
    for (let i = -1; i <= 3; i++)
      for (let j = -1; j <= 3; j++) {
        const [a, b] = [(i + 3) % 3, (j + 3) % 3];
        const cx = i * 5.33 + 2.7 + (noise(a, b, 40) - 0.5) * 3;
        const cy = j * 5.33 + 2.7 + (noise(a, b, 41) - 0.5) * 3;
        near.push({ d: Math.hypot(x + 0.5 - cx, y + 0.5 - cy), lit: (cx - x + cy - y) / 5, tone: 0.9 + noise(a, b, 42) * 0.25 });
      }
    near.sort((p, q) => p.d - q.d);
    if (near[1].d - near[0].d < 0.9) return shade(0x4a4a4d, 0.92 + noise(x, y, 43) * 0.16);
    return shade(0x7f7f83, near[0].tone * (1 + near[0].lit * 0.16) * (0.96 + noise(x, y, 44) * 0.08));
  },
  sand: speckle(0xdcc98a, 5, 0.07),
  wood_side: (x, y) => shade(0x6e5230, (x % 4 === 0 ? 0.78 : 1) * (0.92 + noise(x, y, 6) * 0.16)),
  wood_top: (x, y) => {
    const r = Math.round(Math.hypot(x - 7.5, y - 7.5));
    return shade(0x8a6a3d, (r % 3 === 0 ? 0.8 : 1) * (0.94 + noise(x, y, 7) * 0.12));
  },
  grass_side: (x, y) => {
    const edge = 3 + Math.floor(noise(x, 0, 8) * 3); // lisière irrégulière
    return y < edge ? speckle(0x5aa83c, 1, 0.16)(x, y) : speckle(0x6b4f2f, 2, 0.16)(x, y);
  },
};

// Mod exemple : rubis (pierre rouge à facettes) et or (veines dorées).
const gem = (light, dark, seed) => (x, y) => {
  const d = Math.abs(x - 7.5) + Math.abs(y - 7.5);
  if (d < 5) return shade(light, 0.9 + noise(x, y, seed) * 0.2);
  return shade(dark, 0.9 + noise(x, y, seed + 1) * 0.2);
};
const example = { rubis: gem(0xe0243f, 0x7d7d80, 20), or: gem(0xf2d02a, 0x7d7d80, 30) };

const out = (dir, set) => {
  mkdirSync(dir, { recursive: true });
  for (const [name, fn] of Object.entries(set)) writeFileSync(`${dir}/${name}.png`, png(fn));
};
out("src/assets/textures", textures);
out("mods/example/textures", example);
console.log("textures générées");
