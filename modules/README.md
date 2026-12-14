# Modules Navirack

Un module est un **service séparé** (n'importe quel langage, en général un conteneur à côté du panneau) qui étend Navirack sans toucher à son code. Une panne du module ne fait pas tomber le panneau : seuls ses crochets peuvent être concernés, selon leur mode d'échec.

## Ce qu'un module peut faire

| Capacité | Comment |
|---|---|
| Recevoir les événements de la plateforme | `POST <adresse>/events`, mêmes événements que le journal d'audit et les webhooks, signés `X-Navirack-Signature: sha256=HMAC(secret, corps)` |
| Refuser une action avant qu'elle ait lieu | `POST <adresse>/hooks/before` pour `before:site.create`, `before:deploy`, `before:file.write`. Le module répond `{"allow": true}` ou `{"allow": false, "reason": "…"}` en moins de 3 s. Si le module est en panne : en mode `open`, l'action passe et l'erreur est notée ; en mode `closed`, l'action est refusée. |
| Appeler l'API | Compte de service avec jeton `nvk_pat_…` (lecture seule ou écriture selon le manifeste), sans connexion au panneau |
| Ajouter ses écrans | Lien dans le menu de l'équipe d'hébergement vers `<adresse><ui.path>` |

## Manifeste : `<adresse>/navirack-module.json`

```json
{
  "id": "upload-guard",
  "name": "Garde des envois",
  "version": "1.0.0",
  "description": "Refuse les fichiers PHP qui ressemblent à des portes dérobées.",
  "events": ["files", "site.imported"],
  "hooks": ["before:file.write"],
  "api": "none",
  "ui": { "label": "Garde des envois", "path": "/" }
}
```

## Installer

1. Lancer le service du module, joignable par le panneau (par exemple sur le réseau Docker `navirack`).
2. Dans le panneau, page **Modules** (super-admin) : saisir l'adresse du module. Le panneau lit le manifeste, affiche une seule fois le secret de signature (et le jeton d'API si demandé), puis crée le module **désactivé**.
3. Donner le secret au module (variable `NAVIRACK_MODULE_SECRET`), puis activer le module.

Une nouvelle version qui demande plus de droits (API en écriture, nouveaux crochets) est désactivée à la relecture du manifeste, jusqu'à réactivation par le super-admin.

Exemple complet : [`upload-guard/`](upload-guard/) (Node.js, sans dépendance).
