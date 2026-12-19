import type { ModPackage } from "./package";

export interface OrderResult {
  /** Mods chargeables, dépendances d'abord (ordre déterministe : à égalité, par id). */
  order: ModPackage[];
  /** Mods écartés, avec la raison. */
  errors: Map<string, string>;
}

/** Résout l'ordre de chargement ; un mod à dépendance manquante ou cyclique est écarté sans bloquer les autres. */
export function resolveOrder(packages: ModPackage[]): OrderResult {
  const errors = new Map<string, string>();
  const byId = new Map<string, ModPackage>();
  for (const p of [...packages].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id))) {
    if (byId.has(p.manifest.id)) errors.set(p.manifest.id, "Id de mod en double");
    else byId.set(p.manifest.id, p);
  }

  // Écarte à répétition les mods dont une dépendance est absente ou déjà écartée.
  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, p] of byId) {
      const missing = p.manifest.dependencies.find((d) => !byId.has(d));
      if (missing !== undefined) {
        errors.set(id, `Dépendance manquante ou indisponible : ${missing}`);
        byId.delete(id);
        changed = true;
      }
    }
  }

  const order: ModPackage[] = [];
  const done = new Set<string>();
  const pending = new Map(byId);
  while (pending.size > 0) {
    const ready = [...pending.values()].filter((p) => p.manifest.dependencies.every((d) => done.has(d)));
    if (ready.length === 0) {
      for (const id of pending.keys()) errors.set(id, "Dépendances circulaires");
      break;
    }
    const next = ready[0]!; // pending est trié par id : choix déterministe
    order.push(next);
    done.add(next.manifest.id);
    pending.delete(next.manifest.id);
  }
  return { order, errors };
}
