# Simulation à deux machines (Docker)

Deux joueurs sur deux sous-réseaux distincts, reliés seulement par un routeur :

```
player_a  172.30.1.10 (net_a) ─┐
                                ├─ router (.254, latence 40 ms, perte 1 %) ─ peerserver 172.30.3.10 (net_c)
player_b  172.30.2.10 (net_b) ─┘
```

- Chaque joueur est un Chromium headless (Playwright, rendu logiciel) qui sert sa propre copie du jeu ; A et B ne communiquent qu'en WebRTC, à travers le routeur (TTL 63 au ping : un saut).
- Les réseaux n'ont pas de NAT ni de sortie vers Internet (`enable_ip_masquerade: false`). Le mode `internal: true` de Docker a été écarté : il bloque aussi le routage entre sous-réseaux.
- Pas de STUN/TURN : `VITE_PEER_ICE=[]`, les candidats « host » suffisent puisque le routeur ne fait pas de NAT.
- Chromium est lancé avec `WebRtcHideLocalIpsWithMdns` désactivé, sinon les adresses locales sont masquées derrière des noms mDNS que les conteneurs ne savent pas résoudre.

## Utilisation

```
npm run sim:up     # build du jeu (mode sim) + images + conteneurs
npm run sim:test   # scénarios (≈ 1 min, dont une attente de 20 s)
npm run sim:down
```

Latence et perte se règlent par `SIM_DELAY_MS` et `SIM_LOSS_PCT` avant `sim:up`. Captures et journaux : `sim/out/`.

## Scénarios (`sim/run.mjs`)

1. A et B ne se joignent qu'en passant par le routeur.
2. A héberge et obtient un code de salle.
3. B rejoint par le code (même seed, joueurs visibles des deux côtés).
4. B pose un bloc → visible chez A. 5. A le casse → visible chez B.
6. Les positions se synchronisent.
7. Coupure réseau de B (`docker network disconnect`) → l'hôte le retire après 20 s de silence.
8. Reconnexion de B : il rejoint à nouveau.
9. L'hôte quitte : B est prévenu.
10. L'hôte reprend sa partie sauvegardée (`?autostart=host-continue`) : un client qui la rejoint retrouve le bloc posé avant le départ.

Le pilotage passe par `?autostart=host|join&code=…` et par `window.__agaf`, actifs uniquement dans un build `--mode sim` (`VITE_SIM=true`).

## Limites

- Pas de serveur TURN (coturn) ni de NAT simulé : la traversée de vrais NAT n'est pas testée.
- Le scénario « mods différents refusés » n'est pas dans la simulation (couvert par les tests unitaires et la vérification navigateur du jalon 5).
- Charge normale uniquement : 2 joueurs.
