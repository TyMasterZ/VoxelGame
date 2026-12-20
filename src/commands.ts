import type { Session } from "./net/session";
import { describePhase, formatTime, parseTime } from "./world/daycycle";

type Say = (from: string, text: string) => void;

/** Description d'une commande pour l'aide et la complétion du chat. */
export interface CommandSpec {
  name: string;
  help: string;
  /** Valeurs textuelles proposées par Tab (les valeurs numériques ne sont pas listées). */
  args?: string[];
  /** Forme d'usage affichée comme indice. */
  usage?: string;
}

export const BUILTIN_COMMANDS: CommandSpec[] = [
  { name: "help", help: "liste les commandes" },
  { name: "setDayNightCycle", help: "active ou arrête le cycle jour/nuit (hôte)", args: ["on", "off"], usage: "/setDayNightCycle <on|off>" },
  { name: "setDayTime", help: "règle l'heure : day = 7 h, night = 21 h (hôte)", args: ["day", "night"], usage: "/setDayTime <day|night|0-23>" },
];

/**
 * Commandes intégrées au jeu (hors mods), traitées sur l'hôte / en solo. Renvoie `true` si la ligne est
 * consommée ; `false` la laisse aux mods (c'est le cas de `/help`, qui complète la liste des mods).
 * Seul l'hôte (ou le joueur solo) peut modifier l'heure.
 */
export function handleBuiltinCommand(player: { id: number; name: string }, line: string, session: Session, say: Say): boolean {
  const text = line.trim();
  if (!text.startsWith("/")) return false;
  const [rawName = "", ...args] = text.slice(1).split(/\s+/);
  const name = rawName.toLowerCase();
  const isHost = player.id === session.localId;
  const clock = session.clock;
  const reply = (msg: string) => say("Serveur", msg);

  switch (name) {
    case "help":
    case "aide":
      reply("Commandes du jeu : " + BUILTIN_COMMANDS.filter((c) => c.usage).map((c) => c.usage).join(", "));
      return false;
    case "setdaytime": {
      if (!isHost) {
        reply("Seul l'hôte peut changer l'heure.");
        return true;
      }
      const phase = args.length === 1 ? parseTime(args[0]!.slice(0, 24)) : null;
      if (phase === null) {
        reply(`Usage : /setDayTime <day|night|0-23> (il est ${formatTime(clock.phase)})`);
        return true;
      }
      clock.set(phase);
      reply(`Il est maintenant ${formatTime(clock.phase)} (${describePhase(clock.phase)})`);
      return true;
    }
    case "setdaynightcycle": {
      if (!isHost) {
        reply("Seul l'hôte peut arrêter ou relancer le cycle.");
        return true;
      }
      const arg = (args[0] ?? "").toLowerCase();
      if (args.length !== 1 || (arg !== "on" && arg !== "off")) {
        reply(`Usage : /setDayNightCycle <on|off> (le cycle est ${clock.frozen ? "arrêté" : "actif"})`);
        return true;
      }
      clock.frozen = arg === "off";
      reply(clock.frozen ? `Cycle arrêté à ${formatTime(clock.phase)}` : "Cycle relancé");
      return true;
    }
    default:
      return false;
  }
}
