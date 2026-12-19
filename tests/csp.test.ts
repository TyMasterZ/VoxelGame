import { describe, expect, test } from "vitest";
import { buildCsp, signalingSources } from "../config/csp";

const directive = (csp: string, name: string): string[] => {
  const d = csp.split("; ").find((x) => x.startsWith(`${name} `));
  if (!d) throw new Error(`directive absente : ${name}`);
  return d.slice(name.length + 1).split(" ");
};

describe("CSP du build", () => {
  test("script-src : pas d'import distant, pas d'eval, pas de script en ligne", () => {
    for (const env of [{}, { VITE_PEER_HOST: "172.30.3.10", VITE_PEER_PORT: "9000", VITE_PEER_SECURE: "false" }, { VITE_PEER_HOST: "jeu.example.org", VITE_PEER_SECURE: "true" }]) {
      const csp = buildCsp(env);
      expect(directive(csp, "script-src")).toEqual(["'self'", "blob:"]);
      expect(directive(csp, "worker-src")).toEqual(["blob:"]);
      expect(directive(csp, "default-src")).toEqual(["'none'"]);
      expect(csp).not.toMatch(/unsafe-eval|https?:\/\/\*|\*/);
      expect(csp).not.toContain("unsafe-inline; script"); // style seulement
      expect(directive(csp, "object-src")).toEqual(["'none'"]);
      expect(directive(csp, "base-uri")).toEqual(["'none'"]);
    }
  });

  test("connect-src : le serveur de signalisation par défaut, ou celui configuré", () => {
    expect(directive(buildCsp({}), "connect-src")).toEqual(["'self'", "https://0.peerjs.com:443", "wss://0.peerjs.com:443", "http://0.peerjs.com:443", "ws://0.peerjs.com:443"]);
    expect(signalingSources({ VITE_PEER_HOST: "172.30.3.10", VITE_PEER_PORT: "9000", VITE_PEER_SECURE: "false" })).toEqual(["http://172.30.3.10:9000", "ws://172.30.3.10:9000"]);
    expect(signalingSources({ VITE_PEER_HOST: "jeu.example.org", VITE_PEER_PORT: "443", VITE_PEER_SECURE: "true" })).toEqual(["https://jeu.example.org:443", "wss://jeu.example.org:443"]);
  });

  test("une valeur d'environnement ne peut pas injecter de directive", () => {
    for (const host of ["evil.com; script-src *", "a b", "x'y", "https://evil.com", "evil.com/", "é.com"]) {
      expect(() => buildCsp({ VITE_PEER_HOST: host })).toThrow(/invalide/);
    }
    for (const port of ["0", "70000", "9000; x", "abc", "1.5"]) {
      expect(() => buildCsp({ VITE_PEER_HOST: "ok.com", VITE_PEER_PORT: port })).toThrow(/invalide/);
    }
  });
});
