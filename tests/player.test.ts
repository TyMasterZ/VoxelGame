import { describe, expect, test } from "vitest";
import { Game, REACH } from "../src/game";
import { NO_INPUT, PLAYER_HEIGHT, Player } from "../src/player/controller";
import { HOTBAR_SIZE } from "../src/inventory";
import { raycast } from "../src/player/raycast";
import { AIR, createDefaultRegistry } from "../src/world/blocks";
import { World } from "../src/world/world";

/** Sol plat de pierre jusqu'à y=10 inclus (surface à y=11). */
function flatWorld(): World {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  return new World(registry, (chunk) => {
    if (chunk.cy !== 0) return; // dalle de pierre : seul le chunk du bas est rempli
    for (let y = 0; y <= 10; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) chunk.set(x, y, z, stone);
  });
}

const settle = (p: Player, seconds = 2) => {
  for (let i = 0; i < seconds * 60; i++) p.update(1 / 60, NO_INPUT);
};

describe("raycast", () => {
  test("touche le sol avec la bonne face et la bonne distance", () => {
    const w = flatWorld();
    const hit = raycast(w, 5.5, 14.5, 5.5, 0, -1, 0, 10)!;
    expect(hit).toMatchObject({ x: 5, y: 10, z: 5, nx: 0, ny: 1, nz: 0 });
    expect(hit.distance).toBeCloseTo(3.5);
  });

  test("respecte la portée et rate dans le vide", () => {
    const w = flatWorld();
    expect(raycast(w, 5.5, 14.5, 5.5, 0, -1, 0, 3)).toBeNull();
    expect(raycast(w, 5.5, 14.5, 5.5, 0, 1, 0, 50)).toBeNull();
    expect(raycast(w, 5.5, 14.5, 5.5, 0, 0, 0, 10)).toBeNull();
  });

  test("face latérale et directions négatives (coordonnées < 0)", () => {
    const w = flatWorld();
    w.setBlock(-3, 12, -3, w.registry.require("base:wood"));
    const hit = raycast(w, 0.5, 12.5, -2.5, -1, 0, 0, 10)!;
    expect(hit).toMatchObject({ x: -3, y: 12, z: -3, nx: 1, ny: 0, nz: 0 });
  });

  test("rayon oblique : premier bloc rencontré", () => {
    const w = flatWorld();
    const hit = raycast(w, 0.5, 14, 0.5, 1, -1, 0, 20)!;
    expect(hit.y).toBe(10);
    expect(hit.x).toBeGreaterThanOrEqual(3);
  });
});

describe("joueur", () => {
  test("tombe puis se pose exactement sur le sol", () => {
    const p = new Player(flatWorld());
    p.setPosition(5.5, 20, 5.5);
    settle(p);
    expect(p.onGround).toBe(true);
    expect(p.y).toBeCloseTo(11, 3);
    expect(p.vy).toBe(0);
  });

  test("ne traverse pas le sol en chute libre longue", () => {
    const p = new Player(flatWorld());
    p.setPosition(5.5, 60, 5.5);
    settle(p, 4);
    expect(p.y).toBeCloseTo(11, 3);
  });

  test("saute d'environ 1,2 bloc et ne rebondit pas", () => {
    const p = new Player(flatWorld());
    p.setPosition(5.5, 11, 5.5);
    settle(p, 0.5);
    let max = p.y;
    p.update(1 / 60, { ...NO_INPUT, jump: true });
    for (let i = 0; i < 90; i++) {
      p.update(1 / 60, NO_INPUT);
      max = Math.max(max, p.y);
    }
    expect(max - 11).toBeGreaterThan(1.1);
    expect(max - 11).toBeLessThan(1.4);
    expect(p.y).toBeCloseTo(11, 3);
  });

  test("ne peut pas sauter en l'air", () => {
    const p = new Player(flatWorld());
    p.setPosition(5.5, 20, 5.5);
    p.update(1 / 60, { ...NO_INPUT, jump: true });
    expect(p.vy).toBeLessThan(0);
  });

  test("avance vers -Z (yaw 0) à vitesse de marche, strafe à droite = +X", () => {
    const p = new Player(flatWorld());
    p.setPosition(5.5, 11, 5.5);
    settle(p, 0.2);
    const z0 = p.z;
    for (let i = 0; i < 60; i++) p.update(1 / 60, { ...NO_INPUT, forward: 1 });
    expect(z0 - p.z).toBeCloseTo(4.5, 1);
    const x0 = p.x;
    for (let i = 0; i < 30; i++) p.update(1 / 60, { ...NO_INPUT, strafe: 1 });
    expect(p.x - x0).toBeCloseTo(2.25, 1);
  });

  test("diagonale non plus rapide que l'avant", () => {
    const p = new Player(flatWorld());
    p.setPosition(5.5, 11, 5.5);
    settle(p, 0.2);
    const [x0, z0] = [p.x, p.z];
    for (let i = 0; i < 60; i++) p.update(1 / 60, { ...NO_INPUT, forward: 1, strafe: 1 });
    expect(Math.hypot(p.x - x0, p.z - z0)).toBeCloseTo(4.5, 1);
  });

  test("un mur arrête le joueur sans le coincer", () => {
    const w = flatWorld();
    const stone = w.registry.require("base:stone");
    for (let y = 11; y <= 13; y++) for (let x = 0; x < 16; x++) w.setBlock(x, y, 2, stone);
    const p = new Player(w);
    p.setPosition(5.5, 11, 5.5);
    for (let i = 0; i < 240; i++) p.update(1 / 60, { ...NO_INPUT, forward: 1 });
    // le mur occupe z∈[2,3) : le joueur reste du côté +Z, collé à la face
    expect(p.z).toBeGreaterThan(3.29);
    expect(p.z).toBeLessThan(3.32);
    // glisse le long du mur
    const x0 = p.x;
    for (let i = 0; i < 30; i++) p.update(1 / 60, { ...NO_INPUT, forward: 1, strafe: 1 });
    expect(p.x).toBeGreaterThan(x0 + 1);
  });

  test("un plafond bloque le saut et la tête ne rentre pas dans le bloc", () => {
    const w = flatWorld();
    w.setBlock(5, 13, 5, w.registry.require("base:stone"));
    const p = new Player(w);
    p.setPosition(5.5, 11, 5.5);
    settle(p, 0.3);
    p.update(1 / 60, { ...NO_INPUT, jump: true });
    for (let i = 0; i < 60; i++) {
      p.update(1 / 60, NO_INPUT);
      expect(p.y + PLAYER_HEIGHT).toBeLessThanOrEqual(13 + 1e-6);
    }
  });

  test("tourne : la tête ne dépasse pas la verticale", () => {
    const p = new Player(flatWorld());
    p.look(0, 10);
    expect(p.pitch).toBeLessThan(Math.PI / 2);
    p.look(0, -20);
    expect(p.pitch).toBeGreaterThan(-Math.PI / 2);
  });
});

describe("Game : poser / casser", () => {
  const lookDown = (g: Game) => {
    g.player.pitch = -Math.PI / 2 + 0.01;
    g.updateTarget();
  };

  test("apparaît sur la surface avec un inventaire vide", () => {
    const g = new Game(flatWorld(), 3.5, 3.5);
    expect(g.player.y).toBeCloseTo(11.01);
    expect(g.inventory.slots.every((s) => s === null)).toBe(true);
    expect(g.selectedBlock()).toBe(AIR);
  });

  test("casse le bloc visé", () => {
    const g = new Game(flatWorld(), 3.5, 3.5);
    for (let i = 0; i < 60; i++) g.update(1 / 60, NO_INPUT);
    lookDown(g);
    expect(g.target).toMatchObject({ x: 3, y: 10, z: 3 });
    const id = g.world.getBlock(3, 10, 3);
    expect(g.breakTarget()).toBe(true);
    expect(g.world.getBlock(3, 10, 3)).toBe(AIR);
    expect(g.inventory.count(id)).toBe(1); // le bloc cassé est ramassé
  });

  test("ne peut pas casser sans cible ni hors portée", () => {
    const g = new Game(flatWorld(), 3.5, 3.5);
    g.player.pitch = Math.PI / 2 - 0.01;
    g.updateTarget();
    expect(g.target).toBeNull();
    expect(g.breakTarget()).toBe(false);
    expect(REACH).toBeGreaterThan(3);
  });

  test("pose le bloc sélectionné sur la face visée, pas dans le joueur", () => {
    const g = new Game(flatWorld(), 3.5, 3.5);
    for (let i = 0; i < 60; i++) g.update(1 / 60, NO_INPUT);
    // On regarde le sol sous nos pieds : la case de pose (y=11) est occupée par le joueur.
    lookDown(g);
    expect(g.placeTarget()).toBe(false);
    expect(g.world.getBlock(3, 11, 3)).toBe(AIR);

    // Une fois de côté, la pose fonctionne.
    g.player.setPosition(6.5, 11.01, 3.5);
    g.player.yaw = Math.PI / 2; // regarde vers -X
    g.player.pitch = -0.5;
    g.updateTarget();
    const stone = g.world.registry.require("base:stone");
    g.inventory.add(stone, 2);
    g.select(0);
    expect(g.placeTarget()).toBe(true);
    const t = g.target!;
    expect(g.world.getBlock(t.x + t.nx, t.y + t.ny, t.z + t.nz)).toBe(stone);
    expect(g.inventory.count(stone)).toBe(1); // la pose consomme un bloc
  });

  test("sans bloc dans la case sélectionnée, rien n'est posé", () => {
    const g = new Game(flatWorld(), 3.5, 3.5);
    for (let i = 0; i < 60; i++) g.update(1 / 60, NO_INPUT);
    g.player.setPosition(6.5, 11.01, 3.5);
    g.player.yaw = Math.PI / 2;
    g.player.pitch = -0.5;
    g.updateTarget();
    expect(g.placeTarget()).toBe(false);
    const stone = g.world.registry.require("base:stone");
    g.inventory.add(stone);
    g.select(3); // case vide
    expect(g.placeTarget()).toBe(false);
  });

  test("la dernière pile posée vide la case", () => {
    const g = new Game(flatWorld(), 3.5, 3.5);
    for (let i = 0; i < 60; i++) g.update(1 / 60, NO_INPUT);
    g.player.setPosition(6.5, 11.01, 3.5);
    g.player.yaw = Math.PI / 2;
    g.player.pitch = -0.5;
    g.updateTarget();
    g.inventory.add(g.world.registry.require("base:dirt"));
    expect(g.placeTarget()).toBe(true);
    expect(g.inventory.slots[0]).toBeNull();
  });

  test("select boucle sur la hotbar", () => {
    const g = new Game(flatWorld());
    g.select(-1);
    expect(g.selected).toBe(HOTBAR_SIZE - 1);
    g.select(HOTBAR_SIZE);
    expect(g.selected).toBe(0);
  });
});
