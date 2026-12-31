import { describe, expect, test } from "vitest";
import { HOLE_FLOW, LEAK_FLOW, pressure, volumeAt, type Pipe, type Vessel } from "../src/world/water/pressure";

/** Cuve de `area` cases et `height` couches posée à y = 0. */
const tank = (area: number, height: number, volume = 0, inflow = 0): Vessel => ({
  layers: new Map(Array.from({ length: height }, (_, y) => [y, area])),
  volume,
  limit: 16 * height,
  max: 16 * (height + 16),
  inflow,
});
const pipe = (a: number, b: number, sill = 0, g = HOLE_FLOW): Pipe => ({ a, b, g, sill, fromA: true, fromB: true });
const capacity = (v: Vessel) => volumeAt(v.layers, v.limit);

/** Mène des battements jusqu'au repos ; renvoie les volumes après chacun. L'eau d'une cuve à sec ne peut pas encore en sortir. */
function run(vessels: Vessel[], pipes: Pipe[], beats = 2000): number[][] {
  const history: number[][] = [];
  for (let beat = 0; beat < beats; beat++) {
    const open = pipes.map((p) => ({ ...p, fromA: vessels[p.a]!.volume > 0, fromB: vessels[p.b]!.volume > 0 }));
    const { net, heads } = pressure(vessels, open);
    expect(net.reduce((sum, n) => sum + n, 0)).toBe(0);
    let changed = false;
    vessels.forEach((v, i) => {
      const next = Math.min(capacity(v), v.volume + v.inflow + net[i]!);
      expect(Number.isInteger(next)).toBe(true);
      expect(next).toBeGreaterThanOrEqual(0);
      changed ||= next !== v.volume;
      v.volume = next;
      v.head = heads[i];
    });
    history.push(vessels.map((v) => v.volume));
    if (!changed) return history;
  }
  return history;
}

describe("pression entre cuves", () => {
  test("sans source : le volume est conservé au seizième et les niveaux se rejoignent", () => {
    const vessels = [tank(16, 5, 800), tank(25, 5), tank(9, 5)];
    const history = run(vessels, [pipe(0, 1), pipe(1, 2)]);
    for (const volumes of history) expect(volumes.reduce((a, b) => a + b, 0)).toBe(800);
    const heights = vessels.map((v) => v.volume / v.layers.get(0)!);
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(0.25);
  });

  test("sans source ni sortie, tout réseau finit au repos sans rien créer ni perdre", () => {
    let seed = 1;
    const draw = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let trial = 0; trial < 600; trial++) {
      const vessels = Array.from({ length: 2 + draw(3) }, () => {
        const [area, floor, height] = [1 + draw(30), draw(3), 1 + draw(5)];
        const volume = draw(3) === 0 ? area * 16 * height : draw(area * 16 * height + 1);
        const layers = new Map(Array.from({ length: height }, (_, i) => [floor + i, area]));
        return { layers, volume, limit: 16 * (floor + height), max: 16 * (floor + height + 16), inflow: 0 };
      });
      const pipes = vessels.slice(1).map((_, i) => pipe(draw(i + 1), i + 1, 16 * draw(6), draw(2) ? HOLE_FLOW : LEAK_FLOW));
      for (let extra = draw(3); extra > 0; extra--) {
        const [a, b] = [draw(vessels.length), draw(vessels.length)];
        if (a !== b) pipes.push(pipe(a, b, 16 * draw(6)));
      }
      const total = vessels.reduce((sum, v) => sum + v.volume, 0);
      const history = run(vessels, pipes, 400);
      expect(history.length, `essai ${trial}`).toBeLessThan(400);
      expect(history.at(-1)!.reduce((sum, n) => sum + n, 0), `essai ${trial}`).toBe(total);
    }
  });

  test("une cuve pleine ne tient pas le réseau éveillé, mais laisse passer l'eau vers plus bas", () => {
    // A et C hautes à un seizième près, B basse et pleine : rien à faire.
    const resting = [tank(9, 5, 437), tank(9, 2, 288), tank(9, 5, 438)];
    expect(pressure(resting, [pipe(0, 1), pipe(0, 2, 32)]).net).toEqual([0, 0, 0]);
    // D au-dessus de B mais sous A : B, pleine, transmet et garde son eau.
    const through = [tank(9, 5, 400), tank(9, 2, 288), tank(9, 5, 324)];
    const { net } = pressure(through, [pipe(0, 1), pipe(1, 2)]);
    expect(net[0]).toBeLessThan(0);
    expect(net[1]).toBe(0);
    expect(net[2]).toBeGreaterThan(0);
  });

  test("rien ne passe sous le bas de l'ouverture, ni d'une cuve à sec", () => {
    const vessels = [tank(9, 5, 9 * 40), tank(9, 5)];
    run(vessels, [pipe(0, 1, 32)]);
    expect(vessels.map((v) => v.volume)).toEqual([9 * 32, 9 * 8]);
    expect(pressure([tank(9, 5), tank(9, 5, 90)], [{ ...pipe(0, 1), fromB: false }]).net).toEqual([0, 0]);
  });

  test("une source dans la première : la deuxième puis la troisième se remplissent, et toutes finissent pleines sans baisser", () => {
    const vessels = [tank(9, 5, 0, 96), tank(9, 5), tank(9, 5)];
    const history = run(vessels, [pipe(0, 1), pipe(1, 2)]);
    expect(vessels.map((v) => v.volume)).toEqual([720, 720, 720]);
    const full = [0, 1, 2].map((i) => history.findIndex((volumes) => volumes[i] === 720));
    expect(full).toEqual([...full].sort((a, b) => a - b));
    for (let beat = 1; beat < history.length; beat++) history[beat]!.forEach((volume, i) => expect(volume, `battement ${beat}, cuve ${i}`).toBeGreaterThanOrEqual(history[beat - 1]![i]!));
  });

  test("une cuve pleine a une pression au-dessus de son bord, qui pousse le surplus plus loin", () => {
    const vessels = [tank(9, 2, 288, 96), tank(9, 8, 9 * 40)];
    const { net, heads } = pressure(vessels, [pipe(0, 1)]);
    expect(net).toEqual([-96, 96]);
    expect(heads[0]).toBeGreaterThan(vessels[0]!.limit);
    // Une cuve aux bords plus bas, pleine, en remplit une plus haute.
    run(vessels, [pipe(0, 1)]);
    expect(vessels[1]!.volume).toBe(capacity(vessels[1]!));
  });

  test("sans issue, la pression plafonne et le surplus disparaît", () => {
    const vessels = [tank(9, 2, 288, 96), tank(9, 2, 288)];
    const { net, heads } = pressure(vessels, [pipe(0, 1)]);
    expect(net).toEqual([0, 0]);
    expect(Math.max(...heads)).toBeLessThanOrEqual(vessels[0]!.max);
  });

  test("l'ordre des cuves et des ouvertures ne change rien", () => {
    const make = () => [tank(16, 5, 700, 96), tank(9, 5, 30), tank(25, 5), tank(9, 3, 100)];
    const pipes = [pipe(0, 1), pipe(1, 2, 16), pipe(0, 3, 0, LEAK_FLOW), pipe(3, 2)];
    const order = [2, 0, 3, 1];
    const forward = make();
    const shuffled = order.map((i) => make()[i]!);
    const moved = pipes.map((p) => ({ ...p, a: order.indexOf(p.a), b: order.indexOf(p.b) })).reverse();
    const [a, b] = [run(forward, pipes, 30), run(shuffled, moved, 30)];
    b.forEach((volumes, beat) => volumes.forEach((volume, i) => expect(Math.abs(volume - a[beat]![order[i]!]!), `battement ${beat}`).toBeLessThanOrEqual(1)));
  });

  test("quatre sources remplissent la voisine environ quatre fois plus vite qu'une", () => {
    const beats = (sources: number) => run([tank(196, 5, 0, 96 * sources), tank(196, 5)], [pipe(0, 1)]).findIndex((volumes) => volumes[1] === 196 * 80);
    const ratio = beats(1) / beats(4);
    expect(ratio).toBeGreaterThan(3.4);
    expect(ratio).toBeLessThan(4.6);
  });

  test("une sortie passe d'autant plus que l'eau est haute au-dessus, sans descendre sous son bas", () => {
    const single = (volume: number) => pressure([{ ...tank(9, 5, volume), drains: [{ g: HOLE_FLOW, sill: 16 }] }], []).drained[0]!;
    expect(single(9 * 64)).toBeGreaterThan(single(9 * 32));
    expect(single(9 * 16)).toBe(0);
    const vessels = [{ ...tank(9, 5, 9 * 40), drains: [{ g: HOLE_FLOW, sill: 32 }] }, tank(9, 5, 9 * 32)];
    const { net, drained } = pressure(vessels, [pipe(0, 1)]);
    expect(vessels[0]!.volume - drained[0]! + net[0]!).toBeGreaterThanOrEqual(9 * 32 - 1);
    expect(drained[0]).toBeLessThanOrEqual(9 * 8);
  });

  test("avec une source et une sortie : l'équilibre est à un bloc au-dessus, et il est signalé", () => {
    const vessel = { ...tank(9, 5, 0, 96), drains: [{ g: HOLE_FLOW, sill: 0 }] };
    let steady = false;
    for (let beat = 0; beat < 60 && !steady; beat++) {
      const result = pressure([vessel], []);
      steady = result.steady[0]!;
      if (!steady) vessel.volume = Math.floor(vessel.volume + 96 - result.drained[0]!);
    }
    expect(steady).toBe(true);
    expect(Math.abs(vessel.volume - 9 * 16)).toBeLessThanOrEqual(2);
  });

  test("une ouverture que l'eau n'atteint qu'en cours de battement ne crée rien", () => {
    const vessels = [tank(9, 5, 98, 96), tank(9, 5)];
    const { net } = pressure(vessels, [{ ...pipe(0, 1, 16), fromB: false }]);
    expect(net[1]).toBeGreaterThan(0);
    expect(net[0]! + net[1]!).toBe(0);
  });

  test("une longue chaîne : un calcul inachevé reprend au battement suivant, et le bout se remplit", () => {
    // Cuves pleines, ouvertures au niveau du bord : seule la pression, partie de la source, atteint la dernière, plus haute et vide.
    const vessels = Array.from({ length: 50 }, (_, i) => tank(9, i < 49 ? 2 : 8, i < 49 ? 288 : 0, i === 0 ? 96 : 0));
    const pipes = vessels.slice(1).map((_, i) => pipe(i, i + 1, 32));
    let beats = 0;
    const sweeps: number[] = [];
    for (; beats < 200 && vessels[49]!.volume < 9 * 64; beats++) {
      const result = pressure(vessels, pipes);
      sweeps.push(result.sweeps);
      expect(result.net.reduce((sum, n) => sum + n, 0)).toBe(0);
      vessels.forEach((v, i) => {
        v.volume = Math.min(capacity(v), v.volume + v.inflow + result.net[i]!);
        v.head = result.heads[i];
      });
    }
    expect(vessels[49]!.volume).toBeGreaterThanOrEqual(9 * 64);
  });

  test("un long réseau percé au bout : les pressions se calculent sur plusieurs battements, puis ne bougent plus", () => {
    const vessels = Array.from({ length: 50 }, (_, i) => tank(9, 2, 288, i === 0 ? 96 : 0));
    vessels[49] = { ...vessels[49]!, drains: [{ g: HOLE_FLOW, sill: 16 }] };
    const pipes = vessels.slice(1).map((_, i) => pipe(i, i + 1));
    let result = pressure(vessels, pipes);
    let beats = 1;
    for (; beats < 100 && result.sweeps >= 200; beats++) {
      vessels.forEach((v, i) => (v.head = result.heads[i]));
      result = pressure(vessels, pipes);
    }
    expect(result.sweeps).toBeLessThan(200);
  });

  test("une cuve jamais pleine d'un réseau qui se remplit ne baisse pas ; pleine auparavant, elle rend son eau", () => {
    const vessels = (mayFall: boolean) => [{ ...tank(9, 5, 400, 96), mayFall }, tank(9, 5), tank(9, 5)];
    const pipes = [pipe(0, 1), pipe(0, 2)];
    const held = pressure(vessels(false), pipes).net;
    expect(held).toEqual([-96, 48, 48]);
    expect(pressure(vessels(true), pipes).net[0]).toBeLessThan(-96);
  });

  test("des ouvertures semblables entre deux cuves comptent comme une seule de leur débit total", () => {
    const vessels = () => [tank(9, 5, 400), tank(9, 5)];
    const three = pressure(vessels(), [pipe(0, 1), pipe(0, 1), pipe(0, 1, 0, LEAK_FLOW)]);
    const one = pressure(vessels(), [pipe(0, 1, 0, 2 * HOLE_FLOW + LEAK_FLOW)]);
    expect(three.net).toEqual(one.net);
    expect(three.sweeps).toBe(one.sweeps);
    expect(three.flows).toHaveLength(3);
    expect(three.flows[0]).toBeCloseTo(three.flows[1]!, 9);
    expect(three.flows.reduce((a, b) => a + b, 0)).toBeCloseTo(one.flows[0]!, 9);
  });

  test("une cuve sans case libre (que des sources) reste définie et pousse sa source plus loin", () => {
    const sources: Vessel = { layers: new Map(), volume: 0, limit: 80, max: 336, inflow: 96 };
    const { net, heads, flows } = pressure([sources, tank(9, 5)], [pipe(0, 1)]);
    for (const value of [...net, ...heads, ...flows]) expect(Number.isFinite(value)).toBe(true);
    expect(net[1]).toBeGreaterThan(0);
    expect(net[0]! + net[1]!).toBe(0);
  });
});
