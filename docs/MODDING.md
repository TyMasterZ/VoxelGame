# Créer un mod

Un mod est un **dossier**, ou une archive **zip** de ce dossier, que l'on importe depuis `Menu → Mods…` (`Importer un dossier de mod…` ou `Importer un zip…`).
Le mod exemple (`mods/example/`) est installable d'un clic depuis le même écran.

```
monmod/
  mod.json        obligatoire
  blocks.json     blocs (données)
  worldgen.json   minerais générés dans le terrain
  main.js         script optionnel (module ES)
  textures/       images PNG 16×16 des blocs (facultatif)
```

Seuls ces fichiers sont lus (le reste du dossier est ignoré) ; les fichiers texte font 256 Kio maximum.

### Archive zip

- Le zip peut contenir un dossier racine (`monmod/mod.json`) ou non (`mod.json` à la racine) ; les dossiers `__MACOSX/` sont ignorés.
- 4 Mio maximum, entrées stockées ou compressées (deflate). Refusés avec un message : chiffrement, ZIP64, archive en plusieurs parties, fichier en double, somme de contrôle fausse, fichier plus gros que sa limite une fois décompressé.
- Importer un zip ou le dossier correspondant donne exactement le même mod (même hash), donc les deux se mélangent en multijoueur.

## mod.json

```json
{
  "id": "monmod",
  "name": "Mon mod",
  "version": "1.0.0",
  "apiVersion": 1,
  "description": "Facultatif.",
  "dependencies": ["autre_mod"]
}
```

- `id` : `a-z`, `0-9`, `_`, 2 à 32 caractères, commence par une lettre ; `base` est réservé.
- `version` : `majeur.mineur.correctif`.
- `apiVersion` : doit valoir `1` (version actuelle de l'API).
- `dependencies` : ids de mods chargés avant celui-ci. Dépendance absente ou circulaire → le mod est écarté (les autres se chargent).

## blocks.json

```json
{ "blocks": [ { "name": "rubis", "top": "#c4142e", "side": "#9d1024", "bottom": "#9d1024" } ] }
```

- `name` : nom court ; le nom réel est `monmod:rubis` (utilisé partout : réseau, sauvegarde, minerais).
- `top` : couleur (`"#rrggbb"` ou entier), obligatoire sauf si le bloc a une texture ; `side` et `bottom` valent `top` par défaut. La couleur sert aux faces sans texture.
- `texture` : nom d'une texture appliquée à toutes les faces. `textures` : `{ "top": …, "side": …, "bottom": … }` pour les distinguer ; `side` vaut `top` par défaut, `bottom` vaut `side`. Un nom `rubis` désigne le fichier `textures/rubis.png` du mod.
- `solid` (défaut `true`), `transparent` (défaut `false`).
- Aucun plafond de nombre de blocs (par mod ni au total). Un bloc est identifié par son nom `mod:nom` ; l'entier interne n'est qu'un index local (jamais échangé ni enregistré). Seules les tailles en octets ci-dessous limitent un mod.

## Textures

```json
{ "blocks": [ { "name": "rubis", "textures": { "top": "rubis_haut", "side": "rubis" } } ] }
```

- Fichiers `textures/<nom>.png`, `<nom>` en `a-z`, `0-9`, `_` (commence par une lettre).
- **Exactement 16×16 pixels**, 16 Kio maximum par texture (pas de plafond de nombre ; l'atlas s'agrandit, jusqu'à la taille de texture des cartes graphiques). Un autre format ou une autre taille fait refuser le mod avec un message.
- Le jeu assemble toutes les textures (jeu de base et mods) dans un atlas ; l'affichage est net, sans lissage. Pour changer l'aspect d'un bloc, changez le PNG : le hash du mod change, donc les joueurs doivent tous avoir la même version.
- Les blocs déclarés par script (`api.registerBlock`) acceptent les mêmes champs `texture` / `textures` ; une texture absente du dossier fait écarter le mod.
- Le mod exemple montre `rubis.png` (données) et `or.png` (script).

## worldgen.json

```json
{ "ores": [ { "block": "rubis", "minY": 2, "maxY": 22, "chance": 0.006 } ] }
```

Remplace de la pierre dans `[minY, maxY]` (−256 à 255) avec la probabilité `chance` (]0 ; 0,5]) par bloc. `block` est un bloc du mod (nom court) ou d'une dépendance (`autre:bloc`). Le résultat est déterministe : mêmes mods + même seed = même monde chez tous les joueurs.

## fluids.json

Déclare des fluides qui coulent et s'étalent (volume conservé). Chaque fluide crée 16 blocs « niveau » `modid:nom_1` … `modid:nom_16` (16 = cellule pleine), plus un bloc `modid:nom_source` (source naturelle inépuisable, posée par la génération du monde, jamais par le joueur) ; ces noms sont réservés (un bloc du mod ne peut pas les prendre).

```json
{ "fluids": [ { "name": "acide", "color": "#33ff44", "alpha": 0.6, "viscosity": 2, "hot": false } ] }
```

- `color` (obligatoire) : couleur #rrggbb ; `alpha` (]0 ; 1], défaut 0,6) : opacité ;
- `viscosity` (entier 1 à 20, défaut 1) : la cellule s'écoule tous les N pas de simulation (20 pas par seconde) ; l'eau vaut 1, la lave 8 ;
- `hot` (défaut false) : un fluide brûlant renvoie le joueur au point d'apparition et réagit avec les fluides non brûlants (la lave devient de l'obsidienne au contact de l'eau).

La simulation tourne chez l'hôte (et en solo), autour des joueurs seulement. `/fluide <eau|lave|nom> [quantité]` donne des blocs pleins à l'hôte ou au joueur solo. Un fluide ne contient jamais deux fluides dans la même cellule.

Chaque cellule garde un volume fractionnaire (en mémoire chez l'hôte) ; le bloc affiché et envoyé aux joueurs en est l'arrondi à 16 niveaux (`<fluide>_1` à `<fluide>_16`). Le débit entre deux cellules est proportionnel à leur différence de charge (altitude + volume) : l'eau se met au repos quand deux voisines diffèrent d'au plus 2 niveaux, donc une source sur sol plat s'étale sur une dizaine de cases seulement. L'eau d'une zone fermée (canal, bassin : les cases de la couche de l'eau, cernées de solide) est remplie à plat, vite, quand elle peut la couvrir à un neuvième de bloc de profondeur (un bloc d'eau couvre 9 cases) ou quand la zone est un réservoir fermé sans chute qui contient une source (il se remplit sur toute sa longueur) ; une pente laissée par une source coupée s'aplanit. Dès qu'une zone alimentée par une source mène à un vide (cascade, fosse) ou est ouverte, l'eau suit la même pente libre partout, d'environ 2 niveaux de moins par case : un canal qui mène à une fosse et celui d'une cascade se comportent pareil. La pente est continue jusqu'au bord de la chute (pas de palier plat), et un bassin fermé qui reçoit une chute ne s'évapore pas tant que l'eau y tombe. Au-delà, l'eau se propage aussi vite jusqu'au bout de la zone, puis s'évapore depuis le front en reculant, au même rythme, jusqu'à disparaître : une quantité d'eau finie ne couvre qu'une surface limitée. Niveau de la mer (y = 24) : l'eau d'une case juste au-dessus d'un lac ou de la mer, plein jusqu'à ce niveau, est absorbée ; les rivières et cascades se jettent dans le lac sans le faire monter ni déborder sur le sol. Chute : l'eau tombe en rideau, chaque cellule traversée laisse passer son débit (1/16 par pas) sans attendre d'être pleine, et le front descend d'un bloc tous les 5 pas (comme une cascade de Minecraft) ; le pied de la chute n'est qu'un débit qui s'étale selon les règles ci-dessus. Côté affichage, une cellule traversée par une chute est toujours dessinée en colonne pleine, en cascade comme dans un trou, et une cellule de rideau qui se vide un instant reste dessinée en filet pendant 0,5 s (le dessin est décorrélé du volume) : pas de clignotement ni de vide dans l'écoulement. Après un redémarrage, les volumes sont relus depuis les blocs (arrondi à 1/16 par cellule).

## main.js (script)

```js
export default function init(api) {
  api.registerBlock({ name: "or", texture: "or", top: "#e6c619" });          // pendant init uniquement
  api.on("blockBroken", (e) => { /* e = { x, y, z, block } */ });
  api.addCommand("tour", async ({ player, args }) => { /* … */ }, "aide affichée par /help");
}
```

| API | Rôle |
|---|---|
| `api.registerBlock(def)` | Déclare un bloc (même format que `blocks.json`). `init` seulement. |
| `api.on(event, fn)` | `blockPlaced`, `blockBroken` (`{x,y,z,block}`), `playerJoin`, `playerLeave` (`{id,name}`), `tick` (`{dt}`, 20 Hz max), `chat` (`{player,text}`). |
| `api.getBlock(x,y,z)` | `Promise<string \| null>` : nom du bloc, `null` si hors des chunks chargés. |
| `api.setBlock(x,y,z,name)` | `Promise<boolean>` : **sans effet sur un client** (`false`) ; hôte et solo seulement. Zone chargée uniquement. |
| `api.players()` | `Promise<{id,name,x,y,z}[]>` |
| `api.addCommand(name, fn, help)` | Commande `/name`. Exécutée **sur l'hôte** (un client la transmet). `init` seulement. |
| `api.say(text)` | Message dans le chat de tous (hôte seulement). |
| `api.ui.setHud(id, texte)` / `clearHud(id)` | Ligne de texte en haut à droite. |
| `api.isHost` | `true` sur l'hôte et en solo. |
| `api.log(...)` | Console du navigateur. |

Commandes intégrées au jeu, prioritaires sur celles des mods (un mod ne peut pas les remplacer) : `/setDayTime <day|night|0-23>` règle l'heure (`day` = 7 h, début de la journée ; `night` = 21 h, début de la nuit ; ou une heure entière, `12` et non `12h`), `/setDayNightCycle <on|off>` relance ou arrête le cycle jour/nuit. Seul l'hôte (ou le joueur solo) peut les utiliser ; l'heure est enregistrée dans la sauvegarde. Dans le chat, un `/` en tête affiche les commandes (jeu et mods) : Tab les parcourt (Maj+Tab à l'envers), Espace valide la commande surlignée, puis Tab parcourt ses arguments textuels (`day`, `night`, `on`, `off`) et Entrée envoie la ligne.

Limites appliquées par le jeu : 2 000 `setBlock`/s, 4 000 messages/s au total (au-delà, le mod est coupé), 20 `say`/s, 8 lignes de HUD de 200 caractères, `init` en 5 s, commande en 5 s. Un script qui lève 20 erreurs est désactivé ; une erreur dans un script n'arrête jamais le jeu. Un script qui ne répond plus pendant 5 s (boucle infinie) est arrêté. Une archive zip est limitée à 4 Mio, 2 Mio une fois décompressée, et ses fichiers ne peuvent pas se chevaucher.

Pas d'accès au DOM, au réseau (`fetch`, `WebSocket`…), au stockage ni à `three.js` : le script tourne dans un Web Worker dont ces API sont retirées.
### Sécurité

- Dans un **build** du jeu (`npm run build`), une politique CSP est posée sur la page (`config/csp.ts`) et héritée par le Worker du mod, créé depuis un blob. Un script ne peut donc pas charger de code distant (`import("https://…")`), ni utiliser `eval` ou `new Function`, ni contacter un autre serveur que celui de signalisation PeerJS (le `connect-src` est limité à ce serveur). Un mod ne peut ainsi pas révéler l'adresse IP d'un joueur ni envoyer de données à l'extérieur par ce moyen. Si vous hébergez le jeu, reproduisez cette politique en en-tête HTTP `Content-Security-Policy` (la balise `<meta>` suffit pour la page, pas pour un autre mode d'hébergement).
- Le **serveur de développement** (`npm run dev`) n'applique pas cette politique : testez les mods non fiables sur un build.
- Un mod peut toujours charger du code depuis un blob local, et fait ce que l'API lui permet (blocs, chat, HUD) à pleine vitesse jusqu'aux limites ci-dessus.

**Ce n'est pas une frontière de sécurité complète** : n'activez que des mods de confiance. Un mod à script n'est jamais activé sans confirmation.

## Multijoueur

- L'hôte envoie la liste de ses mods `{id, version, empreinte}` ; le client charge **exactement** cette liste depuis ses mods installés (même version et même contenu), quel que soit ce qu'il a activé. Sinon la connexion est refusée avec la liste de ce qui manque.
- Les scripts s'exécutent chez tous les joueurs (événements, HUD), mais seul l'hôte modifie le monde.
- Les blocs s'échangent par nom (`monmod:rubis`), jamais par numéro.
