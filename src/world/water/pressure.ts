/**
 * Pression : des cuves reliées se comportent comme des vases communicants. Une case d'ouverture passe `g × (hauteur amont − max(hauteur aval,
 * bas de la case))`. La hauteur d'une cuve est celle de son eau ; pleine, sa surface est nulle et sa hauteur devient une pression au-dessus du bord,
 * qui pousse le surplus de proche en proche. Une sortie vers le dehors suit la même loi : `g × (hauteur − bas de la sortie)`, sans prendre plus que
 * l'eau au-dessus. Tout le réseau se calcule d'un coup (hauteurs de fin de battement), puis ce qui passe entre cuves est arrondi en
 * seizièmes entiers, retirés d'un côté et ajoutés de l'autre : rien ne se crée ni ne se perd entre cuves. Aucune notion de bloc ici.
 * Hauteurs en seizièmes depuis y = 0, volumes en seizièmes d'un bloc.
 */

/** Débit d'une case d'ouverture ou de sortie, par seizième d'écart de hauteur : un bloc d'écart donne 96/16 par un trou, 32/16 à travers un bloc naturel. */
export const HOLE_FLOW = 6;
export const LEAK_FLOW = 2;
/** Passes au plus sur le réseau, et précision des hauteurs : un calcul inachevé reprend au battement suivant des pressions atteintes (`head`). */
const SWEEPS = 200;
const PRECISION = 1e-4;
/** Coût d'une cuve résolue pendant une passe, en cases lues (voir `SLICE` dans `pool.ts`). */
const SOLVE_COST = 16;

/** Sortie vers le dehors : son débit par seizième d'eau au-dessus de son bas. */
export interface Drain {
  g: number;
  sill: number;
}

export interface Vessel {
  /** Cases libres par couche : y → nombre. */
  layers: ReadonlyMap<number, number>;
  volume: number;
  /** Hauteur que l'eau ne dépasse pas, et pression au plus. */
  limit: number;
  max: number;
  /** Ce que la cuve reçoit du dehors pendant le battement. */
  inflow: number;
  drains?: readonly Drain[] | undefined;
  /** Pression du battement précédent, d'où repartir. */
  head?: number | undefined;
  /** Battements que ce calcul couvre (1 par défaut) : apport et débits sont déjà multipliés d'autant. */
  beats?: number;
  /** Peut rendre son eau. Sinon, dans un réseau qui se remplit, elle ne baisse pas. */
  mayFall?: boolean | undefined;
}

export interface Pipe {
  a: number;
  b: number;
  g: number;
  /** Bas de l'ouverture : rien ne passe en dessous. */
  sill: number;
  /** Vrai si l'eau de ce côté peut entrer dans l'ouverture. */
  fromA: boolean;
  fromB: boolean;
}

export interface Pressure {
  /** Seizièmes que chaque cuve reçoit (positif) ou donne (négatif) par ses ouvertures ; leur somme est nulle. */
  net: number[];
  /** Débit de chaque ouverture, positif de `a` vers `b`. */
  flows: number[];
  /** Ce que chaque cuve perd dehors, au total et par sortie. */
  drained: number[];
  exits: number[][];
  heads: number[];
  /** Cuve d'un réseau qu'un apport remplit. */
  filling: boolean[];
  /** Cuve d'un réseau où la sortie égale l'apport, à moins d'un seizième par battement près : plus rien n'a à bouger. */
  steady: boolean[];
  /** Passes faites, pour mesurer le coût. */
  sweeps: number;
}

export function volumeAt(layers: ReadonlyMap<number, number>, height: number): number {
  let sum = 0;
  for (const [y, count] of layers) sum += count * Math.max(0, Math.min(16, height - 16 * y));
  return sum;
}

/** Hauteurs cumulées des seizièmes d'eau d'une cuve, rempli de bas en haut : plus elle est basse, mieux l'eau est posée. */
function energy(layers: ReadonlyMap<number, number>, volume: number): number {
  let sum = 0;
  let left = volume;
  for (const y of [...layers.keys()].sort((a, b) => a - b)) {
    const count = layers.get(y)!;
    const n = Math.min(left, 16 * count);
    sum += n * (16 * y + n / (2 * count));
    left -= n;
  }
  return sum;
}

/** Ce que l'ouverture passe de la hauteur `from` à la hauteur `to`. */
function flow(pipe: Pipe, from: number, to: number, out: boolean, into: boolean): number {
  if (from > to ? !out : !into) return 0;
  return pipe.g * (Math.max(from, pipe.sill) - Math.max(to, pipe.sill));
}

/** Plus petite hauteur où `f`, croissante et linéaire entre deux points de `at`, atteint 0 ; le dernier point s'il n'y en a pas. */
function root(f: (height: number) => number, at: number[]): number {
  at.sort((a, b) => a - b);
  let low = 0;
  let high = at.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (f(at[mid]!) >= -1e-9) high = mid;
    else low = mid + 1;
  }
  const h = at[low]!;
  const value = f(h);
  if (low === 0 || value < -1e-9) return h;
  const before = at[low - 1]!;
  const under = f(before);
  return value - under > 1e-9 ? before + ((h - before) * -under) / (value - under) : h;
}

export function pressure(vessels: readonly Vessel[], openings: readonly Pipe[]): Pressure {
  const work = pressureSteps(vessels, openings);
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

/** Le même calcul, qui rend la main après chaque passe avec son coût. */
export function* pressureSteps(vessels: readonly Vessel[], openings: readonly Pipe[]): Generator<number, Pressure> {
  // Les ouvertures semblables entre deux cuves se comportent comme une seule, de leur débit total.
  const merged = new Map<string, Pipe>();
  const keys = openings.map((p) => `${p.a},${p.b},${p.sill},${p.fromA},${p.fromB}`);
  openings.forEach((p, i) => {
    const known = merged.get(keys[i]!);
    if (known) known.g += p.g;
    else merged.set(keys[i]!, { ...p });
  });
  const pipes = [...merged.values()];
  const around: [Pipe, number][][] = vessels.map(() => []);
  for (const pipe of pipes) {
    around[pipe.a]!.push([pipe, pipe.b]);
    around[pipe.b]!.push([pipe, pipe.a]);
  }
  const out = (i: number, pipe: Pipe, h: number, other: number): number =>
    pipe.a === i ? flow(pipe, h, other, pipe.fromA, pipe.fromB) : flow(pipe, h, other, pipe.fromB, pipe.fromA);
  const edges = vessels.map((v) => [...v.layers.keys()].flatMap((y) => [16 * y, 16 * y + 16]));
  // Sans case libre (que des sources), une cuve est pleine jusqu'à sa hauteur permise.
  const surface = vessels.map((v, i) => (v.layers.size === 0 ? v.limit : root((h) => volumeAt(v.layers, h) - v.volume, [...edges[i]!])));
  // Une échancrure ouverte après coup laisse de l'eau au-dessus de la hauteur permise : elle reste comptée, et peut partir.
  const limits = vessels.map((v, i) => Math.max(v.limit, surface[i]!));
  const stored = (i: number, h: number): number => volumeAt(vessels[i]!.layers, Math.min(h, limits[i]!));
  const points = vessels.map((v, i) => [...edges[i]!, limits[i]!, v.max, ...around[i]!.map(([p]) => p.sill)]);
  vessels.forEach((v, i) => {
    for (const drain of v.drains ?? []) points[i]!.push(drain.sill);
  });
  /** Cases libres à la surface. */
  const area = vessels.map((v, i) => v.layers.get(Math.ceil(surface[i]! / 16) - 1) ?? v.layers.get(Math.floor(surface[i]! / 16)) ?? 1);

  /** Ce que la sortie passe à la hauteur `h` : jamais plus que l'eau au-dessus de son bas. */
  const exit = (i: number, drain: Drain, h: number): number =>
    Math.max(0, Math.min(drain.g * (h - drain.sill), vessels[i]!.volume + vessels[i]!.inflow - stored(i, drain.sill)));
  const drained = (i: number, h: number): number => (vessels[i]!.drains ?? []).reduce((sum, drain) => sum + exit(i, drain, h), 0);
  /** Réunit les bouts des ouvertures `linked` ; renvoie le représentant de chaque cuve. */
  const groups = (linked: (p: Pipe, n: number) => boolean): ((i: number) => number) => {
    const group = vessels.map((_, i) => i);
    const find = (i: number): number => (group[i] === i ? i : (group[i] = find(group[i]!)));
    pipes.forEach((p, n) => {
      if (linked(p, n)) group[find(p.a)] = find(p.b);
    });
    return find;
  };
  /** Ajoute à `from` les cuves que l'eau des siennes peut atteindre pendant le battement. */
  const spread = (from: Set<number>): Set<number> => {
    // Un `Set` visite aussi ce qu'on lui ajoute pendant le parcours.
    for (const i of from) for (const [p, other] of around[i]!) if (p.a === i ? p.fromA : p.fromB) from.add(other);
    return from;
  };
  const wet = (p: Pipe): boolean => (p.fromA && surface[p.a]! > p.sill) || (p.fromB && surface[p.b]! > p.sill);
  const before = groups(wet);
  /** Cuves qu'un apport ou une perte dehors tient en mouvement, et tout ce que leur réseau peut atteindre : il se calcule d'un bloc. */
  const driven = vessels.flatMap((v, i) => (v.inflow !== 0 || drained(i, surface[i]!) > 0 ? [i] : []));
  const moving = new Set(driven.map(before));
  const busy = spread(new Set(vessels.flatMap((_, i) => (moving.has(before(i)) ? [i] : []))));
  // Sans eux, le repos se juge paire par paire : au repos dès qu'un seizième déplacé ferait passer l'une au-dessus de l'autre, sans quoi des
  // miettes circulent sans fin. Une cuve pleine ne reçoit rien : elle ne fait que transmettre, et ne réveille personne à elle seule.
  const full = vessels.map((v, i) => v.volume >= stored(i, limits[i]!));
  const uneven = (high: number, low: number, sill: number): boolean => {
    const gap = surface[high]! - Math.max(surface[low]!, sill);
    return surface[high]! > sill && gap >= 1 / area[high]! + (surface[low]! >= sill ? 1 / area[low]! : 0) - 1e-9;
  };
  const hub = groups((p) => full[p.a]! && full[p.b]! && wet(p));
  /** Par groupe de cuves pleines : ce qui peut y pousser et ce qui peut en recevoir, avec le bas de l'ouverture et son numéro. */
  type Port = [vessel: number, sill: number, pipe: number];
  const hubs = new Map<number, { give: Port[]; take: Port[] }>();
  const portsOf = (i: number): { give: Port[]; take: Port[] } => {
    let ports = hubs.get(hub(i));
    if (!ports) hubs.set(hub(i), (ports = { give: [], take: [] }));
    return ports;
  };
  full.forEach((is, i) => {
    if (is) portsOf(i).give.push([i, -Infinity, -1]);
  });
  const marked = new Set<number>();
  /** Paires de cuves qui ne sont pas au repos, de la plus haute vers la plus basse. */
  const pairs: [high: number, low: number, gap: number][] = [];
  const check = (high: number, low: number, sill: number): boolean => {
    if (!uneven(high, low, sill)) return false;
    pairs.push([high, low, surface[high]! - Math.max(surface[low]!, sill)]);
    return true;
  };
  pipes.forEach((p, n) => {
    if (!full[p.a] && !full[p.b]) {
      if ((p.fromA && check(p.a, p.b, p.sill)) || (p.fromB && check(p.b, p.a, p.sill))) marked.add(n);
    } else if (!full[p.a] || !full[p.b]) {
      const [inside, outside] = full[p.a] ? [p.a, p.b] : [p.b, p.a];
      if (outside === p.a ? p.fromA : p.fromB) portsOf(inside).give.push([outside, p.sill, n]);
      if (inside === p.a ? p.fromA : p.fromB) portsOf(inside).take.push([outside, p.sill, n]);
    }
  });
  const passing = new Set<number>();
  for (const [group, { give, take }] of hubs) {
    for (const [low, sill, n] of take) {
      for (const [high, from, m] of give) {
        if (high === low || !check(high, low, Math.max(sill, from))) continue;
        marked.add(n);
        if (m >= 0) marked.add(m);
        passing.add(group);
      }
    }
  }
  pipes.forEach((p, n) => {
    if (full[p.a] && full[p.b] && passing.has(hub(p.a))) marked.add(n);
  });
  /** Ouvertures par où l'eau passe à ce battement, par cuve. */
  const live = pipes.map((p, n) => marked.has(n) || busy.has(p.a) || busy.has(p.b));
  const used = new Set(pipes.filter((_, n) => live[n]));
  const linked = around.map((list) => list.filter(([p]) => used.has(p)));
  const active = new Set(busy);
  pipes.forEach((p, n) => {
    if (live[n]) active.add(p.a).add(p.b);
  });
  const fed = spread(new Set(driven));

  // Pleine et alimentée, elle repart de la pression atteinte : un long réseau se calcule en plusieurs battements.
  const heads = vessels.map((v, i) => (fed.has(i) && v.volume >= stored(i, limits[i]!) ? Math.min(v.max, Math.max(surface[i]!, v.head ?? 0)) : surface[i]!));
  let sweeps = 0;
  for (let moved = true; moved && sweeps < SWEEPS; sweeps++) {
    moved = false;
    for (let n = 0; n < vessels.length; n++) {
      // Aller puis retour : une chaîne se règle deux fois plus vite.
      const i = sweeps % 2 === 0 ? n : vessels.length - 1 - n;
      const v = vessels[i]!;
      if (!active.has(i) || (linked[i]!.length === 0 && !v.drains?.length)) continue;
      // La borne de `exit` n'entre pas dans la recherche : à la hauteur trouvée, elle est respectée d'elle-même.
      const balance = (h: number): number =>
        linked[i]!.reduce((sum, [pipe, other]) => sum + out(i, pipe, h, heads[other]!), (v.drains ?? []).reduce((sum, d) => sum + d.g * Math.max(0, h - d.sill), stored(i, h) - v.volume - v.inflow));
      const h = root(balance, [...new Set([...points[i]!, ...linked[i]!.map(([, other]) => heads[other]!)])].filter((p) => p <= v.max));
      if (Math.abs(h - heads[i]!) > PRECISION) moved = true;
      heads[i] = h;
    }
    yield active.size * SOLVE_COST;
  }

  const flows = pipes.map((p, n) => (live[n] ? flow(p, heads[p.a]!, heads[p.b]!, p.fromA, p.fromB) : 0));
  const share = vessels.map(() => 0);
  pipes.forEach((p, i) => {
    share[p.a]! -= flows[i]!;
    share[p.b]! += flows[i]!;
  });
  // L'arrondi se fait par réseau des débits trouvés, et non des cuves mouillées au départ : une ouverture peut être atteinte en cours de route.
  const find = groups((_, n) => Math.abs(flows[n]!) > 1e-9);
  const exits = vessels.map((v, i) => (v.drains ?? []).map((drain) => (active.has(i) ? exit(i, drain, heads[i]!) : 0)));
  const lost = exits.map((list) => list.reduce((sum, n) => sum + n, 0));
  // Jamais de clignotement : dans un réseau qu'un apport remplit, une cuve encore jamais pleine ne donne pas plus qu'elle ne reçoit. De la plus haute
  // à la plus basse, le sens des débits : ce qu'une cuve reçoit est connu avant ce qu'elle donne.
  const filling = new Set(vessels.flatMap((v, i) => (v.inflow > 0 ? [find(i)] : [])));
  for (const i of vessels.map((_, n) => n).sort((a, b) => heads[b]! - heads[a]! || a - b)) {
    const v = vessels[i]!;
    if (!filling.has(find(i)) || v.mayFall || v.volume >= stored(i, limits[i]!)) continue;
    const excess = -share[i]! - Math.max(0, v.inflow - lost[i]!);
    if (excess <= 1e-9) continue;
    const given = pipes.flatMap((p, n) => ((p.a === i && flows[n]! > 0) || (p.b === i && flows[n]! < 0) ? [n] : []));
    const factor = Math.max(0, 1 - excess / given.reduce((sum, n) => sum + Math.abs(flows[n]!), 0));
    for (const n of given) {
      const held = flows[n]! * (1 - factor);
      flows[n]! -= held;
      share[pipes[n]!.a]! += held;
      share[pipes[n]!.b]! -= held;
    }
  }
  const networks = new Map<number, number[]>();
  vessels.forEach((_, i) => {
    const members = networks.get(find(i));
    if (members) members.push(i);
    else networks.set(find(i), [i]);
  });
  const supplied = new Set(driven.filter((i) => vessels[i]!.inflow !== 0).map(find));
  const steady = vessels.map(() => false);
  for (const [group, members] of networks) {
    if (supplied.has(group)) {
      const beats = vessels[group]!.beats ?? 1;
      const gap = members.reduce((sum, i) => sum + vessels[i]!.inflow - lost[i]!, 0);
      const still = members.every((i) => Math.abs(vessels[i]!.inflow + share[i]! - lost[i]!) < beats);
      if (still && Math.abs(gap) < beats && members.some((i) => lost[i]! > 1e-6)) for (const i of members) steady[i] = true;
      continue;
    }
    // La fin d'un équilibre ou d'une vidange passe moins d'un seizième par battement : sans apport, il en passe un.
    const most = Math.max(...members.map((i) => Math.max(Math.abs(share[i]!), lost[i]!)));
    if (most <= 1e-6 || most >= 1) continue;
    for (const i of members) {
      share[i]! /= most;
      exits[i] = exits[i]!.map((n) => n / most);
      lost[i]! /= most;
    }
  }
  const room = (i: number, volume: number): number => stored(i, limits[i]!) - volume;
  const net = whole(vessels, share, lost, heads, networks, room);
  // Sans apport ni perte, seul passe ce qui fait descendre l'eau : l'arrondi en seizièmes entiers ne peut pas la faire aller et venir sans fin.
  for (const [group, members] of networks) {
    if (supplied.has(group) || members.some((i) => lost[i]! > 1e-6)) continue;
    const rise = (i: number, n: number): number => energy(vessels[i]!.layers, vessels[i]!.volume + n) - energy(vessels[i]!.layers, vessels[i]!.volume);
    if (members.every((i) => net[i] === 0) || members.reduce((sum, i) => sum + rise(i, net[i]!), 0) < -1e-9) continue;
    for (const i of members) net[i] = 0;
    // À défaut, un seizième de la paire la plus inégale qui le fait descendre.
    const pair = pairs
      .filter(([high, low]) => members.includes(high) && members.includes(low) && vessels[high]!.volume > 0 && rise(high, -1) + rise(low, 1) < -1e-9)
      .sort((a, b) => b[2] - a[2])[0];
    if (!pair) continue;
    net[pair[0]] = -1;
    net[pair[1]] = 1;
  }
  /** Débit par unité de `g` de chaque ouverture fusionnée. */
  const unit = new Map([...merged.keys()].map((key, i) => [key, flows[i]! / pipes[i]!.g]));
  return {
    net,
    flows: openings.map((p, i) => p.g * unit.get(keys[i]!)!),
    drained: lost,
    exits,
    heads,
    filling: vessels.map((_, i) => filling.has(find(i))),
    steady,
    sweeps,
  };
}

/**
 * Arrondit ce que chaque cuve reçoit, réseau par réseau, à somme nulle. Ce qui dépasserait la contenance d'une cuve (calcul pas fini) va d'abord
 * aux moins hautes qui ont de la place ; il ne reste en trop que si tout est plein, et il disparaît alors avec l'apport.
 */
function whole(vessels: readonly Vessel[], share: number[], lost: number[], heads: number[], groups: Map<number, number[]>, left: (i: number, volume: number) => number): number[] {
  const net = vessels.map(() => 0);
  for (const members of groups.values()) {
    const after = (i: number): number => vessels[i]!.volume + vessels[i]!.inflow - lost[i]! + share[i]!;
    const room = (i: number): number => left(i, after(i));
    const low = [...members].sort((a, b) => heads[a]! - heads[b]! || a - b);
    for (const i of members) {
      for (const j of low) {
        const excess = Math.min(-room(i), share[i]!);
        if (excess <= 1e-9) break;
        const given = Math.min(excess, Math.max(0, room(j)));
        share[i]! -= given;
        share[j]! += given;
      }
      for (const j of [...low].reverse()) {
        const short = Math.min(-after(i), -share[i]!);
        if (short <= 1e-9) break;
        const taken = Math.min(short, Math.max(0, after(j)));
        share[i]! += taken;
        share[j]! -= taken;
      }
    }
    for (const i of members) net[i] = Math.floor(share[i]! + 0.01);
    let rest = -members.reduce((sum, i) => sum + net[i]!, 0);
    // Les plus grosses fractions d'abord ; à égalité, la première cuve.
    for (const i of [...members].sort((a, b) => share[b]! - net[b]! - (share[a]! - net[a]!) || a - b)) {
      if (rest <= 0) break;
      net[i]!++;
      rest--;
    }
  }
  return net;
}
