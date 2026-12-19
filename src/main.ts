import { Game } from "./game";
import { JoinRequest } from "./net/client";
import { HostSession } from "./net/host";
import { hostRoom, joinRoom } from "./net/peer";
import { SoloSession } from "./net/session";
import { runGame } from "./run";
import { type MenuChoice, showMenu } from "./ui/menu";
import { createDefaultRegistry } from "./world/blocks";
import { World } from "./world/world";
import { createGenerator } from "./world/worldgen";

const MSG_KEY = "agaf.msg";
const params = new URLSearchParams(location.search);
const randomSeed = () => (Math.random() * 2 ** 31) | 0;
const chosenSeed = () => (params.has("seed") ? Number(params.get("seed")) | 0 : randomSeed());

function createWorld(seed: number) {
  const registry = createDefaultRegistry();
  const world = new World(registry, createGenerator(seed, registry));
  return { world, game: new Game(world) };
}

/** Démarre la partie choisie ; renvoie un message d'erreur pour rester dans le menu. */
async function start(choice: MenuChoice): Promise<string | null> {
  const name = choice.name || "Joueur";

  if (choice.kind === "solo") {
    const seed = chosenSeed();
    const { world, game } = createWorld(seed);
    runGame({ world, game, session: new SoloSession(name), seed });
    return null;
  }

  if (choice.kind === "host") {
    const room = await hostRoom();
    const seed = chosenSeed();
    const { world, game } = createWorld(seed);
    const session = new HostSession(game, seed, name);
    room.onConnection((conn) => session.addConnection(conn));
    runGame({ world, game, session, seed, roomCode: room.code, cleanup: () => room.close() });
    return null;
  }

  const joined = await joinRoom(choice.code);
  try {
    const request = new JoinRequest(joined.conn, name);
    const welcome = await request.ready;
    const { world, game } = createWorld(welcome.seed);
    const session = request.attach(game, welcome);
    session.onClosed(() => {
      sessionStorage.setItem(MSG_KEY, "La partie a été fermée par l'hôte");
      location.reload();
    });
    runGame({ world, game, session, seed: welcome.seed, cleanup: () => joined.peer.destroy() });
    return null;
  } catch (e) {
    joined.peer.destroy();
    return e instanceof Error ? e.message : String(e);
  }
}

const notice = sessionStorage.getItem(MSG_KEY) ?? undefined;
sessionStorage.removeItem(MSG_KEY);
void showMenu(start, notice);
