# CRB IPTV — téléchargement automatique du petit catalogue commun

## Ce que fait l'application

- Dès le démarrage de l'application native, elle lit d'abord le dernier catalogue partagé conservé dans IndexedDB.
- En arrière-plan, elle vérifie `catalog/manifest.json` sur le dépôt public GitHub.
- Si la version a changé, elle télécharge `catalog/availability.json`, valide son schéma, remplace l'index partagé local et le conserve pour les prochains démarrages.
- Elle revérifie au retour au premier plan et toutes les six heures tant que l'application reste ouverte.
- Une panne réseau conserve le dernier index en cache. Le téléchargement ne bloque pas l'affichage de l'application.
- Quand le catalogue partagé est disponible, l'application ne lance plus le long scan exhaustif C411 sur chaque appareil. Les recherches réelles de sources restent faites au lancement d'un film ou d'un épisode.

## Première activation (une seule fois côté propriétaire du dépôt)

Dans le dépôt GitHub `Scofieeld16/CRB-IPTV`, ouvrir **Settings → Secrets and variables → Actions → New repository secret**, puis créer les secrets :

- `C411_API_KEY` : clé API Torznab/RSS C411 (ne jamais la mettre dans un fichier du projet).
- `TMDB_API_KEY` : clé API TMDB.

Ensuite ouvrir **Actions → Refresh CRB shared C411 catalog → Run workflow**. Le workflow construit les deux fichiers JSON et les committe sur `main`. Après cette première exécution, il se relance automatiquement toutes les six heures.

L'application lit les fichiers publics à l'adresse :

`https://raw.githubusercontent.com/Scofieeld16/CRB-IPTV/main/catalog/manifest.json`

## Données publiées

Le catalogue contient uniquement des données de découverte : identifiants et fiches TMDB, titres, dates, genres, disponibilité indicative FR/EN, présence de packs de saison et meilleur nombre de seeds observé.

Il ne contient **aucune** clé API, URL de téléchargement C411, magnet, infohash, lien `.torrent`, cookie ou identifiant privé. Le téléchargement effectif et la résolution des sources demeurent dans l'application au moment de la lecture.

## Taille et limites

Le workflow examine les dernières publications C411 (3 pages de 100 éléments au maximum par catégorie), puis tente de les associer à TMDB. Il s'agit d'un index compact des nouveautés publiées sur le tracker, pas d'une garantie exhaustive de tout son historique. Les résultats peuvent devenir obsolètes entre deux cycles de six heures.

Si les secrets ne sont pas configurés ou si C411/TMDB est indisponible, le workflow échoue sans remplacer le dernier catalogue valide. Le client mobile garde sa copie locale. Pour une toute première installation avant la première publication, le comportement de secours historique local reste activé.
