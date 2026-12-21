import { describe, expect, test } from "vitest";
import { contentHash, normalizeFiles, parseColor, parseModPackage } from "../src/modding/package";
import { resolveOrder } from "../src/modding/order";
import type { ModPackage } from "../src/modding/package";

const manifest = (o: Record<string, unknown> = {}) =>
  JSON.stringify({ id: "rubis", name: "Rubis", version: "1.0.0", apiVersion: 1, ...o });

const files = (entries: Record<string, string>) => new Map(Object.entries(entries));

const ok = (entries: Record<string, string>): ModPackage => {
  const r = parseModPackage(files(entries));
  if (!r.ok) throw new Error(r.error);
  return r.pkg;
};
const err = (entries: Record<string, string>) => {
  const r = parseModPackage(files(entries));
  if (r.ok) throw new Error("devrait échouer");
  return r.error;
};

describe("parseModPackage", () => {
  test("mod minimal et mod complet", () => {
    const p = ok({ "mod.json": manifest() });
    expect(p.manifest).toMatchObject({ id: "rubis", dependencies: [] });
    expect(p.blocks).toEqual([]);
    expect(p.mainSource).toBeNull();

    const full = ok({
      "mod.json": manifest({ dependencies: ["autre"] }),
      "blocks.json": JSON.stringify({ blocks: [{ name: "ruby", top: "#aa2233", side: 0x221100 }] }),
      "worldgen.json": JSON.stringify({ ores: [{ block: "ruby", minY: 2, maxY: 20, chance: 0.01 }] }),
      "main.js": "export default function init() {}",
    });
    expect(full.blocks[0]).toEqual({ name: "ruby", solid: true, transparent: false, top: 0xaa2233, side: 0x221100, bottom: 0x221100 });
    expect(full.ores).toHaveLength(1);
    expect(full.mainSource).toContain("init");
  });

  test.each([
    ["sans mod.json", {}, "mod.json introuvable"],
    ["JSON invalide", { "mod.json": "{pas du json" }, "JSON invalide"],
    ["id invalide", { "mod.json": manifest({ id: "Mauvais Id" }) }, '"id"'],
    ["id réservé", { "mod.json": manifest({ id: "base" }) }, "réservé"],
    ["version invalide", { "mod.json": manifest({ version: "v1" }) }, "version"],
    ["mauvaise API", { "mod.json": manifest({ apiVersion: 2 }) }, "API 2"],
    ["dépendance invalide", { "mod.json": manifest({ dependencies: [3] }) }, "dependencies"],
    ["auto-dépendance", { "mod.json": manifest({ dependencies: ["rubis"] }) }, "lui-même"],
    ["nom de bloc invalide", { "mod.json": manifest(), "blocks.json": JSON.stringify({ blocks: [{ name: "Ruby!", top: "#fff000" }] }) }, "nom de bloc"],
    ["couleur manquante", { "mod.json": manifest(), "blocks.json": JSON.stringify({ blocks: [{ name: "ruby" }] }) }, "couleur"],
    ["bloc en double", { "mod.json": manifest(), "blocks.json": JSON.stringify({ blocks: [{ name: "a", top: 1 }, { name: "a", top: 2 }] }) }, "en double"],
    ["booléen invalide", { "mod.json": manifest(), "blocks.json": JSON.stringify({ blocks: [{ name: "a", top: 1, solid: "oui" }] }) }, "booléen"],
    ["minerai inconnu", { "mod.json": manifest(), "worldgen.json": JSON.stringify({ ores: [{ block: "fantome", minY: 1, maxY: 5, chance: 0.1 }] }) }, "n'est pas défini"],
    ["plage invalide", { "mod.json": manifest(), "blocks.json": JSON.stringify({ blocks: [{ name: "a", top: 1 }] }), "worldgen.json": JSON.stringify({ ores: [{ block: "a", minY: 9, maxY: 5, chance: 0.1 }] }) }, "minY"],
    ["chance trop forte", { "mod.json": manifest(), "blocks.json": JSON.stringify({ blocks: [{ name: "a", top: 1 }] }), "worldgen.json": JSON.stringify({ ores: [{ block: "a", minY: 1, maxY: 5, chance: 0.9 }] }) }, "chance"],
    ["script trop gros", { "mod.json": manifest(), "main.js": "x".repeat(300 * 1024) }, "dépasse"],
  ])("rejette : %s", (_label, entries, fragment) => {
    expect(err(entries as Record<string, string>)).toContain(fragment);
  });

  test("ne lève jamais, même sur des entrées absurdes", () => {
    for (const mod of ["null", "[]", "42", '"x"', "{}", '{"id":[]}', '{"__proto__":{"id":"x"}}']) {
      const r = parseModPackage(files({ "mod.json": mod }));
      expect(r.ok).toBe(false);
    }
  });

  test("empreinte : stable, sensible au contenu, indépendante de l'ordre d'insertion", () => {
    const a = ok({ "mod.json": manifest(), "main.js": "a" });
    const b = ok({ "main.js": "a", "mod.json": manifest() });
    const c = ok({ "mod.json": manifest(), "main.js": "b" });
    expect(a.hash).toBe(b.hash);
    expect(a.hash).not.toBe(c.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(contentHash("")).toBe(contentHash(""));
  });
});

describe("normalizeFiles", () => {
  test("retire le dossier racine et ignore les fichiers inconnus", () => {
    const m = normalizeFiles(files({ "monmod/mod.json": "1", "monmod/main.js": "2", "monmod/README.md": "x", "monmod/img/a.png": "y", "autre/blocks.json": "z" }));
    expect([...m.keys()].sort()).toEqual(["main.js", "mod.json"]);
  });

  test("accepte les chemins Windows et un mod à la racine", () => {
    expect([...normalizeFiles(files({ "mod.json": "1" })).keys()]).toEqual(["mod.json"]);
    expect([...normalizeFiles(files({ "a\\mod.json": "1", "a\\blocks.json": "2" })).keys()].sort()).toEqual(["blocks.json", "mod.json"]);
    expect(normalizeFiles(files({ "a/blocks.json": "2" })).size).toBe(0);
  });
});

describe("parseColor", () => {
  test("formats acceptés et refusés", () => {
    expect(parseColor("#ff0000")).toBe(0xff0000);
    expect(parseColor("00ff00")).toBe(0x00ff00);
    expect(parseColor(0x123456)).toBe(0x123456);
    for (const bad of ["#fff", "red", -1, 0x1000000, 1.5, null, undefined, {}]) expect(parseColor(bad)).toBeNull();
  });
});

describe("resolveOrder", () => {
  const pkg = (id: string, deps: string[] = []) =>
    ok({ "mod.json": manifest({ id, dependencies: deps }) });

  test("dépendances d'abord, ordre déterministe", () => {
    const { order, errors } = resolveOrder([pkg("zeta", ["alpha"]), pkg("alpha"), pkg("milieu", ["alpha"]), pkg("beta")]);
    expect(order.map((p) => p.manifest.id)).toEqual(["alpha", "beta", "milieu", "zeta"]);
    expect(errors.size).toBe(0);
    const again = resolveOrder([pkg("beta"), pkg("milieu", ["alpha"]), pkg("alpha"), pkg("zeta", ["alpha"])]);
    expect(again.order.map((p) => p.manifest.id)).toEqual(order.map((p) => p.manifest.id));
  });

  test("dépendance manquante : écarte le mod et ceux qui en dépendent, pas les autres", () => {
    const { order, errors } = resolveOrder([pkg("aa", ["absent"]), pkg("bb", ["aa"]), pkg("cc")]);
    expect(order.map((p) => p.manifest.id)).toEqual(["cc"]);
    expect(errors.get("aa")).toContain("absent");
    expect(errors.get("bb")).toContain("aa");
  });

  test("cycle détecté sans bloquer les mods sains", () => {
    const { order, errors } = resolveOrder([pkg("aa", ["bb"]), pkg("bb", ["aa"]), pkg("cc")]);
    expect(order.map((p) => p.manifest.id)).toEqual(["cc"]);
    expect(errors.get("aa")).toContain("circulaires");
    expect(errors.get("bb")).toContain("circulaires");
  });

  test("id en double : le premier est gardé", () => {
    const { order, errors } = resolveOrder([pkg("aa"), pkg("aa")]);
    expect(order).toHaveLength(1);
    expect(errors.get("aa")).toContain("double");
  });
});

describe("fluids.json", () => {
  const fluids = (list: unknown[]) => JSON.stringify({ fluids: list });
  test("fluide valide, valeurs par défaut", () => {
    const p = ok({ "mod.json": manifest(), "fluids.json": fluids([{ name: "acide", color: "#33ff44" }, { name: "boue", color: "#553311", alpha: 1, viscosity: 8, hot: false }]) });
    expect(p.fluids).toEqual([
      { name: "acide", color: 0x33ff44, alpha: 0.6, viscosity: 1, hot: false },
      { name: "boue", color: 0x553311, alpha: 1, viscosity: 8, hot: false },
    ]);
    expect(p.hash).not.toBe(ok({ "mod.json": manifest() }).hash);
  });

  test.each([
    ["sans couleur", [{ name: "a" }], "color"],
    ["nom invalide", [{ name: "A-b", color: "#fff000" }], "nom de fluide"],
    ["doublon", [{ name: "a", color: "#fff000" }, { name: "a", color: "#fff000" }], "en double"],
    ["viscosité 0", [{ name: "a", color: "#fff000", viscosity: 0 }], "viscosity"],
    ["viscosité décimale", [{ name: "a", color: "#fff000", viscosity: 1.5 }], "viscosity"],
    ["opacité nulle", [{ name: "a", color: "#fff000", alpha: 0 }], "alpha"],
  ])("refusé : %s", (_n, list, msg) => {
    expect(err({ "mod.json": manifest(), "fluids.json": fluids(list as unknown[]) })).toContain(msg);
  });

  test("le nom de la source est réservé aussi", () => {
    expect(err({ "mod.json": manifest(), "blocks.json": JSON.stringify({ blocks: [{ name: "acide_source", top: 1 }] }), "fluids.json": fluids([{ name: "acide", color: "#33ff44" }]) })).toContain("réservé");
  });

  test("un bloc du mod ne peut pas prendre le nom d'un niveau de fluide", () => {
    expect(err({ "mod.json": manifest(), "blocks.json": JSON.stringify({ blocks: [{ name: "acide_3", top: 1 }] }), "fluids.json": fluids([{ name: "acide", color: "#33ff44" }]) })).toContain("réservé");
  });
});
