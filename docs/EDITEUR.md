# Éditeur de la carte de test

`npm run editeur` (ou `/editeur.html` sur un serveur de dev déjà lancé). L'éditeur n'est pas inclus dans les builds ; la carte officielle, si.

## Deux cartes distinctes
| | Carte officielle | Brouillon |
| --- | --- | --- |
| Fichier | `src/world/testMap.json` | `local/carte.json` (et `local/base.json`, technique) |
| Sur git | oui | non (`/local/` est ignoré) |
| Contenu | blocs | blocs et notes |
| Utilisée par | le jeu, « Monde de test » | l'éditeur, et le jeu ouvert par « Essayer » (solo) |
| Modifiée par | le bouton « Valider… » seulement | chaque geste dans l'éditeur, enregistré tout seul |

- Après un clone, il n'y a pas de brouillon : l'éditeur part de la carte officielle. Le brouillon est créé à la première modification.
- « Valider… » reporte tout le brouillon, ou seulement la sélection s'il y en a une. Cela change le fichier sur ce PC : il faut encore le commiter.
- Quand la carte officielle change (git pull, changement de branche), ses nouveautés sont reportées dans le brouillon, sauf là où il a ses propres modifications.

## Gestes
| Geste | Effet |
| --- | --- |
| Clic gauche | poser le bloc choisi |
| Gauche + glisser | poser un volume ; molette pendant le geste : troisième axe |
| Clic droit / droit + glisser | casser / tourner la vue |
| Molette ; clic molette ; milieu + glisser | zoom ; prendre le bloc visé ; déplacer la vue |
| ZQSD, A, E (touches physiques) | se déplacer, descendre, monter |
| 0 à 9 | choisir un bloc (0 : gomme, à utiliser comme un bloc) |
| Maj + glisser | sélectionner |
| Sélection : gauche + glisser sur une face ou un cône | déplacer cette face (prioritaire sur la pose ; Échap lâche la sélection) |
| Le même geste avec Ctrl | déplacer la face opposée à celle visée (viser le dessus fait bouger le dessous) |
| Maj + molette | décaler le curseur (poser en l'air, creuser plus loin) ; Échap remet à zéro |
| Champs X Y Z et taille, puis Entrée | poser à une position exacte |
| Sélection : Entrée, Suppr, M, T | remplir, vider, murs, changer la matière |
| Sélection : flèches, Pg↑, Pg↓ | déplacer le contenu |
| Ctrl+C / X / V, R | copier, couper, coller, tourner |
| Ctrl+Z / Ctrl+Y | annuler, rétablir |
| N | écrire une note à Claude sur la sélection ou sous la souris |

## Format du brouillon (pour Claude)
Écrire dans `local/carte.json` ; s'il n'existe pas, partir d'une copie de la carte officielle (sans créer `base.json`). Ne jamais écrire dans la carte officielle sans demande explicite. Elle a le même format, sans `notes`.

```json
{
  "version": 1,
  "boxes": [["base:stone", [8, 25, -1], [17, 27, 3]]],
  "notes": [{ "id": "n1", "from": [11, 24, 13], "to": [11, 24, 13], "text": "ici, une rivière", "reply": "Faite, elle descend vers le lac." }]
}
```
- `x` et `z` sont relatifs au centre du monde (-255 à 255), `y` est absolu (-255 à 255). Le sol est à `y = 24` : on construit à partir de 25.
- Bornes incluses ; une boîte écrase les précédentes : ajouter les siennes à la fin. `base:air` creuse.
- Les boîtes se posent sur le relief de `src/world/testWorld.ts` (bassin, cascade, rivière…). L'éditeur les regroupe à sa prochaine écriture.
- Eau : `base:water_source` (inépuisable), `base:water_16` (un bloc). L'eau de la carte ne coule qu'après la modification d'un bloc voisin en jeu.
- Répondre à une note : remplir `reply`. Ne pas supprimer les notes du joueur.
- La page ouverte affiche un changement du fichier aussitôt et peut l'annuler (Ctrl+Z). Relire le fichier juste avant de l'écrire : la page l'écrit aussi.
- Sélection, bloc choisi et centre de la vue : `sim/out/editeur.json`.
