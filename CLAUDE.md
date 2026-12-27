# AGAF — jeu voxel multijoueur (TypeScript, three.js, PeerJS)

Bac à sable type Minecraft dans le navigateur : monde en chunks, solo ou multijoueur P2P (hôte autoritaire), mods (données et scripts), simulation Docker à deux sous-réseaux. Dépôt : `TyMasterZ/VoxelGame`, branche par défaut `main`. Interface et messages en français.

## Commandes
- `npm run dev` : serveur de dev (port 5173) ; `npm run build` ; `npm run typecheck` ; `npm test` (vitest).
- `npm run sim:up` / `sim:test` / `sim:down` : simulation Docker (voir `docs/SIMULATION.md`), 10 scénarios.
- `npm run signal` : serveur de signalisation PeerJS local ; `npm run dev:local` pour l'utiliser.
- `npm run editeur` : éditeur 3D de la carte de test (`/editeur.html`, dev seulement). Lire `docs/EDITEUR.md` avant de lire ou modifier la carte. Le travail se fait dans le brouillon `local/carte.json` (hors de git) ; **ne jamais écrire dans la carte officielle `src/world/testMap.json` ni valider le brouillon sans demande explicite, et ne jamais mettre les notes sur git** (commit, PR, message).
- Mods : `docs/MODDING.md`. Mod d'exemple : `mods/example/`.

## Architecture (`src/`)
- `world/` : blocs (registre dynamique, noms `mod:nom`), chunks 16×64×16, worldgen par seed, mesher (UV d'atlas).
- `game.ts`, `inventory.ts`, `player/` : état local du joueur (physique AABB, raycast DDA, inventaire de 36 cases). Sans DOM.
- `render/`, `ui/`, `core/` : three.js, interface (HUD, inventaire, chat, menu, mods), entrées et pointer lock.
- `net/` : `host.ts` (autorité), `client.ts`, `protocol.ts` (messages validés), `peer.ts` (PeerJS), `transport.ts` (abstraction + transport mémoire pour les tests).
- `modding/` : paquets de mods, zip, runtime scripté dans un Worker (`sandbox.worker.ts`), API versionnée (`api.ts`).
- `editor/` : éditeur de carte (`model.ts` sans DOM, `sync.ts`, `view.ts`, `main.ts`) ; serveur de fichiers dans `config/testMapServer.ts` et `config/mapFiles.ts`.
- `save/` : sauvegarde IndexedDB (solo et hôte), format versionné.
- `run.ts` : boucle de jeu ; `main.ts` : menu et démarrage. `config/csp.ts` : CSP des builds.

Les règles d'architecture et de sécurité sont dans la skill `project-conventions`.

## Pages web
- Toute page web créée dans le projet a une favicon (`<link rel="icon">`) : SVG dans `public/`, ou intégrée en `data:` pour une page ouverte directement depuis le disque.

## Flux de travail
- Une branche par étape, créée depuis `main` ; commits en français ; **ne pousser et ne fusionner qu'à la demande** (`/ship-pr` ou demande explicite). Un hook bloque `git commit` si typecheck ou tests échouent.
- Un hook lance `tsc --noEmit` après chaque modification de fichier `.ts`.
- Diagnostic de performance (dev) : panneau F3 ; les mesures vont dans `sim/out/perf.log` via `/__perf`.
- Vitest utilise son propre cache (`node_modules/.vite-vitest`, voir `vite.config.ts`). Lancé depuis un dossier courant en minuscule (`d:\Games\AGAF`), il échoue avec « reading 'config' » : toujours démarrer depuis `D:\Games\AGAF` (le hook pré-commit normalise la lettre).

## Graphe de connaissances (graphify)
`graphify-out/` (ignoré par git) contient `graph.json`, `graph.html` et `GRAPH_REPORT.md`. Pour une question de structure (qui appelle quoi, quel fichier définit quoi), préférer `graphify query "…"`, `graphify callers NOM`, `graphify def NOM` à une lecture de tous les fichiers. Après des changements importants : `/graphify . --update`, puis `node scripts/graphify-favicon.mjs` (la régénération efface la favicon de `graph.html`).
