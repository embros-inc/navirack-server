# Tests navigateur (Playwright)

Prérequis : `npm i -D playwright` dans ce dossier et un Chrome/Chromium (`executablePath` dans les scripts).

```bash
./run-all.sh           # tout enchaîner (recommandé)
./reset.sh              # base PGlite neuve + serveur sur :3001 (interface construite au préalable : npm run build)
node ui.mjs             # parcours principal : client, site, déploiement en direct, configuration, accès, fichiers, sécurité
node crawl.mjs admin admin@navirack.local admin-password-123            # toutes les pages et onglets, erreurs JS/5xx, débordements
node crawl.mjs ownermobile <email> <mot de passe> mobile           # idem côté client, écran de téléphone
node flows.mjs          # actions : arrêt/démarrage, retour arrière, restauration, versions, équipe, droits, 2FA, suppressions
```
