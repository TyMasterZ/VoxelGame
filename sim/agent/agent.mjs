// Agent d'un joueur : sert le build du jeu, pilote un Chromium headless et expose une petite
// API HTTP locale (127.0.0.1:8090) utilisée via `docker exec` (cli.mjs).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = "/app";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".map": "application/json", ".svg": "image/svg+xml" };

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const file = path.join(ROOT, path.normalize(url.pathname === "/" ? "/index.html" : url.pathname));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  })
  .listen(8080, "127.0.0.1");

const browser = await chromium.launch({
  args: [
    // Sans cela Chromium masque les adresses locales derrière des noms mDNS, non résolubles ici.
    "--disable-features=WebRtcHideLocalIpsWithMdns",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
  ],
});
const context = await browser.newContext();
let page = null;
let logs = [];

async function openPage(url) {
  if (page) await page.close().catch(() => {});
  logs = [];
  page = await context.newPage();
  await page.setViewportSize({ width: 640, height: 360 });
  page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
  await page.goto(url);
}

const handlers = {
  async open({ query = "" }) {
    await openPage(`http://127.0.0.1:8080/${query}`);
    return "ok";
  },
  async eval({ expr }) {
    return await page.evaluate(`(${expr})`);
  },
  async screenshot({ file }) {
    await page.screenshot({ path: `/out/${file}` });
    return file;
  },
  async logs() {
    return logs.slice(-200);
  },
};

http
  .createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    try {
      const h = handlers[req.url.slice(1)];
      if (!h) throw new Error(`commande inconnue : ${req.url}`);
      const result = await h(body ? JSON.parse(body) : {});
      res.writeHead(200).end(JSON.stringify({ ok: true, result: result ?? null }));
    } catch (e) {
      res.writeHead(200).end(JSON.stringify({ ok: false, error: String(e?.message ?? e) }));
    }
  })
  .listen(8090, "127.0.0.1", () => console.log("agent prêt"));
