import { TIME_NAMES, describePhase, formatTime, parseTime } from "./world/daycycle";
import type { Session } from "./net/session";

type Say = (from: string, text: string) => void;

/**
 * Commandes intégrées au jeu (hors mods), traitées sur l'hôte / en solo. Renvoie `true` si la ligne est
 * consommée ; `false` la laisse aux mods (c'est le cas de `/aide`, qui complète la liste des mods).
 * Seul l'hôte (ou le joueur solo) peut modifier l'heure ; tout le monde peut la consulter.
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
      reply("Commandes du jeu : /heure [moment|HH:MM] (hôte), /cycle [on|off] (hôte)");
      return false;
    case "heure":
    case "time": {
      const arg = args.join(" ");
      if (arg === "") {
        reply(`Il est ${formatTime(clock.phase)} (${describePhase(clock.phase)})${clock.frozen ? ", cycle arrêté" : ""}`);
        return true;
      }
      if (!isHost) {
        reply("Seul l'hôte peut changer l'heure.");
        return true;
      }
      const phase = parseTime(arg.slice(0, 24));
      if (phase === null) {
        reply(`Heure inconnue : essayez ${TIME_NAMES.join(", ")} ou HH:MM (ex. 18:30)`);
        return true;
      }
      clock.set(phase);
      reply(`Il est maintenant ${formatTime(clock.phase)} (${describePhase(clock.phase)})`);
      return true;
    }
    case "cycle": {
      const arg = (args[0] ?? "").toLowerCase();
      if (arg === "") {
        reply(`Le cycle jour/nuit est ${clock.frozen ? "arrêté" : "actif"}`);
        return true;
      }
      if (!isHost) {
        reply("Seul l'hôte peut arrêter ou relancer le cycle.");
        return true;
      }
      if (arg !== "on" && arg !== "off") {
        reply("Usage : /cycle on (relancer) ou /cycle off (arrêter à l'heure actuelle)");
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
