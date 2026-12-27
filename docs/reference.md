# Navirack — référence technique

> Guide de démarrage : [README](../README.md) et [navirack.com/docs/installation/](https://navirack.com/docs/installation/).
> Une installation faite avant le nom Navirack passe d'elle-même aux nouveaux noms pendant `navirack update`, sites compris et sans perte (voir « Installations antérieures au nom Navirack »).

## Principe n°1 : les sites d'abord

Aucune fonctionnalité ne doit ralentir les sites hébergés. Concrètement :
- les travaux lourds (sauvegardes, analyses antimalware, compression des journaux) tournent au plus bas niveau de priorité processeur et disque (`nice 19`, `ionice` classe « idle ») ;
- l'agent et tout ce qu'il lance ont une part réduite du processeur et du disque (`CPUWeight=20`, `IOWeight=20`) ;
- **une seule opération lourde à la fois** sur la plateforme ; les opérations automatiques attendent (jusqu'à 2 h) tant que le serveur est chargé (processeur > 85 %, charge > 1,5 par cœur ou mémoire > 92 %) ;
- les conteneurs d'outils (WP-CLI, terminal) sont plafonnés en processeur, en mémoire et en processus ;
- les constructions d'images des sites (moteur natif) passent une par une par serveur, en priorité basse (`nice`/`ionice`) et, quand `docker buildx` est présent, dans un constructeur dédié à faible poids processeur et mémoire limitée (`navirack-builder`) ;
- le panneau reste sous 250 Mo de mémoire.

Une restauration, elle, garde la priorité normale : un site attend.

## Fonctionnalités

| Domaine | Ce qui est livré |
|---|---|
| Clients et accès | Clients (un nom et un forfait suffisent ; le propriétaire peut être invité plus tard depuis la fiche du client, il est exigé pour le mode privé), forfaits modifiables depuis l'interface (sites, processeur, mémoire, disque, PHP, sauvegardes, e-mails, mise en veille ; jamais sous l'usage réel), changement de forfait d'un client, utilisateurs par client (invitation, nouveau mot de passe, retrait), droits par site appliqués aussi à l'interface, suspension, connexion « en tant que » journalisée, connexion sans mot de passe par code à usage unique envoyé par e-mail (10 min, 5 essais, limité par adresse et par IP), clés d'accès (passkeys WebAuthn : plusieurs par utilisateur, connexion directe ou second facteur), 2FA (TOTP ou clé d'accès) obligatoire pour le personnel |
| Sites et environnements | Sites → environnements (production, préproduction…), démarrage, arrêt, redémarrage ; un environnement arrêté ne consomme rien ; suppression confirmée par le nom, précédée d'une sauvegarde finale ; copie d'un environnement vers un autre (fichiers et/ou base, adresses WordPress réécrites, sauvegarde de sécurité et retour automatique si le site ne répond plus, confirmation écrite pour la production) |
| Technologies | Packs déclaratifs `packs/<techno>` : PHP 8.2 → 8.6 au choix sur OpenLiteSpeed, Nginx + PHP-FPM ou Apache + mod_php (.htaccess, mod_rewrite ; une variante = un modèle Dockerfile dans le pack), Node 22/24/26 LTS, Python 3.11 → 3.13 (Gunicorn ou Uvicorn ; Django, Flask, FastAPI), Go 1.23 → 1.25 (binaire sur Alpine), Java 17/21/25 LTS (Eclipse Temurin, Maven ou Gradle ; Spring Boot ou jar), statique (nginx). Python, Go et Java : images non root, réglages injectés dans les Dockerfiles contrôlés par le schéma du pack (motifs, listes, bornes issues du forfait). Cycle N, N-1, N-2, fin de vie signalée, synchronisation avec endoflife.date ; une version encore utilisée par un environnement n'est jamais retirée du catalogue (elle reste en fin de vie jusqu'à ce que le dernier site la quitte, et le client peut toujours changer de variante sans en changer) |
| Domaines et variables | Règles web : HTTPS forcé, HSTS, adresse principale (www ou non), redirections 301/302, accès limité à des IP, protection par mot de passe (traduites en middlewares Traefik). Domaines par environnement (normalisés, réservés à un seul site, état DNS, consignes ; avec le proxy Navirack, domaines, sous-domaines et règles web appliqués à chaud, sans redémarrage ni reconstruction du site), variables d'environnement (valeurs jamais réaffichées, variables système protégées), mise en veille automatique selon le forfait |
| Réglages | Formulaire généré depuis `schema.json`, bornes issues du forfait, niveaux client/technicien/admin, préréglages (WordPress, WooCommerce, Laravel…), révisions restaurables |
| Déploiements | File par environnement, étapes, journal en direct (SSE) avec secrets masqués, annulation, retour arrière, webhooks GitHub/Gitea/Forgejo/GitLab |
| Fichiers et shell | Gestionnaire de fichiers web (navigation, éditeur avec verrou anti-écrasement, téléversement par glisser-déposer jusqu'à 20 Mo, téléchargement, renommage, suppression, tout journalisé), comptes SFTP/SSH par environnement (dossier racine, lecture seule, IP autorisées, expiration), verrouillage après 5 échecs ; passerelles SFTPGo et ContainerSSH pilotées par le panneau |
| Tâches planifiées | Cron par environnement : modèles (WordPress, Laravel), fréquences lisibles ou expression cron, 5 min minimum, jamais de chevauchement, sautées si le site est arrêté ou en déploiement, sortie masquée et historique, alerte unique au premier échec |
| Logs et disponibilité | Logs d'accès, d'erreurs et de l'application (filtre, téléchargement, secrets masqués) ; vérification de chaque site toutes les 5 minutes, alerte après 2 échecs puis au retour, disponibilité 24 h / 7 jours, temps de réponse, sites injoignables sur le tableau de bord |
| Ressources | Processeur, mémoire et disque par environnement face aux limites du forfait, courbe sur 24 h, aucune consommation quand le site est arrêté, alerte disque à 90 % (une par jour), plus gros consommateurs pour l'équipe |
| Bases de données | Export .sql.gz en un clic ; import .sql ou .sql.gz (50 Mo) contrôlé, précédé d'une sauvegarde, base remise en l'état si l'import échoue, confirmation écrite en production ; droit « base de données » requis |
| Sauvegardes | Restauration en libre-service d'un seul fichier ou dossier (parcourir la sauvegarde, état actuel sauvegardé avant, reste du site intact). Chiffrées et dédupliquées (restic) vers le disque du serveur ou un stockage compatible S3 : Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO (test de connexion, destination par défaut ou par site, kit de reprise à garder hors du serveur). Planning de 1 à 24 sauvegardes par jour selon le forfait, heures au choix, conservation en jours ou en nombre (l'espace des sauvegardes expirées est libéré). Restauration en deux temps : l'état actuel est sauvegardé, puis « garder » ou « revenir à l'état d'avant » pendant 7 jours. Sauvegarde globale (base du panneau + tous les sites) et restauration de tous les sites avec la même décision groupée |
| Sécurité | Inventaire WordPress, correspondance avec la base Wordfence, priorités P0–P3, correction en un clic ou « partout » (sauvegarde → mise à jour → contrôle → retour arrière si échec), analyse antimalware nocturne, nettoyage sans suppression (quarantaine restaurable 30 jours), alertes groupées par client |
| Jetons d'API | Jetons personnels (`Authorization: Bearer nvk_pat_…` ; les anciens jetons `gsm_…` restent valables) depuis la page « Jetons d'API » : lecture seule par défaut, durée 30 j / 90 j / 1 an / sans expiration (lecture seule uniquement : un jeton qui autorise les modifications expire toujours), montrés une fois et stockés hachés, dernière utilisation visible, révocation immédiate ; jamais plus de droits que leur propriétaire, et jamais utilisables pour gérer le compte (mot de passe, 2FA, jetons, connexion en tant que). Limite par jeton (120 requêtes par minute, 60 modifications par heure) ; un jeton refusé 20 fois (403/404) en 5 minutes est suspendu, son propriétaire prévenu par e-mail, et seul celui-ci peut le réactiver depuis la page « Jetons d'API » |
| Profil | Chacun change son nom et son adresse e-mail. L'adresse demande le mot de passe (ou un code 2FA), puis le code à 6 chiffres envoyé à la nouvelle adresse (15 minutes, 5 essais, 5 demandes par heure) ; l'ancienne adresse est prévenue, les autres sessions sont fermées, les codes et liens déjà envoyés cessent de fonctionner. Sans relais SMTP configuré, un membre de l'équipe change son adresse tout de suite, sans code (inscrit comme non vérifié dans l'audit). Impossible par jeton d'API ou en « connexion en tant que » |
| Notifications par personne | Par famille (sécurité, serveurs, exploitation, sites, compte), e-mail et panneau séparément. Un membre de l'équipe, administrateur principal compris, peut tout désactiver ; un client garde sécurité et compte. Chaque changement est inscrit à l'audit (`user.notifications_updated`) et la page Équipe signale qui ne reçoit plus les e-mails de sécurité. Les codes de connexion, invitations et liens de mot de passe partent toujours |
| Fonctionnalités par forfait | Chaque forfait choisit ce qui est inclus : WordPress, Git, SSH, tâches planifiées, e-mails des sites, boîtes mail, outils de base, copie entre environnements, règles web, jetons d'API, agents IA (désactivée par défaut). Refus côté API pour les comptes clients (jamais pour l'équipe), éléments masqués dans l'interface, message clair si un appel est refusé |
| Transfert de site | L'équipe rattache un site à un autre client (confirmation par le nom) avec environnements, domaines, sauvegardes et historique ; accès des collaborateurs de l'ancien client retirés ; refusé si la messagerie du domaine appartient encore à l'ancien client ; deux propriétaires prévenus. [P-1] la ressource reste dans le projet Coolify d'origine |
| Monitoring du serveur (équipe) | Mesure chaque minute par le panneau lui-même (aucun processus en plus) : processeur, charge, mémoire, disque, mémoire du panneau ; historique 24 h (pas de 5 min), 7 et 30 jours (moyennes et pics horaires gardés 90 jours) ; alertes processeur saturé, mémoire ou disque presque pleins (une fois par 6 h) |
| Terminal web | Par environnement (Fichiers → Terminal), dans le conteneur d'outils du site. Aucun mot de passe : le panneau génère une clé ed25519 jetable par session (clé privée en mémoire seulement, 60 s pour se connecter, usage unique), la passerelle SSH demande au panneau de la vérifier. Origine de la page contrôlée, 3 terminaux par personne, fermeture après 15 min d'inactivité ou 4 h, chaque session journalisée (durée, volume) |
| Clés SSH des comptes | À la création d'un compte SFTP/SSH, par défaut le panneau génère une paire ed25519 : clé privée téléchargée une seule fois et jamais conservée, empreinte affichée, commande de connexion prête. Mot de passe ou clé personnelle toujours possibles |
| Accès SSH au serveur (équipe) | Tentatives refusées et comptes inexistants comptés par adresse IP et par jour, adresses bloquées signalées, chaque connexion réussie gardée, alerte e-mail sur une connexion depuis une nouvelle adresse ; journaux bruts compressés chaque nuit (zstd -19) et gardés 365 jours (`LOG_ARCHIVE_DAYS`) |
| Intrusions (équipe) | Adresses IP bloquées par CrowdSec avec le type d'attaque (force brute SSH, scan WordPress, robots…), durée, déblocage motivé et journalisé |
| Diagnostic HTTPS | Par environnement, à la demande : certificat (émetteur, validité, jours restants), HTTP/2 négocié, HTTP/3 annoncé (en-tête Alt-Svc), redirection http → https, HSTS, noindex. Vérification quotidienne des certificats avec alerte 14 jours avant l'expiration. HTTP/3 lui-même n'est pas testé (pas de client QUIC dans Node) |
| Webhooks sortants (Intégrations) | Chaque événement du journal d'audit (site, déploiement, sauvegarde, sécurité, WordPress…) envoyé en JSON à une adresse choisie : filtre par famille, signature `X-Navirack-Signature: sha256=<HMAC-SHA256 du corps>`, en-têtes `X-Navirack-Event` et `X-Navirack-Delivery`, réessais (1 min → 6 h), test, pause. Webhooks de plateforme (équipe) ou par client (propriétaire, HTTPS public uniquement, adresses privées refusées), activables par forfait. Premier point d'extension pour des modules externes |
| Annonces | Maintenances prévues, incidents et informations publiés par l'équipe : bandeau pour tous les utilisateurs (incidents non masquables), envoi facultatif par e-mail aux propriétaires des comptes, fin et historique |
| Serveur (équipe) | Système d'exploitation (version, mises à jour en attente dont sécurité, redémarrage nécessaire, mises à jour automatiques) remonté par l'agent ; charge, mémoire et disque de la machine ; mémoire du panneau, taille et latence de la base, file d'opérations et e-mails en attente ; état du moteur de déploiement, de l'agent, du serveur de messagerie et de l'envoi SMTP ; dernière exécution de chaque tâche automatique |
| Installation en un clic | WordPress à la création d'un site PHP (titre, langue, identifiant administrateur — « admin » refusé —, e-mail) : installé juste après le premier déploiement avec la base du site, mot de passe fort montré une fois et effacé de la file d'opérations après exécution |
| Fichiers sensibles bloqués | Le proxy répond 403 à `.env`, `.git/`, `.htaccess`, `.htpasswd`, `.user.ini`, journaux (`*.log`, `error_log`), sauvegardes et exports (`*.sql`, `*.sql.gz`, `*.bak`, `*.old`, `*~`, `wp-config.php.*`), clés (`*.pem`, `*.key`), bases SQLite, `composer.json`/`.lock`, fichiers Docker… avant même que la requête n'atteigne le site (routeur prioritaire, aucune configuration du site ne le contourne). Actif par défaut sur tout le serveur (réglage du superadministrateur, Sécurité › Fichiers sensibles). Le client garde la main : dans la page Protection d'un site, il peut les rendre accessibles après avoir accepté une décharge (texte versionné, qui dégage l'hébergeur de toute responsabilité), enregistrée avec son auteur et sa date dans le journal d'audit. Appliqué à chaud. `/.well-known/` reste servi |
| Préproduction protégée | En-tête `X-Robots-Tag: noindex, nofollow` automatique sur tout environnement autre que la production (réglable dans les règles web), en plus de la capture des e-mails hors production |
| WordPress | Onglet par site (détecté automatiquement) : mises à jour disponibles, mise à jour d'un élément ou de tout avec sauvegarde et retour automatique, politique automatique de nuit (correctifs seulement ou tout), mode maintenance (503), extensions activées/désactivées, nouveau mot de passe administrateur montré une fois ; vue d'ensemble de tous les sites WordPress et mise à jour de toute la flotte |
| Conformité | Contrôles techniques automatisés avec leurs bases légales (RGPD, LCEN, DSA…), formulaire public de signalement `/signaler` |
| E-mails système | File d'envoi avec reprises (SMTP), modèles sans secret, copie de chaque alerte dans le panneau (cloche), préférences par famille (sécurité et compte non désactivables) |
| Boîtes mail | Domaines de messagerie (clé DKIM générée, enregistrements DNS à copier et vérifiés : MX, SPF fusionné, DKIM, DMARC, autoconfiguration), boîtes (mot de passe, taille, suspension, espace utilisé), alias et listes de diffusion, adresse attrape-tout, suppression confirmée par l'adresse ; limites par forfait. Serveur Stalwart (option `--with-mail`) lisant les comptes dans des vues SQL via un rôle en lecture seule. **Vos données restent à vous** : export d'une boîte en tâche de fond (ZIP avec chaque dossier et chaque message en .eml, pièces jointes comprises, un fichier mbox par dossier pour Thunderbird ou Apple Mail, inventaire `manifest.json` ; en option un second ZIP des seules pièces jointes, sans doublons), lien de téléchargement valable 24 h et une seule fois, puis fichier effacé ; import depuis un autre serveur IMAP (dossiers et indicateurs copiés, reprise sans doublon par Message-ID + taille, mot de passe gardé chiffré pendant la tâche puis effacé, jamais journalisé ; serveurs des réseaux privés refusés) ou depuis un fichier .zip de .eml ou .mbox (envoi direct limité en taille, ou fichier déposé par SFTP dans un site), avec progression, rapport et erreurs. **Quitter un cPanel** (`/mail/import`, équipe seulement) : depuis la sauvegarde complète d'un compte cPanel ordinaire, sans accès revendeur ni root, prise par Navirack (jeton d'API ou mot de passe, effacé dès la sauvegarde récupérée) ou envoyée depuis l'ordinateur (envoi par morceaux qui reprend après une coupure) ; l'archive est lue au fil de l'eau sans être décompressée sur le disque, puis chaque domaine est attribué à un client et ses boîtes, dossiers, indicateurs, dates, redirections internes et mots de passe (empreinte copiée, jamais affichée) sont recréés ; relancer avec une sauvegarde plus récente n'ajoute que les nouveaux messages. Non repris : redirections vers l'extérieur (listées à la fin), boîtes au format mdbox. Répondeur (objet, message, dates), filtres simples (expéditeur ou objet contient → dossier, suppression, transfert) et antispam par boîte (sensibilité, expéditeurs acceptés ou refusés) appliqués par un script Sieve géré par le panneau. Webmail SnappyMail en option (`--with-webmail`, sur `webmail.<nom du serveur de messagerie>`). Une seule tâche de messagerie à la fois, message par message, sans processus permanent |
| Sauvegardes des mails | À part des sauvegardes des sites et du serveur, sur les mêmes destinations et sous le même interrupteur général (`/mail/backups`). Chaque boîte est sauvegardée seule, chaque nuit à 3 h UTC par défaut ; heures, conservation (14 jours, 4 semaines, 3 mois) et destination dans « Réglages des sauvegardes », puis heures propres ou aucune sauvegarde automatique **par client** (par le client lui-même si l'équipe l'autorise). **Restaurer** un message, une sélection, un dossier, une boîte entière ou toutes les boîtes d'un client, à la date voulue, dans les dossiers d'origine ou dans un dossier à part ; recherche par objet, expéditeur ou destinataire et filtre « n'est plus dans la boîte », sans ouvrir la sauvegarde. Une restauration ajoute seulement : ce qui est déjà là est ignoré, rien n'est remplacé ni supprimé, et la relancer ne crée pas de doublon. Une boîte supprimée reste récupérable 30 jours (réglable) avec son mot de passe, ses règles et ses alias . Si le serveur de messagerie redémarre pendant le travail, la tâche l'attend (5 minutes) et reprend. Le panneau garde une copie compressée de chaque boîte dans `mail-work/backups` : seuls les nouveaux messages sont lus, mais cette copie occupe le disque du serveur. `navirack restore-platform` remet aussi les boîtes |
| Envoi depuis ce serveur | Par défaut, sans fournisseur : file d'attente en base, signature DKIM par domaine et par client, remise directe aux serveurs des destinataires (port 25, IPv4), nouvelles tentatives pendant 48 h (réglable). Limites réglables par site (envois simultanés, taille, attente), pause générale, et file d'un site à vider ; un site bloqué ou suspendu n'envoie plus rien. Paramètres > E-mail vérifie le port 25, l'adresse IP, le DNS inverse et les enregistrements SPF, DKIM et DMARC, donne les lignes à copier et les ajoute lui-même quand Navirack gère la zone DNS. Rien n'écoute sur Internet : aucun relais ouvert ([ADR 0025](adr/0025-mail-sent-by-the-server-itself.md)). Un domaine qui n'a que l'adresse d'une ligne DNS générique (`*`) la perdrait dès qu'un enregistrement est écrit sous son nom : le panneau lui donne d'abord sa propre adresse, ou prévient s'il ne gère pas la zone. Avec `--cloudflare-token`, le proxy valide lui-même le certificat du panneau par DNS : donnez au panneau sa propre ligne A, une ligne `*` ne suffit pas. |
| Relais SMTP | Au choix, à la place de l'envoi depuis ce serveur : un seul relais (Brevo, Mailgun, Amazon SES, Postmark…) pour les e-mails du panneau et ceux des sites : à l'installation (`--smtp-url`, `--mail-from`, ou question en terminal) ou dans Paramètres > E-mail (fournisseurs préremplis, mot de passe chiffré par `APP_KEY`, e-mail de test), relais global qui l'emporte sur `SMTP_URL` ; chaque serveur peut le personnaliser pour ses sites depuis sa page (« Personnaliser pour ce serveur ») |
| E-mails des sites | Passerelle `mail-gateway` (même image que le panneau) sur le réseau des sites (`navirack-smtp-relay:587`) : elle demande au panneau les identifiants, la politique et le relais, puis transmet au relais sans rien garder sur disque, ou remet le message signé à la file d'envoi du panneau quand le serveur envoie lui-même ; `mail()` de PHP (WordPress) y passe par msmtp sans réglage dans le site (`sendmail_path` écrit par environnement, à la reconstruction) ; identifiants SMTP par environnement injectés en variables, quotas horaire et journalier par forfait (en destinataires), blocage automatique et alerte en cas de pic, refus de l'usurpation d'expéditeur, capture hors production, journal sans contenu (30 jours), vérification SPF/DKIM/DMARC |
| Pare-feu applicatif (WAF) | CrowdSec AppSec vérifié par le proxy : règles de patch virtuel des failles publiées et règles génériques (injections, XSS…). Une seule instance partagée, sans processus par site ; actif d'office pour WordPress, au choix pour les autres applications (règles web) ; laisse passer si le pare-feu ne répond pas. Installation : `navirack waf-setup` |
| Multi-clients | Données par client, accès et permissions par site, étanchéité entre clients (404). Le modèle de données sait représenter des sous-clients (`clients.parent_id`) : leurs droits et quotas sont toujours appliqués, mais la création et la gestion de revendeurs relèvent du module Hébergeurs (voir « Édition libre et module Hébergeurs ») |
| Import de sites | Site WordPress, PHP ou statique repris d'un autre hébergeur (Fichiers > Importer un site). **Depuis l'ordinateur** : une archive des fichiers (.zip, .tar.gz) et l'export de la base (.sql, .sql.gz ou second .zip) envoyés ensemble, par morceaux, avec reprise après une coupure ; ou une sauvegarde complète cPanel, déposée par SFTP ou donnée par un lien https. Les fichiers sont vérifiés à part avant de toucher au site (chemins, liens, bombes de décompression, place sur le disque, export entier), puis sauvegarde, remplacement des fichiers, chargement de la base et, pour WordPress, `wp-config.php` rebranché (préfixe compris) et ancienne adresse remplacée partout, données sérialisées et JSON des constructeurs de pages compris. Étape et pourcentage affichés, restauration automatique en cas d'échec, rapport de ce qui reste à faire. Pas de taille maximale : seule la place du disque compte. Un autre site PHP reçoit ses fichiers et sa base ; son fichier de réglages est à compléter à la main. Un site Git ne s'importe pas : ses fichiers viennent de son dépôt |
| Transfert entre deux serveurs | Paramètres > Changement de serveur : l'ancien Navirack donne un code (second facteur demandé, 24 h pour l'utiliser), le nouveau le reçoit, montre les clients et les sites avec leur type, puis copie ceux qui sont cochés : client, forfait, comptes, réglages, variables, fichiers, base, Redis et PostgreSQL du site. Les sites restent en ligne sur l'ancien ; chaque copie s'ouvre sur une adresse d'essai, sans envoi d'e-mail ni tâche planifiée. Échanges scellés de bout en bout, reprise après une coupure, seules les différences voyagent. **Boîtes mail** (onglet E-mail de l'import) : par domaine, avec clé DKIM, mots de passe, tailles, répondeurs, filtres, alias et tous les messages ; puis, toutes les heures, seulement les nouveaux messages de l'ancien serveur, jusqu'à deux jours après le changement du DNS (ADR 0026). **Applications du catalogue** (onglet Applications) : réglages, mots de passe et volumes ; la copie reste arrêtée ici jusqu'à sa mise en service, qui se fait d'un seul tenant avec les sites qui l'utilisent, et tous reviennent à l'ancien serveur si l'un d'eux échoue (ADR 0027). **Clients** (onglet Clients) : ceux qui n'ont encore ni site, ni application, ni boîte mail, avec forfait, comptes et mots de passe ; un revendeur garde ses limites, ses forfaits, sa marque, ses liens et ses propres clients (il arrive aussi tout seul avec le premier site d'un de ses clients) ; la marque, les liens et les forfaits de la plateforme. À rebrancher soi-même : module Hébergeurs et licence, jeton du logiciel de facturation, Navirack Cloud (ADR 0028). Pas repris : comptes de l'équipe, clients privés (ADR 0023). **Mise en service** : page de maintenance sur l'ancien serveur, copie des derniers changements, reprise des certificats, puis l'ancien serveur renvoie ses visiteurs vers le nouveau en attendant le DNS (les zones Cloudflare liées à l'ancien sont changées toutes seules, les autres enregistrements sont affichés et vérifiés) ; un échec rend le site à l'ancien serveur, et le retour reste possible des deux côtés. Limites : pendant le renvoi, le site voit l'adresse de l'ancien serveur ; pas de renvoi derrière le proxy de Coolify ni en HTTPS sans certificat (ADR 0024) |
| DNS | Connexion Cloudflare avec le compte de chaque client (jeton d'API vérifié, chiffré, jamais réaffiché) : zones, enregistrements (A, AAAA, CNAME, MX, TXT, CAA, SRV, NS, proxy Cloudflare), « pointer ce site vers le serveur », options de sécurité par zone (chiffrement complet ou strict, HTTPS forcé, TLS minimal, niveau de sécurité dont le mode « sous attaque », contrôle du navigateur), vidage du cache. Ou DNS faisant autorité sur le serveur (PowerDNS, option `--with-dns`) pour ceux qui ne veulent pas de Cloudflare |
| Services | Catalogue d'applications (PostgreSQL, Valkey, Meilisearch…), image Docker ou fichier Compose, à côté des sites : chacun isolé dans son réseau, sans port ouvert, mots de passe générés et chiffrés. Portée au choix : un site, un client, ou le serveur entier (l'équipe désigne alors les comptes clients, aucun au départ). Un propriétaire en ajoute dans les limites de son forfait (nombre, processeur, mémoire, disque) ; la fonction est désactivée dans les forfaits tant que l'équipe ne l'active pas. Un service s'arrête avec son client suspendu et suit son site en cas de transfert. Limites : ses données ne sont pas dans les sauvegardes des sites ; le disque compté est celui de ses volumes, de ses images et de ce que ses conteneurs écrivent ; avec un domaine, son conteneur web rejoint le réseau du proxy, où les autres sites du serveur peuvent joindre tous ses ports : gardez-y un mot de passe ; un retour à la version précédente (`navirack rollback`) ou à une sauvegarde du panneau (`navirack restore`) arrête les services que les données restaurées ne connaissent pas, sans effacer leurs données (sur un serveur secondaire, arrêtez-les avant) |
| Modules | Services séparés (n'importe quel langage) installés par le super-admin depuis leur adresse : événements signés, contrôles avant création de site, déploiement ou écriture de fichier (refus possible ; mode d'échec « laisser passer » ou « refuser »), compte de service pour l'API, lien vers leurs écrans. Exemple fourni : `modules/upload-guard` (refuse les portes dérobées PHP). Voir `modules/README.md` |
| Navigation | Recherche rapide Ctrl+K / ⌘K (sites, environnements, domaines, clients, pages ; sans accents, au clavier), interface adaptée au téléphone, mises à jour en direct |
| IA | « Expliquer cette erreur » sur un déploiement échoué (données masquées), suggestion appliquée uniquement après confirmation. Serveur MCP pour les agents IA (`/api/mcp`, jeton d'API) : outils de lecture et trois actions (déployer, redémarrer ou arrêter, sauvegarder) déclarées destructrices quand elles le sont ; texte écrit par des tiers (journaux, commits, extensions, noms choisis par les clients) renvoyé entre balises `<donnees_non_fiables>` à nonce, pour que l'agent ne le prenne pas pour des consignes ; secrets masqués dans chaque réponse ; sessions liées au jeton ; chaque appel journalisé, accepté ou refusé, avec ses arguments masqués, la session et le nom déclaré du client d'IA ; coupure immédiate avec `AI_ACCESS=off` |
| Accès IA | Depuis la page « Agents IA (MCP) » (option de forfait « Agents IA », désactivée par défaut), un accès dédié à un agent (`Authorization: Bearer nvk_ai_…`, distinct des jetons `nvk_pat_`) : niveau maximal N0 (lecture), N1 (actions sans risque : sauvegarde, redémarrage, cron, scan, déploiement hors production) ou N2 (réversible : déploiement en production, retour arrière, configuration) ; permissions choisies (jamais SSH, base de données ni gestion des accès) ; sites nommés (au moins un pour un client), clients nommés pour l'équipe dès qu'elle autorise une action ; option « hors production » ; adresses IP ou plages IPv4 autorisées ; budget quotidien d'actions (20 par défaut, 200 au plus) ; durée 7, 30 ou 90 jours (30 au plus pour l'équipe). Chaque route est classée (`apps/api/src/lib/ai-policy.ts`) et toute route non classée est refusée (N4). N3 (restauration, variables, domaines, DNS, fichiers…) est refusé en attendant l'approbation humaine par clé d'accès ou code 2FA ; N4 (suppression, SSH, comptes, facturation…) ne l'est jamais. Chaque action et chaque refus est journalisé (`ai.*`), toute nouvelle adresse IP prévient le propriétaire par e-mail, et l'agent lit son activité (`ai_activity`) |

## Édition libre et module Hébergeurs

**Le cœur (navirack-server) est libre et gratuit**, pour les particuliers comme pour les agences : tout ce qui est décrit dans ce document (sites, technologies, sauvegardes, sécurité, messagerie, DNS, plusieurs serveurs, modules externes…) fonctionne sans licence ni limite. Le code est destiné à être publié sous licence AGPL-3.0.

Le **module Hébergeurs** est un module privé, payant, pensé pour les sociétés d'hébergement. Il est facturé **par serveur et par mois** et activé par une **clé de licence signée**. Il ajoute :
- **revendeurs** : l'équipe fait d'un client un revendeur (forfaits qu'il peut vendre, quotas de clients et de sites) ; le revendeur crée et gère ses propres clients, et se connecte « en tant que » eux (journalisé) ;
- **marque blanche** : nom, logo, couleur, contact du support et noms d'hôte du panneau, pour la plateforme ou par revendeur, appliqués à l'interface, à la page de connexion et aux e-mails ;
- **provisionnement depuis la facturation** : API `/api/provisioning/…` (création idempotente, suspension, résiliation douce, changement de forfait, relevé d'usage, liens de connexion directe à usage unique) et module serveur WHMCS.

Sans le module, ces écrans et ces routes n'existent pas : le panneau affiche la marque Navirack par défaut et fonctionne normalement.

**Chargement.** Au démarrage, le panneau cherche le module dans `NAVIRACK_PRO_DIR` (`/opt/navirack-pro` dans le conteneur, monté en lecture seule depuis `/opt/navirack-pro` sur l'hôte). Il ne le charge que si une licence valide de la même édition est installée ; le module s'enregistre alors dans le processus du panneau par une interface stable et documentée (`apps/api/src/extensions/types.ts` côté API, `apps/web/src/extension-host.ts` côté interface). Les pages du module ne font pas partie de l'interface libre : le navigateur les charge à la demande depuis le panneau lui-même (`/api/extensions/…`, même origine, sans `eval`).

**Licences.** Une licence est un petit fichier JSON signé (Ed25519) : titulaire, édition, nombre de serveurs autorisés, fonctions, dates d'émission et d'échéance. Elle est vérifiée hors ligne avec une clé publique intégrée au panneau (`apps/api/src/extensions/licence-keys.ts`) ; aucune clé privée ne se trouve dans ce dépôt. Installation : `navirack licence install <fichier>` (ou la page « Licence » de l'administration, réservée au super-admin) ; état : `navirack licence status`. Le module s'ajoute avec `install.sh --pro <archive> [--licence <fichier>]` ou `navirack pro install <archive>`.

**Une licence échue ou dépassée n'arrête ni ne ralentit jamais un site.** Pendant 14 jours (après l'échéance, ou après le premier constat d'un nombre de serveurs supérieur à la licence), tout continue avec un avertissement ; ensuite, seules les actions d'administration du module (écritures) sont refusées, avec un message clair. La consultation, la marque blanche déjà en place, les connexions et tout le reste du panneau continuent de fonctionner.

## Architecture

```
apps/api   Fastify 5 + TypeScript — API REST, SSE, worker (opérations, planificateur, e-mails)
apps/web   React 19 + Vite + Tailwind 4 + TanStack Query — interface servie par l'API
packs/     Définitions des technologies (pack.yaml, schema.json, modèles Dockerfile)
deploy/    Point d'entrée du conteneur, exemples SFTPGo et ContainerSSH
```

Le panneau dialogue avec deux abstractions :

- **Orchestrateur** (`ORCHESTRATOR=native|kubernetes|coolify|fake`) : crée, déploie, démarre et arrête les sites.
  - `native` (par défaut à l'installation) : Navirack pilote Docker lui-même sur chaque serveur, par son agent (voir « Moteur natif » ci-dessous). Aucune dépendance à Coolify.
  - `kubernetes` (moteur pris en charge n°2) : les sites tournent dans un cluster Kubernetes, un espace de noms par client (voir « Kubernetes (support n°2) »). Pour les hébergeurs qui exploitent déjà un cluster.
  - `coolify` : **connecteur optionnel**, les sites deviennent des applications Coolify (API Coolify).
  - `fake` : simulation (développement, tests, démonstration).
- **Agent serveur** (`agent/`, Go, bibliothèque standard uniquement, binaire de ~9 Mo, mémoire limitée à 512 Mo par systemd, environ 15 Mo utilisés) : tourne sur l'hôte en root, écoute sur `/run/navirack/agent.sock` (monté seulement dans le conteneur du panneau, jeton `AGENT_TOKEN` exigé, aucun port réseau). Il exécute :
  - sauvegardes restic (locales ou S3/R2) et dumps MariaDB ;
  - fichiers des volumes (résolution sous la racine, liens symboliques sortants refusés, écritures atomiques) ;
  - WP-CLI dans un conteneur d'outils qui partage les volumes et le réseau du site (non-root, sans capacités, secrets passés par l'entrée standard) ;
  - ClamAV et quarantaine chiffrée (AES-256-GCM) : analyse d'un site (page Alertes et quarantaine) ou de tout le serveur en un seul passage (Sécurité › Antivirus, et chaque nuit), les signatures (environ 1 Go) n'étant chargées qu'une fois ; ClamAV de l'hôte s'il est installé (`--with-antivirus` ou `navirack antivirus enable`), sinon un conteneur jetable `clamav/clamav:stable` (volumes en lecture seule, signatures dans le volume `navirack-clamav-db`, `freshclam` toutes les 6 h au plus) ;
  - `docker stats` et `docker logs` ;
  - état du système (apt/dnf), événements SSH (journald), archives zstd, CrowdSec.

  Les outils gourmands qu'il lance (restic, ClamAV, compression, constructions) tournent chacun dans un scope systemd à part (`navirack-job-*`), hors de la limite de 96 Mo de l'agent, avec un faible poids CPU et disque.

  L'agent est livré dans l'image du panneau et installé par `install.sh` (service `navirack-agent`). Sans lui, le panneau reste en simulation.

Base de données : PostgreSQL en production ; PGlite (Postgres embarqué) en développement et pour les tests (`DATABASE_URL=pglite:./.data/navirack` ou `pglite:memory`).

## Démarrage en développement

Node 22 ou plus récent.

```bash
npm install
cp .env.example .env            # puis renseigner ADMIN_PASSWORD (12 caractères min.)
set -a; . ./.env; set +a
npm run seed -w apps/api        # plans par défaut + super-administrateur
npm run dev                     # API :3001, interface :5173
```

Tout fonctionne sans Coolify ni Docker grâce à l'orchestrateur et à l'agent simulés (`ORCHESTRATOR=fake`, ou `ORCHESTRATOR=native` avec l'agent simulé).

## Moteur natif

Le moteur natif (`apps/api/src/orchestrator-native.ts`, `agent/engine.go`) remplace Coolify sur n'importe quel serveur Linux avec Docker. Le panneau envoie chaque appel à l'agent du serveur qui héberge l'environnement (socket local, ou serveur secondaire relié au panneau).

**Serveurs secondaires.** Depuis la page Serveurs, « Installer par SSH » : adresse IP et clé SSH privée, utilisées une seule fois et jamais conservées. Le panneau installe Docker et l'agent, qui garde ensuite le lien lui-même en HTTPS sortant (aucun port à ouvrir). L'agent n'exécute que les ordres signés par le panneau (clé Ed25519 dérivée de `APP_KEY`, épinglée à l'installation dans `AGENT_PANEL_KEY`) : un ordre non signé, destiné à un autre serveur, trop ancien ou rejoué est refusé. Le terminal root de chaque serveur passe par son agent ; il est enregistré, réservé au super-admin, et le propriétaire du serveur peut le couper sur la machine (`AGENT_ROOT_TERMINAL=off` dans `agent.env`, ou le fichier `root-terminal.off` dans le dossier des données).

**Pare-feu de chaque serveur.** Page du serveur, section « Pare-feu » (lecture : équipe ; modification : super-admin ; API `GET|PUT /api/servers/:id/firewall`, `POST …/firewall/confirm`, `POST …/firewall/rollback`, utilisables aussi depuis Navirack Cloud). Ports ou plages ouverts ou refusés, en TCP, UDP ou les deux, pour tout le monde, les réseaux internes seulement (plages privées, `fc00::/7`, `fe80::/10`, WireGuard, plus les réseaux ajoutés) ou des adresses choisies ; adresses bloquées et de confiance ; IPv4 et IPv6. L'agent applique les règles avec nftables dans sa propre table `inet navirack`, sans jamais toucher aux autres (Docker, CrowdSec, fail2ban, ufw, firewalld). Les ports publiés par Docker, que ufw ne voit pas, sont filtrés aussi (chaîne `forward`, port d'origine avant la traduction d'adresse). Garde-fous : SSH (ports lus dans `sshd -T`) et le panneau (`AGENT_FIREWALL_PROTECTED`, `80,443` par défaut) restent ouverts tant qu'aucune règle ne les cite, ne peuvent pas être fermés à tout le monde, et restent ouverts aux sessions SSH en cours et à l'adresse de l'administrateur. Chaque modification est annulée par le serveur lui-même sans confirmation dans le délai choisi (1 à 10 min) : par l'agent, et par une minuterie systemd si l'agent s'arrête. Les règles confirmées sont dans `$NAVIRACK_DATA/firewall/` et rechargées au démarrage (`navirack-firewall.service`).

- **Déploiement** : l'agent prépare le contexte de construction (code récupéré par `git fetch --depth 1` de la référence demandée, ou fichiers seuls), construit l'image `navirack-site/<site>:<travail>` en tâche de fond (un travail à la fois par serveur, priorité basse), démarre le nouveau conteneur à côté de l'ancien, attend qu'il réponde en HTTP (sonde de l'agent depuis l'hôte, aucun outil requis dans l'image), puis retire l'ancien : le site reste en ligne pendant la bascule. En cas d'échec, l'ancienne version continue de servir. Journal de construction en direct dans le panneau.
- **Conteneur du site** `navirack-<site>` : étiquettes `navirack.managed=true` et `navirack.env=<site>`, limites processeur et mémoire du forfait (sans swap), processus plafonnés, toutes les capacités Linux retirées (les images qui démarrent en root gardent seulement de quoi changer d'utilisateur), `no-new-privileges`, aucun port publié, jamais le socket Docker, journaux plafonnés, redémarrage automatique sauf arrêt depuis le panneau. Volume `navirack_vol_<site>` monté sur le dossier persistant du pack. Les variables passent par un fichier `0600` (jamais sur une ligne de commande), les étiquettes Traefik par un fichier également.
- **Retour arrière** : vers l'une des 3 dernières images gardées (`AGENT_KEEP_IMAGES`), avec les mêmes réglages ; les plus anciennes sont supprimées, sauf celle déployée et toute image qu'un conteneur utilise encore.
- **Bases en un clic** (Redis/Valkey, PostgreSQL) : conteneurs `navirackdb-<type>-<site>` sur le réseau privé de l'environnement (`navirack_net_<site>`), sans port publié ; mot de passe passé par fichier `0600`. Arrêtées et redémarrées avec le site.
- **Réseaux** : `navirack_net_<site>` (privé : le site, ses bases, ses sessions SFTP/terminal) et `navirack-edge` (le proxy, les sites et la MariaDB partagée). Le réseau `navirack` du panneau et de sa base PostgreSQL n'est jamais rejoint par un site.
- **Proxy Navirack** `navirack-proxy` (Traefik v3, environ 50 Mo) : ports 80/443, certificats Let's Encrypt (défi HTTP-01), fournisseur Docker limité aux conteneurs `navirack.managed=true` du réseau `navirack-edge`, fournisseur de fichiers pour le pare-feu partagé `navirack-waf@file`, l'adresse du panneau et les **routes des sites** : l'agent écrit un fichier `site-<environnement>.yml` par environnement (routeurs HTTP/HTTPS et middlewares des règles web) dans `$NAVIRACK_DATA/proxy/dynamic`, que Traefik relit seul. Ajouter ou retirer un domaine ou un sous-domaine, ou changer une règle web, réécrit ce fichier uniquement : le conteneur continue de tourner, aucune image n'est reconstruite (besoin des sites SaaS). Le conteneur ne garde que son service Traefik (la bascule sans coupure des déploiements est inchangée) et un routeur inactif (`ClientIP(0.0.0.0/32)`) qui empêche Traefik de créer un routeur par défaut sans les middlewares. Un conteneur créé avant cette version passe aux routes en fichier à son prochain déploiement (le premier changement de domaine le redéploie une fois). Avec le proxy de Coolify (interconnexion), les routes restent dans les étiquettes et un changement de domaine redéploie le site. Système de fichiers en lecture seule, socket Docker en lecture seule, aucune capacité sauf l'écoute sur 80/443.
- **Interconnexion avec Coolify** : si le proxy de Coolify tient déjà 80/443 sur le serveur, `navirack-proxy` n'est pas démarré ; les sites rejoignent aussi le réseau `coolify` et le Traefik de Coolify les route par leurs étiquettes (entrées `http`/`https`, résolveur `letsencrypt` [P-1]). Rien n'est modifié dans Coolify. Le choix est fait par `install.sh`, noté dans `install.json` et dans `agent.env` (`AGENT_PROXY_MODE=navirack|coolify|none`).
- **Isolement** : le moteur ne touche qu'aux conteneurs, volumes et réseaux étiquetés `navirack.managed=true` pour l'environnement concerné. Un conteneur du même nom créé par quelqu'un d'autre (Coolify, l'hôte) est refusé par l'agent, et le panneau refuse toute référence qu'il n'a pas enregistrée (`apps/api/src/orchestrator-guard.ts`).
- **Mise en veille automatique** : le réglage `sleep_after_min` est enregistré (étiquette `navirack.sleep-after-min`) mais aucun moteur ne met encore un site en veille ni ne le réveille à la première visite ; l'arrêt et le démarrage manuels fonctionnent. À faire : un réveil à la demande léger dans le proxy (de type Sablier), sans processus par site.
- **Changer de moteur** : un environnement déployé par Coolify puis redéployé par le moteur natif repart en `navirack-<site>` ; l'application Coolify d'origine n'est pas supprimée (à retirer dans Coolify).

Vérifications (les tests navigateur sont décrits dans `e2e/README.md`) :

```bash
npm run typecheck
npm test                        # 139 tests (+ 4 avec l'agent réel : NAVIRACK_AGENT_BIN=…)
cd agent && go test ./...       # agent : 11 tests (restic réel ; Docker réel avec NAVIRACK_AGENT_DOCKER=1) d'intégration (PGlite en mémoire)
npm run build
```

## Kubernetes (support n°2)

Docker (moteur natif) reste le moteur par défaut. Kubernetes est le deuxième moteur pris en charge, pour les hébergeurs qui exploitent un cluster ; Podman viendra ensuite. Code : `apps/api/src/orchestrator-kubernetes.ts`, `apps/api/src/k8s/` ; manifestes : `deploy/kubernetes/`. Navirack parle directement à l'API du cluster (HTTPS, sans bibliothèque cliente ni `kubectl`) et reste indépendant de Coolify. **[P-1] Tout ce qui suit est testé contre une API Kubernetes simulée, pas encore sur un vrai cluster.**

**Correspondance**

| Navirack | Kubernetes |
|---|---|
| Client | Espace de noms `navirack-<client>` (étiquette `navirack.managed=true`, Pod Security `baseline` imposé, `restricted` signalé), `ResourceQuota` `navirack-quota` (`K8S_QUOTA_*`, aucun `LoadBalancer` ni `NodePort`), `LimitRange` `navirack-limits`, `NetworkPolicy` `navirack-default-deny`, `RoleBinding` `navirack-panel` |
| Environnement | `Deployment` `navirack-<site>` (1 réplique), `Service`, `Ingress` (classe `K8S_INGRESS_CLASS`, certificat par cert-manager si `K8S_TLS_ISSUER`), `PersistentVolumeClaim` `navirack-<site>-data` (`K8S_STORAGE_CLASS`, `K8S_VOLUME_SIZE_GB`), `Secret` des variables, deux `NetworkPolicy` |
| Référence de l'environnement | `navirack-<client>/<site>` ; déploiement `navirack-<client>/<site>@b<…>` (construction) ou `@r<…>` (retour arrière) |
| Base en un clic | `StatefulSet` + `Service` + `Secret` `navirackdb-redis-<site>` / `navirackdb-pg-<site>` dans l'espace du client, volume par `volumeClaimTemplates` |

Tout objet créé porte `navirack.managed=true` et `navirack.env=<site>` (les noms trop longs pour Kubernetes sont coupés et complétés d'une empreinte).

**Sécurité des conteneurs des sites** : limites processeur et mémoire du forfait (demandes = `K8S_CPU_REQUEST_RATIO` et `K8S_MEMORY_REQUEST_RATIO` des limites), `allowPrivilegeEscalation: false`, toutes les capacités retirées, profil seccomp `RuntimeDefault`, aucun jeton de compte de service monté, `runAsNonRoot` avec l'uid de l'utilisateur du pack (`node` 1000, `app` 10001, `www-data` 33, `nobody` 65534 ; le kubelet ne peut vérifier qu'un uid numérique). Système de fichiers racine en lecture seule pour Node, Python, Go et Java (`/tmp` en mémoire) ; les images PHP l'écrivent ailleurs et le gardent modifiable. Les images qui démarrent en root (Nginx du pack statique, bases) gardent seulement `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID`, comme avec Docker. Un conteneur d'amorçage copie dans un volume neuf ce que l'image contient au dossier persistant (ce que Docker fait seul pour ses volumes) : nécessaire aux packs PHP et statique.

**Réseau** : un site ne reçoit que le trafic du contrôleur d'entrée (`K8S_INGRESS_NAMESPACE`) sur son port ; il peut joindre le DNS du cluster, ses propres bases et Internet, mais pas les réseaux internes ni l'adresse de métadonnées du nuage (`K8S_EGRESS_EXCEPT`). Les bases ne reçoivent que le trafic du site de leur environnement et ne sortent pas. L'application réelle de ces règles dépend du CNI (Calico, Cilium… ; Flannel seul ne les applique pas). [P-1]

**Constructions** : Kubernetes n'exécute que des images d'un registre. Chaque déploiement lance un `Job` dans l'espace `navirack-build` : récupération Git (`git fetch --depth 1`, adresse dans un `Secret` du Job, jamais lue en retour par le panneau), contexte (Dockerfile et fichiers générés, mêmes règles que le moteur natif), puis **BuildKit rootless** (`buildctl-daemonless.sh`) qui pousse `K8S_REGISTRY/<site>:<travail>` avec les identifiants du `Secret` `navirack-registry-push`. Le `Deployment` n'est mis à jour qu'une fois l'image poussée ; la nouvelle version démarre à côté de l'ancienne (`maxSurge 1`, `maxUnavailable 0`) et ne reçoit le trafic qu'une fois prête. Si elle ne démarre pas (image introuvable, plantages répétés, délai dépassé), l'image et les variables précédentes sont remises.
- *Pourquoi BuildKit rootless et pas Kaniko* : Kaniko a été archivé par Google en juin 2025 (il ne survit que par des reprises de la communauté) et s'exécute en root dans son conteneur ; BuildKit est le constructeur de Docker (mêmes Dockerfile et même comportement que le moteur natif), activement maintenu, et tourne en uid 1000 sans privilège. Contrepartie : il demande des profils seccomp et AppArmor non confinés, d'où l'espace `navirack-build` dédié (Pod Security `privileged`, aucun site, aucun trafic entrant, quota propre).
- *Règle P0 (une construction ne ralentit jamais un site)* : classe de priorité `navirack-build-low` (sous tous les pods, ne déloge jamais personne), petites demandes processeur (donc faible poids en cas de contention) et limites dures (`K8S_BUILD_CPU`, `K8S_BUILD_MEMORY_MB`), quota de `navirack-build`, durée maximale 45 min, nœuds dédiés possibles (`K8S_BUILD_NODE_SELECTOR`, `K8S_BUILD_TOLERATIONS`). Les sites ont la priorité `navirack-site`. Une construction qui attend des ressources l'indique dans le journal.
- *Retour arrière* : le `Deployment` repointe vers l'une des `K8S_KEEP_IMAGES` dernières images (liste gardée dans son annotation `navirack.images`), avec les variables actuelles. Les anciennes étiquettes ne sont pas effacées du registre par Navirack : régler une rétention dans le registre (par exemple « tag retention » de Harbor).
- Dépôts Git : seules les adresses `https://` (jeton éventuel dans l'adresse) sont acceptées par ce moteur.

**Démarrer, arrêter, mettre en veille** : arrêter met le `Deployment` et les bases de l'environnement à 0 réplique (aucun processeur ni mémoire consommé, volumes gardés) ; démarrer les remet à 1. C'est donc aussi la mise en veille, sans rien de plus. Le réveil automatique à la première visite n'est pas fait (il faudrait un composant du type KEDA HTTP ou Sablier devant le contrôleur d'entrée) ; `sleep_after_min` est seulement noté en annotation. Redémarrer pose l'annotation de `kubectl rollout restart` : les pods sont remplacés un par un. L'état vient des conditions du `Deployment` (`Available`, `Progressing`). Supprimer retire uniquement les objets `navirack.managed=true` de cet environnement (volumes compris) ; l'espace du client n'est jamais supprimé.

**Fonctions de l'agent sur Kubernetes**

| Fonction | État |
|---|---|
| Gestionnaire de fichiers, commandes, taille du volume | Par `pods/exec` (WebSocket) dans le conteneur du site, en tant que son utilisateur non root ; chemins passés en arguments (jamais interprétés par un shell), résolus sous le volume, liens symboliques sortants refusés. Demande `sh`, `readlink`, `stat`, `head`, `timeout` dans l'image (présents dans toutes les images des packs, absents des images *distroless*). Le site doit être démarré. |
| Journal de l'application | `pods/log` du conteneur du site ; journaux d'accès et d'erreurs : ceux du contrôleur d'entrée (non repris pour le moment) |
| Processeur et mémoire | `metrics.k8s.io` (metrics-server), à défaut 0 |
| Sauvegardes et restaurations, WP-CLI, analyses antivirus et quarantaine, imports, copie entre environnements, installation en un clic | **Non disponibles** : refus explicite (jamais d'exécution sur l'hôte Docker à la place). Conception retenue : des `Job` d'outils (restic, `wordpress:cli`, ClamAV) qui montent le volume de l'environnement (sur le même nœud pour un volume `ReadWriteOnce`), ou les instantanés CSI (`VolumeSnapshot`) pour les sauvegardes. |
| Terminal web | ContainerSSH sait se connecter à Kubernetes (backend `kubernetes`) : à configurer pour ouvrir la session dans le pod du site ; non branché pour le moment |
| MariaDB partagée (WordPress) | Toujours servie par l'agent de l'hôte : sur un cluster, une MariaDB extérieure ou un opérateur reste à brancher |
| Règles web (redirections, en-têtes, protection par mot de passe, fichiers sensibles) | Les étiquettes Traefik du moteur natif ne s'appliquent pas à un `Ingress` ; à traduire en `Middleware` de Traefik (CRD) |
| Transfert d'un site vers un autre client, plusieurs clusters | Non pris en charge : un site transféré est redéployé dans l'espace du nouveau client, les objets de l'ancien espace restent à supprimer ; un seul cluster par panneau (les serveurs secondaires restent des hôtes Docker) |

**Isolement** : (1) le panneau refuse toute référence qui n'a pas la forme du moteur Kubernetes ou qu'il n'a pas enregistrée, et tout espace de noms qui n'est pas celui d'un de ses clients (`orchestrator-guard.ts`) ; (2) le moteur refuse d'agir dans un espace sans `navirack.managed=true` et de modifier ou supprimer un objet sans `navirack.managed=true` et l'étiquette `navirack.env` de l'environnement (un objet du même nom créé par quelqu'un d'autre n'est pas touché) ; (3) les droits du compte de service (`deploy/kubernetes/rbac.yaml`) : `navirack-controller` au niveau du cluster ne permet que de créer et étiqueter des espaces et d'y lier `navirack-tenant` ; `navirack-tenant` (lié par Navirack dans chaque espace client) couvre exactement les objets d'un environnement ; `navirack-builder` dans `navirack-build` ; (4) une `ValidatingAdmissionPolicy` (`deploy/kubernetes/admission.yaml`, Kubernetes 1.30+) fait refuser par l'API elle-même toute écriture du panneau hors des espaces `navirack.managed=true` et toute création d'espace qui ne s'appelle pas `navirack-*`.

**Secrets** : le jeton du compte de service et le certificat d'autorité sont lus dans des fichiers (`K8S_TOKEN_FILE`, `K8S_CA_FILE`, ou le jeton monté dans le pod, relu chaque minute car il tourne), jamais sur une ligne de commande, jamais journalisés, et masqués dans tous les messages d'erreur, comme les valeurs des variables et les adresses Git avec identifiants. Les variables d'environnement vont dans un `Secret` par version (celui de la version précédente est gardé pour le retour automatique), jamais dans le `Deployment`, le `Job` ou son `ConfigMap`.

**Installation**

- *Panneau dans le cluster* (sans Helm) : `kubectl apply -f deploy/kubernetes/build.yaml -f deploy/kubernetes/rbac.yaml -f deploy/kubernetes/admission.yaml`, créer le secret de poussée (`kubectl -n navirack-build create secret docker-registry navirack-registry-push …`), compléter les `CHANGE-ME` de `deploy/kubernetes/panel.yaml` (image, domaine, `K8S_REGISTRY`, mots de passe) puis `kubectl apply -f deploy/kubernetes/panel.yaml`. Le panneau utilise le jeton monté de `navirack/navirack-panel`.
- *Panneau hors du cluster* (sur un serveur Navirack classique) : appliquer les mêmes `build.yaml`, `rbac.yaml`, `admission.yaml`, créer un jeton pour `navirack/navirack-panel` (`kubectl -n navirack create token navirack-panel --duration=…` ou un `Secret` de type `kubernetes.io/service-account-token`), l'écrire dans un fichier lisible du seul panneau, et régler `ORCHESTRATOR=kubernetes`, `K8S_API_URL`, `K8S_TOKEN_FILE`, `K8S_CA_FILE`.
- Prérequis du cluster : un contrôleur d'entrée (Traefik par défaut), cert-manager pour les certificats, une classe de stockage, un CNI qui applique les `NetworkPolicy`, metrics-server (facultatif), un registre joignable par les nœuds.

| Variable | Rôle | Défaut |
|---|---|---|
| `K8S_API_URL`, `K8S_TOKEN_FILE` (ou `K8S_TOKEN`), `K8S_CA_FILE` | API du cluster, jeton et autorité (panneau hors du cluster) | configuration interne au cluster |
| `K8S_SERVICE_ACCOUNT`, `K8S_TENANT_ROLE` | Compte de service du panneau (`espace:nom`) et `ClusterRole` lié dans chaque espace client (vide : droits donnés autrement) | `navirack:navirack-panel`, `navirack-tenant` |
| `K8S_REGISTRY` | Préfixe des images construites (`registre/projet`) | obligatoire |
| `K8S_REGISTRY_PUSH_SECRET` | `Secret` dockerconfigjson de `navirack-build` (poussée) | `navirack-registry-push` |
| `K8S_REGISTRY_PULL_CONFIG_FILE` | Fichier dockerconfigjson (lecture seule) copié dans chaque espace client (`navirack-registry-pull`) | — (registre public) |
| `K8S_BUILD_NAMESPACE`, `K8S_BUILDKIT_IMAGE`, `K8S_GIT_IMAGE` | Espace et images des constructions (à épingler sur une version) | `navirack-build`, `moby/buildkit:rootless`, `alpine/git:latest` |
| `K8S_BUILD_CPU`, `K8S_BUILD_MEMORY_MB` | Limites d'une construction | `1`, `2048` |
| `K8S_BUILD_PRIORITY_CLASS`, `K8S_SITE_PRIORITY_CLASS` | Classes de priorité (`deploy/kubernetes/build.yaml`) | `navirack-build-low`, `navirack-site` |
| `K8S_BUILD_NODE_SELECTOR`, `K8S_BUILD_TOLERATIONS` | Nœuds des constructions : `clé=valeur,…` et `clé[=valeur][:Effet],…` | — |
| `K8S_KEEP_IMAGES` | Images proposées au retour arrière | `3` |
| `K8S_INGRESS_CLASS`, `K8S_INGRESS_NAMESPACE` | Classe d'entrée et espace du contrôleur (seule source autorisée vers les sites) | `traefik`, `traefik` |
| `K8S_TLS_ISSUER`, `K8S_TLS_ISSUER_KIND` | Émetteur cert-manager (vide : pas de section TLS) et sa sorte (`cluster-issuer` ou `issuer`) | —, `cluster-issuer` |
| `K8S_STORAGE_CLASS`, `K8S_VOLUME_ACCESS_MODE`, `K8S_VOLUME_SIZE_GB`, `K8S_DB_VOLUME_SIZE_GB` | Volumes des sites et des bases | classe par défaut, `ReadWriteOnce`, `5`, `2` |
| `K8S_QUOTA_CPU`, `K8S_QUOTA_MEMORY_MB`, `K8S_QUOTA_STORAGE_GB`, `K8S_QUOTA_PODS` | Quota de chaque espace client | `4`, `8192`, `50`, `30` |
| `K8S_CPU_REQUEST_RATIO`, `K8S_MEMORY_REQUEST_RATIO` | Demandes en part des limites du forfait | `0.1`, `0.5` |
| `K8S_EGRESS_EXCEPT` | Plages interdites en sortie aux sites | réseaux privés, `169.254.0.0/16`, `100.64.0.0/10` |
| `K8S_REDIS_IMAGE`, `K8S_POSTGRES_IMAGE` | Images des bases en un clic | `valkey/valkey:8-alpine`, `postgres:17-alpine` |

## Installation sur un serveur (recommandée)

Depuis le dépôt (privé ou public), sur un serveur avec Docker (avec ou sans Coolify), en root ou avec sudo :

```bash
git clone <dépôt> /opt/navirack-src && cd /opt/navirack-src
sudo sh deploy/install.sh --domain panel.exemple.ci --admin-email moi@exemple.ci
# options : --domain panel.exemple.ci  --port 8090  --acme-email moi@exemple.ci  --install-docker  --security-updates
#           --no-proxy  (pas de proxy Navirack sur 80/443)   --no-builder  (pas de constructeur à faible priorité)
#           --engine coolify --coolify-url http://<ip>:8000 --coolify-token <jeton>   (connecteur Coolify optionnel)
#           --image <registre/image> --version <tag>   (utiliser une image publiée au lieu de construire)
#           --no-mariadb  (pas de base partagée pour les sites)   --with-antivirus  (ClamAV sur l'hôte)
#           --with-dns --nameservers ns1.exemple.ci,ns2.exemple.ci [--dns-ip <IP publique>]   (DNS du serveur, PowerDNS)
#           --pro navirack-pro-<version>.tar.gz [--licence <fichier>]   (module Hébergeurs sous licence, facultatif)
```

- **Image construite sur le serveur** : lancé depuis une copie du dépôt, l'installeur construit l'image `navirack-local:src-<commit>` (quelques minutes, environ 1 Go de mémoire pendant la construction). `navirack update` fait `git pull`, reconstruit, sauvegarde, et revient en arrière si la nouvelle version ne démarre pas.
- **Dépôt privé** : donnez au serveur une clé de déploiement en lecture seule (`ssh-keygen -t ed25519 -f ~/.ssh/navirack_deploy`, puis `gh repo deploy-key add navirack_deploy.pub -R <propriétaire>/<dépôt>`), et clonez avec cette clé.
- **Moteur** : natif par défaut (Docker piloté par Navirack, sans Coolify). Le proxy Navirack (`navirack-proxy`) est démarré si les ports 80/443 sont libres ; si le proxy de Coolify les tient, interconnexion (voir « Moteur natif ») ; si un autre programme les tient, les sites tournent sans être publiés (`navirack proxy start` une fois les ports libérés).
- **Systèmes** : Debian et Ubuntu sont la cible principale (testée). Famille Red Hat (RHEL, Rocky, Alma, CentOS Stream, Fedora) détectée et prise en charge via Docker, moins éprouvée. Windows Server : non pris en charge (Linux et Docker requis).
- **Mises à jour de sécurité du système** (option) : `--security-updates` active unattended-upgrades (Debian/Ubuntu) ou dnf-automatic en mode sécurité (Red Hat).
- **DNS du serveur** (option) : `--with-dns --nameservers ns1.exemple.ci,ns2.exemple.ci` ajoute PowerDNS, publié sur le port 53 de l'adresse publique seulement (`--dns-ip`, détectée sinon). Les deux noms doivent pointer vers ce serveur (enregistrements « glue » chez le registraire). Sans cette option, la page DNS propose Cloudflare seulement.
- **Messagerie complète** (option) : `--with-mail --mail-hostname mail.exemple.ci` ajoute Stalwart (ports 25, 465, 587, 993). Le proxy de Cloudflare ne relaie pas le courrier : l'adresse IP du serveur devient publique, un serveur dédié est recommandé. L'installation relie elle-même Stalwart au panneau (`navirack mail-setup` la refait) : annuaire SQL du panneau, domaines, clés DKIM, quotas. Tout passe par un compte maître (`STALWART_MASTER_USER`, mot de passe `STALWART_MASTER_PASSWORD` généré dans `secrets.env`) : le panneau n'a jamais besoin du mot de passe des boîtes.
- **Webmail** (option, avec `--with-mail`) : `--with-webmail` ajoute SnappyMail sur `webmail.<mail-hostname>` via le proxy de Coolify (ou sur `127.0.0.1:8092` pour un autre proxy) et affiche le lien « Webmail » dans la page des boîtes. Choix de SnappyMail plutôt que Roundcube : il ne parle qu'IMAP/SMTP, n'a besoin d'aucune base de données (réglages en fichiers) et occupe environ 50 Mo au repos ; Roundcube demande une base (au minimum SQLite) et plus de mémoire. Démarré seulement avec cette option (profil Compose `webmail`).
- **À côté de Coolify** : projet, réseaux et ports séparés (8000 jamais utilisé ; 80/443 laissés au proxy de Coolify s'il les tient). Avec `--domain`, le panneau est publié par le proxy qui sert les sites (Navirack ou Coolify) et n'ouvre aucun port public. Essayé avec un vrai Coolify 4 (Traefik) sur Debian 12 : le proxy de Coolify doit être Traefik (l'installation refuse son proxy Caddy) ; s'il est arrêté, 80/443 lui sont laissés. Le nettoyage automatique de Coolify garde les images de Navirack utiles aux retours en arrière (étiquette `coolify.managed`) ; laissez désactivées ses options « Delete Unused Volumes » et « Delete Unused Networks », qui toucheraient les sites arrêtés. Un changement de domaine y redéploie le site (quelques secondes d'interruption).
- À la fin, l'installation affiche un lien vers l'assistant de première connexion (code d'installation, compte et mot de passe, double authentification). Aucun e-mail n'est nécessaire.
- **Coolify : connecteur optionnel**. Pour déployer les sites par Coolify plutôt que par le moteur natif : `--engine coolify --coolify-url … --coolify-token …` (ou, après coup, `ORCHESTRATOR=coolify`, `COOLIFY_URL` et `COOLIFY_TOKEN` dans `/opt/navirack/navirack.env`, puis `navirack restart`). Le panneau ne reste en simulation que si l'agent serveur ne tourne pas (ou avec `ORCHESTRATOR=fake` d'une installation antérieure : passez `ORCHESTRATOR=native`).

| Emplacement | Contenu | À la désinstallation |
|---|---|---|
| `/opt/navirack` | fichiers de la pile, réglages (`navirack.env`) | retiré |
| `/usr/local/bin/navirack` | commande d'administration | retirée |
| `/usr/local/bin/navirack-agent` | agent serveur, service systemd `navirack-agent` | retiré |
| `/var/lib/navirack` | base de données, **secrets** (`secrets.env`), sauvegardes, `install.json` | conservé, sauf `--purge` |
| `/opt/navirack-pro` | module Hébergeurs, s'il est installé (lecture seule pour le panneau) | conservé (`navirack pro remove` pour le retirer) |

**Installations antérieures au nom Navirack** (commande `gsm`). Rien n'est à faire à la main et rien n'est perdu : la commande d'installation (relancée, elle met à jour) suffit. Elle installe la nouvelle commande `navirack`, qui fait le passage pendant `navirack update` :

- le panneau s'arrête quelques instants ; le projet Docker Compose, le service et le réseau du panneau prennent le nom `navirack` ;
- la base PostgreSQL et son rôle `gsm` sont renommés en place en `navirack` (rien n'est copié ni supprimé), la table `gsm_meta` devient `navirack_meta` ;
- les réglages sont traduits : `GSM_*` devient `NAVIRACK_*` dans `stack.env` et dans les réglages de l'agent, `gsm.env` devient `navirack.env`, le socket de l'agent passe dans `/run/navirack` ;
- l'image `gsm-local` devient `navirack-local`, les images du terminal `gsm/tools-*` deviennent `navirack/tools-*`, le constructeur `gsm-builder` devient `navirack-builder` ;
- les sauvegardes `gsm-*.sql.gz` sont renommées `navirack-*.sql.gz`, `/opt/gsm` est déplacé vers `/opt/navirack` et `/opt/gsm-pro` vers `/opt/navirack-pro` ;
- le service `gsm-agent` devient `navirack-agent` (mêmes réglages) et la commande `gsm` est retirée ;
- avec la messagerie, le rôle de lecture `navirack_mail_ro` est créé sur les vues `navirack_mail_*` (même mot de passe). Pointez Stalwart dessus, puis lancez `navirack mail-finish-rename` pour retirer l'ancien rôle `gsm_mail_ro` et ses vues.

Le dossier de données `/var/lib/gsm` est déplacé vers `/var/lib/navirack` (un simple renommage sur le même disque ; panneau, agent et proxy arrêtés quelques secondes). Puis l'agent passe le proxy et les sites aux nouveaux noms, sans perte : réseau `navirack-edge` (la MariaDB partagée reste joignable sur les deux réseaux pendant le passage), proxy `navirack-proxy` (les certificats déjà obtenus sont gardés, aucun n'est redemandé), puis chaque site l'un après l'autre : ses bases et ses fichiers sont copiés dans des volumes aux nouveaux noms (copie vérifiée : même nombre de fichiers, même taille), le nouveau conteneur doit répondre avant de recevoir le trafic, et les anciens conteneurs et volumes ne sont retirés qu'ensuite. Si un site ne répond pas sous son nouveau nom, l'ancien redémarre tel quel et l'agent réessaie plus tard ; `navirack status` liste les sites encore en cours. Les instantanés restic des sites prennent l'étiquette `navirack`. Restent tels quels, parce qu'ils sont inscrits ailleurs : le nom des bases MariaDB des sites déjà créés (dans leur `wp-config.php`), le sélecteur DKIM des domaines de messagerie déjà publiés (dans leur DNS) et le préfixe des destinations de sauvegarde déjà créées (dans le stockage). En cas d'échec, la mise à jour revient d'elle-même à l'ancienne version et à ses anciens noms ; une fois les sites déplacés, `navirack rollback` vers une version antérieure au renommage est refusé (elle ne les reconnaîtrait pas). Les jetons `gsm_` / `gsmsrv_` / `gsmp_` et les licences `gsm-licence-1` déjà émis restent valables. Les serveurs secondaires lisent encore leurs anciens réglages `GSM_*` jusqu'à ce qu'ils soient rejoints de nouveau ; leur agent y déplace aussi le proxy et les sites.

### Commande `navirack`

Premier administrateur : tant qu'il n'a pas créé son compte, le panneau ouvre l'assistant `/setup` à la place de la connexion. Sans le code d'installation (affiché à la fin de l'installation, seule son empreinte est gardée), un visiteur ne peut rien faire ; 20 essais par adresse et par quart d'heure. Code perdu : `navirack setup-code`. Tant qu'aucun relais SMTP n'est réglé, une notice « Action à compléter » reste en haut du panneau.

**Adresse du panneau** : Paramètres > Adresse (ou `navirack domain <nom>`). Le DNS est vérifié, le panneau redémarre, puis la nouvelle adresse doit répondre en HTTPS en 150 s, sinon l'ancienne est remise en place. L'ancienne adresse continue de mener au panneau (`NAVIRACK_FORMER_DOMAINS`) jusqu'à son retrait ; elle ne peut pas être retirée tant qu'un serveur secondaire existe. Les clés d'accès sont liées à l'adresse : elles sont à recréer après un changement.

Les invitations envoient un lien à usage unique (48 h) pour choisir le mot de passe. L'installation et `navirack update` affichent des étapes numérotées avec le temps écoulé ; le détail des commandes longues (apt, construction de l'image) va dans `/var/log/navirack.log` (`tail -f` pour le suivre en direct).

```bash
navirack status                     # services, version, espace utilisé
navirack backup                     # export de la base (10 derniers gardés dans /var/lib/navirack/backups)
navirack backup --all               # sauvegarde globale : base du panneau + tous les sites, vers la destination par défaut
navirack restore-platform --kit <kit> # serveur perdu : reconstruit le panneau puis restaure tous les sites (confirmation : RESTAURER)
navirack update [version]           # sauvegarde, mise à jour, retour automatique si la nouvelle version ne démarre pas
navirack rollback                   # retour à la version d'avant la dernière mise à jour, avec les données du panneau d'alors
navirack restore <fichier>          # confirmation demandée
navirack setup-code                 # nouveau code d'installation, tant que la première connexion n'a pas été faite
navirack domain [<nom>]             # affiche ou change l'adresse du panneau (--forget <nom> retire une ancienne)
navirack password-link <e-mail>     # lien à usage unique (24 h) pour choisir le mot de passe de ce compte
navirack uninstall                  # retire le panneau, CONSERVE les données (confirmation oui/non)
navirack uninstall --purge          # supprime aussi toutes les données : il faut taper SUPPRIMER
                                    # (non interactif : --yes-delete-all-data). Un dernier export est gardé dans /root.
navirack doctor                     # Docker, moteur, proxy, mémoire, disque
navirack proxy status               # proxy Navirack des sites (start | restart | stop)
navirack licence status             # licence du module Hébergeurs : état, serveurs utilisés / autorisés, échéance
navirack licence install <fichier>  # installe une licence (lue par le panneau sur l'entrée standard), puis redémarre le panneau
navirack pro install <archive>      # ajoute ou met à jour le module Hébergeurs ; navirack pro remove pour le retirer
navirack migrate                    # installation antérieure au nom Navirack : renomme commande, dossier et agent (fait aussi par update)
```

Les sites (conteneurs `navirack-<site>` ou applications Coolify) et leurs volumes ne sont jamais touchés par la désinstallation. Avec `--purge`, le proxy Navirack part avec les données : les sites ne sont plus publiés, et **les bases de données de tous les sites (WordPress, PHP) ainsi que les sauvegardes gardées sur le serveur sont supprimées** ; la commande exporte d'abord ces bases dans `/root/navirack-final-…-bases-des-sites.sql.gz` et refuse de continuer si cet export échoue (sauf `--no-final-backup`). Exception : la base MariaDB partagée s'arrête avec le panneau, les sites qui l'utilisent (WordPress…) sont en erreur jusqu'à la réinstallation (données gardées sans `--purge`).

### Mises à jour sans perte

`navirack update` ne touche jamais aux sites (conteneurs, fichiers, bases des sites) : seul le panneau change. Dans l'ordre :

1. nouvelle image construite (ou téléchargée) pendant que l'ancienne version continue de tourner ; un échec ici ne change rien ;
2. attente de la fin des opérations en cours (déploiement, sauvegarde, restauration, import), 2 heures au plus par défaut (réglable dans le panneau : serveur > Travail en arrière-plan ; ou `NAVIRACK_UPDATE_WAIT`, en minutes) ;
3. export de la base du panneau dans `/var/lib/navirack/backups/pre-update/` (5 derniers gardés, à part des exports quotidiens) et copie des fichiers de la pile ;
4. redémarrage sur la nouvelle version, qui met le schéma à niveau elle-même ;
5. si elle ne répond pas en 2 minutes : fichiers, version et données d'avant remis en place automatiquement.

À l'arrêt, le panneau laisse jusqu'à 50 s à l'opération en cours pour finir. Une opération coupée malgré tout (redémarrage, panne) est close comme « interrompue » au démarrage suivant, pour ne pas bloquer la file de son site ; si elle réécrivait le site (restauration, import, copie, mise à jour), sa sauvegarde de sécurité est remise en place. Il suffit ensuite de la relancer.

Si un problème apparaît plus tard, `navirack rollback` revient à la version précédente avec les données du panneau d'avant la mise à jour (export des données du moment gardé avant). Ce qui a été fait dans le panneau entre-temps est perdu : à utiliser peu après une mise à jour. Un seul retour est possible, et l'image précédente doit encore être sur le serveur (ne pas lancer `docker image prune -a` juste après une mise à jour).

**Versions publiées (production) ou branche (pré-production).** Une installation faite sur un tag de version (`v1.0.0`, `v1.1.0`…, ce que fait l'installeur par défaut) suit les versions publiées : `navirack update` récupère les tags et passe au plus récent (numéros comparés comme des versions, `v1.10.0` après `v1.9.0`). Une installation faite sur une branche (`NAVIRACK_REF=dev-env`, pré-production) suit cette branche, commit par commit (versions `src-<commit>`).

**Depuis le panneau** : la version courante (`v1.0.0`) est affichée en haut du menu, avec un bouton « Mettre à jour » dès qu'une version plus récente est publiée ; il ouvre une fenêtre qui liste les versions apportées puis suit la mise à jour en direct. La page Administration › Mises à jour (super-administrateurs) montre la version installée, le canal suivi (tags ou branche), les versions et commits que la mise à jour apporte, puis la mise à jour ou le retour arrière en un clic, suivis en direct : étapes numérotées avec leur durée, journal complet de la commande, résultat, historique des 20 dernières exécutions. Les tags (ou la branche) sont vérifiés toutes les 6 heures (pastille dans le menu). C'est la même commande `navirack update` (ou `rollback`), lancée par l'agent serveur dans une unité systemd à part (`navirack-update-<id>`) : elle survit au redémarrage du panneau et au remplacement de l'agent, et la page reprend le suivi après le redémarrage. Tout est gardé sur le serveur dans `/var/lib/navirack/updates/<id>/` (`output.log`, `events.jsonl`, `meta.json`, code de sortie).

### Réinstallation et reprise

Après `navirack uninstall` (données conservées), relancer `install.sh` reprend tout tel quel : mêmes secrets, comptes, clients, sites et configuration ; le port et le domaine précédents sont retrouvés. Une version **plus récente** met les données à niveau automatiquement (version du schéma enregistrée en base) ; une version **plus ancienne** refuse de démarrer sur des données plus récentes plutôt que de les abîmer.

`secrets.env` contient la clé de chiffrement : sans elle, les mots de passe stockés sont illisibles. Sauvegardez `/var/lib/navirack` en entier.

### Ressources

Mesuré avec PostgreSQL 16 pendant la suite complète de tests navigateur : panneau **82 Mo au repos, 97 Mo au pic** (mémoire réellement occupée, PSS) ; PostgreSQL **43 à 52 Mo** pour l'ensemble de ses processus ; environ une requête par seconde au repos. Plafonds : 768 Mo (panneau, pour les imports SQL de 50 Mo) et 192 Mo (base). Interface : chargée page par page et précompressée (Brotli) — 90 Ko transférés au premier affichage au lieu de 502 Ko.

Tests de l'installation : `sh e2e/install/test-install.sh` (96 vérifications : installation, moteur natif et proxy Navirack, interconnexion avec le proxy de Coolify, refus et confirmation, désinstallation avec et sans données, reprise depuis une version antérieure, mise à jour défaillante avec retour, mise à jour pendant une opération puis `navirack rollback`, migration d'une installation antérieure au renommage (`navirack` → `navirack`), protection contre la rétrogradation, port occupé, proxy Coolify, messagerie et rôle en lecture seule). Les conteneurs y sont simulés par des processus locaux (PostgreSQL réel, application construite). Passage d'un serveur antérieur au nom Navirack avec un vrai Docker (site nginx, base PostgreSQL et proxy Traefik sous les anciens noms, puis l'agent actuel) : `sh e2e/rename/test-rename.sh` (12 vérifications : plus aucun objet sous l'ancien nom, fichiers et lignes identiques, site servi pendant et après le passage, certificats gardés).

## Variante : déploiement comme ressource Coolify

1. Créer dans Coolify une ressource de type Docker Compose pointant sur ce dépôt (`docker-compose.yml` : panneau + PostgreSQL).
2. Définir les variables d'environnement ci-dessous (au minimum `APP_KEY`, `HOOK_SECRET`, `PUBLIC_URL`, `POSTGRES_PASSWORD`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `COOLIFY_URL`, `COOLIFY_TOKEN`).
3. Attribuer un domaine au service `panel` (port 3001).
4. Au démarrage, le conteneur applique le schéma, crée le super-administrateur s'il n'existe pas, puis lance l'API et le worker. Au premier accès, le personnel doit activer la double authentification.

En production, le panneau **refuse de démarrer** si `APP_KEY` (32 caractères min.), `HOOK_SECRET`, `DATABASE_URL` ou `PUBLIC_URL` manque, ou si `ORCHESTRATOR=coolify` sans URL ni jeton, ou `ORCHESTRATOR=kubernetes` sans `K8S_REGISTRY`. Une valeur d'`ORCHESTRATOR` autre que `native`, `kubernetes`, `coolify` ou `fake` est refusée.

> `APP_KEY` chiffre les secrets stockés (mots de passe de bases, secrets de webhooks). Ne jamais la changer après la mise en service et la sauvegarder hors du serveur.

### Variables d'environnement

| Variable | Rôle | Défaut |
|---|---|---|
| `DATABASE_URL` | `postgres://…` ou `pglite:<chemin>` | `pglite:./.data/navirack` |
| `APP_KEY` | Clé de chiffrement des secrets (≥ 32 caractères) | obligatoire en production |
| `HOOK_SECRET` | Secret partagé avec SFTPGo et ContainerSSH | obligatoire en production |
| `PUBLIC_URL` | URL publique du panneau (liens dans les e-mails ; son nom d'hôte et son origine servent aux clés d'accès) | `http://localhost:5173` |
| `ORCHESTRATOR` | `native` (moteur natif), `kubernetes` (cluster, réglages `K8S_*` : voir « Kubernetes (support n°2) »), `coolify` (connecteur optionnel) ou `fake` (simulation) | `fake` ; `native` écrit par `install.sh` |
| `COOLIFY_URL`, `COOLIFY_TOKEN` | Instance Coolify et jeton d'API (connecteur Coolify) | — |
| `COOLIFY_SERVER_UUID`, `COOLIFY_DESTINATION_UUID` | Serveur et réseau cibles des applications | — |
| `SMTP_URL` | Relais SMTP, ex. `smtp://identifiant:clé@smtp-relay.brevo.com:587` ou `smtps://user:pass@smtp.exemple.ci:465` ; remplacé par Paramètres > E-mail s'il est réglé ; sans relais, le serveur envoie lui-même les e-mails | — |
| `MAIL_DIRECT` | `off` : le serveur n'envoie jamais lui-même ; sans relais, les e-mails du panneau sont alors écrits dans le journal et ceux des sites sont différés | actif |
| `MAIL_FROM` | Expéditeur des e-mails du panneau | `Navirack <no-reply@<domaine du panneau>>` |
| `SSH_HOST`, `SFTP_HOST` | Noms d'hôte affichés aux clients | `ssh.localhost`, `sftp.localhost` |
| `REQUIRE_STAFF_2FA` | 2FA (TOTP ou clé d'accès) obligatoire pour le personnel | `true` en production |
| `AUTH_EMAIL_CODE` | `on` / `off` : connexion par code envoyé par e-mail | `on` |
| `AUTH_PASSWORD` | `on` / `off` : connexion par mot de passe (`off` la refuse ; restent le code e-mail et les clés d'accès) | `on` |
| `SESSION_TTL_HOURS` | Durée des sessions | `12` |
| `NAVIRACK_PRO_DIR` | Dossier du module Hébergeurs (chargé seulement avec une licence valide) | `/opt/navirack-pro` |
| `NAVIRACK_LICENCE_FILE` | Fichier de licence installé au démarrage s'il diffère de celui enregistré (déploiement comme ressource Coolify) | — |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Premier super-administrateur (créé seulement s'il n'existe aucun super-administrateur actif : changer ensuite son adresse dans le profil est sans risque) | — |
| `ANTHROPIC_API_KEY`, `AI_MODEL` | Active l'assistant d'explication des erreurs | désactivé, `claude-sonnet-5-5` |
| `AI_ACCESS` | `off` ferme le serveur MCP des agents IA (réponse 503), sans toucher aux sites ni au reste de l'API | `on` |
| `TOKEN_READS_PER_MINUTE`, `TOKEN_WRITES_PER_HOUR` | Limites par jeton d'API (requêtes, modifications) | `120`, `60` |
| `TOKEN_FAILURES_MAX` | Refus (403/404) en 5 minutes avant suspension d'un jeton | `20` |
| `WORDFENCE_API_KEY` | Active la synchronisation de la base de vulnérabilités | désactivé |
| `DNS_TARGET` | IP (ou nom) vers laquelle les clients font pointer leurs domaines ; sert à la vérification DNS | — |
| `MAIL_GATEWAY_HOST`, `MAIL_GATEWAY_PORT` | Passerelle SMTP vue par les sites | `navirack-smtp-relay`, `587` |
| `MAIL_SPF_INCLUDE`, `MAIL_DKIM_SELECTOR` | Vérification SPF/DKIM du fournisseur d'envoi | — |
| `MAIL_HOSTNAME` | Nom du serveur de messagerie (MX, IMAP, SMTP) | — |
| `TERMINAL_SSH_HOST`, `TERMINAL_SSH_PORT` | Passerelle SSH (ContainerSSH) jointe par le terminal web ; sans elle : terminal indisponible en production (passerelle de démonstration en développement) | —, `2222` |
| `TERMINAL_HOST_FINGERPRINT` | Empreinte attendue de la clé de la passerelle (`SHA256:…`) ; sans elle, la première est enregistrée puis exigée | — |
| `STALWART_URL` | Adresse interne de Stalwart 1.3 (administration par JMAP : domaines, DKIM, quotas, règles) ; sans elle : mode simulation | — |
| `MAIL_WEBMAIL_URL` | Lien vers un webmail, affiché aux clients (`https://webmail.<MAIL_HOSTNAME>` avec `--with-webmail`) | — |
| `STALWART_MASTER_USER`, `STALWART_MASTER_PASSWORD` | Compte maître Stalwart (`STALWART_RECOVERY_ADMIN` dans `stack.mail.yml`) : administration, et accès aux boîtes pour l'export, l'import, les règles, la sauvegarde et la restauration | — |
| `STALWART_IMAP_HOST`, `STALWART_IMAP_PORT` | IMAP de Stalwart joint par le panneau (certificat vérifié au nom `MAIL_HOSTNAME`, sauf sur le réseau interne : nom sans point) | `stalwart`, `993` |
| `MAIL_WORK_DIR` | Espace de travail des exports et imports de boîtes, et copie locale des boîtes sauvegardées | dossier temporaire ; `/var/lib/navirack-mail` (dossier `mail-work` des données) avec `--with-mail` |
| `MAIL_IMPORT_MAX_MB`, `MAIL_SITE_FILE_MAX_MB`, `MAIL_MAX_MESSAGE_MB` | Taille maximale d'un fichier envoyé pour import, d'un fichier pris dans un site, d'un message copié | `2048`, `64`, `64` |
| `MAIL_MIGRATION_MAX_MB` | Taille maximale d'une sauvegarde cPanel à importer (le serveur garde toujours 2 Go libres) | `51200` |
| `MAIL_JOB_PAUSE_MS` | Pause entre deux messages d'une tâche de messagerie (laisse le disque aux sites) | `5` |
| `MAIL_IMPORT_ALLOW_PRIVATE` | `1` autorise l'import depuis un serveur IMAP d'un réseau privé | refusé |
| `PACKS_DIR` | Dossier des packs de technologies | `/app/packs` dans l'image |
| `PORT`, `HOST` | Écoute HTTP | `3001`, `0.0.0.0` |

Réglages du moteur natif dans `agent.env` (écrits par `install.sh` sur chaque serveur) :

| Variable | Rôle | Défaut |
|---|---|---|
| `AGENT_PROXY_MODE` | `navirack` (proxy Navirack ; l'ancienne valeur `gsm` est acceptée), `coolify` (interconnexion avec le proxy de Coolify) ou `none` | `navirack` |
| `AGENT_EDGE_NETWORK` | Réseau partagé par le proxy, les sites et la MariaDB | `navirack-edge` |
| `AGENT_PROXY_ENTRY_HTTP`, `AGENT_PROXY_ENTRY_HTTPS`, `AGENT_PROXY_CERTRESOLVER` | Noms des entrées et du résolveur de certificats du proxy | `web`, `websecure`, `navirackle` ; `http`, `https`, `letsencrypt` en interconnexion [P-1] |
| `AGENT_PROXY_ROUTES_DIR` | Dossier surveillé par le proxy Navirack où l'agent écrit les routes des sites (domaines à chaud) ; absent : routes dans les étiquettes | `$NAVIRACK_DATA/proxy/dynamic` |
| `AGENT_PROXY_WILDCARD_RESOLVER` | Résolveur de certificats DNS-01 du proxy (Cloudflare, PowerDNS…) pour les domaines génériques `*.client.com` (un sous-domaine par client SaaS sans rien ajouter). **Préparé, pas activé** : sans lui l'agent refuse `*.` et le panneau n'accepte pas encore ces domaines ; il faudra déclarer le résolveur dans `traefik.yml` avec les identifiants DNS du fournisseur | — |
| `AGENT_BUILDER` | Constructeur buildx à faible priorité (vide : constructeur de Docker) | `navirack-builder` si buildx est présent |
| `AGENT_KEEP_IMAGES` | Images gardées par environnement pour les retours arrière | `3` |
| `AGENT_REDIS_IMAGE`, `AGENT_POSTGRES_IMAGE` | Images des bases en un clic | `valkey/valkey:8-alpine`, `postgres:17-alpine` |

### Passerelles SFTP et SSH

Le panneau est la seule source de vérité : à chaque connexion, la passerelle l'interroge.

- **SFTPGo** : voir `deploy/sftpgo/sftpgo.json`. Hook d'authentification externe vers `/hooks/sftpgo/auth`, secret envoyé dans l'en-tête `x-navirack-hook-secret` (l'ancien `x-gsm-hook-secret` reste accepté) (option `http.headers`). Le FTP en clair est refusé.
- **ContainerSSH** : voir `deploy/containerssh/config.yaml`. Webhooks d'authentification et de configuration. ContainerSSH ne documente pas d'en-tête personnalisé, donc le secret passe dans le chemin `/hooks/k/<HOOK_SECRET>/containerssh` ; il est masqué dans les journaux du panneau. Limiter l'accès réseau à ces URL au seul conteneur de la passerelle.

### Webhooks Git

Pour un environnement en mode Git, la page « Build et déploiement » affiche l'URL et le secret du webhook. Fournisseurs reconnus : GitHub (signature HMAC SHA-256), Gitea/Forgejo, GitLab (jeton). Seuls les push sur la branche suivie déclenchent un déploiement.

## Thèmes et mode sombre

Chaque utilisateur choisit le mode clair, le mode sombre ou celui de son système. Il peut aussi choisir un des thèmes
installés par un superadministrateur, dans Administration → Thèmes. Un thème est un fichier JSON de 15 couleurs,
vérifié à l'import : chaque texte doit atteindre un contraste de 4,5:1 sur ses fonds. Le format, les exemples et le
vérificateur se trouvent dans [`themes/`](../themes/README.md).

## Ajouter une technologie

1. Créer `packs/<nom>/pack.yaml` (branches, versions, variantes, préréglages), `schema.json` (réglages exposés, bornes, niveaux) et le ou les modèles `Dockerfile.<variante>.tpl`. S'inspirer de `packs/node`.
2. Redémarrer le panneau : le pack est validé au chargement (une erreur bloque le démarrage avec un message explicite).
3. La technologie apparaît dans l'assistant de création de site et dans le catalogue, où l'administrateur publie les nouvelles versions.

## Preuves à faire sur un serveur réel (P-1)

Ces points sont isolés derrière des interfaces et couverts par des simulations. Ils doivent être vérifiés sur un serveur réel (et, pour le connecteur, sur une instance Coolify réelle) avant l'ouverture aux clients :

0. **Moteur natif** (`agent/engine.go`, testé avec un Docker simulé) : construction (`docker build` / `docker buildx build --builder navirack-builder --load`, options du constructeur `cpu-shares`, `memory`, `default-load`), bascule sans coupure (Traefik sert les deux conteneurs pendant le recouvrement), sonde HTTP depuis l'hôte vers l'adresse du conteneur sur `navirack-edge`, fichiers `--env-file`/`--label-file`, `docker network connect` des réseaux supplémentaires, bases Valkey (utilisateur et script de démarrage, `docker-entrypoint.sh`) et PostgreSQL, propriétaire des volumes neufs pour les packs Node/Python/Go/Java (`/app/storage`), mode Git des packs PHP et statique (le volume couvre le dossier servi : il n'est rempli depuis l'image qu'au premier déploiement), `navirack-proxy` (Traefik v3 : contraintes du fournisseur Docker, défi HTTP-01, adresse e-mail facultative, système de fichiers en lecture seule, dossier des plugins), interconnexion avec le proxy de Coolify (entrées `http`/`https`, résolveur `letsencrypt`, `exposedByDefault`).
0 bis. **Moteur Kubernetes** (`apps/api/src/orchestrator-kubernetes.ts`, `apps/api/src/k8s/`, testé contre une API simulée) : application côté serveur (`application/apply-patch+yaml` en JSON, `fieldManager=navirack`), propagation du `RoleBinding` juste après la création d'un espace, `ValidatingAdmissionPolicy` (`namespaceObject`, opération `CONNECT` de `pods/exec`), verbe `create` ou `get` de `pods/exec`, protocole `v5.channel.k8s.io` / `v4.channel.k8s.io`, BuildKit rootless (`moby/buildkit:rootless`, `--oci-worker-no-process-sandbox`, `appArmorProfile` ou annotation selon la version), poussée avec `DOCKER_CONFIG`, message de fin du conteneur `git` (empreinte du commit), copie du `ConfigMap` de contexte (`cp -RL`), conditions de déploiement et retour automatique, amorçage d'un volume neuf, affinité des pods pour un volume `ReadWriteOnce`, uid des utilisateurs des packs, sondes TCP, `NetworkPolicy` selon le CNI (y compris `ipBlock` vers des adresses de pods), Pod Security `baseline` sur les espaces clients, cert-manager par annotation d'`Ingress`, `ResourceQuota` avec les conteneurs d'amorçage, `metrics.k8s.io`, et le gestionnaire de fichiers avec le shell de busybox.
1. **API Coolify** : les appels déploiement, statut, annulation, démarrage, arrêt et redémarrage suivent la documentation officielle. Les appels de création d'application, de variables et de récupération des journaux de build sont marqués `[P-1]` dans `apps/api/src/orchestrator.ts` : noms de champs à confirmer.
Sur votre serveur, `navirack validate` vérifie tous ces points d'un coup (Docker, Coolify et son API, proxy et HTTP/3, agent, restic, journald, CrowdSec, ClamAV, MariaDB et ses réseaux, étiquettes et volumes des sites, image WP-CLI, DNS et HTTPS du panneau). Il écrit un rapport sans aucun secret dans `/var/lib/navirack/validation-*.txt` : envoyez-le pour analyse.

2. **Agent serveur sur un hôte réel** : écrit et testé ici (restic réel, Docker réel pour volumes, étiquettes, statistiques, journaux ; fichiers et quarantaine réels ; commandes WP-CLI, MariaDB, ClamAV, journald, CrowdSec vérifiées par leur ligne de commande). À valider :
   - les conventions avec Coolify : nom des volumes (`AGENT_VOLUME_PATTERN`, `navirack_vol_{slug}` par défaut), étiquette `navirack.env` sur les conteneurs des sites, racine web (`AGENT_WEBROOT`) ;
   - l'image `wordpress:cli` (`AGENT_WPCLI_IMAGE`) ;
   - l'accès des sites à la MariaDB partagée (réseau) ;
   - la construction de l'étape Go de l'image (`golang:1.24-alpine`).
3. **Mise en veille à la demande** (Sablier ou équivalent) avec le proxy Navirack ou celui de Coolify : non implémentée, ni avec le moteur natif ni avec Coolify (voir « Moteur natif »).
4. **WAF et prévention d'intrusion** : CrowdSec sur l'hôte lisant les logs Traefik et SSH, lecture et levée des blocages par l'agent (`cscli decisions list -o json`, `cscli decisions delete --id`).
5. **Quotas disque** par environnement.
6. **Passerelle SMTP** : livrée (service `mail-gateway`, moteur natif). Restent : le moteur Coolify (les sites ne sont pas sur le réseau `navirack-edge`), le blocage des sorties 25/465/587 des conteneurs, et un essai sur un vrai serveur avec un vrai fournisseur.
7. **SFTPGo et ContainerSSH** déployés avec les exemples de `deploy/`, dont l'emplacement exact de `external_auth_hook` dans la configuration SFTPGo de la version utilisée.
8. **Installation avec Docker réel** : `install.sh` et `navirack` sont testés avec un Docker simulé ; à valider sur un serveur (images publiées, proxy Coolify : noms de l'entrée `https` et du résolveur `letsencrypt`).
9. **Stalwart** : nom de l'image, appels de l'API d'administration (`apps/api/src/mailserver.ts` : domaines, clés DKIM, quotas, attrape-tout, espace utilisé) et requêtes de l'annuaire SQL affichées par l'installateur, à valider sur la version déployée.
10. **Règles web** : noms des middlewares Traefik v3 et rattachement aux routeurs créés par Coolify (champ `custom_labels`) ; pour les fichiers sensibles, noms des points d'entrée (`http`, `https`) et du résolveur de certificats (`letsencrypt`) de Coolify.
11. **Variantes d'image PHP** : construction des images OpenLiteSpeed, Nginx + PHP-FPM et Apache + mod_php (écoute sur `$PORT`, utilisateur non privilégié). Essai avec Docker réel (02/12/2026) : **Apache + mod_php** construit, démarre et sert un site en mode Git ; c'est la variante par défaut. **OpenLiteSpeed** se construit mais ne démarre pas (l'image `litespeedtech/openlitespeed` doit démarrer en root, son écoute et son dossier web ne suivent pas le contrat du pack). **Nginx + PHP-FPM** se construit mais ne démarre que PHP-FPM (port 9000) : il manque la configuration nginx et un lanceur pour les deux processus. Sur PHP 8.5, les lignes `extension=opcache` et `extension=mbstring` du fichier ini produisent des avertissements (extensions déjà intégrées).
12. **Mises à jour de sécurité du système** : `--security-updates` vérifié avec un `apt-get` simulé ; à valider sur Debian/Ubuntu réels et sur la famille Red Hat (dnf-automatic).
13. **Sauvegardes restic** : dépôts S3/R2 (`s3:https://<service>/<bucket>/<dossier>`), `forget --prune` des sauvegardes expirées, instantané du panneau (`navirack.dump` + `secrets.env`, étiquette `navirack-panel` ; les instantanés `gsm-panel` d'avant le renommage restent restaurables) ; `navirack restore-platform` vérifié avec un restic simulé et un PostgreSQL réel ; restic à installer sur l'hôte.
14. **Transfert de site** : déplacement de la ressource vers le projet Coolify du nouveau client.
15. **Terminal web** : passerelle ContainerSSH joignable depuis le conteneur du panneau, webhooks `pubkey` et `config` pour les utilisateurs `t-<session>`, images d'outils `navirack/tools-<techno>:<version>`.
16. **HTTP/3** : activation dans le proxy de Coolify ; le diagnostic vérifie seulement l'annonce Alt-Svc.
17. **Construction de l'image Docker** : validée par la CI (`.github/workflows/ci.yml`). Elle n'a pas pu être testée dans l'environnement de développement (registre Docker inaccessible).
18. **DNS** : appels Cloudflare (zones, enregistrements, réglages `PATCH /zones/{id}/settings/{réglage}` vérifiés sur la documentation officielle le 29/11/2026) à essayer avec un vrai jeton ; PowerDNS : nom de l'image, variable `PDNS_AUTH_API_KEY`, publication du port 53 à côté d'un résolveur local.
19. **Import cPanel** : extraction et détection testées sur des archives construites ici ; à valider sur une vraie sauvegarde complète cPanel (arborescence `homedir/`, `mysql/`).
21. **Pare-feu applicatif** : déclaration du plugin CrowdSec dans le proxy de Coolify (étape manuelle, Navirack ne modifie pas Coolify), LAPI et AppSec joignables depuis le proxy, latence ajoutée par requête à mesurer.
20. **Modules** : appels du panneau vers un module sur le réseau `navirack` (nom du conteneur comme adresse).
21. **Compte maître Stalwart** (export, import, Sieve, sauvegarde) : vérifié sur Stalwart 1.3.2 avec l'annuaire SQL du panneau, connexion `<boîte>%<compte maître>` en IMAP et HTTP, y compris pour une boîte jamais utilisée ou suspendue. Reste à faire : le certificat public de `MAIL_HOSTNAME`. Stalwart présente un certificat auto-signé tant qu'il n'en a pas obtenu un, et les logiciels de messagerie des clients l'afficheront. Code : `apps/api/src/mailserver.ts`, `apps/api/src/services/mail-server.ts`, `apps/api/src/lib/mailstore.ts` (imapflow).
22. **Scripts Sieve** (répondeur, filtres, antispam) : envoi par JMAP for Sieve (RFC 9661 : téléversement du script puis `SieveScript/set` avec activation) sur l'API HTTP de Stalwart (`STALWART_URL`), un seul script `navirack-panel` actif par boîte ; l'objet `VacationResponse` de Stalwart n'est pas utilisé car il remplacerait le script actif. Vérifié sur Stalwart 1.3.2 : session `/.well-known/jmap`, création, remplacement et retrait du script, refus d'un script invalide. À vérifier : limite d'un renvoi par message.
23. **Antispam par boîte** : Stalwart ne documente pas de seuil ni de listes par compte ou par domaine (réglages du filtre globaux) ; le panneau les applique dans le script Sieve de la boîte. À vérifier : nom et format de l'en-tête de score (`X-Spam-Status: Yes|No, score=<n>` supposé) et priorité d'un `fileinto "INBOX"` du script sur le classement en indésirables par le serveur.
24. **Webmail** : image `djmaze/snappymail` (image communautaire d'un mainteneur de SnappyMail), port 8888, dossier `/var/lib/snappymail`, variables `UPLOAD_MAX_SIZE`, `MEMORY_LIMIT`, `SECURE_COOKIES` ; domaine par défaut à régler une fois sur IMAP `stalwart:993` et SMTP `stalwart:465` ; profil Compose `webmail` (`COMPOSE_PROFILES` dans `stack.env`) et réseau externe `coolify` sur un serveur sans Coolify.
25. **Fichier d'import déposé par SFTP dans un site** : lu par l'agent en un bloc (`fsRead`), d'où la limite `MAIL_SITE_FILE_MAX_MB` ; au-delà, l'envoi direct depuis la page (enregistré sur disque au fil de l'eau) est proposé.
26. **Import depuis cPanel** : essayé sur une sauvegarde fabriquée au format documenté, jamais sur un vrai compte cPanel. À vérifier : le téléchargement de la sauvegarde avec un jeton d'API (`/download`, non documenté ; en cas de refus, la page demande d'envoyer le fichier à la main) et le droit de créer une sauvegarde complète, que certains hébergeurs retirent.

## Sécurité

- Mots de passe hachés en Argon2id, sessions en cookie `httpOnly` et `SameSite=Strict`, 2FA TOTP avec protection contre le rejeu.
- Étanchéité entre clients : toute ressource d'un autre client répond 404.
- Secrets chiffrés en AES-256-GCM, masqués dans les journaux de déploiement et jamais inclus dans les e-mails.
- Toute action sensible est inscrite au journal d'audit (auteur, IP, connexion « en tant que »).
- Les contrôles de conformité et leurs bases légales sont un document de travail à faire valider par un juriste.
