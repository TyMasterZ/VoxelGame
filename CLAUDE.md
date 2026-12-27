# AGAF — jeu voxel multijoueur (TypeScript, three.js, PeerJS)

Bac à sable type Minecraft dans le navigateur : monde en chunks, solo ou multijoueur P2P (hôte autoritaire), mods (données et scripts), simulation Docker à deux sous-réseaux. Dépôt : `TyMasterZ/VoxelGame`, branche par défaut `main`. Interface et messages en français.

## Commandes
- `npm run dev` (port 5173), `npm run build`, `npm run typecheck`, `npm test` (vitest).
- `npm run sim:up` / `sim:test` / `sim:down` : simulation Docker, 10 scénarios (`docs/SIMULATION.md`).
- `npm run signal` : serveur de signalisation PeerJS local ; `npm run dev:local` pour l'utiliser.
- `npm run editeur` : éditeur 3D de la carte de test (`/editeur.html`, dev seulement).

## Architecture (`src/`)
- `world/` : blocs (registre dynamique, noms `mod:nom`), chunks 16×64×16, worldgen par seed, mesher (UV d'atlas).
- `game.ts`, `inventory.ts`, `player/` : état local du joueur (physique AABB, raycast DDA, inventaire de 36 cases). Sans DOM.
- `render/`, `ui/`, `core/` : three.js, interface (HUD, inventaire, chat, menu, mods), entrées et pointer lock.
- `net/` : `host.ts` (autorité), `client.ts`, `protocol.ts` (messages validés), `peer.ts` (PeerJS), `transport.ts` (abstraction + transport mémoire pour les tests).
- `modding/` : paquets de mods, zip, runtime scripté dans un Worker (`sandbox.worker.ts`), API versionnée (`api.ts`). Voir `docs/MODDING.md` et `mods/example/`.
- `editor/` : éditeur de carte (`model.ts` sans DOM, `sync.ts`, `view.ts`, `main.ts`) ; serveur de fichiers dans `config/testMapServer.ts` et `config/mapFiles.ts`.
- `save/` : sauvegarde IndexedDB (solo et hôte), format versionné.
- `run.ts` : boucle de jeu ; `main.ts` : menu et démarrage ; `commands.ts` : commandes du chat. `config/csp.ts` : CSP des builds.

## Règles
- Architecture et sécurité : skill `project-conventions`.
- **Carte de test** : lire `docs/EDITEUR.md` avant de la lire ou de la modifier. Le travail se fait dans le brouillon `local/carte.json` (hors de git). **Ne jamais écrire dans la carte officielle `src/world/testMap.json` ni valider le brouillon sans demande explicite, et ne jamais mettre les notes sur git** (commit, PR, message).
- **Pages web** : toute page créée a une favicon (`<link rel="icon">`), en SVG dans `public/`, ou en `data:` pour une page ouverte depuis le disque.
- **Git** : une branche par étape, créée depuis `main` ; commits en français ; **ne pousser et ne fusionner qu'à la demande** (`/ship-pr` ou demande explicite).

## Vérifications et diagnostic
- Hooks : `tsc --noEmit` après chaque modification d'un `.ts` ; `git commit` bloqué si typecheck ou tests échouent.
- Vitest a son propre cache (`node_modules/.vite-vitest`). Toujours le lancer depuis `D:\Games\AGAF` avec la lettre en majuscule, sinon « reading 'config' ».
- Performance (dev) : panneau F3 ; les mesures vont dans `sim/out/perf.log` via `/__perf`.
- Structure du code (qui appelle quoi, où c'est défini) : interroger le graphe avant de lire les fichiers — `graphify query "…"`, `graphify callers NOM`, `graphify def NOM`. Il est dans `graphify-out/` (hors de git). Après des changements importants : `/graphify . --update`, puis `node scripts/graphify-favicon.mjs` (la régénération efface la favicon de `graph.html`).

## Agents (lancement automatique)
Lancer ces agents sans attendre qu'on le demande, dans ces cas seulement. Les `agaf-*` connaissent le projet et passent d'abord ; les `ecc:*` ne couvrent que ce qu'eux ne font pas.

| Moment | Quand | Agent |
|---|---|---|
| Avant d'écrire | Protocole réseau, format de sauvegarde, API des mods, refactoring touchant plusieurs modules | `agaf-architecte` |
| Recherche | Question qui traverse plusieurs fichiers et que graphify ne résout pas | `agaf-explorateur` |
| Écriture | Fonctionnalité ou bug dans `src/`, `tests/`, `config/`, `scripts/`, conception claire | `agaf-developpeur` |
| Écriture | Le jeu rame, saccade ou consomme trop | `agaf-performance` |
| Écriture | « Nettoyer », code inutilisé, doublons, ou avant une grosse refonte | `agaf-nettoyeur` |
| Écriture | `typecheck` ou `build` cassé au-delà d'une petite correction (dépendance montée, erreurs en cascade) | `ecc:build-error-resolver` |
| Écriture | Code qui marche mais difficile à lire : « simplifier », « clarifier » (l'inutilisé et les doublons vont au nettoyeur) | `ecc:code-simplifier` |
| Écriture | Nouvel écran ou composant dans `src/ui`, ou demande d'accessibilité (clavier, contraste, lecteur d'écran) | `ecc:a11y-architect` |
| Navigateur | Parcours à vérifier dans le jeu réel, que vitest et `sim:test` ne couvrent pas | `ecc:e2e-runner` |
| Après le code | Commande, API des mods, simulation ou éditeur modifiés : mettre à jour `README.md` et `docs/` | `ecc:doc-updater` |
| Avant commit ou PR | Code modifié (`src/`, `tests/`, `config/`, `scripts/`) | `agaf-relecteur` |
| Avant commit ou PR | En plus, si `src/net`, `src/modding`, `src/save`, `src/ui`, `config/` ou les dépendances sont touchés | `agaf-securite` (en parallèle) |

- **Sans agent** : correction d'une dizaine de lignes au plus, recherche dans un fichier connu.
- **Un seul agent écrit à la fois** (lignes « Écriture », `ecc:e2e-runner`, `ecc:doc-updater`). La relecture vient après.
- **Relecture** : une par étape, sans relancer après correction des constats, sauf réécriture due à un constat grave. Aucune pour la documentation, les fichiers Claude (`CLAUDE.md`, `.claude/`) ou une petite correction hors des dossiers sensibles.
- **Consignes** : l'agent ne voit pas la conversation, lui donner but, fichiers et branche. Vérifier ses constats avant de les corriger, puis les résumer à l'utilisateur.
- **Limites des `ecc:*`** : leur demander de lire `.claude/skills/project-conventions/SKILL.md` avant d'écrire. Pas de nouvelle dépendance sans accord (dont les outils de test navigateur). `ecc:doc-updater` met à jour l'existant, sans créer `docs/CODEMAPS/`.

## Skills ECC (chargement automatique)
- `ecc:docker-patterns` : avant de modifier `sim/` (Dockerfiles, compose).
- `ecc:vite-patterns` : avant de modifier `vite.config.ts` ou la configuration du build.

Les autres agents et skills ECC bloqués dans `.claude/settings.json` le restent.
