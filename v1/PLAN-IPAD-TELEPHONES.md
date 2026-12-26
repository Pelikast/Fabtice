# Plan « iPad et téléphones » — Fabtice dans le navigateur

Demandé par le propriétaire le 26 décembre 2026 : Fabtice en app web sur les iPad récents, et sur la
plupart des téléphones, l'app proposant d'elle-même ce que l'appareil peut faire. Plan accepté le même
jour, sauf un point qu'il a changé : **l'iPad doit séparer les pistes lui-même, avec les meilleurs
modèles** (la première idée était de préparer les morceaux sur le Mac).

Appareils d'essai : iPad Pro 11 pouces (M5), iPadOS 27.2 ; iPhone 14 Pro Max ; ensuite un téléphone plus
ancien.

## Où en est le plan (26 décembre 2026)

| Étape | État |
|---|---|
| 1 — Interface sur iPad et téléphone | **Faite**, vérifiée dans Chromium à sept tailles (`npm run test:tablet`). Reste à voir dans le vrai Safari. |
| 2 — Séparer sur l'appareil avec le meilleur modèle | **Faite, à essayer sur les vrais appareils** : mémoire et fidélité mesurées ici, vitesse et chaleur inconnues. |
| 3 — Mise en ligne et premiers essais | **À faire par le propriétaire** : un déploiement Netlify (aujourd'hui l'adresse montre encore « En construction »), puis la liste d'essais ci-dessous. |
| 4 — Régler d'après les rapports | Attend l'étape 3 : temps annoncés, choix de l'outil et du modèle d'accords par appareil. |
| 5 — Finir l'installation | À faire : icône sur l'écran d'accueil et marche hors ligne vérifiées sur iPad, plusieurs morceaux gardés sur l'appareil (un seul aujourd'hui). |

## Pourquoi c'est possible

Calculé d'un bloc, BS-RoFormer SW réserve 4 Go : aucun iPhone, et peu d'iPad, ne les donnent à une page.
Mais ce modèle est une chaîne de petits calculs. L'app les fait l'un après l'autre et ne charge que ce qui
sert :

| Calcul (processeur, une tranche) | Mémoire du moteur de calcul | Écart avec le calcul d'un bloc |
|---|---|---|
| D'un bloc (avant) | 4 000 Mo | — |
| Par étapes, ordinateur et tablette | 650 à 760 Mo | −109,6 dB (inaudible) |
| Par étapes, téléphone | 450 Mo | −109,6 dB (inaudible) |

La durée ne change pas (32 s par tranche ici, contre 35 s avant ; machine d'essai sans rapport avec un
iPad). La page entière, pendant le calcul d'un morceau de 38 s, modèle déjà téléchargé, occupe au plus
**0,93 Go avec le réglage « téléphone » et 1,2 Go avec le réglage « tablette »** (250 Mo avant). Des
développeurs rapportent des limites d'environ 2 Go par page sur iPhone (1,5 Go sur iPhone SE) et 5 Go sur
un iPad Air récent. L'ancien outil des téléphones, SCNet, demandait 1,5 Go en plus de la page : c'est le
meilleur modèle qui est maintenant le moins gourmand.

## Ce que l'app choisit d'elle-même

| Appareil | Séparation | Accords (automatique) |
|---|---|---|
| Mac à puce Apple, Chrome ou app Mac | BS-RoFormer SW, carte graphique (inchangé) | détaillé si 8 Go connus (inchangé) |
| Mac à puce Apple, Safari | BS-RoFormer SW, processeur, par étapes | standard (inchangé) |
| iPad, tablette | BS-RoFormer SW, processeur, par étapes | standard |
| Téléphone | BS-RoFormer SW, processeur, par étapes, mémoire au plus bas | standard |

Sur tablette et téléphone :

- l'écran reste allumé pendant un calcul et pendant la lecture ;
- ce qui est séparé est gardé au fur et à mesure : si la page est fermée, « Reprendre la séparation · 27 % »
  apparaît à côté du titre à la réouverture. « Annuler » efface cette copie ;
- le temps annoncé porte « estimation, pas encore mesurée » jusqu'aux premiers rapports ;
- le modèle d'accords détaillé reste au choix dans les réglages : il prend environ 2,5 Go, et Safari ne
  dit pas la mémoire de l'appareil. À décider d'après un essai sur l'iPad.

Ce qui reste impossible dans un navigateur : l'import par lien YouTube (app Mac seulement).

## Essais à faire (étape 3)

Sur l'iPad d'abord, puis sur l'iPhone 14 Pro Max, avec un morceau **court** (deux minutes) :

1. Ouvrir l'adresse dans Safari, importer un fichier depuis l'app Fichiers, écouter (interrupteur
   silencieux compris).
2. Tourner l'appareil dans les deux sens, dans « Pistes » et dans « Grille d'accords ».
3. Séparer les instruments, Fabtice à l'écran. À la fin : panneau « Instruments », « Copier le rapport ».
4. Pendant une autre séparation, fermer Safari au milieu, rouvrir : « Reprendre la séparation ».
5. Noter si l'appareil chauffe, et si la page s'est rechargée toute seule.

## Limites à connaître

- Rien n'a encore tourné sur un vrai iPad ou iPhone. La mémoire est mesurée dans Chromium.
- Hugging Face limite le nombre de téléchargements par adresse (erreur 429, vue ici à force d'essais) : l'app
  réessaie cinq fois, et un téléchargement interrompu reprend où il en était.
- Sur un téléphone ancien, la séparation peut prendre très longtemps ; il garde la lecture, la boucle, la
  tonalité, le tempo et la grille.
- Les pistes séparées d'un morceau de quatre minutes pèsent 264 Mo, en plus du calcul.
- « Appliquer meilleure qualité » reste limité en mémoire (512 Mo sur iPad, 192 Mo sur téléphone) : l'app le
  dit avant de calculer.
