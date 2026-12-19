import { describe, expect, test } from "vitest";
import { faceBackground, slotIcon } from "../src/ui/hotbarIcon";
import { createDefaultRegistry } from "../src/world/blocks";

const urls = (tile: number) => (tile === 3 ? null : `data:image/png;base64,T${tile}`);

describe("icônes de la hotbar", () => {
  test("une face texturée utilise l'image de sa tuile, sans lissage de la mise à l'échelle", () => {
    expect(faceBackground(2, 0xff0000, urls)).toBe('url("data:image/png;base64,T2") center / 100% 100% no-repeat');
  });

  test("tuile 0, ou image indisponible : couleur unie du bloc", () => {
    expect(faceBackground(0, 0xff0000, urls)).toBe("#ff0000");
    expect(faceBackground(3, 0x00ff7f, urls)).toBe("#00ff7f");
    expect(faceBackground(5, 0x0000ff, () => null)).toBe("#0000ff");
    expect(faceBackground(0, 0x000001, urls)).toBe("#000001"); // zéros de tête conservés
  });

  test("l'herbe : dessus et flanc ont des images différentes ; un bloc sans texture garde ses couleurs", () => {
    const r = createDefaultRegistry();
    const grass = r.require("base:grass");
    const icon = slotIcon(r.get(grass), r.tilesOf(grass), (t) => `data:image/png;base64,T${t}`);
    expect(icon.top).toContain("data:image/png;base64,T");
    expect(icon.top).not.toBe(icon.side);

    const plain = r.register({ name: "t:plain", solid: true, transparent: false, top: 0xaa0000, side: 0x00aa00, bottom: 0 });
    expect(slotIcon(r.get(plain), r.tilesOf(plain), urls)).toEqual({ top: "#aa0000", side: "#00aa00" });
  });
});
