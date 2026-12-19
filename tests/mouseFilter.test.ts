import { describe, expect, test } from "vitest";
import { MouseFilter, SPIKE_MIN_PX } from "../src/core/mouseFilter";

const run = (events: [number, number][], filter = new MouseFilter()) => events.map(([dx, dy]) => filter.filter(dx, dy));

describe("filtre des faux sauts de souris", () => {
  test("écarte aussi un faux saut simultané d'un vrai mouvement (cas relevés : +275 après 42, −273 après −40, écart 0 ms)", () => {
    const f = new MouseFilter();
    expect(f.filter(62, 0, 1000)).not.toBeNull();
    expect(f.filter(42, 0, 1007)).not.toBeNull();
    expect(f.filter(275, -1, 1007)).toBeNull(); // même instant que l'événement précédent
    expect(f.filter(-40, 0, 2000)).not.toBeNull();
    expect(f.filter(-273, -12, 2000.1)).toBeNull();
    expect(f.rejected).toBe(2);
  });

  test("un grand mouvement espacé dans le temps (≥ 2 ms) reste accepté, comme un mouvement de 120 px simultané", () => {
    const f = new MouseFilter();
    f.filter(90, 0, 100);
    expect(f.filter(210, 0, 107)).not.toBeNull(); // 7 ms plus tard : vrai échantillon
    expect(f.filter(130, 0, 107.1)).not.toBeNull(); // simultané mais sous 200 px : vrai mouvement rapide
  });

  test("écarte les sauts de ±270 px observés après des événements quasi nuls", () => {
    // séquences relevées dans une vraie session : (dx, dy)
    const out = run([[2, 0], [271, 16], [0, 0], [-270, -7], [-4, 0], [-269, -16], [6, 1], [270, 13], [270, 10], [-3, 0]]);
    expect(out.map((o) => o !== null)).toEqual([true, false, true, false, true, false, true, false, false, true]);
  });

  test("garde les mouvements normaux et les flicks rapides qui accélèrent progressivement", () => {
    const f = new MouseFilter();
    const flick = [[8, 1], [30, 2], [75, 3], [140, 5], [190, 4], [120, 2], [40, 0], [5, 0]] as [number, number][];
    expect(run(flick, f).every((o) => o !== null)).toBe(true);
    expect(f.rejected).toBe(0);
  });

  test("un grand mouvement n'est écarté que s'il suit un événement presque nul", () => {
    expect(new MouseFilter().filter(SPIKE_MIN_PX, 0)).toBeNull(); // départ à froid : saut isolé
    expect(new MouseFilter().filter(SPIKE_MIN_PX - 1, 0)).not.toBeNull(); // sous le seuil
    const f = new MouseFilter();
    f.filter(60, 0);
    expect(f.filter(200, 0)).not.toBeNull(); // dans une suite de mouvements importants
  });

  test("l'axe vertical est traité comme l'horizontal ; le signe n'a pas d'importance", () => {
    expect(new MouseFilter().filter(1, -300)).toBeNull();
    expect(new MouseFilter().filter(-250, 3)).toBeNull();
    expect(new MouseFilter().filter(-5, 5)).toEqual({ dx: -5, dy: 5 });
  });

  test("les sauts écartés ne comptent pas comme historique ; reset repart de zéro", () => {
    const f = new MouseFilter();
    f.filter(50, 0);
    f.filter(300, 0); // saut après 50 : accepté (suite de mouvements)
    expect(f.rejected).toBe(0);
    f.reset();
    expect(f.filter(300, 0)).toBeNull();
    expect(f.rejected).toBe(1);
  });

  test("somme de la rotation : un trajet de 360° avec des faux sauts reste exact", () => {
    const f = new MouseFilter();
    let total = 0;
    for (let i = 0; i < 200; i++) {
      const real = 10 + (i % 5);
      total += f.filter(real, 0)?.dx ?? 0;
      if (i % 25 === 0) total += f.filter(i % 50 === 0 ? 270 : -270, 8)?.dx ?? 0; // faux saut intercalé... après un événement normal
    }
    // les faux sauts intercalés après un événement de 10-14 px (< 25) sont écartés
    const expected = Array.from({ length: 200 }, (_, i) => 10 + (i % 5)).reduce((a, b) => a + b, 0);
    expect(total).toBe(expected);
  });
});
