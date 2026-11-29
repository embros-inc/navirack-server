# Module WHMCS pour GSM

Ce module serveur (« provisioning module ») permet à un hébergeur qui facture avec WHMCS de vendre l'hébergement GSM automatiquement : commande payée → compte créé, facture impayée → compte suspendu, résiliation, changement d'offre, relevé d'usage et bouton « Ouvrir le panneau » (connexion directe).

Chaque service WHMCS correspond à **un compte client GSM**, retrouvé côté GSM par sa référence externe : le numéro du service WHMCS. Tous les appels sont idempotents : WHMCS peut les rejouer sans créer de doublon.

L'API utilisée (`/api/provisioning/…`) n'est pas propre à WHMCS : Blesta ou HostBill pourront s'y brancher de la même façon.

## Installation

1. Copier le dossier `modules/servers/gsm` dans le dossier `modules/servers/` de l'installation WHMCS (le fichier final est `modules/servers/gsm/gsm.php`).
2. Dans GSM, créer un **jeton d'API** (Mon profil → Jetons d'API) :
   - pas en lecture seule ;
   - appartenant à un membre de l'équipe (super-admin ou technicien) pour vendre des comptes de la plateforme, **ou** au propriétaire d'un compte revendeur pour vendre ses propres clients ;
   - si l'équipe doit avoir la double authentification (`REQUIRE_STAFF_2FA`), le propriétaire du jeton doit l'avoir activée ;
   - durée : de préférence « sans expiration » ou une échéance suivie, sinon WHMCS ne pourra plus provisionner à l'expiration.
3. Dans WHMCS, déclarer un serveur de type « GSM » :
   - nom d'hôte : l'adresse complète du panneau, par exemple `https://panel.example.com` (sans schéma, le réglage « sécurisé » du serveur choisit https ou http) ;
   - mot de passe : le jeton GSM (`gsm_…`) ; le nom d'utilisateur n'est pas utilisé ;
   - le bouton de test de connexion vérifie le jeton et son droit de provisionner.
4. Créer un produit utilisant ce module et remplir ses réglages :
   - **Forfait GSM** : nom exact (ou numéro) du forfait GSM. Un revendeur ne peut choisir qu'un forfait que la plateforme lui a ouvert ;
   - **Technologie du premier site** : site créé avec le compte, sur le domaine de la commande (`Aucun site` pour laisser le client le créer) ;
   - **Conservation après résiliation (jours)** : 1 à 365, 30 par défaut.

## Portée du jeton

| Propriétaire du jeton | Comptes visibles et gérés | Règles appliquées |
|---|---|---|
| Équipe (super-admin, technicien) | clients de premier niveau de la plateforme | tous les forfaits |
| Propriétaire d'un revendeur | uniquement les clients de ce revendeur | forfaits ouverts au revendeur, quota de clients et de sites, revendeur actif |
| Autre client, compte de service d'un module, session « en tant que » | aucun (403) | — |
| Jeton en lecture seule | lecture seulement (test de connexion, usage) ; toute écriture refusée (403) | — |

Les références externes sont uniques **par portée** : le service n° 42 de la plateforme et le service n° 42 d'un revendeur sont deux comptes distincts.

## Correspondance des actions

| Action WHMCS | Fonction du module | Appel GSM |
|---|---|---|
| Test de connexion du serveur | `gsm_TestConnection` | `GET /api/provisioning/plans` |
| Création | `gsm_CreateAccount` | `POST /api/provisioning/accounts` (`external_ref` = n° du service, nom, propriétaire, forfait, premier site) |
| Suspension | `gsm_SuspendAccount` | `POST /api/provisioning/accounts/{service}/suspend` |
| Réactivation | `gsm_UnsuspendAccount` | `POST /api/provisioning/accounts/{service}/unsuspend` |
| Résiliation | `gsm_TerminateAccount` | `POST /api/provisioning/accounts/{service}/terminate` (`keep_days`) |
| Changement d'offre (montée ou descente) | `gsm_ChangePackage` | `POST /api/provisioning/accounts/{service}/plan` |
| Connexion au panneau (client ou administrateur WHMCS sur le service) | `gsm_ServiceSingleSignOn` | `POST /api/provisioning/accounts/{service}/sso` puis redirection vers le lien |
| Relevé d'usage quotidien (cron WHMCS) | `gsm_UsageUpdate` | `GET /api/provisioning/usage` |
| Page du service dans l'espace client | `gsm_ClientArea` | aucun (bouton « Ouvrir le panneau » vers la connexion directe) |

Autres points d'accès disponibles : `GET /api/provisioning/accounts/{service}` (état du compte) et `GET /api/provisioning/accounts/{service}/usage` (usage d'un compte).

## Comportement côté GSM

- **Création** : un second appel avec la même référence renvoie le même compte (`created: false`), sans doublon. Le mot de passe initial du propriétaire n'est renvoyé qu'à la première création ; le module ne le conserve pas : le client entre par la connexion directe, ou par un code envoyé par e-mail depuis la page de connexion GSM. Si le compte est créé mais pas le site (domaine déjà pris, serveur plein…), WHMCS affiche l'erreur et relancer « Créer » ne refait que le site.
- **Suspension** : sites arrêtés, accès SFTP/SSH suspendus, propriétaire prévenu ; les clients d'un revendeur suivent leur revendeur.
- **Résiliation (douce)** : sauvegarde finale de chaque environnement déployé (gardée `keep_days` jours), sites arrêtés, utilisateurs du compte désactivés et déconnectés, compte marqué « résilié » avec sa date de purge. Les données restent : la suppression définitive se fait par l'équipe, dans le panneau. Un compte résilié ne peut être ni réactivé ni recréé par la facturation.
- **Changement d'offre** : refusé si le client utilise plus que le nouveau forfait (sites, boîtes mail, disque d'un environnement) ; les sites déployés sont redéployés pour appliquer les nouvelles limites.
- **Usage** : disque en Mo (dernier relevé de chaque environnement sur 24 h) et limite (limite du forfait par environnement × nombre d'environnements), sites, boîtes mail. La bande passante n'est pas encore mesurée (`null`) : les colonnes de bande passante de WHMCS ne sont pas modifiées.
- **Connexion directe** : lien à usage unique, valable 60 secondes, lié au propriétaire du compte, stocké haché ; il ouvre une session normale et mène au tableau de bord. Refusé pour tout compte de l'équipe. Chaque émission est journalisée (qui l'a demandée, pour qui, depuis quelle adresse), comme chaque utilisation et chaque lien refusé. Pour un revendeur doté de noms d'hôte en marque blanche, le lien s'ouvre sur le premier de ces noms. La connexion directe ne redemande pas la double authentification du client : c'est la facturation qui se porte garante de son identité.
- **Pas de connexion administrateur (`AdminSingleSignOn`)** : elle ouvrirait une session d'équipe GSM depuis WHMCS, ce que GSM refuse volontairement.

## Journal du module

Chaque appel est écrit dans le journal des modules de WHMCS (méthode, adresse, corps, réponse) ; le jeton n'en fait jamais partie (il n'est envoyé que dans l'en-tête `Authorization`) et il est en plus masqué grâce à l'argument `replaceVars` de `logModuleCall`.

## [P-1] À tester sur une vraie installation WHMCS

Le module a été vérifié avec `php -l` et exécuté contre une API GSM réelle avec des remplaçants de `logModuleCall` et de `Capsule` ; il n'a pas encore tourné dans WHMCS. À valider :

- installation, détection du module et bouton de test de connexion du serveur ;
- valeurs réelles de `serversecure`, `serverport` et `serverhostname` selon la saisie (URL complète ou nom d'hôte) ;
- création à la commande payée et par l'administrateur, e-mail de bienvenue WHMCS ;
- paramètre `suspendreason` transmis à la suspension [à vérifier : absent de la liste des paramètres documentés ; sinon un motif générique est envoyé] ;
- changement d'offre : que `configoption1` reçu soit bien celui du nouveau produit ;
- connexion directe depuis l'espace client et depuis la fiche du service côté administrateur, et libellé « Ouvrir le panneau » ;
- page du service : affichage du bouton renvoyé par `gsm_ClientArea` sous forme de HTML [à vérifier : la page « Client Area Output » documente le retour par gabarit, la liste des fonctions indique un retour HTML] ;
- cron quotidien `UsageUpdate` : mise à jour de `diskusage`, `disklimit`, `lastupdate` dans `tblhosting` et affichage de l'usage ;
- résiliation par le cron des impayés et suppression d'un service jamais créé côté GSM (réponse 404 traitée comme un succès) ;
- comportement avec un jeton de revendeur (forfait non ouvert, quota atteint, revendeur suspendu).

Documentation WHMCS consultée le 2026-11-29 : voir l'en-tête de `modules/servers/gsm/gsm.php`.
