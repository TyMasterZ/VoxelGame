---
name: ship-pr
description: Pousse la branche courante et ouvre la pull request vers main, après typecheck, tests et build
disable-model-invocation: true
model: sonnet
disallowed-tools: Edit Write NotebookEdit
---

Pousse la branche courante et ouvre une pull request vers `main`. L'utilisateur qui tape `/ship-pr` demande explicitement ce push.

1. Vérifier la branche : refuser si c'est `main`. `git status` doit être propre (sinon, le dire et s'arrêter).
2. `npm run typecheck && npm test && npm run build` : s'arrêter au premier échec et le rapporter tel quel.
3. `git push -u origin <branche>`.
4. `gh pr create --base main --head <branche>` avec :
   - un titre court en français ;
   - un corps : **Contenu** (puces), **Limites connues** (si pertinent), **Vérification** (tests, essais faits) ;
   - la dernière ligne : `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
5. Rendre l'URL de la PR. Ne jamais fusionner.

Après que l'utilisateur dit avoir fusionné et demande de supprimer la branche : `git checkout main`, `git fetch -p`, `git merge --ff-only origin/main`, `git branch -d <branche>`, `git push origin --delete <branche>`, `git fetch -p`.

Les messages de commit se terminent par la ligne `Co-Authored-By` donnée par le système.
