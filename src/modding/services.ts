import type { Game } from "../game";
import type { Session } from "../net/session";
import { AIR } from "../world/blocks";
import { CHUNK_SIZE } from "../world/chunk";
import type { ModRuntime } from "./runtime";
import type { ModServices } from "./scripted";

export interface ServiceDeps {
  game: Game;
  session: Session;
  say(from: string, text: string): void;
  setHud(modId: string, id: string, text: string | null): void;
}

/**
 * Ce que le jeu met à disposition des scripts. Les accès au monde sont bornés aux chunks
 * déjà chargés (un script ne peut pas forcer la génération de terrain lointain), et toute
 * modification est diffusée comme une modification locale de l'hôte.
 */
export function createModServices({ game, session, say, setHud }: ServiceDeps): ModServices {
  const world = game.world;
  const registry = world.registry;
  const inScope = (x: number, y: number, z: number) =>
    world.contains(y) && world.hasChunk(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE));

  return {
    isHost: session.mode !== "client",
    getBlock: (x, y, z) => (inScope(x, y, z) ? registry.get(world.getBlock(x, y, z)).name : null),
    setBlock(x, y, z, name) {
      const id = registry.idOf(name);
      // Le niveau 0 d'un fluide ne sert qu'au dessin : jamais dans le monde.
      if (id === undefined || registry.get(id).fluid?.level === 0 || !inScope(x, y, z)) return false;
      const changed = world.setBlock(x, y, z, id);
      if (changed) session.onLocalEdit(x, y, z, id);
      return changed;
    },
    players() {
      const p = game.player;
      return [
        { id: session.localId, name: session.localName, x: p.x, y: p.y, z: p.z },
        ...[...session.remotes.values()].map((r) => ({ id: r.id, name: r.name, x: r.target.x, y: r.target.y, z: r.target.z })),
      ];
    },
    say,
    setHud,
  };
}

/** Relie les événements du jeu (blocs, arrivées, départs) aux scripts. */
export function bindModEvents(runtime: ModRuntime, game: Game, session: Session): void {
  const registry = game.world.registry;
  game.world.onChange = (x, y, z, previous, next) => {
    if (next === AIR) runtime.emit("blockBroken", { x, y, z, block: registry.get(previous).name });
    else runtime.emit("blockPlaced", { x, y, z, block: registry.get(next).name });
  };
  session.onPlayerJoin = (id, name) => runtime.emit("playerJoin", { id, name });
  session.onPlayerLeave = (id, name) => runtime.emit("playerLeave", { id, name });
}
