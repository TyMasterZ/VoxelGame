// Ajoute la favicon à graphify-out/graph.html. Le fichier est régénéré par graphify : relancer après chaque mise à jour.
import { readFileSync, writeFileSync } from "node:fs";

const file = new URL("../graphify-out/graph.html", import.meta.url);
// Trois nœuds reliés, intégrés à la page (elle s'ouvre directement depuis le disque).
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path stroke="#8a93a6" stroke-width="5" d="M32 14 13 48H51Z" fill="none"/><circle cx="32" cy="14" r="12" fill="#6cbf43"/><circle cx="13" cy="48" r="12" fill="#4e9bd6"/><circle cx="51" cy="48" r="12" fill="#f0a030"/></svg>`;
const link = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(svg)}">`;

const html = readFileSync(file, "utf8");
if (html.includes('rel="icon"')) {
  console.log("Favicon déjà présente.");
} else {
  if (!html.includes("</title>")) throw new Error("Balise </title> introuvable dans graph.html");
  writeFileSync(file, html.replace("</title>", () => `</title>\n${link}`));
  console.log("Favicon ajoutée à graphify-out/graph.html.");
}
