/** Contrat public du modding (version 1). Les scripts de mods ne voient que ceci. */
export const API_VERSION = 1;

export const MOD_ID_RE = /^[a-z][a-z0-9_]{1,31}$/;
export const SHORT_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

export const MAX_ORES_PER_MOD = 16;
export const MAX_DEPENDENCIES = 16;
export const MAX_FILE_BYTES = 256 * 1024;
/** Une texture PNG 16×16 pèse quelques centaines d'octets ; 16 Kio laisse une large marge. */
export const MAX_TEXTURE_BYTES = 16 * 1024;

export interface ModManifest {
  id: string;
  name: string;
  version: string;
  apiVersion: number;
  dependencies: string[];
  description: string;
}

export interface BlockSpec {
  /** Nom court ; le nom réel est `modid:nom`. */
  name: string;
  solid: boolean;
  transparent: boolean;
  top: number;
  side: number;
  bottom: number;
  /** Textures (noms courts, fichiers `textures/<nom>.png` du mod) par face. */
  textures?: { top?: string; side?: string; bottom?: string };
  /** Canal : l'eau y coule à plat et un réservoir bordé de canal la garde. Exige `solid`. */
  canal?: boolean;
}

export interface FluidSpec {
  /** Nom court ; le nom réel est `modid:nom` (blocs niveau `modid:nom_1` … `modid:nom_8`). */
  name: string;
  color: number;
  /** Opacité 0..1. */
  alpha: number;
  /** Épaisseur du fluide, de 1 à 20 (1 = comme l'eau, 8 = comme la lave). */
  viscosity: number;
  /** Brûlant : réagit avec les fluides non brûlants et renvoie le joueur au point d'apparition. */
  hot: boolean;
}

export interface OreSpec {
  /** Nom court (bloc du mod) ou nom complet `mod:bloc`. */
  block: string;
  minY: number;
  maxY: number;
  /** Probabilité par bloc de pierre dans la plage. */
  chance: number;
}

/** Identité d'un mod pour la vérification entre joueurs. */
export interface ModRef {
  id: string;
  version: string;
  hash: string;
}

export type ModEventName = "blockPlaced" | "blockBroken" | "playerJoin" | "playerLeave" | "tick" | "chat";
export const MOD_EVENTS: readonly ModEventName[] = ["blockPlaced", "blockBroken", "playerJoin", "playerLeave", "tick", "chat"];

export interface PlayerRef {
  id: number;
  name: string;
  x: number;
  y: number;
  z: number;
}

/** API exposée aux scripts (`export default function init(api)`). */
export interface ModApi {
  readonly apiVersion: number;
  readonly modId: string;
  /** Vrai sur l'hôte / en solo : seuls eux peuvent modifier le monde. */
  readonly isHost: boolean;
  /** Uniquement pendant `init`. */
  registerBlock(def: {
    name: string;
    solid?: boolean;
    transparent?: boolean;
    canal?: boolean;
    top?: number | string;
    side?: number | string;
    bottom?: number | string;
    /** Texture pour toutes les faces (nom de `textures/<nom>.png`). */
    texture?: string;
    textures?: { top?: string; side?: string; bottom?: string };
  }): void;
  on(event: ModEventName, handler: (payload: Record<string, unknown>) => void): void;
  getBlock(x: number, y: number, z: number): Promise<string | null>;
  setBlock(x: number, y: number, z: number, name: string): Promise<boolean>;
  players(): Promise<PlayerRef[]>;
  addCommand(name: string, handler: (ctx: { player: { id: number; name: string }; args: string[] }) => void | Promise<void>, help?: string): void;
  say(text: string): void;
  ui: { setHud(id: string, text: string): void; clearHud(id: string): void };
  log(...args: unknown[]): void;
}
