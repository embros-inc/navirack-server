# Thèmes Navirack

Un thème Navirack est un petit fichier JSON qui recolore le panneau d'hébergement. Il ne contient que des couleurs :
pas de CSS, rien à compiler, aucun code. On l'écrit avec un éditeur de texte, on le vérifie avec un script sans
dépendance, puis on l'importe dans le panneau.

Chaque utilisateur choisit ensuite son thème parmi ceux qui sont installés, et son mode : clair, sombre, ou celui
du système.

| Carène | Forêt du Banco | Lagune Ébrié |
| --- | --- | --- |
| ![Carène](exemples/carene.apercu.svg) | ![Forêt du Banco](exemples/foret-du-banco.apercu.svg) | ![Lagune Ébrié](exemples/lagune-ebrie.apercu.svg) |

## Le fichier en 30 secondes

```json
{
  "$schema": "https://raw.githubusercontent.com/OWNER/navirack-themes/main/navirack-theme.schema.json",
  "navirack": 1,
  "name": "Forêt du Banco",
  "author": "Studio Akwaba",
  "version": "1.0.0",
  "description": "Vert profond de la forêt, accent mangue.",
  "light": { "shell": "#1F4D36", "accent": "#FF9F1C" },
  "dark":  { "shell": "#0A140F", "accent": "#FF9F1C" }
}
```

Le fichier contient les champs suivants :

- `navirack` est la version du format. Elle vaut toujours `1` pour l'instant.
- `name` est obligatoire. Il sert aussi d'identifiant : importer un thème du même nom remplace la version installée.
- `author`, `version` et `description` sont facultatifs.
- `light` et `dark` contiennent les couleurs de chaque mode. Il en faut au moins un.

Ne donnez que les couleurs que vous changez. Toutes les autres reprennent celles de Navirack. Un mode absent du
fichier est remplacé par le mode Navirack correspondant. Si vous changez l'accent, définissez donc les deux modes.

Un thème pèse 16 Ko au plus. Chaque couleur s'écrit `#rrggbb`, sans exception : pas de nom de couleur, pas de
transparence, pas de `rgb()`.

## Les 15 jetons

Chaque mode (`light`, `dark`) accepte exactement ces clés :

| Jeton | Rôle | Navirack clair | Navirack sombre |
| --- | --- | --- | --- |
| `bg` | Fond de la page (60 % de l'écran) | `#F6F7FB` | `#12153A` |
| `surface` | Cartes, panneaux, champs, fenêtres | `#FFFFFF` | `#1B2050` |
| `line` | Bordures et séparateurs | `#DADDEB` | `#2E3570` |
| `ink` | Texte principal | `#1A1D45` | `#EEF0FA` |
| `ink-muted` | Texte secondaire, libellés | `#565C7D` | `#A9AED6` |
| `shell` | Menu latéral et barre du haut (30 %) | `#252C6B` | `#0C0F2B` |
| `shell-ink` | Texte sur le menu | `#FFFFFF` | `#EEF0FA` |
| `shell-muted` | Texte secondaire sur le menu | `#B9BEE6` | `#A9AED6` |
| `accent` | Bouton principal, élément actif (10 %) | `#F4A300` | `#F4A300` |
| `accent-ink` | Texte posé sur l'accent | `#1A1D45` | `#12153A` |
| `accent-text` | Accent utilisé comme texte ou lien | `#94540A` | `#FFC04D` |
| `ok` | Statut réussi | `#087C66` | `#6BCCB4` |
| `warn` | Statut attention | `#796006` | `#E2D37B` |
| `err` | Statut erreur | `#832543` | `#E3766F` |
| `info` | Statut information | `#0A46A2` | `#54A2CD` |

Une clé inconnue est refusée, pour qu'une faute de frappe ne passe pas inaperçue. Le fichier
[`exemples/navirack.json`](exemples/navirack.json) contient le thème complet. C'est le meilleur point de départ.

### Pourquoi 15 couleurs seulement

Le panneau utilise une cinquantaine de nuances : fonds de badges, survols, bordures de champs, etc. Toutes sont
calculées à partir de ces 15 jetons, par mélange dans l'espace OKLab (`color-mix(in oklab, …)` en CSS). Par exemple :

- le fond d'un badge « erreur » est `err` mélangé à 8 % avec `surface` ;
- la bordure d'un champ est `ink-muted` mélangé à 80 % avec `surface`.

Un thème reste donc court et cohérent. Il ne peut pas oublier une nuance, et les nouveaux écrans du panneau le
suivent sans mise à jour.

## Les règles de lisibilité

À l'import, le panneau calcule chaque texte qu'il affiche sur chacun de ses fonds, dans les deux modes, y compris
les nuances calculées. Chaque paire doit atteindre un contraste de **4,5:1** (WCAG 2.2, niveau AA). Sinon, le thème
est refusé et le message nomme la paire à corriger :

```
light : « ink-muted » sur « bg » n'atteint que 3.92:1 (minimum 4.5:1).
```

Les paires vérifiées sont les suivantes :

- `ink` et `ink-muted` sur `bg` et `surface` ;
- `ink-muted` sur le gris des lignes de tableau ;
- `shell-ink` et `shell-muted` sur `shell` ;
- `accent-ink` sur `accent` ;
- `accent-text` sur `bg`, sur `surface` et sur la teinte claire de l'accent ;
- chaque statut sur `bg`, sur `surface` et sur sa propre teinte de badge, et le texte foncé d'un statut sur sa
  teinte ;
- `surface` sur `err`, pour le bouton « Supprimer ».

Une règle s'ajoute dans le panneau : un statut ne s'affiche jamais par la couleur seule. Il est toujours accompagné
d'une icône et d'un libellé. Vous pouvez donc choisir vos couleurs de statut librement, tant qu'elles restent
lisibles.

## Vérifier un thème avant de l'importer

Il faut Node 20 ou plus récent. Aucune installation n'est nécessaire :

```sh
node outils/verifier.mjs mon-theme.json
node outils/verifier.mjs --apercu mon-theme.json   # écrit aussi mon-theme.apercu.svg (clair et sombre)
```

Le script `outils/navirack-theme.mjs` est généré à partir du code de validation du panneau. Il donne donc
exactement le même verdict que l'import. Le schéma [`navirack-theme.schema.json`](navirack-theme.schema.json)
apporte l'autocomplétion dans VS Code et les autres éditeurs. Il ne vérifie que la forme du fichier, pas les
contrastes.

## Installer un thème dans le panneau

Un superadministrateur procède ainsi :

1. Ouvrir **Administration → Thèmes**.
2. Cliquer sur **Importer un thème** et choisir le fichier `.json`.

Depuis cette page, il peut aussi :

- choisir le thème par défaut de l'installation ;
- télécharger le fichier d'un thème pour le partager ;
- supprimer un thème. Ses utilisateurs reviennent alors au thème par défaut.

Chaque utilisateur choisit ensuite son mode et son thème dans **Mon profil → Apparence**. Le bouton soleil et lune,
en bas du menu, fait passer le mode de clair à sombre, puis à celui du système. Ces choix sont enregistrés sur le
compte et suivent l'utilisateur d'un appareil à l'autre.

### Marque blanche

Un hébergeur en marque blanche impose sa couleur à ses clients. Son accent et son menu passent donc avant le thème
choisi. En mode sombre, les gris prennent aussi une légère teinte de sa couleur. Le thème garde les autres couleurs.

## Proposer un thème

Les thèmes et le schéma de ce dépôt sont publiés sous licence CC0 : chacun peut les reprendre et les modifier. Les
outils (`outils/`) sont tirés du panneau et restent sous sa licence, l'AGPL-3.0. Pour proposer un thème :

1. Ajoutez votre fichier dans `exemples/`, sous un nom en minuscules avec des tirets (`mon-theme.json`).
2. Lancez `node outils/verifier.mjs --apercu exemples/mon-theme.json` et ajoutez l'aperçu SVG produit.
3. Ouvrez une pull request avec une phrase sur l'intention du thème.

## Évolution du format

Le champ `navirack` porte la version du format. Ces évolutions ne la changent pas, car un ancien fichier reste
valide :

- l'ajout d'un jeton facultatif ;
- l'assouplissement d'une règle.

Le retrait ou le changement de sens d'un jeton passera par `"navirack": 2`. Le panneau continuera alors d'accepter
les thèmes en version 1.
