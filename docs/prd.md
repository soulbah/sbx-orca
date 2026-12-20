# Contrat produit de Docker Sandbox Workspaces

## Installation et version

Chaque publication doit être découvrable, installable et actualisable depuis le catalogue communautaire d’Orca. L’acceptation vérifie ces étapes dans Orca pour Workspace et Mission. Un chargement depuis un dossier valide le paquet, mais ne prouve pas l’accès au catalogue ni la mise à jour. Voir [vérification de publication](e2e.md).

## Parcours

| Choix | Entrée | Résultat attendu |
| --- | --- | --- |
| Workspace | Recipe **Docker Sandbox** dans un projet Git | Copie distante du commit demandé, sans inclure les modifications locales non enregistrées dans Git. |
| Mission | Identifiant stable dans le panneau **Docker Sandbox Workspaces** | Dossier distant indépendant de Git, réutilisé avec le même identifiant. |

Workspace utilise une origine HTTPS sans identifiants, paramètres ni fragment, et un commit complet. Si Orca ne fournit pas l’origine ou le commit, le worker les vérifie dans le checkout local. Toute indication contradictoire bloque le rattachement.

## SBX et consentement

L’opérateur fournit des fichiers SBX natifs et leur ordre. Sans fichier, le plugin utilise un shell sans montage du projet hôte. Il ajoute le kit Orca Server, sans imposer de profil métier, d’agent ou de dépôt hôte.

La revue manuelle du plan complet est le comportement par défaut pour chaque nouvelle instance. Le worker revalide les fichiers et le plan, exige un nom libre et bloque la création si le plan dépend de commandes hôte. Une modification après revue invalide l’approbation.

Pour automatiser les deux modes, l’utilisateur prévisualise puis autorise explicitement une configuration SBX. Chaque instance conserve ses fichiers dans leur ordre d’origine, même lorsque la configuration par défaut change. Deux instances de configurations différentes doivent pouvoir coexister et reprendre sans échange de données ou de paramètres.

Un bot local fournit un identifiant stable et, pour Workspace, une origine HTTPS et un commit. Après rattachement, il reçoit l’identifiant d’environnement et le sélecteur de workspace. Il lance le worker avec la commande native `orca orchestration worker-start`. Le test de bout en bout vérifie le répertoire de travail et le résultat du worker sans interaction après autorisation.

L’autorisation porte sur cette configuration et son plan. Tout changement demande une nouvelle revue. Voir [automatisation](automation.md).

## Rattachement et reprise

Le worker local communique avec la Recipe par un socket Unix privé. Le serveur distant utilise une publication limitée à la boucle locale. Le code d’association reste transitoire et ne figure pas dans les enregistrements d’instance.

Une instance n’est `ready` qu’après vérification de l’identité de la sandbox, du serveur, de la racine distante et, pour Workspace, du dépôt et du commit. Un contrôle d’état ne redémarre pas une sandbox arrêtée. Seule une reprise explicite peut la redémarrer. Le worker vérifie alors l’installation serveur persistante et l’identité attendue. Mission conserve son environnement et son sélecteur de workspace; Workspace conserve le commit demandé.

## Conservation et suppression

Les enregistrements locaux gardent l’identité et l’état de chaque instance. Une opération interrompue peut laisser un état `degraded`. Le plugin n’adopte pas automatiquement une ressource homonyme et ne remplace pas une ressource incertaine.

La suspension vérifie l’identité, l’absence de sessions SBX et l’activité Orca observée. La suppression depuis le panneau exige une instance suspendue, la saisie de son identifiant SBX exact et la confirmation que le travail a été sauvegardé et validé. Des actions externes peuvent néanmoins se produire entre les vérifications. Il faut empêcher tout nouveau travail et sauvegarder les données hors de la sandbox avant suppression.

## Critères de publication

Tester dans Orca la découverte au catalogue, l’installation initiale, les deux parcours et la mise à jour du plugin. Ne présenter aucun de ces critères comme vérifié sans résultat observé dans Orca.
