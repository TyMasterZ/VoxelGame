// Client de l'agent : `node cli.mjs <commande>` avec le JSON de la requête sur stdin.
import http from "node:http";
let body = "";
for await (const c of process.stdin) body += c;
const req = http.request({ host: "127.0.0.1", port: 8090, path: `/${process.argv[2]}`, method: "POST" }, (res) => {
  let out = "";
  res.on("data", (d) => (out += d));
  res.on("end", () => process.stdout.write(out));
});
req.on("error", (e) => process.stdout.write(JSON.stringify({ ok: false, error: e.message })));
req.end(body);
