import { startLoop } from "./core/loop";
import { ChunkRenderer } from "./render/chunkRenderer";
import { createRenderer } from "./render/renderer";
import { createDefaultRegistry } from "./world/blocks";
import { World } from "./world/world";
import { createGenerator } from "./world/worldgen";

const params = new URLSearchParams(location.search);
const seed = Number(params.get("seed") ?? 1337) | 0;

const registry = createDefaultRegistry();
const world = new World(registry, createGenerator(seed, registry));
const game = createRenderer(document.body);
const chunks = new ChunkRenderer(game.scene, world, { viewDistance: 7, meshBudget: 2 });

// Caméra en orbite lente au-dessus du terrain (provisoire : le contrôleur FPS arrive au jalon 3).
let t = 0;
startLoop((dt) => {
  t += dt * 0.15;
  const x = Math.cos(t) * 40;
  const z = Math.sin(t) * 40;
  game.camera.position.set(x, 55, z);
  game.camera.lookAt(0, 25, 0);
  chunks.update(game.camera.position.x, game.camera.position.z);
  game.render();
});

// Hook de debug (dev uniquement).
if (import.meta.env.DEV) (window as unknown as { __agaf: unknown }).__agaf = { world, chunks, seed };
