import { describe, expect, test } from "vitest";
import { INVENTORY_SIZE, Inventory, MAX_STACK } from "../src/inventory";
import { AIR, createDefaultRegistry } from "../src/world/blocks";

const STONE = 3;
const DIRT = 2;

describe("Inventory : ranger", () => {
  test("remplit une pile existante avant d'en ouvrir une autre, 64 maximum par pile", () => {
    const inv = new Inventory();
    expect(inv.add(STONE, 60)).toBe(0);
    expect(inv.add(STONE, 10)).toBe(0);
    expect(inv.slots[0]).toEqual({ id: STONE, count: MAX_STACK });
    expect(inv.slots[1]).toEqual({ id: STONE, count: 6 });
    expect(inv.count(STONE)).toBe(70);
  });

  test("utilise la première case libre (la hotbar d'abord)", () => {
    const inv = new Inventory();
    inv.add(STONE);
    inv.add(DIRT);
    expect(inv.slots[1]).toEqual({ id: DIRT, count: 1 });
  });

  test("inventaire plein : renvoie le reste, ne perd rien d'existant", () => {
    const inv = new Inventory();
    expect(inv.add(STONE, INVENTORY_SIZE * MAX_STACK)).toBe(0);
    expect(inv.add(DIRT, 5)).toBe(5);
    expect(inv.add(STONE, 1)).toBe(1);
    expect(inv.count(STONE)).toBe(INVENTORY_SIZE * MAX_STACK);
  });

  test("l'air ne se range pas ; la révision n'avance que si l'inventaire change", () => {
    const inv = new Inventory();
    const r = inv.revision;
    expect(inv.add(AIR, 3)).toBe(3);
    expect(inv.revision).toBe(r);
    inv.add(STONE);
    expect(inv.revision).toBeGreaterThan(r);
  });

  test("takeOne retire un bloc et vide la case à zéro", () => {
    const inv = new Inventory();
    inv.add(STONE, 2);
    expect(inv.takeOne(0)).toBe(true);
    expect(inv.slots[0]?.count).toBe(1);
    expect(inv.takeOne(0)).toBe(true);
    expect(inv.slots[0]).toBeNull();
    expect(inv.takeOne(0)).toBe(false);
  });
});

describe("Inventory : clics de l'écran d'inventaire", () => {
  test("clic gauche : prend la pile, puis la dépose dans une case vide", () => {
    const inv = new Inventory();
    inv.add(STONE, 10);
    inv.click(0, "left");
    expect(inv.cursor).toEqual({ id: STONE, count: 10 });
    expect(inv.slots[0]).toBeNull();
    inv.click(12, "left");
    expect(inv.cursor).toBeNull();
    expect(inv.slots[12]).toEqual({ id: STONE, count: 10 });
  });

  test("clic gauche sur une pile identique : fusionne jusqu'à 64, le reste reste en main", () => {
    const inv = new Inventory();
    inv.slots[0] = { id: STONE, count: 60 };
    inv.slots[1] = { id: STONE, count: 10 };
    inv.click(1, "left");
    inv.click(0, "left");
    expect(inv.slots[0]).toEqual({ id: STONE, count: 64 });
    expect(inv.cursor).toEqual({ id: STONE, count: 6 });
  });

  test("clic gauche sur un autre bloc : échange ; sur une pile pleine identique : échange aussi", () => {
    const inv = new Inventory();
    inv.slots[0] = { id: STONE, count: 5 };
    inv.slots[1] = { id: DIRT, count: 7 };
    inv.click(0, "left");
    inv.click(1, "left");
    expect(inv.slots[1]).toEqual({ id: STONE, count: 5 });
    expect(inv.cursor).toEqual({ id: DIRT, count: 7 });
    inv.cursor = { id: STONE, count: 3 };
    inv.slots[2] = { id: STONE, count: MAX_STACK };
    inv.click(2, "left");
    expect(inv.cursor).toEqual({ id: STONE, count: MAX_STACK });
    expect(inv.slots[2]).toEqual({ id: STONE, count: 3 });
  });

  test("clic droit : prend la moitié (arrondie au-dessus), puis dépose un seul bloc", () => {
    const inv = new Inventory();
    inv.add(STONE, 5);
    inv.click(0, "right");
    expect(inv.cursor).toEqual({ id: STONE, count: 3 });
    expect(inv.slots[0]).toEqual({ id: STONE, count: 2 });
    inv.click(5, "right");
    expect(inv.slots[5]).toEqual({ id: STONE, count: 1 });
    inv.click(5, "right");
    expect(inv.slots[5]).toEqual({ id: STONE, count: 2 });
    expect(inv.cursor).toEqual({ id: STONE, count: 1 });
    inv.click(7, "right");
    expect(inv.cursor).toBeNull();
  });

  test("clic droit sur une pile d'un seul bloc la prend entièrement", () => {
    const inv = new Inventory();
    inv.add(STONE);
    inv.click(0, "right");
    expect(inv.cursor).toEqual({ id: STONE, count: 1 });
    expect(inv.slots[0]).toBeNull();
  });

  test("les clics ne créent ni ne perdent de blocs", () => {
    const inv = new Inventory();
    inv.add(STONE, 100);
    inv.add(DIRT, 30);
    const clicks: [number, "left" | "right"][] = [[0, "right"], [3, "left"], [1, "left"], [0, "right"], [1, "right"], [9, "left"], [2, "right"], [0, "left"], [3, "right"]];
    for (const [i, b] of clicks) inv.click(i, b);
    inv.releaseCursor();
    expect(inv.count(STONE)).toBe(100);
    expect(inv.count(DIRT)).toBe(30);
  });

  test("releaseCursor range la pile en main et signale ce qui ne tient pas", () => {
    const inv = new Inventory();
    inv.cursor = { id: STONE, count: 4 };
    expect(inv.releaseCursor()).toBe(0);
    expect(inv.cursor).toBeNull();
    expect(inv.count(STONE)).toBe(4);

    const full = new Inventory();
    full.add(DIRT, INVENTORY_SIZE * MAX_STACK);
    full.cursor = { id: STONE, count: 4 };
    expect(full.releaseCursor()).toBe(4);
  });

  test("un indice hors limites est ignoré", () => {
    const inv = new Inventory();
    inv.add(STONE);
    inv.click(-1, "left");
    inv.click(INVENTORY_SIZE, "left");
    expect(inv.cursor).toBeNull();
    expect(inv.count(STONE)).toBe(1);
  });
});

describe("Inventory : sauvegarde", () => {
  test("aller-retour par nom de bloc ; quantités bornées ; blocs inconnus ignorés", () => {
    const r = createDefaultRegistry();
    const stone = r.require("base:stone");
    const inv = new Inventory();
    inv.add(stone, 70);
    const saved = inv.toSaved(r);
    expect(saved.slice(0, 2)).toEqual([["base:stone", 64], ["base:stone", 6]]);

    const back = new Inventory();
    expect(back.load([...saved.slice(0, 2), ["mod:absent", 3], ["base:dirt", 9999], ["base:air", 1]], r)).toBe(2);
    expect(back.slots[0]).toEqual({ id: stone, count: 64 });
    expect(back.slots[2]).toBeNull();
    expect(back.slots[3]).toEqual({ id: r.require("base:dirt"), count: MAX_STACK });
  });
});
