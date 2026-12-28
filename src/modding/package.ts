import { sha256Hex } from "./sha256";
import {
  API_VERSION,
  type BlockSpec,
  type FluidSpec,
  MAX_DEPENDENCIES,
  MAX_FILE_BYTES,
  MAX_ORES_PER_MOD,
  MAX_TEXTURE_BYTES,
  MOD_ID_RE,
  type ModManifest,
  type ModRef,
  type OreSpec,
  SHORT_NAME_RE,
  VERSION_RE,
} from "./api";
import { TILE_SIZE } from "../world/atlasLayout";
import { MAX_VISCOSITY } from "../world/blocks";
import { WORLD_MAX_Y, WORLD_MIN_Y } from "../world/chunk";

/** Fichiers lus dans un dossier de mod ; tout le reste (README, images…) est ignoré. */
export const MOD_FILE_NAMES = ["mod.json", "blocks.json", "fluids.json", "worldgen.json", "main.js"] as const;

export interface ModPackage {
  manifest: ModManifest;
  blocks: BlockSpec[];
  fluids: FluidSpec[];
  ores: OreSpec[];
  /** Textures PNG du mod : nom court → contenu en base64. */
  textures: Map<string, string>;
  /** Source du script (module ES), ou null pour un mod de données pur. */
  mainSource: string | null;
  /** Empreinte de contenu (égalité entre joueurs, non cryptographique). */
  hash: string;
  /** Contenu brut, pour la persistance. */
  files: Record<string, string>;
}

export type ParseResult = { ok: true; pkg: ModPackage } | { ok: false; error: string };

/** Empreinte 2×53 bits (cyrb53) d'un texte. */
export function contentHash(text: string): string {
  return sha256Hex(text);
}

/**
 * Retire le dossier racine commun (un dossier importé arrive sous la forme `monmod/mod.json`)
 * et ne garde que les fichiers connus.
 */
export function normalizeFiles(raw: ReadonlyMap<string, string>): Map<string, string> {
  let prefix: string | null = null;
  for (const path of raw.keys()) {
    const p = path.replace(/\\/g, "/");
    if (p === "mod.json" || p.endsWith("/mod.json")) {
      const candidate = p.slice(0, p.length - "mod.json".length);
      if (prefix === null || candidate.length < prefix.length) prefix = candidate;
    }
  }
  const out = new Map<string, string>();
  if (prefix === null) return out;
  for (const [path, text] of raw) {
    const p = path.replace(/\\/g, "/");
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    if ((MOD_FILE_NAMES as readonly string[]).includes(rest) || TEXTURE_PATH_RE.test(rest)) out.set(rest, text);
  }
  return out;
}

const TEXTURE_PATH_RE = /^textures\/([a-z][a-z0-9_]{0,31})\.png$/;

/** Vérifie qu'un contenu base64 est bien un PNG de TILE_SIZE×TILE_SIZE (en-tête seulement : le navigateur décode le reste). */
export function validatePng(base64: string, name: string): void {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  } catch {
    throw new Error(`textures/${name}.png : contenu base64 invalide`);
  }
  if (bytes.length > MAX_TEXTURE_BYTES) throw new Error(`textures/${name}.png dépasse ${MAX_TEXTURE_BYTES / 1024} Kio`);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ihdr = [0x49, 0x48, 0x44, 0x52];
  if (bytes.length < 24 || sig.some((b, i) => bytes[i] !== b) || ihdr.some((b, i) => bytes[12 + i] !== b)) {
    throw new Error(`textures/${name}.png n'est pas un fichier PNG`);
  }
  const u32 = (o: number) => ((bytes[o]! << 24) | (bytes[o + 1]! << 16) | (bytes[o + 2]! << 8) | bytes[o + 3]!) >>> 0;
  const [w, h] = [u32(16), u32(20)];
  if (w !== TILE_SIZE || h !== TILE_SIZE) throw new Error(`textures/${name}.png fait ${w}×${h} : ${TILE_SIZE}×${TILE_SIZE} exigé`);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseJson(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} : JSON invalide`);
  }
}

/** "#rrggbb", "rrggbb" ou entier 0..0xffffff. */
export function parseColor(v: unknown): number | null {
  if (typeof v === "number") return Number.isInteger(v) && v >= 0 && v <= 0xffffff ? v : null;
  if (typeof v === "string" && /^#?[0-9a-fA-F]{6}$/.test(v)) return parseInt(v.replace("#", ""), 16);
  return null;
}

/** `texture` (toutes les faces) et/ou `textures` {top, side, bottom} ; side retombe sur top, bottom sur side. */
function parseBlockTextures(raw: Record<string, unknown>, where: string): BlockSpec["textures"] | undefined {
  const name = (v: unknown, what: string): string => {
    if (typeof v !== "string" || !SHORT_NAME_RE.test(v)) throw new Error(`${where} : nom de texture invalide pour "${what}"`);
    return v;
  };
  const all = raw.texture === undefined ? undefined : name(raw.texture, "texture");
  let top = all;
  let side = all;
  let bottom = all;
  if (raw.textures !== undefined) {
    if (!isObj(raw.textures)) throw new Error(`${where} : "textures" doit être un objet { top, side, bottom }`);
    if (raw.textures.top !== undefined) top = name(raw.textures.top, "textures.top");
    if (raw.textures.side !== undefined) side = name(raw.textures.side, "textures.side");
    if (raw.textures.bottom !== undefined) bottom = name(raw.textures.bottom, "textures.bottom");
  }
  if (top === undefined && side === undefined && bottom === undefined) return undefined;
  side ??= top;
  bottom ??= side;
  const out: NonNullable<BlockSpec["textures"]> = {};
  if (top !== undefined) out.top = top;
  if (side !== undefined) out.side = side;
  if (bottom !== undefined) out.bottom = bottom;
  return out;
}

/** Noms de textures qu'un bloc référence. */
export const texturesUsedBy = (b: BlockSpec): string[] => (b.textures ? Object.values(b.textures).filter((t): t is string => t !== undefined) : []);

/** Valide un bloc déclaré par un mod (JSON ou script). Lève une Error explicite. */
export function parseBlockSpec(raw: unknown, where: string): BlockSpec {
  if (!isObj(raw)) throw new Error(`${where} : bloc invalide`);
  if (typeof raw.name !== "string" || !SHORT_NAME_RE.test(raw.name)) {
    throw new Error(`${where} : nom de bloc invalide (a-z, 0-9, _ ; commence par une lettre)`);
  }
  const textures = parseBlockTextures(raw, where);
  // Sans couleur, un bloc texturé reste blanc là où la texture manque.
  const top = raw.top === undefined && textures ? 0xffffff : parseColor(raw.top);
  if (top === null) throw new Error(`${where} : "${raw.name}" a besoin d'une couleur "top" (#rrggbb) ou d'une texture`);
  const side = raw.side === undefined ? top : parseColor(raw.side);
  const bottom = raw.bottom === undefined ? (side ?? top) : parseColor(raw.bottom);
  if (side === null || bottom === null) throw new Error(`${where} : couleur invalide pour "${raw.name}"`);
  for (const k of ["solid", "transparent", "canal"] as const) {
    if (raw[k] !== undefined && typeof raw[k] !== "boolean") throw new Error(`${where} : "${k}" doit être un booléen`);
  }
  if (raw.canal === true && raw.solid === false) throw new Error(`${where} : un bloc "canal" doit être solide`);
  return {
    name: raw.name,
    solid: raw.solid === undefined ? true : (raw.solid as boolean),
    transparent: raw.transparent === undefined ? false : (raw.transparent as boolean),
    top,
    side,
    bottom,
    ...(textures ? { textures } : {}),
    ...(raw.canal === true ? { canal: true } : {}),
  };
}

function parseManifest(raw: unknown): ModManifest {
  if (!isObj(raw)) throw new Error("mod.json : objet attendu");
  if (typeof raw.id !== "string" || !MOD_ID_RE.test(raw.id)) throw new Error('mod.json : "id" invalide (a-z, 0-9, _ ; 2 à 32 caractères)');
  if (raw.id === "base") throw new Error('mod.json : l\'id "base" est réservé');
  if (typeof raw.name !== "string" || raw.name.trim() === "" || raw.name.length > 64) throw new Error('mod.json : "name" invalide');
  if (typeof raw.version !== "string" || !VERSION_RE.test(raw.version)) throw new Error('mod.json : "version" doit être de la forme 1.2.3');
  if (raw.apiVersion !== API_VERSION) {
    throw new Error(`mod.json : ce mod cible l'API ${String(raw.apiVersion)}, le jeu gère l'API ${API_VERSION}`);
  }
  const deps = raw.dependencies ?? [];
  if (!Array.isArray(deps) || deps.length > MAX_DEPENDENCIES || !deps.every((d) => typeof d === "string" && MOD_ID_RE.test(d))) {
    throw new Error('mod.json : "dependencies" doit être une liste d\'ids de mods');
  }
  if (new Set(deps).size !== deps.length) throw new Error('mod.json : "dependencies" contient un doublon');
  if (deps.includes(raw.id)) throw new Error("mod.json : un mod ne peut pas dépendre de lui-même");
  const description = typeof raw.description === "string" ? raw.description.slice(0, 300) : "";
  return { id: raw.id, name: raw.name.trim(), version: raw.version, apiVersion: API_VERSION, dependencies: deps as string[], description };
}

function parseFluids(raw: unknown, blocks: readonly BlockSpec[]): FluidSpec[] {
  if (!isObj(raw) || !Array.isArray(raw.fluids)) throw new Error('fluids.json : { "fluids": [...] } attendu');
  const out: FluidSpec[] = [];
  const names = new Set<string>();
  raw.fluids.forEach((f: unknown, i: number) => {
    const where = `fluids.json[${i}]`;
    if (!isObj(f)) throw new Error(`${where} : fluide invalide`);
    if (typeof f.name !== "string" || !SHORT_NAME_RE.test(f.name)) throw new Error(`${where} : nom de fluide invalide (a-z, 0-9, _ ; commence par une lettre)`);
    if (names.has(f.name)) throw new Error(`fluids.json : fluide "${f.name}" en double`);
    // Les blocs niveau <nom>_1..8 ne doivent pas entrer en collision avec un bloc du mod.
    const prefix = `${f.name}_`;
    for (const b of blocks) {
      if (b.name.startsWith(prefix) && (b.name === `${f.name}_source` || /^(river_)?[1-9][0-9]*$/.test(b.name.slice(prefix.length)))) throw new Error(`fluids.json : le bloc "${b.name}" est réservé au fluide "${f.name}"`);
    }
    const color = parseColor(f.color);
    if (color === null) throw new Error(`${where} : "color" doit être une couleur #rrggbb`);
    const alpha = f.alpha === undefined ? 0.6 : f.alpha;
    if (typeof alpha !== "number" || !(alpha > 0) || alpha > 1) throw new Error(`${where} : "alpha" doit être dans ]0 ; 1]`);
    const viscosity = f.viscosity === undefined ? 1 : f.viscosity;
    if (typeof viscosity !== "number" || !Number.isInteger(viscosity) || viscosity < 1 || viscosity > MAX_VISCOSITY) throw new Error(`${where} : "viscosity" doit être un entier de 1 à ${MAX_VISCOSITY}`);
    if (f.hot !== undefined && typeof f.hot !== "boolean") throw new Error(`${where} : "hot" doit être un booléen`);
    names.add(f.name);
    out.push({ name: f.name, color, alpha, viscosity, hot: f.hot === true });
  });
  return out;
}

function parseBlocks(raw: unknown): BlockSpec[] {
  if (!isObj(raw) || !Array.isArray(raw.blocks)) throw new Error('blocks.json : { "blocks": [...] } attendu');
  const blocks = raw.blocks.map((b, i) => parseBlockSpec(b, `blocks.json[${i}]`));
  const names = new Set<string>();
  for (const b of blocks) {
    if (names.has(b.name)) throw new Error(`blocks.json : bloc "${b.name}" en double`);
    names.add(b.name);
  }
  return blocks;
}

function parseOres(raw: unknown): OreSpec[] {
  if (!isObj(raw)) throw new Error("worldgen.json : objet attendu");
  const list = raw.ores ?? [];
  if (!Array.isArray(list) || list.length > MAX_ORES_PER_MOD) throw new Error(`worldgen.json : "ores" doit être une liste de ${MAX_ORES_PER_MOD} maximum`);
  return list.map((o, i): OreSpec => {
    const where = `worldgen.json ores[${i}]`;
    if (!isObj(o)) throw new Error(`${where} : objet attendu`);
    if (typeof o.block !== "string" || !/^([a-z][a-z0-9_]{1,31}:)?[a-z][a-z0-9_]{0,31}$/.test(o.block)) throw new Error(`${where} : "block" invalide`);
    const { minY, maxY, chance } = o;
    if (typeof minY !== "number" || typeof maxY !== "number" || !Number.isInteger(minY) || !Number.isInteger(maxY) || minY < WORLD_MIN_Y || maxY >= WORLD_MAX_Y || minY > maxY) {
      throw new Error(`${where} : "minY"/"maxY" doivent être des entiers ${WORLD_MIN_Y}..${WORLD_MAX_Y - 1} avec minY ≤ maxY`);
    }
    if (typeof chance !== "number" || !(chance > 0) || chance > 0.5) throw new Error(`${where} : "chance" doit être dans ]0 ; 0,5]`);
    return { block: o.block, minY, maxY, chance };
  });
}

/** Analyse un dossier de mod. Ne lève jamais : toute erreur est renvoyée dans le résultat. */
export function parseModPackage(files: ReadonlyMap<string, string>): ParseResult {
  try {
    const mod = files.get("mod.json");
    if (mod === undefined) throw new Error("mod.json introuvable");
    for (const name of MOD_FILE_NAMES) {
      const text = files.get(name);
      if (text !== undefined && new TextEncoder().encode(text).length > MAX_FILE_BYTES) {
        throw new Error(`${name} dépasse ${MAX_FILE_BYTES / 1024} Kio`);
      }
    }
    const manifest = parseManifest(parseJson(mod, "mod.json"));
    const blocksText = files.get("blocks.json");
    const oresText = files.get("worldgen.json");
    const fluidsText = files.get("fluids.json");
    const blocks = blocksText === undefined ? [] : parseBlocks(parseJson(blocksText, "blocks.json"));
    const fluids = fluidsText === undefined ? [] : parseFluids(parseJson(fluidsText, "fluids.json"), blocks);
    const ores = oresText === undefined ? [] : parseOres(parseJson(oresText, "worldgen.json"));
    const mainSource = files.get("main.js") ?? null;

    const textures = new Map<string, string>();
    for (const [path, data] of files) {
      const m = TEXTURE_PATH_RE.exec(path);
      if (!m) continue;
      validatePng(data, m[1]!);
      textures.set(m[1]!, data);
    }
    for (const b of blocks) {
      for (const t of texturesUsedBy(b)) {
        if (!textures.has(t)) throw new Error(`blocks.json : le bloc "${b.name}" utilise la texture "${t}" absente de textures/${t}.png`);
      }
    }

    // Un minerai ne peut référencer que ses propres blocs ou un bloc d'une autre namespace.
    for (const o of ores) {
      if (!o.block.includes(":") && !blocks.some((b) => b.name === o.block)) {
        throw new Error(`worldgen.json : le bloc "${o.block}" n'est pas défini dans blocks.json`);
      }
    }

    const stored: Record<string, string> = {};
    let material = "";
    for (const name of MOD_FILE_NAMES) {
      const text = files.get(name);
      if (text === undefined) continue;
      stored[name] = text;
      material += `${name}\0${text}\0`;
    }
    for (const name of [...textures.keys()].sort()) {
      stored[`textures/${name}.png`] = textures.get(name)!;
      material += `textures/${name}.png\0${textures.get(name)}\0`;
    }
    return { ok: true, pkg: { manifest, blocks, fluids, ores, textures, mainSource, hash: contentHash(material), files: stored } };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export const refOf = (pkg: ModPackage): ModRef => ({ id: pkg.manifest.id, version: pkg.manifest.version, hash: pkg.hash });
