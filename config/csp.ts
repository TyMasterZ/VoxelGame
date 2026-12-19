/**
 * Politique de sécurité du contenu (CSP) du build.
 *
 * But principal : un mod scripté tourne dans un Worker créé depuis un blob, qui hérite de cette
 * politique. `script-src` sans http(s): interdit donc `import("https://…")` (et eval / new Function) ;
 * `connect-src` limite le réseau au serveur de signalisation PeerJS. Les connexions WebRTC entre
 * joueurs ne sont pas concernées par la CSP.
 */
export interface CspEnv {
  VITE_PEER_HOST?: string;
  VITE_PEER_PORT?: string;
  VITE_PEER_SECURE?: string;
}

const HOST_RE = /^[a-z0-9.-]+$/i;

/** Sources `connect-src` du serveur de signalisation (http et ws, avec le port PeerJS par défaut 443). */
export function signalingSources(env: CspEnv): string[] {
  const host = env.VITE_PEER_HOST?.trim() || "0.peerjs.com";
  if (!HOST_RE.test(host)) throw new Error(`VITE_PEER_HOST invalide pour la CSP : « ${host} »`);
  const port = env.VITE_PEER_PORT ? Number(env.VITE_PEER_PORT) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`VITE_PEER_PORT invalide pour la CSP : « ${env.VITE_PEER_PORT} »`);
  const secure = env.VITE_PEER_SECURE === undefined || env.VITE_PEER_SECURE === "" ? undefined : env.VITE_PEER_SECURE === "true";
  const schemes = secure === undefined ? ["https", "wss", "http", "ws"] : secure ? ["https", "wss"] : ["http", "ws"];
  return schemes.map((s) => `${s}://${host}:${port}`);
}

export function buildCsp(env: CspEnv = {}): string {
  const directives: [string, string[]][] = [
    ["default-src", ["'none'"]],
    ["script-src", ["'self'", "blob:"]],
    ["worker-src", ["blob:"]],
    ["connect-src", ["'self'", ...signalingSources(env)]],
    ["img-src", ["'self'", "data:", "blob:"]],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["base-uri", ["'none'"]],
    ["form-action", ["'none'"]],
    ["object-src", ["'none'"]],
  ];
  return directives.map(([name, values]) => `${name} ${values.join(" ")}`).join("; ");
}
