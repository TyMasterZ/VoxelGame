import { describe, expect, test } from "vitest";
import { BUILTIN_COMMANDS, type CommandSpec } from "../src/commands";
import { CommandCompleter } from "../src/ui/commandCompleter";

const catalog = (): CommandSpec[] => [...BUILTIN_COMMANDS.filter((c) => !c.name.startsWith("tp") && c.name !== "fluide"), { name: "tp", help: "téléportation (mod)" }];
const make = () => new CommandCompleter(catalog);

describe("complétion : commandes", () => {
  test("« / » liste toutes les commandes, triées", () => {
    const v = make().view("/");
    expect(v.kind).toBe("command");
    expect(v.items.map((i) => i.label)).toEqual(["/help", "/setDayNightCycle", "/setDayTime", "/tp"]);
    expect(v.selected).toBe(-1);
  });

  test("le texte saisi filtre, sans tenir compte de la casse ; pas de liste hors « / »", () => {
    const c = make();
    expect(c.view("/SETD").items.map((i) => i.label)).toEqual(["/setDayNightCycle", "/setDayTime"]);
    expect(c.view("/zzz").items).toEqual([]);
    expect(c.view("bonjour").kind).toBe("none");
    expect(c.view("").kind).toBe("none");
  });

  test("Tab préremplit et parcourt les commandes, en boucle ; Maj+Tab à l'envers", () => {
    const c = make();
    expect(c.tab("/")).toBe("/help");
    expect(c.view("/help").selected).toBe(0);
    expect(c.tab("/help")).toBe("/setDayNightCycle");
    expect(c.tab("/setDayNightCycle")).toBe("/setDayTime");
    expect(c.tab("/setDayTime")).toBe("/tp");
    expect(c.tab("/tp")).toBe("/help");
    expect(c.tab("/help", true)).toBe("/tp");
  });

  test("la liste parcourue reste celle du texte tapé au départ", () => {
    const c = make();
    expect(c.tab("/set")).toBe("/setDayNightCycle");
    expect(c.view("/setDayNightCycle").items).toHaveLength(2);
    expect(c.tab("/setDayNightCycle")).toBe("/setDayTime");
    expect(c.tab("/setDayTime")).toBe("/setDayNightCycle");
  });

  test("rien à proposer : Tab ne change rien", () => {
    const c = make();
    expect(c.tab("/zzz")).toBeNull();
    expect(c.tab("bonjour")).toBeNull();
  });

  test("Espace valide la commande surlignée par Tab", () => {
    const c = make();
    c.tab("/");
    c.tab("/help");
    expect(c.space("/setDayNightCycle")).toBe("/setDayNightCycle "); // surlignée après deux Tab
    c.tab("/");
    c.tab("/help");
    c.tab("/setDayNightCycle"); // troisième Tab : setDayTime
    expect(c.space("/setDayTime")).toBe("/setDayTime ");
  });

  test("Espace sans Tab : complète seulement s'il n'y a qu'une correspondance", () => {
    const c = make();
    expect(c.space("/setDayT")).toBe("/setDayTime ");
    expect(c.space("/set")).toBeNull();
    expect(c.space("/setDayTime")).toBeNull(); // déjà entière : espace normal
    expect(c.space("/")).toBeNull();
    expect(c.space("bonjour")).toBeNull();
    expect(c.space("/setDayTime day")).toBeNull();
  });

  test("reset (le joueur tape) abandonne la session de Tab", () => {
    const c = make();
    c.tab("/");
    c.tab("/help");
    c.reset();
    expect(c.view("/he").selected).toBe(-1);
    expect(c.space("/he")).toBe("/help "); // une seule correspondance
  });
});

describe("complétion : arguments textuels", () => {
  test("après validation, la liste des arguments apparaît avec l'usage", () => {
    const c = make();
    const v = c.view("/setDayTime ");
    expect(v.kind).toBe("argument");
    expect(v.items.map((i) => i.label)).toEqual(["day", "night"]);
    expect(v.hint).toBe("/setDayTime <day|night|0-23>");
  });

  test("Tab préremplit l'argument ; Entrée enverrait la ligne telle quelle", () => {
    const c = make();
    expect(c.tab("/setDayTime ")).toBe("/setDayTime day");
    expect(c.view("/setDayTime day").selected).toBe(0);
    expect(c.tab("/setDayTime day")).toBe("/setDayTime night");
    expect(c.tab("/setDayTime night")).toBe("/setDayTime day");
    expect(c.tab("/setDayTime day", true)).toBe("/setDayTime night");
  });

  test("l'argument partiel filtre ; les valeurs numériques ne sont jamais proposées", () => {
    const c = make();
    expect(c.view("/setDayTime ni").items.map((i) => i.label)).toEqual(["night"]);
    expect(c.view("/setDayTime 1").items).toEqual([]);
    expect(c.view("/setDayTime 1").hint).toBe("/setDayTime <day|night|0-23>"); // l'indice reste
    expect(c.tab("/setDayTime 1")).toBeNull();
  });

  test("scénario complet : / → Tab → Espace → Tab", () => {
    const c = make();
    let text = "/";
    text = c.tab(text)!; // /help
    text = c.tab(text)!; // /setDayNightCycle
    text = c.tab(text)!; // /setDayTime
    expect(text).toBe("/setDayTime");
    text = c.space(text)!;
    expect(text).toBe("/setDayTime ");
    expect(c.view(text).kind).toBe("argument");
    text = c.tab(text)!;
    expect(text).toBe("/setDayTime day");
  });

  test("commande de mod sans argument : pas de liste, Tab inactif ; commande inconnue : rien", () => {
    const c = make();
    const v = c.view("/tp ");
    expect(v.kind).toBe("argument");
    expect(v.items).toEqual([]);
    expect(c.tab("/tp ")).toBeNull();
    expect(c.view("/inconnue ").kind).toBe("none");
    expect(c.view("/setDayTime day extra").kind).toBe("none");
  });

  test("on/off pour le cycle", () => {
    const c = make();
    expect(c.view("/setDayNightCycle ").items.map((i) => i.label)).toEqual(["on", "off"]);
    expect(c.tab("/setDayNightCycle ")).toBe("/setDayNightCycle on");
  });
});
