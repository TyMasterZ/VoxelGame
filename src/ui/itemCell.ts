import type { Stack } from "../inventory";
import type { BlockRegistry } from "../world/blocks";
import { slotIcon } from "./hotbarIcon";

export const CELL_CSS = `
  .cell { width: 48px; height: 48px; box-sizing: border-box; border: 3px solid #444; background: rgba(0,0,0,.45); position: relative; }
  .cell i { position: absolute; inset: 6px; display: block; overflow: hidden; image-rendering: pixelated; }
  .cell i s { display: block; text-decoration: none; }
  .cell b { position: absolute; left: 3px; top: 1px; font: 11px monospace; color: #fff; }
  .cell em { position: absolute; right: 3px; bottom: 1px; font: bold 13px monospace; font-style: normal; color: #fff; text-shadow: 1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000; }
`;

/** Redessine une case : icône du bloc, quantité (si > 1) et numéro de raccourci. Texte inséré via textContent. */
export function renderCell(
  cell: HTMLElement,
  stack: Stack | null,
  registry: BlockRegistry,
  tileUrl: (tile: number) => string | null,
  label?: string,
): void {
  const children: HTMLElement[] = [];
  cell.title = "";
  if (stack) {
    const def = registry.get(stack.id);
    cell.title = def.name;
    const icon = slotIcon(def, registry.tilesOf(stack.id), tileUrl);
    const face = document.createElement("i");
    const top = document.createElement("s");
    const side = document.createElement("s");
    top.style.cssText = `height:30%;background:${icon.top}`;
    side.style.cssText = `height:70%;background:${icon.side}`;
    face.append(top, side);
    children.push(face);
  }
  if (label) {
    const n = document.createElement("b");
    n.textContent = label;
    children.push(n);
  }
  if (stack && stack.count > 1) {
    const c = document.createElement("em");
    c.textContent = String(stack.count);
    children.push(c);
  }
  cell.replaceChildren(...children);
}
