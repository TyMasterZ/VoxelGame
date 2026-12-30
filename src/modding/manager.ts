import { type BlockRegistry, createDefaultRegistry } from "../world/blocks";
import type { OreRule } from "../world/worldgen";
import type { BlockSpec, ModRef } from "./api";
import { resolveOrder } from "./order";
import { type ModPackage, normalizeFiles, parseModPackage, refOf } from "./package";
import { ModRuntime, type RuntimeEntry } from "./runtime";
import { type ModLog, ScriptedMod, type WorkerLike } from "./scripted";
import type { ModStorage } from "./storage";

export interface ModEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  scripted: boolean;
  blockCount: number;
  /** Raison pour laquelle le mod ne peut pas être chargé (fichier corrompu…). */
  error?: string;
}

/** Ensemble de mods prêt pour une partie. */
export class ActiveMods {
  constructor(
    readonly packages: ModPackage[],
    /** Blocs déclarés par script, par mod. */
    private scriptBlocks: Map<string, BlockSpec[]>,
    readonly runtime: ModRuntime | null,
    readonly failures: { id: string; error: string }[],
  ) {}

  get refs(): ModRef[] {
    return this.packages.map(refOf);
  }

  /** Enregistre les blocs de tous les mods (dans l'ordre) dans un registre neuf. */
  registerBlocks(registry: BlockRegistry): void {
    for (const pkg of this.packages) this.registerOne(registry, pkg);
  }

  /** Images PNG (base64) de toutes les textures des mods, par nom complet `mod:texture`. */
  textureData(): Map<string, string> {
    const out = new Map<string, string>();
    for (const pkg of this.packages) for (const [name, data] of pkg.textures) out.set(`${pkg.manifest.id}:${name}`, data);
    return out;
  }

  /** Règles de minerai résolues contre `registry` (qui doit déjà contenir les blocs). */
  oreRules(registry: BlockRegistry): OreRule[] {
    return this.packages.flatMap((pkg) => this.oresOf(registry, pkg));
  }

  registerOne(registry: BlockRegistry, pkg: ModPackage): void {
    const id = pkg.manifest.id;
    for (const name of [...pkg.textures.keys()].sort()) registry.declareTexture(`${id}:${name}`);
    for (const f of pkg.fluids) registry.registerFluid({ name: `${id}:${f.name}`, color: f.color, alpha: f.alpha, viscosity: f.viscosity, hot: f.hot });
    for (const b of [...pkg.blocks, ...(this.scriptBlocks.get(id) ?? [])]) {
      const full = (t: string | undefined) => {
        if (t === undefined) return undefined;
        if (!pkg.textures.has(t)) throw new Error(`bloc « ${b.name} » : texture « ${t} » absente de textures/${t}.png`);
        return `${id}:${t}`;
      };
      const textures = b.textures ? { top: full(b.textures.top), side: full(b.textures.side), bottom: full(b.textures.bottom) } : undefined;
      registry.register({ name: `${id}:${b.name}`, solid: b.solid, transparent: b.transparent, top: b.top, side: b.side, bottom: b.bottom, ...(textures ? { textures: stripUndefined(textures) } : {}), ...(b.canal ? { canal: true } : {}) });
    }
  }

  oresOf(registry: BlockRegistry, pkg: ModPackage): OreRule[] {
    return pkg.ores.map((o) => {
      const name = o.block.includes(":") ? o.block : `${pkg.manifest.id}:${o.block}`;
      const block = registry.idOf(name);
      if (block === undefined) throw new Error(`minerai : bloc inconnu « ${name} »`);
      return { block, minY: o.minY, maxY: o.maxY, chance: o.chance };
    });
  }

  dispose(): void {
    this.runtime?.dispose();
  }
}

const stripUndefined = (t: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)) as Record<string, string>;

export interface ModManagerOptions {
  createWorker: () => WorkerLike;
  log?: ModLog;
}

export class ModManager {
  private installed = new Map<string, { pkg: ModPackage; enabled: boolean }>();
  private broken: { id: string; error: string; enabled: boolean }[] = [];
  private log: ModLog;

  constructor(
    private storage: ModStorage,
    private opts: ModManagerOptions,
  ) {
    this.log = opts.log ?? (() => {});
  }

  /** Lit les mods persistés ; un mod corrompu est signalé sans empêcher les autres. */
  async load(): Promise<void> {
    this.installed.clear();
    this.broken = [];
    for (const stored of await this.storage.list()) {
      const r = parseModPackage(new Map(Object.entries(stored.files)));
      if (r.ok) this.installed.set(r.pkg.manifest.id, { pkg: r.pkg, enabled: stored.enabled });
      else this.broken.push({ id: stored.id, error: r.error, enabled: stored.enabled });
    }
  }

  list(): ModEntry[] {
    const ok = [...this.installed.values()].map(({ pkg, enabled }): ModEntry => ({
      id: pkg.manifest.id,
      name: pkg.manifest.name,
      version: pkg.manifest.version,
      description: pkg.manifest.description,
      enabled,
      scripted: pkg.mainSource !== null,
      blockCount: pkg.blocks.length,
    }));
    const bad = this.broken.map((b): ModEntry => ({ id: b.id, name: b.id, version: "?", description: "", enabled: false, scripted: false, blockCount: 0, error: b.error }));
    return [...ok, ...bad].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Installe (ou remplace) un mod à partir des fichiers d'un dossier. Désactivé par défaut pour un script. */
  async install(raw: ReadonlyMap<string, string>): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
    const r = parseModPackage(normalizeFiles(raw));
    if (!r.ok) return r;
    const id = r.pkg.manifest.id;
    // Un mod à script exécute du code tiers : il n'est jamais activé sans geste explicite.
    const enabled = this.installed.get(id)?.enabled ?? r.pkg.mainSource === null;
    // Écrire d'abord : si le stockage échoue, l'état en mémoire reste celui qui est réellement enregistré.
    await this.storage.put({ id, enabled, files: r.pkg.files });
    this.installed.set(id, { pkg: r.pkg, enabled });
    this.broken = this.broken.filter((b) => b.id !== id);
    return { ok: true, id };
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const m = this.installed.get(id);
    if (!m) return;
    await this.storage.put({ id, enabled, files: m.pkg.files });
    m.enabled = enabled;
  }

  async remove(id: string): Promise<void> {
    await this.storage.remove(id);
    this.installed.delete(id);
    this.broken = this.broken.filter((b) => b.id !== id);
  }

  /**
   * Prépare les mods d'une partie : charge les scripts, vérifie que les blocs s'enregistrent.
   * Sans `required` : les mods activés (ceux qui échouent sont écartés et listés dans `failures`).
   * Avec `required` (rejoindre une partie) : exactement ces mods, sinon erreur explicite.
   */
  async prepare(required?: ModRef[]): Promise<ActiveMods> {
    const failures: { id: string; error: string }[] = [];
    let selected: ModPackage[];

    if (required) {
      const problems: string[] = [];
      selected = [];
      for (const ref of required) {
        const have = this.installed.get(ref.id);
        if (!have) problems.push(`« ${ref.id} » ${ref.version} (non installé)`);
        else if (have.pkg.manifest.version !== ref.version || have.pkg.hash !== ref.hash) {
          problems.push(`« ${ref.id} » ${ref.version} (vous avez ${have.pkg.manifest.version}, contenu différent)`);
        } else selected.push(have.pkg);
      }
      if (problems.length > 0) throw new Error(`Mods requis par l'hôte : ${problems.join(" ; ")}`);
    } else {
      const { order, errors } = resolveOrder([...this.installed.values()].filter((m) => m.enabled).map((m) => m.pkg));
      for (const [id, error] of errors) failures.push({ id, error });
      selected = order;
    }

    // Démarre les scripts en parallèle.
    const scripted = new Map<string, ScriptedMod>();
    const results = await Promise.allSettled(
      selected
        .filter((p) => p.mainSource !== null)
        .map(async (p) => {
          const mod = new ScriptedMod(p, { createWorker: this.opts.createWorker, log: this.log });
          scripted.set(p.manifest.id, mod);
          return [p.manifest.id, await mod.init()] as const;
        }),
    );
    const scriptBlocks = new Map<string, BlockSpec[]>();
    const commands = new Map<string, { name: string; help: string }[]>();
    const dropped = new Map<string, string>();
    for (const r of results) {
      if (r.status === "fulfilled") {
        scriptBlocks.set(r.value[0], r.value[1].blocks);
        commands.set(r.value[0], r.value[1].commands);
      }
    }
    for (const [i, r] of results.entries()) {
      if (r.status === "rejected") {
        const id = selected.filter((p) => p.mainSource !== null)[i]!.manifest.id;
        dropped.set(id, `Le script n'a pas pu démarrer : ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
      }
    }

    // Valide l'enregistrement (collisions, capacité, minerais) sur un registre neuf par candidat :
    // un mod qui échoue ne laisse aucune trace qui fausserait les suivants.
    const kept: ModPackage[] = [];
    for (const pkg of selected) {
      const id = pkg.manifest.id;
      if (!dropped.has(id) && pkg.manifest.dependencies.some((d) => dropped.has(d))) dropped.set(id, "Dépendance indisponible");
      if (dropped.has(id)) continue;
      try {
        const registry = createDefaultRegistry();
        const trial = new ActiveMods([...kept, pkg], scriptBlocks, null, []);
        trial.registerBlocks(registry);
        trial.oreRules(registry);
        kept.push(pkg);
      } catch (e) {
        dropped.set(id, e instanceof Error ? e.message : String(e));
      }
    }

    if (dropped.size > 0) {
      if (required) {
        for (const m of scripted.values()) m.dispose();
        const [id, error] = [...dropped][0]!;
        throw new Error(`Le mod requis « ${id} » ne peut pas être chargé : ${error}`);
      }
      for (const [id, error] of dropped) {
        failures.push({ id, error });
        scripted.get(id)?.dispose();
        scripted.delete(id);
      }
    }

    const keptIds = new Set(kept.map((p) => p.manifest.id));
    const entries: RuntimeEntry[] = [...scripted]
      .filter(([id]) => keptIds.has(id))
      .map(([id, mod]) => ({ mod, commands: commands.get(id) ?? [] }));
    const runtime = entries.length > 0 ? new ModRuntime(entries, this.log) : null;
    return new ActiveMods(kept, scriptBlocks, runtime, failures);
  }
}
