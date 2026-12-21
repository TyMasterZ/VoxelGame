# AGAF

Bac à sable voxel multijoueur dans le navigateur (TypeScript, three.js, PeerJS) : monde en chunks, solo ou multijoueur pair à pair (hôte autoritaire), mods et fluides.

## Lancer le jeu

Prérequis : [Node.js](https://nodejs.org/) (version récente) et un navigateur moderne.

```bash
git clone https://github.com/TyMasterZ/VoxelGame.git
cd VoxelGame
npm install
npm run dev
```

Ouvre ensuite http://localhost:5173 dans le navigateur, choisis un type de monde (le monde « test » sert à essayer les fluides) puis lance une partie solo, ou crée / rejoins une salle pour jouer à plusieurs.

## Commandes

| Commande | Rôle |
|---|---|
| `npm run dev` | serveur de développement (port 5173) |
| `npm run build` | build de production dans `dist/` |
| `npm run preview` | sert le build de production |
| `npm run typecheck` | vérification des types |
| `npm test` | tests (vitest) |
| `npm run signal` | serveur de signalisation PeerJS local (port 9000) |
| `npm run dev:local` | serveur de dev utilisant ce serveur de signalisation |
| `npm run sim:up` / `sim:test` / `sim:down` | simulation Docker multijoueur (voir `docs/SIMULATION.md`) |

## Multijoueur

Par défaut, le jeu passe par le serveur de signalisation PeerJS public. Pour jouer sans service externe, lance `npm run signal` dans un terminal puis `npm run dev:local` dans un autre.

## Mods

Voir `docs/MODDING.md` ; un mod d'exemple se trouve dans `mods/example/`.
