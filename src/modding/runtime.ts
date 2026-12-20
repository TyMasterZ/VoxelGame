import type { ModServices, ScriptedMod } from "./scripted";

const TICK_INTERVAL = 0.05;
const MAX_CHAT = 200;

export interface RuntimeEntry {
  mod: ScriptedMod;
  commands: { name: string; help: string }[];
}

/** Regroupe les mods scripté actifs : événements, commandes et discussion. */
export class ModRuntime {
  private commands = new Map<string, { mod: ScriptedMod; help: string }>();
  private sinceTick = 0;

  constructor(
    private entries: RuntimeEntry[],
    /** Message système (erreur de commande, aide…). */
    private log: (modId: string, level: "info" | "error", text: string) => void = () => {},
  ) {
    for (const { mod, commands } of entries) {
      for (const c of commands) {
        if (this.commands.has(c.name)) log(mod.modId, "error", `/${c.name} existe déjà (autre mod) : ignorée`);
        else this.commands.set(c.name, { mod, help: c.help });
      }
    }
  }

  get count(): number {
    return this.entries.length;
  }

  attach(services: ModServices): void {
    for (const { mod } of this.entries) mod.attach(services);
  }

  emit(event: string, payload: Record<string, unknown>): void {
    for (const { mod } of this.entries) mod.emit(event, payload);
  }

  tick(dt: number): void {
    this.sinceTick += dt;
    if (this.sinceTick < TICK_INTERVAL) return;
    this.emit("tick", { dt: this.sinceTick });
    this.sinceTick = 0;
    for (const { mod } of this.entries) mod.watch();
  }

  commandList(): { name: string; help: string; modId: string }[] {
    return [...this.commands].map(([name, c]) => ({ name, help: c.help, modId: c.mod.modId }));
  }

  /**
   * Traite une ligne tapée par un joueur (à appeler sur l'hôte / en solo uniquement).
   * `say` diffuse un message à tous les joueurs.
   */
  async handleChat(player: { id: number; name: string }, line: string, say: (from: string, text: string) => void): Promise<void> {
    const text = line.trim().slice(0, MAX_CHAT);
    if (text === "") return;
    if (!text.startsWith("/")) {
      say(player.name, text);
      this.emit("chat", { player: { ...player }, text });
      return;
    }
    const [rawName = "", ...args] = text.slice(1).split(/\s+/);
    const name = rawName.toLowerCase();
    if (name === "help" || name === "aide") {
      const list = this.commandList();
      say("Serveur", list.length === 0 ? "Aucune commande de mod." : "Commandes : " + list.map((c) => `/${c.name}${c.help ? ` (${c.help})` : ""}`).join(", "));
      return;
    }
    const cmd = this.commands.get(name);
    if (!cmd) return say("Serveur", `Commande inconnue : /${name.slice(0, 24)} (essayez /help)`);
    const error = await cmd.mod.runCommand(name, args.slice(0, 16).map((a) => a.slice(0, 64)), player);
    if (error) say("Serveur", `/${name} a échoué : ${error}`);
  }

  dispose(): void {
    for (const { mod } of this.entries) mod.dispose();
    this.entries = [];
    this.commands.clear();
  }
}

