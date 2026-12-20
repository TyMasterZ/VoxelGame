import type { Session } from "./net/session";
import type { WorldProfile } from "./world/profile";
import { CORNER_NAMES, EDGE_NAMES, edgeTarget } from "./world/teleport";
import { describePhase, formatTime, parseTime } from "./world/daycycle";

type Say = (from: string, text: string) => void;

/** Actions locales (joueur de cette machine) : téléportation dans un monde borné. */
export interface LocalTools {
  profile: WorldProfile;
  teleport(x: number, z: number, yaw: number): void;
}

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
  { name: "tpbord", help: "te téléporte au milieu d'un bord du monde (monde borné ou tore)", args: EDGE_NAMES, usage: "/tpbord <nord|sud|est|ouest>" },
  { name: "tpcoin", help: "te téléporte dans un coin du monde (monde borné ou tore)", args: CORNER_NAMES, usage: "/tpcoin <nord-est|nord-ouest|sud-est|sud-ouest>" },
  { name: "setDayNightCycle", help: "active ou arrête le cycle jour/nuit (hôte)", args: ["on", "off"], usage: "/setDayNightCycle <on|off>" },
  { name: "setDayTime", help: "règle l'heure : day = 7 h, night = 21 h (hôte)", args: ["day", "night"], usage: "/setDayTime <day|night|0-23>" },
];

/**
 * Commandes intégrées au jeu (hors mods), traitées sur l'hôte / en solo. Renvoie `true` si la ligne est
 * consommée ; `false` la laisse aux mods (c'est le cas de `/help`, qui complète la liste des mods).
 * Seul l'hôte (ou le joueur solo) peut modifier l'heure.
 */
export function handleBuiltinCommand(player: { id: number; name: string }, line: string, session: Session, say: Say, local?: LocalTools): boolean {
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
    case "tpbord":
    case "tpcoin": {
      const names = name === "tpbord" ? EDGE_NAMES : CORNER_NAMES;
      const usage = name === "tpbord" ? "/tpbord <nord|sud|est|ouest>" : "/tpcoin <nord-est|nord-ouest|sud-est|sud-ouest>";
      const dir = (args[0] ?? "").toLowerCase();
      if (!local || !isHost) {
        reply("Téléportation indisponible ici (réservée au joueur local).");
        return true;
      }
      if (local.profile.kind === "flat") {
        reply("Ce monde est infini : il n'a ni bord ni coin. Lancez un monde plat borné ou un tore.");
        return true;
      }
      const target = args.length === 1 && names.includes(dir) ? edgeTarget(local.profile, dir) : null;
      if (!target) {
        reply(`Usage : ${usage}`);
        return true;
      }
      local.teleport(target.x, target.z, target.yaw);
      reply(`Téléporté : ${dir}.`);
      return true;
    }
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
