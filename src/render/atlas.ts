import * as THREE from "three";
import type { BlockRegistry } from "../world/blocks";
import { TILE_SIZE, atlasCols, atlasRows } from "../world/atlasLayout";

// Textures du jeu de base : src/assets/textures/<nom>.png → `base:<nom>`.
const baseUrls = import.meta.glob("../assets/textures/*.png", { query: "?url", import: "default", eager: true }) as Record<string, string>;

export interface Atlas {
  texture: THREE.CanvasTexture;
  /** Image PNG (URL de données) d'une tuile, pour l'interface ; null pour la tuile 0 (blanche). À appeler après `ready`. */
  tileUrl(tile: number): string | null;
  /** Se résout quand toutes les images sont dessinées ; contient les textures qui n'ont pas pu être chargées. */
  ready: Promise<string[]>;
}

function baseTextureUrls(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [path, url] of Object.entries(baseUrls)) {
    const file = path.split("/").pop() ?? "";
    out.set(`base:${file.replace(/\.png$/, "")}`, url);
  }
  return out;
}

/** Image PNG (base64) d'un mod → URL de données. */
export const pngDataUrl = (base64: string): string => `data:image/png;base64,${base64}`;

/** Côté maximal d'un atlas (px) : la taille de texture maximale garantie sur les GPU courants. */
const MAX_ATLAS_PX = 16384;

/**
 * Assemble l'atlas du registre : une tuile par texture déclarée, dans l'ordre du registre.
 * La tuile 0 reste blanche (faces à couleur unie). Une image illisible laisse sa tuile blanche.
 */
export function createAtlas(registry: BlockRegistry, modTextures: ReadonlyMap<string, string> = new Map()): Atlas {
  const canvas = document.createElement("canvas");
  const cols = atlasCols(registry.textureCount);
  canvas.width = cols * TILE_SIZE;
  canvas.height = atlasRows(registry.textureCount) * TILE_SIZE;
  if (canvas.width > MAX_ATLAS_PX || canvas.height > MAX_ATLAS_PX) throw new Error(`Trop de textures (${registry.textureCount}) : l'atlas dépasserait ${MAX_ATLAS_PX} px, limite des cartes graphiques.`);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D indisponible");
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;

  const urls = baseTextureUrls();
  for (const [name, data] of modTextures) urls.set(name, pngDataUrl(data));

  const load = async (name: string, tile: number): Promise<string | null> => {
    const url = urls.get(name);
    if (!url) return name;
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      ctx.drawImage(img, (tile % cols) * TILE_SIZE, Math.floor(tile / cols) * TILE_SIZE, TILE_SIZE, TILE_SIZE);
      return null;
    } catch {
      return name;
    }
  };

  const ready = Promise.all(registry.textureNames.map((name, tile) => (tile === 0 ? Promise.resolve(null) : load(name, tile)))).then((r) => {
    texture.needsUpdate = true;
    return r.filter((n): n is string => n !== null);
  });
  const urlCache = new Map<number, string>();
  const tileUrl = (tile: number): string | null => {
    if (tile <= 0 || tile >= registry.textureCount) return null;
    let url = urlCache.get(tile);
    if (!url) {
      const one = document.createElement("canvas");
      one.width = TILE_SIZE;
      one.height = TILE_SIZE;
      one.getContext("2d")?.drawImage(canvas, (tile % cols) * TILE_SIZE, Math.floor(tile / cols) * TILE_SIZE, TILE_SIZE, TILE_SIZE, 0, 0, TILE_SIZE, TILE_SIZE);
      url = one.toDataURL("image/png");
      urlCache.set(tile, url);
    }
    return url;
  };
  return { texture, ready, tileUrl };
}
