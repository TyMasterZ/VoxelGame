/** Couleurs en 0xRRGGBB (sRGB). Un atlas de textures remplacera ceci au jalon modding. */
export interface BlockDef {
  /** Nom namespacé (`base:stone`) : seule identité stable entre machines et mods. */
  name: string;
  solid: boolean;
  transparent: boolean;
  top: number;
  side: number;
  bottom: number;
}

export const AIR = 0;
const MAX_BLOCKS = 256; // les chunks stockent un id sur un octet

/** Registre dynamique : les ids numériques sont attribués à l'enregistrement. */
export class BlockRegistry {
  private defs: BlockDef[] = [];
  private ids = new Map<string, number>();

  constructor() {
    this.register({ name: "base:air", solid: false, transparent: true, top: 0, side: 0, bottom: 0 });
  }

  register(def: BlockDef): number {
    if (this.ids.has(def.name)) throw new Error(`Bloc déjà enregistré : ${def.name}`);
    if (this.defs.length >= MAX_BLOCKS) throw new Error("Registre de blocs plein (256 max)");
    const id = this.defs.length;
    this.defs.push(def);
    this.ids.set(def.name, id);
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

export function createDefaultRegistry(): BlockRegistry {
  const r = new BlockRegistry();
  const solid = (name: string, top: number, side = top, bottom = side) =>
    r.register({ name, solid: true, transparent: false, top, side, bottom });
  solid("base:grass", 0x5aa83c, 0x7a6a45, 0x6b4f2f);
  solid("base:dirt", 0x6b4f2f);
  solid("base:stone", 0x7d7d80);
  solid("base:sand", 0xdcc98a);
  solid("base:wood", 0x8a6a3d, 0x6e5230, 0x8a6a3d);
  return r;
}
