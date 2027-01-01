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
- `canal` (défaut `false`, exige `solid`) : sur ce bloc, l'eau couvre tout le canal à plat ; une source en couvre 16 384 cases au plus, au-delà l'eau finit en pente ; source coupée, il se vide entièrement. Sur le dessus des parois d'une cuve, l'eau se comporte comme sur un bloc ordinaire.
  - **Cuve** : bordé de canal (fond et côtés), il garde son eau : 14 × 14 cases d'intérieur et 15 couches au plus (au-delà, c'est un canal plat). Une source posée au fond s'y étale d'abord comme dehors (une case de plus par battement de 0,25 s, puis un film de 2/16 jusqu'aux parois). Le fond couvert, la cuve reçoit par battement et par source 96/16 d'un seul bloc, répartis sur toute sa surface, et monte à plat d'un bloc par battement au plus : plus elle est grande, plus elle est lente (les fuites se comptent de même).
  - **Trou et vidange** : percée au fond d'un trou d'une case, elle se vide entièrement sans source ; alimentée, elle se stabilise à environ 1 bloc d'eau par source. Une ouverture d'une case de large la relie à une autre cuve ou la vide dehors : par case, 6/16 d'un bloc par seizième d'eau au-dessus du bas de l'ouverture (2/16 par un bloc naturel). Plus la cuve est haute, plus elle se vide vite. L'eau sortie qui tombe dans une autre cuve la remplit du volume réellement sorti, même après s'être étalée sur le sol ; si elle en atteint plusieurs, elles se le partagent.
  - **Forme de la sortie latérale** : selon la hauteur d'eau au-dessus du trou, filet contre la paroi, puis jet qui retombe à 2, 3 ou 4 cases (à partir de 8, 30 et 92 seizièmes d'eau, réglages à ajuster en jeu). Rien ne sort tant que l'eau de la cuve n'a pas atteint le trou, et l'eau y a la hauteur de la cuve. À travers un bloc naturel : filet, puis jet à 2 cases au plus (à partir de 30 seizièmes).
  - **Vases communicants** : des cuves reliées se comportent comme des vases communicants. Une case d'ouverture passe par battement 6/16 d'un bloc par seizième d'écart de hauteur (2/16 à travers un bloc naturel) ; une cuve pleine met le surplus sous pression (16 blocs au plus au-dessus du bord) et le pousse de proche en proche. Sans issue, le surplus disparaît : une cuve aux bords égaux ne déborde pas.
  - **Débordement** : la cuve monte jusqu'à sa plus haute couche dont au moins la moitié du bord a du canal, et déborde par les blocs manquants (un pilier isolé ne compte pas, ni la paroi d'une voisine plus haute). Un plafond de canal qui couvre au moins la moitié de l'intérieur, une case d'air au-dessus du bord, fait déborder par cette couche d'air.
  - **Réseau** : sans changement de bloc, une cuve qui n'a encore jamais été pleine ne baisse pas tant qu'une source remplit le réseau. Quand un bloc de canal ou naturel change, tout le réseau relié s'adapte : chaque cuve baisse au plus une fois.
  - **Bloc naturel** : dans une paroi, il laisse fuir l'eau. Posé à l'intérieur, il prend la place d'une case sans rien absorber ; une ouverture qui donne sur lui devient une fuite à travers la pierre, jusqu'à la case libre la plus proche (le canal l'arrête).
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
- `viscosity` (entier 1 à 20, défaut 1) : épaisseur du fluide ; l'eau vaut 1, la lave 8. Au-delà de 1, le fluide avance plus lentement, garde une pente plus forte, va moins loin (portée de 10 divisée par la racine cubique de la viscosité : 5 cases à 8) et ne forme pas de cours d'eau ;
- `hot` (défaut false) : un fluide brûlant renvoie le joueur au point d'apparition et réagit avec les fluides non brûlants. Une case brûlante touchée par une face se solidifie en 1 à 3 secondes : obsidienne pour une source ou une case pleine, pierre sinon ; le fluide froid perd un niveau par case solidifiée. L'eau et la lave du jeu suivent d'autres règles, ci-dessous.

**Eau et lave du jeu** (`base:water`, `base:lava`) : elles suivent un autre calcul, « en nappe », que les mods ne peuvent pas demander. Une source s'étale en losange et perd des niveaux à chaque case ; tout ce qui n'est plus relié à une source se retire, sauf dans une cuve en blocs `base:canal`, qui garde son volume.

| | Eau | Lave |
|---|---|---|
| Vitesse | 1 case par 0,25 s | 1 case par seconde |
| Portée sur le plat | 7 cases | 5 cases |
| Niveaux perdus par case | 2 (14, 12, 10…) | 3 (13, 10, 7, 4, 1) |
| Bloc posé sans source | flaque de neuf cases au premier sol sans bord proche, puis plus rien | la même, quatre fois plus lente |

Quand elles se touchent, par une face :

- eau au-dessus ou à côté d'une source de lave, ou d'un bloc de lave entier posé contre elle : `base:obsidian` ;
- eau au-dessus ou à côté de lave qui coule : `base:cobblestone` (pierre taillée) ;
- eau sous de la lave, sans autre contact : l'eau, même une source, devient `base:stone` ;
- bloc de l'une posé dans la case de l'autre (source ou bloc entier) : `base:obsidian`.

Dans les deux premiers cas, l'eau n'est pas consommée. Il faut un changement (fluide qui arrive ou qu'on pose) : de l'eau et de la lave déjà voisines dans une carte ne réagissent pas.

Ce qui suit décrit les fluides des mods, sauf quand `base:water` est nommé.

La simulation tourne chez l'hôte (et en solo), autour des joueurs seulement. `/fluide <eau|lave|nom> [quantité]` donne des blocs pleins à l'hôte ou au joueur solo. Un fluide ne contient jamais deux fluides dans la même cellule.

Chaque cellule garde un volume fractionnaire (en mémoire chez l'hôte) ; le bloc affiché et envoyé aux joueurs en est l'arrondi à 16 niveaux (`<fluide>_1` à `<fluide>_16`). Le débit entre deux cellules est proportionnel à leur différence de charge (altitude + volume). La règle est la même en milieu clos et ouvert ; seule compte l'origine de l'eau :

- **alimentée** (reliée à une source du monde) : elle descend et s'étale avec une pente d'environ 2 niveaux par case, à 10 cases au plus de la source ou du pied de la dernière chute. Ce qui déborderait plus loin s'infiltre dans le sol. Elle ne remonte jamais : elle ne peut pas inonder la carte. Son étalement est calculé en 8 passes par pas (moins pour un fluide visqueux) : chaque passe reste stable, en milieu ouvert comme en canal, et le débit est multiplié d'autant (un canal de 4 cases remplit une fosse de 27 blocs en 14 s environ) ;
- **finie** (versée par un joueur) : elle s'aplanit, s'arrête quand la couche atteint un neuvième de bloc (un bloc d'eau couvre environ 9 cases) et reste en place (3 passes d'étalement par pas). Si sa nappe ne touche aucune source, elle remonte par vases communicants jusqu'à égaliser les surfaces ; le volume est déplacé, jamais créé.

De l'eau alimentée dont la source est coupée devient finie. Seules les traces de moins d'un demi-niveau s'évaporent. Niveau de la mer (y = 24) : l'eau d'une case juste au-dessus d'un lac ou de la mer est absorbée ; un bassin creusé par un joueur à cette hauteur garde la sienne.

Un bloc d'eau posé (`base:water`, sans source) s'étale en flaque de neuf cases, 16/16 en tout : en terrain ouvert, 8 au centre et 2 sur les quatre côtés, puis 4, 2 et 1 dans les coins ; contre un mur, dans un angle ou un couloir, les neuf cases libres les plus proches (moins s'il est enfermé). Au bout d'environ 1 s il disparaît, centre d'abord. Posé en l'air, il tombe d'abord ; dans une cuve, il ajoute 16/16 à son volume. Si un bord est à sa portée, toute l'eau le passe : son front descend d'un bloc tous les 5 pas, marche après marche, jusqu'au premier sol sans bord proche, où elle s'étale sur neuf cases. Derrière lui, les cases les plus anciennes sèchent : c'est la même eau qui se déplace. La pente dessinée sur une marche a l'épaisseur de l'eau qui y passe : un filet pour une flaque, un bloc presque entier pour une source. Une chute de deux blocs ou plus aussi : elle garde de haut en bas l'épaisseur de l'eau au bord d'où elle tombe, et devient une colonne pleine à partir de 14/16 ou sous une source. La part qui atteint une cuve s'ajoute à son volume. Au-delà de 64 blocs de chute, l'eau disparaît ; si la partie est rechargée pendant l'écoulement, ce qui reste se retire.

Une source isolée montre à la surface une petite bosse et des bulles, qui s'effacent vers 4 blocs d'eau au-dessus d'elle (rendu seul, sans effet sur la simulation).

Chute : l'eau tombe en rideau, chaque cellule traversée laisse passer son débit (1/16 par pas) sans attendre d'être pleine, et le front descend d'un bloc tous les 5 pas (comme une cascade de Minecraft) ; le pied de la chute n'est qu'un débit qui s'étale selon les règles ci-dessus. Côté affichage, une cellule traversée par une chute est toujours dessinée en colonne pleine, en cascade comme dans un trou, et une cellule de rideau qui se vide un instant reste dessinée en filet pendant 0,5 s (le dessin est décorrélé du volume) : pas de clignotement ni de vide dans l'écoulement. Après un redémarrage, les volumes sont relus depuis les blocs (arrondi à 1/16 par cellule).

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
