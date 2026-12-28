/** Textures par face (noms complets `mod:nom`, déclarés dans le registre) ; une face sans texture utilise sa couleur. */
export interface BlockTextures {
  top?: string;
  side?: string;
  bottom?: string;
}

/** Index de tuile dans l'atlas, par face (0 = tuile blanche : la couleur de la face s'applique). */
export interface BlockTiles {
  top: number;
  side: number;
  bottom: number;
}

/** Couleurs en 0xRRGGBB (sRGB), utilisées pour les faces sans texture. */
export interface BlockDef {
  /** Nom namespacé (`base:stone`) : seule identité stable entre machines et mods. */
  name: string;
  solid: boolean;
  transparent: boolean;
  top: number;
  side: number;
  bottom: number;
  textures?: BlockTextures;
  /** Jamais cassé ni remplacé (fond du monde, enceinte de sécurité). */
  unbreakable?: boolean;
  /** Barrière invisible : solide pour la physique, jamais visée, jamais maillée (elle remplit l'extérieur d'un monde borné). */
  barrier?: boolean;
  /** Canal (solide) : l'eau y suit ses propres règles, région plate ou réservoir (`water/`). */
  canal?: boolean;
  /** Bloc « niveau » d'un fluide : `fluid` = nom du fluide, `level` = quantité 1..FLUID_LEVELS (plein = FLUID_LEVELS). */
  fluid?: { fluid: string; level: number; /** Source naturelle (générée par le monde) : cellule pleine inépuisable. */ source?: boolean };
}

/** Viscosité maximale d'un fluide (l'eau vaut 1). */
export const MAX_VISCOSITY = 20;
/** Nombre de niveaux d'un fluide dans une cellule (16 = cellule pleine) : plus fin, des pentes plus douces. */
export const FLUID_LEVELS = 16;

/** Propriétés d'un fluide ; ses blocs niveau `<nom>_1` … `<nom>_N` et son bloc source `<nom>_source` sont enregistrés avec lui. */
export interface FluidDef {
  /** Nom namespacé (`base:water`). */
  name: string;
  /** Couleur de rendu (0xRRGGBB) et opacité (0..1). */
  color: number;
  alpha: number;
  /** Épaisseur du fluide (1 = l'eau, plus grand = plus lent et plus épais) : voir `viscosity.ts`. */
  viscosity: number;
  /** Brûlant : réagit au contact d'un fluide non brûlant (lave) et renvoie le joueur au point d'apparition. */
  hot: boolean;
  /** Calculé en nappe (`water/`), hors de l'ancien moteur. */
  sheet?: boolean;
}

export const WHITE_TEXTURE = "base:white";
export const AIR = 0;
/** Les ids sont des entiers séquentiels sans plafond pratique ; on refuse seulement de déborder de 32 bits (jamais de repli silencieux). */
export const MAX_BLOCK_ID = 0xffffffff;

/** Une déclaration du registre, telle qu'elle a été faite : les rejouer dans l'ordre redonne les mêmes ids (Worker de maillage). */
export type RegistryOp = { texture: string } | { block: BlockDef } | { fluid: FluidDef };

/** Registre dynamique : les ids numériques sont attribués à l'enregistrement. */
export class BlockRegistry {
  /** Déclarations dans l'ordre (le bloc d'air initial n'y figure pas : le constructeur le recrée). */
  private ops: RegistryOp[] = [];
  /** Vrai pendant `registerFluid` : ses blocs niveau sont rejoués avec lui, pas un par un. */
  private inFluid = false;

  /** Copie des déclarations, en données simples (transmissible à un Worker). */
  exportOps(): RegistryOp[] {
    return structuredClone(this.ops);
  }

  /** Registre identique (mêmes ids, mêmes tuiles) rebâti à partir de `exportOps`. */
  static fromOps(ops: readonly RegistryOp[]): BlockRegistry {
    const r = new BlockRegistry();
    for (const op of ops) {
      if ("texture" in op) r.declareTexture(op.texture);
      else if ("block" in op) r.register(op.block);
      else r.registerFluid(op.fluid);
    }
    return r;
  }

  private defs: BlockDef[] = [];
  private ids = new Map<string, number>();
  private tiles: BlockTiles[] = [];
  /** Noms des textures, dans l'ordre des tuiles de l'atlas (0 = blanc). */
  private textureList: string[] = [WHITE_TEXTURE];
  private textureIndex = new Map<string, number>([[WHITE_TEXTURE, 0]]);
  private fluidDefs = new Map<string, FluidDef>();
  private fluidIds = new Map<string, number[]>();
  private sourceIds = new Map<string, number>();
  private riverIds = new Map<string, readonly number[]>();
  private drainedIds = new Map<string, number>();

  constructor() {
    this.register({ name: "base:air", solid: false, transparent: true, top: 0, side: 0, bottom: 0 });
  }

  /** Déclare une texture (à faire avant les blocs qui l'utilisent) ; renvoie son index de tuile. */
  declareTexture(name: string): number {
    if (this.textureIndex.has(name)) throw new Error(`Texture déjà déclarée : ${name}`);
    const index = this.textureList.length;
    this.ops.push({ texture: name });
    this.textureList.push(name);
    this.textureIndex.set(name, index);
    return index;
  }

  get textureNames(): readonly string[] {
    return this.textureList;
  }

  get textureCount(): number {
    return this.textureList.length;
  }

  tilesOf(id: number): BlockTiles {
    return this.tiles[id] ?? { top: 0, side: 0, bottom: 0 };
  }

  register(def: BlockDef): number {
    if (this.ids.has(def.name)) throw new Error(`Bloc déjà enregistré : ${def.name}`);
    const tile = (name: string | undefined): number => {
      if (name === undefined) return 0;
      const i = this.textureIndex.get(name);
      if (i === undefined) throw new Error(`Texture inconnue « ${name} » pour le bloc ${def.name}`);
      return i;
    };
    const tiles = { top: tile(def.textures?.top), side: tile(def.textures?.side), bottom: tile(def.textures?.bottom) };
    if (this.defs.length > MAX_BLOCK_ID) throw new Error("Registre de blocs plein (identifiants de 32 bits épuisés)");
    const id = this.defs.length;
    if (id > 0 && !this.inFluid) this.ops.push({ block: def });
    this.defs.push(def);
    this.tiles.push(tiles);
    this.ids.set(def.name, id);
    return id;
  }

  /** Enregistre un fluide et ses blocs niveau ; renvoie les ids (indice = niveau − 1). */
  registerFluid(def: FluidDef): number[] {
    if (this.fluidDefs.has(def.name)) throw new Error(`Fluide déjà enregistré : ${def.name}`);
    if (!Number.isInteger(def.viscosity) || def.viscosity < 1 || def.viscosity > MAX_VISCOSITY) throw new Error(`Viscosité invalide pour ${def.name}`);
    const ids: number[] = [];
    this.ops.push({ fluid: def });
    this.inFluid = true;
    let source: number;
    const rivers: number[] = [];
    let drained: number | undefined;
    try {
      for (let level = 1; level <= FLUID_LEVELS; level++) {
        ids.push(this.register({ name: `${def.name}_${level}`, solid: false, transparent: true, top: def.color, side: def.color, bottom: def.color, fluid: { fluid: def.name, level } }));
      }
      source = this.register({ name: `${def.name}_source`, solid: false, transparent: true, top: def.color, side: def.color, bottom: def.color, fluid: { fluid: def.name, level: FLUID_LEVELS, source: true } });
      // Sources de rivière : inépuisables aussi, mais moins hautes ; une suite de niveaux dessine une rivière en pente.
      for (let level = 1; level < FLUID_LEVELS; level++) {
        rivers.push(this.register({ name: `${def.name}_river_${level}`, solid: false, transparent: true, top: def.color, side: def.color, bottom: def.color, fluid: { fluid: def.name, level, source: true } }));
      }
      // Niveau 0 : jamais écrit dans le monde, il dessine une case qui se vide.
      if (def.sheet) drained = this.register({ name: `${def.name}_0`, solid: false, transparent: true, top: def.color, side: def.color, bottom: def.color, fluid: { fluid: def.name, level: 0 } });
    } finally {
      this.inFluid = false;
    }
    this.fluidDefs.set(def.name, def);
    this.fluidIds.set(def.name, ids);
    this.sourceIds.set(def.name, source);
    this.riverIds.set(def.name, [...rivers, source]);
    if (drained !== undefined) this.drainedIds.set(def.name, drained);
    return ids;
  }

  fluidDef(name: string): FluidDef | undefined {
    return this.fluidDefs.get(name);
  }

  get fluidNames(): readonly string[] {
    return [...this.fluidDefs.keys()];
  }

  /** Id du bloc de ce fluide au niveau donné (1..FLUID_LEVELS), ou de sa source naturelle (« source »). */
  fluidBlock(name: string, level: number | "source"): number {
    const id = level === "source" ? this.sourceIds.get(name) : this.fluidIds.get(name)?.[level - 1];
    if (id === undefined) throw new Error(`Fluide ou niveau inconnu : ${name} ${level}`);
    return id;
  }

  /** Id de la source de rivière de ce fluide, haute de `level` seizièmes (1..FLUID_LEVELS ; la plus haute est la source ordinaire). */
  riverBlock(name: string, level: number): number {
    const id = this.riverIds.get(name)?.[level - 1];
    if (id === undefined) throw new Error(`Fluide ou niveau inconnu : ${name} rivière ${level}`);
    return id;
  }

  /** Id du bloc qui dessine une case en train de se vider (fluides en nappe seulement). */
  drainedBlock(name: string): number {
    const id = this.drainedIds.get(name);
    if (id === undefined) throw new Error(`Fluide sans case qui se vide : ${name}`);
    return id;
  }

  get(id: number): BlockDef {
    const def = this.defs[id];
    if (!def) throw new Error(`Id de bloc inconnu : ${id}`);
    return def;
  }

  idOf(name: string): number | undefined {
    return this.ids.get(name);
  }

  /** Id d'un bloc qui doit exister (blocs de base). */
  require(name: string): number {
    const id = this.ids.get(name);
    if (id === undefined) throw new Error(`Bloc introuvable : ${name}`);
    return id;
  }

  get size(): number {
    return this.defs.length;
  }
}

/** Textures PNG 16×16 du jeu de base (src/assets/textures/<nom>.png), dans l'ordre des tuiles. */
export const BASE_TEXTURES = ["grass_top", "grass_side", "dirt", "stone", "sand", "wood_top", "wood_side"] as const;

export function createDefaultRegistry(): BlockRegistry {
  const r = new BlockRegistry();
  for (const t of BASE_TEXTURES) r.declareTexture(`base:${t}`);
  const solid = (name: string, top: number, side: number, bottom: number, textures: BlockTextures) =>
    r.register({ name, solid: true, transparent: false, top, side, bottom, textures });
  const tx = (top: string, side = top, bottom = side): BlockTextures => ({ top: `base:${top}`, side: `base:${side}`, bottom: `base:${bottom}` });
  solid("base:grass", 0x5aa83c, 0x7a6a45, 0x6b4f2f, tx("grass_top", "grass_side", "dirt"));
  solid("base:dirt", 0x6b4f2f, 0x6b4f2f, 0x6b4f2f, tx("dirt"));
  solid("base:stone", 0x7d7d80, 0x7d7d80, 0x7d7d80, tx("stone"));
  solid("base:sand", 0xdcc98a, 0xdcc98a, 0xdcc98a, tx("sand"));
  solid("base:wood", 0x8a6a3d, 0x6e5230, 0x8a6a3d, tx("wood_top", "wood_side", "wood_top"));
  // Blocs sans texture : couleur unie.
  const plain = (name: string, color: number, unbreakable = false) => r.register({ name, solid: true, transparent: false, top: color, side: color, bottom: color, ...(unbreakable ? { unbreakable } : {}) });
  plain("base:snow", 0xf2f6fa);
  plain("base:bedrock", 0x2b2b2e, true);
  plain("base:obsidian", 0x1b1030);
  r.register({ name: "base:canal", solid: true, transparent: false, top: 0xb4623c, side: 0x9a5233, bottom: 0x9a5233, canal: true });
  r.register({ name: "base:barrier", solid: true, transparent: true, top: 0, side: 0, bottom: 0, unbreakable: true, barrier: true });
  r.registerFluid({ name: "base:water", color: 0x3a6fd8, alpha: 0.6, viscosity: 1, hot: false, sheet: true });
  r.registerFluid({ name: "base:lava", color: 0xe8590c, alpha: 1, viscosity: 8, hot: true });
  return r;
}
