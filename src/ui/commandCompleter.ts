import type { CommandSpec } from "../commands";

export interface CompletionView {
  kind: "none" | "command" | "argument";
  items: { label: string; detail: string }[];
  /** Index de l'élément surligné par Tab, -1 si aucun. */
  selected: number;
  /** Indice d'usage (commande saisie en entier), même sans valeur à proposer. */
  hint: string;
}

interface TabSession {
  kind: "command" | "argument";
  items: string[];
  index: number;
  /** Nom canonique de la commande (phase argument). */
  command: string;
}

const NONE: CompletionView = { kind: "none", items: [], selected: -1, hint: "" };

/**
 * Complétion du chat à la façon de Minecraft, sans DOM :
 * - « / » en tête : la liste des commandes apparaît ; Tab parcourt (et préremplit) les commandes, Maj+Tab à l'envers ;
 * - Espace valide la commande surlignée (ou l'unique commande qui correspond) ;
 * - ensuite Tab parcourt les arguments textuels de la commande ; Entrée (envoi) valide la ligne.
 * La session de Tab repart de zéro dès que le joueur tape lui-même (`reset`).
 */
export class CommandCompleter {
  private tabSession: TabSession | null = null;

  constructor(private commands: () => CommandSpec[]) {}

  reset(): void {
    this.tabSession = null;
  }

  private sorted(): CommandSpec[] {
    return [...this.commands()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private find(name: string): CommandSpec | undefined {
    const n = name.toLowerCase();
    return this.commands().find((c) => c.name.toLowerCase() === n);
  }

  private matchCommands(prefix: string): CommandSpec[] {
    const p = prefix.toLowerCase();
    return this.sorted().filter((c) => c.name.toLowerCase().startsWith(p));
  }

  /** Ce que le chat doit afficher pour le texte saisi. */
  view(text: string): CompletionView {
    if (!text.startsWith("/")) return NONE;
    const rest = text.slice(1);
    const space = rest.indexOf(" ");
    if (space < 0) {
      const s = this.tabSession?.kind === "command" ? this.tabSession : null;
      const specs = s ? s.items.map((n) => this.find(n)!) : this.matchCommands(rest);
      const exact = this.find(rest);
      return {
        kind: "command",
        items: specs.map((c) => ({ label: "/" + c.name, detail: c.help })),
        selected: s ? s.index : -1,
        hint: exact?.usage ?? "",
      };
    }
    const cmd = this.find(rest.slice(0, space));
    const argText = rest.slice(space + 1);
    if (!cmd || argText.includes(" ")) return NONE;
    const s = this.tabSession?.kind === "argument" ? this.tabSession : null;
    const values = s ? s.items : this.matchArgs(cmd, argText);
    return { kind: "argument", items: values.map((v) => ({ label: v, detail: "" })), selected: s ? s.index : -1, hint: cmd.usage ?? "" };
  }

  private matchArgs(cmd: CommandSpec, prefix: string): string[] {
    const p = prefix.toLowerCase();
    return (cmd.args ?? []).filter((a) => a.toLowerCase().startsWith(p));
  }

  /** Tab : nouveau texte du champ, ou null s'il n'y a rien à proposer. */
  tab(text: string, backwards = false): string | null {
    if (!text.startsWith("/")) return null;
    const rest = text.slice(1);
    const space = rest.indexOf(" ");
    if (space < 0) {
      let s = this.tabSession?.kind === "command" ? this.tabSession : null;
      if (!s) {
        const items = this.matchCommands(rest).map((c) => c.name);
        if (items.length === 0) return null;
        s = { kind: "command", items, index: -1, command: "" };
        this.tabSession = s;
      }
      s.index = this.step(s.index, s.items.length, backwards);
      return "/" + s.items[s.index]!;
    }
    const cmd = this.find(rest.slice(0, space));
    const argText = rest.slice(space + 1);
    if (!cmd || argText.includes(" ")) return null;
    let s = this.tabSession?.kind === "argument" && this.tabSession.command === cmd.name ? this.tabSession : null;
    if (!s) {
      const items = this.matchArgs(cmd, argText);
      if (items.length === 0) return null;
      s = { kind: "argument", items, index: -1, command: cmd.name };
      this.tabSession = s;
    }
    s.index = this.step(s.index, s.items.length, backwards);
    return `/${cmd.name} ${s.items[s.index]!}`;
  }

  private step(index: number, count: number, backwards: boolean): number {
    if (index < 0) return backwards ? count - 1 : 0;
    return (index + (backwards ? count - 1 : 1)) % count;
  }

  /** Espace : valide la commande surlignée (ou l'unique correspondance) ; null = espace normal. */
  space(text: string): string | null {
    if (!text.startsWith("/") || text.includes(" ")) return null;
    const rest = text.slice(1);
    const s = this.tabSession?.kind === "command" ? this.tabSession : null;
    if (s && s.index >= 0) {
      this.reset();
      return `/${s.items[s.index]!} `;
    }
    const matches = this.matchCommands(rest);
    if (matches.length === 1 && matches[0]!.name !== rest) {
      this.reset();
      return `/${matches[0]!.name} `;
    }
    return null;
  }
}
