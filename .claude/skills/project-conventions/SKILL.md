---
name: project-conventions
description: Règles d'architecture et de sécurité du jeu AGAF. À charger AVANT d'écrire, modifier, relire ou concevoir du code dans src/ ou tests/ - réseau et multijoueur (hôte, client, protocole, PeerJS), mods et Worker, interface (HUD, chat, menu, inventaire), monde et blocs (chunks, worldgen, fluides), sauvegarde IndexedDB, tests vitest.
user-invocable: false
---

- **Hôte autoritaire.** Les clients envoient des intentions ; l'hôte valide (portée, limites, débit) puis diffuse. Tout message reçu est une donnée non fiable : le valider dans `src/net/protocol.ts` (types, bornes, `Number.isFinite`) avant usage.
- **Identité des blocs = nom namespacé** (`base:stone`, `mod:nom`). Les ids numériques dépendent des mods chargés : ne jamais les échanger sur le réseau ni les sauvegarder. Sauvegardes et protocole passent par les noms.
- **Mods.** Le code d'un mod s'exécute dans un Worker sans accès au DOM, à three.js ni au réseau ; il passe par `ModApi`. Pas d'`import()` distant (CSP). Un mod en erreur ne doit pas faire planter le jeu : l'erreur est journalisée et affichée.
- **Interface.** Tout texte venant d'un joueur, d'un mod ou du réseau est inséré avec `textContent`, jamais `innerHTML`.
- **Monde.** Déterministe par seed : seules les modifications de blocs (journal) transitent et se sauvegardent. `Game`, `World`, `Inventory` n'ont aucune dépendance au DOM ni à three.js : les garder testables.
- **Sauvegarde.** Les champs ajoutés au format sont optionnels (les anciennes sauvegardes doivent se charger) et validés dans `parseSave`.
- **Tests.** Toute logique pure a son test vitest ; les tests réseau utilisent le transport en mémoire (`tests/net.test.ts`).
- **Matériel.** Charge de jeu normale seulement sur la machine d'Esteban : pas de stress test sans accord.
