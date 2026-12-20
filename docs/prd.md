# Contrat produit de Sandbox Workspaces

## Installation

Sur un profil Orca vierge avec Docker Sandboxes configuré, l’utilisateur recherche **Sandbox Workspaces** dans **Settings → Plugins**, ouvre la fiche du catalogue communautaire et approuve les permissions. Orca installe et active le plugin. La mise à jour conserve les identités existantes et la configuration SBX.

Le parcours ne demande ni catalogue supplémentaire, ni clonage, ni compilation, ni installation de CLI propre au plugin, ni manipulation du dossier du paquet. Une installation depuis un dossier ou une URL Git ne valide pas le référencement.

Chaque version correspond à un tag CalVer immuable du dépôt public. L’acceptation couvre la recherche, la première installation, la création dans les deux modes, la coexistence de deux versions après mise à jour et le refus d’un contenu altéré selon les [règles du catalogue Orca](https://orca.dev/plugins/add).

## Parcours

| Choix | Entrée | Résultat attendu |
| --- | --- | --- |
| Workspace | Recipe **Docker Sandbox** dans un projet Git | Orca ouvre une copie distante du commit demandé. Les modifications locales restent sur l’hôte. |
| Mission | Identifiant stable dans le panneau **Sandbox Workspaces** | Orca enregistre un dossier distant indépendant de Git. Une nouvelle demande avec le même identifiant réutilise la même instance. |

Workspace accepte une origine HTTPS sans identifiants et un commit complet. Si Orca ne fournit qu’un chemin de dépôt, le plugin vérifie localement l’origine et le commit. Toute indication contradictoire bloque le rattachement.

## Création et consentement

L’utilisateur choisit des fichiers SBX natifs et leur ordre. Sans fichier, une session shell garde le serveur disponible. Le seul mixin ajouté installe Orca Server. Aucun outil métier, agent ou dépôt hôte n’est imposé.

Le panneau présente le plan exact avant chaque création. L’autorisation ne vaut que pour la demande affichée. Une modification du plan ou des fichiers, une collision de nom ou une annulation bloque la création. Le plugin ignore les commandes hôte et refuse un plan qui en dépend.

## Rattachement et reprise

Orca héberge le worker et son panneau. La Recipe communique avec le worker par un socket Unix privé. Le serveur distant utilise une publication limitée à la boucle locale. Le code d’association reste transitoire.

Le plugin ne déclare une instance prête qu’après vérification de la sandbox, du serveur et de la racine distante. Le contrôle d’état ne redémarre jamais une sandbox arrêtée. Seule une reprise explicite autorise le changement d’identité du processus serveur après vérification de l’installation persistante. Mission conserve son environnement, son dossier et son port local. Workspace conserve le commit demandé.

## Conservation des données

Une opération interrompue laisse une trace durable. Le plugin refuse d’adopter une ressource homonyme ou de recréer une instance incertaine. Il bloque la suspension et la suppression s’il ne peut pas exclure toute activité concurrente pendant l’opération. Le retrait exige aussi une autorisation liée à la ressource et la conservation vérifiable des données utiles. La désinstallation du plugin ne supprime aucune sandbox.
