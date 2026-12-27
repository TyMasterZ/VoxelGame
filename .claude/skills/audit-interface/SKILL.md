---
name: audit-interface
description: Trace chaque action de l'interface d'AGAF (bouton, touche, clic) à travers les changements d'état pour trouver les bugs d'enchaînement. À utiliser quand un bouton « ne fait rien », qu'un menu, l'inventaire, le chat, le HUD ou le pointer lock reste dans un mauvais état, ou après un refactoring de src/ui ou src/core.
---
<!-- Adapté de ECC (MIT) : click-path-audit. -->

Chaque fonction peut marcher seule et le bouton échouer quand même, parce qu'un appel annule l'effet d'un autre.

1. Liste les états concernés (menu ouvert, inventaire, chat, pause, pointer lock, mode solo ou hôte ou client) et qui les modifie.
2. Pour chaque action de `src/ui`, `src/core`, `src/run.ts` et `src/main.ts`, écris la suite des appels dans l'ordre, avec ce que chacun lit et écrit.
3. Cherche : un état remis à zéro par un appel suivant ; deux écouteurs pour la même touche ; une course avec un événement asynchrone (pointer lock, réseau) ; un écouteur jamais retiré ; une branche sans effet.
4. Rends chaque constat avec `fichier:ligne`, la suite d'appels et la correction. Un bug confirmé qui touche une logique pure reçoit un test vitest.
