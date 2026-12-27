<p align="center">
  <img src="docs/banner.svg" alt="SyS Hub : orchestrer des agents Claude Code sur tes machines" width="100%">
</p>

<p align="center">
  <a href="https://github.com/SyncYourSite/sys-hub/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/SyncYourSite/sys-hub/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Statut : en développement" src="https://img.shields.io/badge/statut-en%20d%C3%A9veloppement-e5a23c">
  <img alt="Licence : AGPL-3.0" src="https://img.shields.io/badge/licence-AGPL--3.0-4cc9f0">
  <img alt="Node.js 22.18 ou plus" src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-6dbb86">
  <img alt="TypeScript, sans étape de build" src="https://img.shields.io/badge/TypeScript-sans%20build-3178c6">
  <img alt="Dépendances d'exécution : 1" src="https://img.shields.io/badge/d%C3%A9pendances-1-8e9096">
</p>

<p align="center">
  <a href="README.md">English</a> · <b>Français</b>
</p>

**SyS Hub** est une salle de contrôle auto-hébergée pour des agents [Claude Code](https://docs.anthropic.com/fr/docs/claude-code).
Tu décris une tâche une seule fois. Le hub la fait passer par un **workflow** que tu as dessiné (build → test → scan de
sécurité → ta relecture → livraison), sur **tes propres machines**, en SSH. Un **cockpit** montre ton équipe d'agents au
travail dans leurs terminaux Claude Code : tu réponds à leurs questions, tu acceptes ou refuses ce qu'ils demandent, tu
suis chaque tâche sur un tableau relié à sa branche Git, et tu relis le résultat avant toute livraison.

Le hub lui-même ne garde jamais de compte Claude ni ta clé SSH d'administration. Le seul jeton GitHub qu'il peut garder est optionnel et à lecture seule : il sert à lister tes dépôts dans « Ajouter un projet ».

> [!WARNING]
> **Ce projet est en cours de développement et n'est pas terminé.** Il fonctionne de bout en bout dans un labo local,
> mais il n'est pas prêt pour la production. Les formats YAML, l'API et l'interface peuvent encore changer sans préavis.
> Retours et issues bienvenus, mais ne l'utilise pas encore pour un travail critique.

<p align="center">
  <img src="docs/screenshots/cockpit.png" alt="Le cockpit : l'équipe à gauche, les terminaux Claude Code au centre, les serveurs et les workflows à droite, les tâches, le code et l'arbre Git en bas" width="100%">
  <br><sub>Le cockpit d'un projet. Un manager a découpé la demande, deux devs codent en parallèle, et Dev 1 pose une question : son terminal a un bord ambre en pointillé tant que tu n'as pas répondu.</sub>
</p>

---

## Pourquoi

Lancer une session Claude Code dans un terminal, c'est simple. Faire travailler **plusieurs agents aux rôles différents
sur plusieurs machines**, en gardant un humain aux commandes, beaucoup moins :

- Qui travaille sur quoi, sur quelle machine, dans quelle copie du code ?
- Comment le testeur récupère-t-il le code du développeur, et comment un échec repart-il vers lui ?
- Où répondre à la question d'un agent, ou autoriser une commande qu'il n'a pas le droit de lancer ?
- Comment éviter qu'un serveur central devienne l'endroit unique qui détient tous les identifiants ?

SyS Hub répond à ces questions avec des **briques simples et vérifiables** : Git transporte le code, SSH avec une
commande forcée transporte les ordres, et un journal unique enregistre tout.

## Fonctionnalités

### Le cockpit : ton équipe au travail, sur un seul écran

- **Un écran par projet.** À gauche, ton équipe : l'équipe **DEV** (un manager et N devs), le **TEST**, la **SÉCURITÉ**
  et les **applications hébergées**. Au centre, leurs terminaux Claude Code. À droite, les serveurs et ce qui tourne sur
  chacun, et les étapes de chaque workflow en cours. En bas, les tâches, le fichier qu'un agent modifie et l'arbre Git.
- **Des terminaux comme Claude Code** : les mêmes lignes d'outils (`Write(client/login.html)`, `Bash(git status)`), les
  mêmes diffs rouges et verts, et la ligne d'état (`✻ Modifie login.html… (12 s)`). Tu réponds à une question ou tu
  autorises une commande sur place, tu écris à l'agent, tu l'arrêtes, et tu fermes, réduis ou agrandis les fenêtres comme sur un Mac.
- **Tout reste rangé.** Le terminal d'un agent qui a fini se ferme quelques secondes après (*Garder* le laisse ouvert, et
  une fenêtre fermée se rouvre d'un clic). Quand plusieurs tâches tournent en même temps, chacune a sa couleur et son nom,
  et ses terminaux sont regroupés sous elle. Chaque panneau (tâches, code, Git, workflow) se réduit, s'agrandit ou se
  masque aussi, et la disposition est gardée par projet.
- **Tu sais toujours qui utilise quoi.** Chaque agent montre en direct le fichier, la commande ou l'outil qu'il utilise :
  dans son terminal, dans la barre latérale et sur la carte des serveurs. Un agent qui t'attend a un **bord ambre en pointillé** partout ; le rouge
  est réservé aux échecs.
- **Les applications hébergées, en direct.** Chaque application de la barre latérale dit si elle est en ligne, si elle
  démarre ou si elle est arrêtée, quel agent ou quelle relecture l'utilise, avec son processeur et sa mémoire. Un clic
  montre ses conteneurs, ses ports et leurs propriétaires, et permet de les arrêter.
- **Un contexte par projet.** Quand tu changes de projet, le contexte du projet (tâches ouvertes, équipe, tes notes) est
  enregistré tout seul dans les Brains. Les agents du projet le reçoivent dans leur consigne.
- **Des sessions réutilisées dans un même projet.** Une nouvelle tâche du même projet continue une copie d'une session
  Claude récente, et encore petite, du même rôle sur la même machine (`--fork-session`) : l'agent démarre en connaissant
  déjà le projet. Le terminal affiche *↻ contexte*. Un autre projet a toujours ses propres sessions, et un réglage du
  projet le désactive.

### Des tâches reliées aux workflows et à Git

- Un tableau à la Plane ou ClickUp : *À faire → En cours → En test → À relire → Terminé*. Chaque carte montre quel agent
  y travaille et sur quel serveur, son image de couverture, et combien elle a de pièces jointes et de commentaires.
- **Glisser-déposer**, à la souris, au doigt ou au clavier, dans le tableau et dans le cockpit. Déposer une tâche dans
  *En cours* propose de lancer son workflow, et une tâche dont le workflow tourne ne peut pas être déplacée à contresens.
- **Le panneau d'une tâche dit quoi faire** : une phrase en haut (« À toi de relire : l'équipe a fini… »), ses
  propriétés, les étapes du workflow, sa branche et si elle est poussée, ses sous-tâches et ses **pièces jointes**
  (dépose, colle ou choisis des images).
- **Discussion** : commente une tâche avec du texte et des captures (colle-les avec Cmd+V), écris à l'agent qui y
  travaille ou demande une correction, depuis le même endroit. L'activité montre tes commentaires, les réponses des
  agents et chaque changement de statut.
- **Lance une tâche avec un workflow** : sa carte avance ensuite toute seule. Elle passe *En test* pendant l'étape de test
  ou de sécurité, *À relire* à ta porte de relecture, et *Terminé* à la fin du workflow. Les tâches d'une équipe
  apparaissent en sous-tâches.
- **Git, simplement** : chaque tâche a sa branche. Tu la crées, tu regardes les changements, tu commits ce qu'un agent a
  laissé, tu pousses, et tu ouvres une pull request avec le compte GitHub de la machine. Personne ne pousse directement
  sur `main`. Une fois la relecture validée, l'étape `ship` du workflow ouvre la pull request toute seule, dans le dépôt
  du projet et dans chaque dépôt lié que la tâche a changé, et leurs liens apparaissent dans l'activité de la tâche. Si
  GitHub refuse, le workflow s'arrête sur `ship` avec la raison, et « Relancer » réessaie.
- **Des branches synchronisées par le hub** : avant le test, la relecture et la livraison, la branche de la tâche prend
  d'abord sa branche de base à jour, dans chaque dépôt. Une pull request ouverte est aussi gardée à jour (vérifiée toutes
  les 10 minutes) quand une autre tâche est fusionnée. Si Git ne sait pas fusionner seul, le hub confie le conflit à un
  agent, puis le test et ta relecture repassent. Après 3 essais sans succès, le workflow s'arrête avec les fichiers en cause.
- **Correction complète ou rapide** : à la relecture, *Demander une correction* refait passer la suite du workflow ;
  *Correction rapide* la confie au dev seul, puis te rend tout de suite l'application à tester.
- **Un graphe Git comme celui de VS Code** : des lignes compactes, les étiquettes des branches, et ce qui est **sur
  origin** (☁) ou **pas encore poussé** (↑, avec la machine qui l'a). Une branche qui n'existe que sur la machine d'un
  agent se pousse depuis là, en un clic.

<p align="center"><img src="docs/screenshots/task-detail.png" alt="Une tâche : ses propriétés, les étapes du workflow, ses pièces jointes, et la discussion avec une capture" width="100%"></p>
<p align="center"><img src="docs/screenshots/git-graph.png" alt="Le graphe Git : ce qui est sur origin et ce qui n'est pas encore poussé" width="49%"> <img src="docs/screenshots/git-diff.png" alt="Les changements d'une branche, avant la pull request" width="49%"></p>

### Les réglages du projet : serveurs, skills, outils

- Par projet (`projects/<projet>/team.yml` dans les Brains) : les serveurs de l'équipe DEV et **combien de devs
  travaillent en parallèle**, le manager, le **skill** (rôle) de chaque équipe, et des outils et MCP en plus pour chaque
  équipe. Puis les équipes TEST et SÉCURITÉ, et les serveurs d'**hébergement**, en mode *Test & Host* (testeurs et
  conteneurs) ou *Host seulement*, avec un serveur par application.
- **Des MCP par serveur** : un tableau pour installer ou retirer chaque MCP sur chaque machine, et des MCP prêts à
  l'emploi (Xcode, Simulateur iOS, Playwright, Context7). Une équipe ne reçoit un MCP que sur les serveurs où il est installé.
- **Un projet sur plusieurs dépôts** (un back et son front, par exemple) : ajoute des **dépôts liés** au projet (à
  l'ajout, ou dans ses réglages). Chaque agent les reçoit à côté du dépôt du projet, sur la même branche de tâche ; le
  commit, le push, la fusion d'équipe et la pull request couvrent chaque dépôt qui a des changements, et le panneau Git
  passe de l'un à l'autre. Un dépôt lié que la tâche n'a pas touché ne reçoit pas de branche vide.
- **Ta branche de base, pas `main`** : chaque dépôt part de sa branche par défaut sur GitHub (`dev`, `main`…). Dans les
  réglages du projet, tu peux en choisir une autre parmi ses branches (`v3`, par exemple), pour le dépôt du projet et pour
  chaque dépôt lié, et une tâche peut choisir la sienne. Les branches de travail en partent et les pull requests la visent.
- **Sauter des étapes pour une tâche** : la ligne « Étapes » du panneau d'une tâche liste celles de son workflow. Décoche
  Test et Sécurité, par exemple, pour tester toi-même l'application à la relecture. Le choix reste sur la tâche pour ses
  prochains lancements ; pendant un lancement, il vaut pour les étapes qui n'ont pas encore commencé.
- **Modèle et effort d'une tâche** : « Modèle » et « Effort », dans la fenêtre de nouvelle tâche et dans la fiche, choisissent
  le modèle Claude (Sonnet, Opus, Fable, Haiku) et le niveau d'effort (bas à max) de tous ses agents. Ils passent avant ceux
  des étapes du workflow. Le choix reste sur la tâche ; pendant un lancement, il vaut pour les agents pas encore démarrés et
  ceux que tu relances. Laissés sur « Comme le workflow », rien ne change.
- **Quel modèle exactement** : un nom court comme « Opus » suit la version de Claude Code de la machine ; le menu dit donc
  quelle version il donne en ce moment (« Opus 5.5 »). Tu peux aussi choisir une version précise (`claude-opus-5-6`) ; si le
  Claude Code d'une machine est trop ancien, le hub dit laquelle mettre à jour. Le modèle exact que chaque session a vraiment
  eu, dit par Claude Code, est affiché sur son terminal, sa console, son étape du workflow et la tâche.
- **Lancement rapide d'une petite tâche** : « Rapide », à côté de « Lancer », donne toute la demande à un seul dev, puis à
  ta relecture. Le manager, le test et la sécurité sont sautés (une vérification reste quand aucune relecture humaine ne
  la suit), la consigne est courte et l'effort `medium` au plus. Le lancement suivant de la tâche redevient normal.
- **L'application de la relecture se construit pendant le test** : dès que l'étape de test démarre (et si rien ne change
  le code d'ici la relecture), le hub lance l'application de la branche. Le testeur au navigateur est prévenu : il teste
  celle-là au lieu d'en construire une 2e. À l'ouverture de la relecture, elle tourne déjà. Si une correction change le
  code entre-temps, elle est arrêtée et une nouvelle part avec le test suivant. Si le testeur laisse sa propre application
  (ci-dessous), c'est elle qui sert, et celle du hub est arrêtée.
- **La relecture réutilise l'application du test** : quand le testeur laisse l'application en marche sur la VM Docker
  (front, API, base…) et donne son adresse dans `.hub/review.json` (`"app": "http://<VM>:<port>"`), la relecture ouvre
  celle-là, sans rien reconstruire, si le code n'a pas changé depuis le test et si elle répond. Sinon le hub lance
  l'application de la branche comme avant.
- **Journal de construction en direct** : la console de l'application de test et la carte « Application à tester » de
  la relecture montrent la sortie de sa construction (docker compose), à jour toutes les 3 s. Après un échec, elle
  reste lisible.
- **Recette de relecture d'un projet** : le fichier `projects/<projet>/review.compose.yaml` des Brains décrit l'application
  complète (front, API des dépôts liés, base, données de démo). Quand le hub lance l'application de la branche pour une
  relecture, il s'en sert : chaque service qui a `ports` est publié sur l'adresse de la VM Docker, sur un port qui reste
  le même d'une relecture à l'autre du projet, et le fichier reçoit `HUB_DOCKER_ADDR`, `HUB_PORT_<SERVICE>`, `HUB_REPO_<DÉPÔT>` (dépôts liés compris)
  et `HUB_SECRET`, par exemple `NEXT_PUBLIC_API_BASE_URL: http://${HUB_DOCKER_ADDR}:${HUB_PORT_API}/api`.
  `x-hub-open: <service>` dit quel service ouvrir. Tout est supprimé de la VM quand la relecture est décidée.
  Jamais `HUB_SECRET` dans `build.args` : il change à chaque relecture, et Docker reconstruirait toute l'image à chaque
  fois (une valeur fixe là, la vraie dans `environment`). Le hub prévient quand une recette enregistrée le fait.
  Ce qui n'a pas changé n'est pas reconstruit d'une relecture à l'autre (ports stables, dernière image de chaque service
  gardée sur la VM, cache de construction gardé 7 jours tant que le disque a de la place) : un front ne se reconstruit
  que si son code change, et un front Next.js garde son cache de construction (types déjà vérifiés, code déjà compilé)
  sans que ton Dockerfile change.
- **Ton Mac comme serveur iOS** : un guide en 5 étapes ajoute ton Mac avec les capacités `build` et `ios`, pour que les
  agents compilent avec Xcode et pilotent le Simulateur iOS.

<p align="center"><img src="docs/screenshots/settings.png" alt="Les réglages du projet : équipes DEV et TEST, serveurs, skills et outils" width="100%"></p>

### Des workflows lisibles

- Un workflow est un petit fichier YAML : des **étapes** (`input`, `agent`, `script`, `gate`, `command`) reliées par des
  **flèches** qui portent la mission donnée à l'agent suivant (`{{task}}`, `{{from.build.summary}}`, `{{human.comment}}`, `{{base}}`…).
- Les flèches peuvent dépendre du résultat (`pass`, `fail`, `ok`, `fix`). Toute boucle doit déclarer un `max` : un agent ne tourne jamais en rond indéfiniment.
- Un éditeur visuel (formulaire, YAML ou graphe). Une session Claude peut aussi **proposer** un workflow à partir de
  l'objectif que tu décris. Tu le relis, et rien n'est enregistré sans ton accord.
- Le verdict d'un test vient d'un fichier écrit par l'agent (`.hub/verdict.json`), pas d'une interprétation de sa prose.
- **L'effort de chaque étape** : à côté du modèle Claude, chaque étape agent et chaque équipe choisit un niveau d'effort
  (`effort: low`, `medium`, `high`, `xhigh` ou `max`, transmis à `claude --effort`). Vide : celui du compte. Il faut un
  Claude Code récent sur la machine ; un plus ancien refuse de lancer la session et dit pourquoi.
- **Passer une étape en cours** : « Passer cette étape » (panneau de la tâche et graphe du workflow) arrête l'agent
  d'une étape agent ou script en cours, ou lève un arrêt sur une étape, et le workflow continue comme si l'étape avait
  réussi. Ce que l'agent a déjà commité reste. Une relecture se valide, elle ne se passe pas.
- **La connaissance du projet** : donne à une étape agent `knowledge: true` (« Met à jour la connaissance du projet »
  dans l'éditeur) et, en plus de sa mission, l'agent réécrit `.hub/knowledge.md` : architecture, où est quoi, commandes,
  conventions, pièges. Le hub masque les secrets, la garde en attente et te la montre à la relecture humaine suivante ;
  elle n'est enregistrée dans les Brains (`projects/<projet>/knowledge.md`) que si tu valides avec sa case cochée. Tous
  les agents du projet la reçoivent ensuite, comme des données. Un workflow avec une telle étape doit avoir une
  relecture après elle.
- **Des workflows communs** : écris un workflow une seule fois (dans les Brains, `global/pipelines/`) et chaque projet
  peut le lancer. Il travaille sur le projet choisi au lancement : son dépôt, les réglages de son équipe et ses serveurs.
  Les workflows propres à un projet marchent comme avant ; un nom ne sert qu'une fois, pour que les lancements de deux
  workflows ne se mélangent jamais.

<p align="center"><img src="docs/screenshots/workflow-question.png" alt="Un workflow en cours : l'agent build pose une question et attend ta réponse" width="49%"> <img src="docs/screenshots/workflow-editor.png" alt="L'éditeur de workflows" width="49%"></p>

### L'humain reste aux commandes

- **Questions** : quand un agent a besoin d'une décision, il te la pose (`.hub/question.json`) et s'arrête. Tu réponds depuis l'interface, et sa session reprend.
- **Mode auto** : les agents lancent leurs commandes eux-mêmes (git, installation, tests, Docker) avec le mode auto de
  Claude Code, qui bloque ce qui est dangereux. Ils ne te posent une question que si la demande n'est pas claire ou si le
  choix est important. Publier reste au hub : un agent ne pousse pas de branche et ne fusionne pas de pull request, sauf si
  son étape le lui donne. Il faut Claude Code 2.1.345 ou plus récent sur la machine. Dans *Réglages du projet → Autonomie
  des agents*, tu peux revenir à une liste de commandes par étape.
- **Autorisations** : chaque agent sait dès le départ quelles commandes il peut lancer. Si l'une est refusée et que
  l'agent rend quand même son travail (ses commits sans rien d'oublié, son verdict, sa liste de tâches), le workflow
  continue, et le refus reste dans le journal. Sinon, elle devient une demande d'autorisation : « Autoriser et reprendre »
  ajoute la règle et relance la session. Quand un agent pose une question après un refus, ta réponse peut lui accorder ce
  qui a été refusé, ou non. Sur une étape, `on_denied: pause` te demande toujours, et `on_denied: ignore` jamais.
- **Des captures dans tes retours** : colle ou dépose des images dans un commentaire de relecture, une réponse ou un
  message à un agent. L'agent les reçoit en fichiers qu'il peut ouvrir. Une correction repart toujours vers un agent (le
  manager, pour une équipe), et la tâche repasse tout de suite *En cours*.
- **Portes de relecture, avec l'application prête** : chaque relecture lance l'application de la branche dans un conteneur, sur la VM Docker *Test & hébergement* du projet, sans rien configurer (`preview: false` la désactive). La relecture te donne son lien, relayé par le hub sur un port à lui (`127.0.0.1`, ou les ports de relais publiés en conteneur), à côté de la liste de vérifications préparée par l'agent. Ensuite, tu valides ou tu demandes une correction.
- **Un observateur pendant ton test** : par ce lien, le hub note les erreurs JavaScript, les requêtes en échec et tes clics (jamais ce que tu tapes), avec des captures de l'onglet une fois que tu les autorises. Chaque problème devient une tâche en un clic, avec la page, les étapes qui y ont mené, l'erreur et les captures. *Analyser avec un agent* envoie un agent Claude trouver la cause dans le code et compléter la tâche. Cela utilise ton usage Claude : il ne part que si tu cliques.
- **À traiter et alertes** : un seul endroit liste tout ce qui t'attend, regroupé par tâche, en clair.

<p align="center"><img src="docs/screenshots/review-observer.png" alt="Une relecture : l'application à tester, qui tourne sur la VM Docker, et ce que l'observateur a relevé, chaque problème prêt à devenir une tâche avec ses captures" width="100%"></p>

### Mode debug : tester l'application de A à Z

- **L'application complète, sans rien envoyer pour de vrai** : choisis une branche, le hub lance ses conteneurs sur la VM
  Docker avec des services simulés à côté : paiements Mollie, rendez-vous Cal.com, e-mails, WhatsApp, fichiers S3 et
  vérification d'identité Didit. Pour essayer un vrai compte de test, passe un service sur *Réel* et ajoute tes variables
  ENV : elles restent sur le hub, qui ne les réaffiche jamais et refuse les clés de production (`live_…`).
- **Des données et des comptes de test, prêts à l'emploi** : quand la recette de relecture du projet crée des données de
  départ (variables `SEED_…`), choisis un jeu complet ou léger. L'onglet *Comptes* liste les comptes de démonstration trouvés
  dans les journaux de l'application, et y connecte le navigateur de test en un clic. Avec le jeu complet, le hub crée aussi
  quelques paiements, un IBAN et un retrait.
- **Une boîte e-mail de test** : chaque e-mail envoyé par l'application arrive dans *Simulateurs › E-mails*, rangé par
  destinataire et affiché comme il le verrait. Ses liens s'ouvrent dans le navigateur de test.
- **Les paiements, clinique par clinique** : tu décides si chaque paiement Mollie passe, est refusé, expire ou est
  remboursé, et l'application est prévenue comme par Mollie. Si l'application a une API d'administration des portefeuilles
  que le hub connaît, tu vois ce que chaque clinique a reçu et peut retirer, et tu vérifies ou refuses son IBAN et ses
  retraits. Des IBAN de test, justes et faux, sont prêts à copier.
- **Les rendez-vous** : le Cal.com simulé accepte les réservations, ou les refuse comme le vrai (adresse e-mail refusée,
  créneau pris, panne), pour voir ce que fait alors l'application. Tu peux aussi annuler un rendez-vous depuis Cal.com.
- **Un navigateur partagé avec un assistant** : il s'affiche dans le hub, en taille ordinateur, iPad ou iPhone. En taille
  ordinateur, il remplit la place libre et suit ta fenêtre. L'assistant voit la même page que toi. Demande-lui quoi
  tester, ou de le faire à ta place : il prend le contrôle de l'écran, et *Reprendre la main* l'arrête tout de suite.
- **Tout est surveillé** : le hub relève les erreurs JavaScript, les requêtes en échec ou lentes, les erreurs des
  conteneurs et tes gestes (jamais ce que tu tapes). Claude explique chaque problème et regarde aussi l'écran pour repérer ce
  qui ne fait pas d'erreur, comme un prix faux. *En continu* consomme le plus ton usage Claude ; choisis *À chaque erreur*
  ou *Sur demande* pour l'économiser.
- **Une liste de bugs à côté** : chaque problème y arrive avec sa capture et les étapes pour le reproduire. Tu en fais une
  tâche en un clic, tu l'ignores, ou tu ajoutes le tien, avec des captures collées par Cmd+V : elles suivent la tâche.
  *2e fenêtre* détache ce panneau sur un autre écran.
- La session s'arrête quand tu cliques sur *Arrêter*, ou toute seule après 45 minutes sans personne. Il faut une VM Docker
  *Test & hébergement* dans le projet.

<p align="center"><img src="docs/screenshots/debug-mode.png" alt="Le mode debug : l'application dans le navigateur partagé, et à côté les bugs relevés, chacun prêt à devenir une tâche" width="100%"></p>

<p align="center"><img src="docs/screenshots/debug-payments.png" alt="Le mode debug, onglet Paiements : ce que chaque clinique a reçu et peut retirer, son IBAN à vérifier et son retrait à accepter" width="100%"></p>

### Projets PHP et Laravel

- **Rien à régler** : le hub reconnaît une application Laravel (un fichier `artisan` à côté d'un `composer.json` qui demande
  `laravel/framework`, à la racine ou jusqu'à deux dossiers plus bas) et un simple site PHP (`index.php` ou
  `public/index.php`). La relecture et le mode debug la lancent sur la VM Docker, avec sa base de données à côté.
- **Comment elle est lancée**, dans cet ordre : la recette de relecture du projet, son propre fichier compose, son
  `Dockerfile`, et sinon une image construite par le hub : la version de PHP et les extensions que demande `composer.json`,
  Composer, le front (Vite) et une file d'attente. Un fichier compose qui monte le code depuis un dossier (Sail, php-fpm
  derrière nginx) ne peut pas tourner sur une autre machine : l'image du hub le remplace, avec la même base (MySQL,
  MariaDB, PostgreSQL ou SQLite) et Redis.
- **Une base neuve à chaque fois** : les migrations, puis les données de départ du projet (seeders). En mode debug, *Base
  vide* les saute. Les comptes de démonstration trouvés s'affichent dans la console et dans l'onglet *Comptes*.
- **Jamais tes vraies données** : le `.env` de la relecture est un fichier de test. Les serveurs de base, Redis et d'e-mail
  qu'il désigne sont remplacés et les clés de production (`live_…`) vidées, même si un `.env` a été mis dans Git par erreur.
- **Clés de chiffrement du projet** : une clé que `config/` lit sans valeur par défaut (`APPLICATION_HASH_KEY`…) reçoit une valeur
  de test. Pour toute autre variable obligatoire, mets une valeur de test dans `.env.example` : la relecture part de ce fichier.
  Les autres valeurs sont gardées : ne mets pas de vrais secrets dans Git.
- **Mode debug** : les e-mails, les fichiers S3 et Mollie vont aux simulateurs, sous les noms de variables de Laravel. Un
  service simulé écrit avec sa vraie adresse dans le code (`https://api.mollie.com`) est détourné aussi : sur le réseau de la
  session, ce nom mène aux simulateurs, avec un certificat fait pour la session. Ni ton code ni PHP ne changent. Les autres
  services externes restent réels, et les appels de PHP vers eux ne sont pas listés (ceux de Node le sont).
- **PHP pour les agents** : quand un projet PHP est cloné sur une machine, le hub y installe PHP et Composer avec sa propre
  clé SSH, sans mot de passe ni droits d'administrateur : les paquets signés de la distribution, dépaquetés dans
  `~/hub/php`. Un PHP déjà présent sur la machine passe avant. Debian et Ubuntu seulement. `touch ~/hub/no-php` l'interdit.
- **Limites** : PHP 8 seulement, et Docker Compose 2.23.1 ou plus récent sur la machine qui lance l'application en mode debug.

### Tout en direct

- **Activité** : un journal unique, diffusé en direct (SSE). Il contient chaque commande envoyée à une machine, chaque ligne d'agent, chaque question et chaque refus.
- **Espaces de travail** : chaque lancement a sa propre copie Git (worktree). De petits robots montrent qui travaille, qui attend et qui a échoué. Chacun affiche sa dernière action en clair.
- **Reprise après crash** : si le hub redémarre, il reprend les lancements et les workflows là où ils en étaient.

<p align="center"><img src="docs/screenshots/workspaces.png" alt="Les espaces de travail : une carte par copie du code d'un agent" width="100%"></p>

### Tes machines, installées pour toi

- Un **assistant d'installation** prépare chaque machine en SSH : un utilisateur `agent` dédié, une clé restreinte, les scripts, les outils, les dépôts, les MCP et un contrôle de santé.
- **Un mot de passe admin une fois, plus jamais ensuite** : une fois la machine installée, le hub y tient ses propres scripts à
  jour avec sa clé SSH restreinte, tout seul après chaque nouvelle version. « Serveurs » montre où en est chaque machine.
- Il **s'arrête sur ce qui doit rester humain** : confirmer l'empreinte SSH, ajouter la clé de déploiement, et `claude login` sur la machine.
  Relancé, il reprend où il s'était arrêté.
- **MCP réglés une fois, appliqués partout** : tu configures tes serveurs MCP sur le hub. Chaque machine les reçoit, garde le dernier mot (`mcp.allow`), et est signalée si elle dérive.
- **GitHub par machine** : connecte un compte GitHub sur une machine avec le code d'appareil, depuis l'interface. Le jeton reste sur cette machine.
  Si la machine n'a pas encore d'identité Git, le compte lui en donne une pour ses commits (son nom et son adresse
  `noreply` de GitHub). Sans compte non plus, les commits sont signés `sys-hub`. La carte de la machine montre l'identité
  utilisée.
- **Supprimer une tâche avec sa branche** : la corbeille d'une carte ou de la fiche. La fenêtre dit d'abord ce qui se perd (les
  commits pas encore fusionnés). Son workflow et ses agents s'arrêtent, puis ses branches partent, sur origin et sur chaque
  machine, sauf si autre chose en a besoin : une autre tâche ou un autre workflow, une pull request ouverte, le mode debug, une
  branche de base. Une branche que le hub n'a pas créée reste.
- **Supprimer des branches depuis le panneau Git** : la corbeille du panneau permet d'en cocher plusieurs ; la fenêtre d'une
  branche a le même bouton. Tu vois d'abord les commits que chacune perdrait. Elles partent d'origin et des machines, avec
  leurs espaces de travail d'agents, et leurs tâches restent au tableau. Une branche reste, avec la raison, quand un workflow
  ou une session s'en sert encore, quand c'est une branche de base, ou quand une pull request est ouverte depuis elle ou vers
  elle.
- **Supprimer un projet, sans risque** : le hub liste ce qui part (tâches, workflows, réglages, mémoire, applications
  hébergées, copies sur les serveurs) et te prévient des branches pas encore poussées, serveur par serveur. Tu tapes le
  nom du projet pour confirmer. Le dépôt GitHub n'est jamais touché, et les Brains gardent l'historique.

### Des outils autour des agents

- **VS Code dans le navigateur** (openvscode-server, relayé par le hub) : ouvre la copie du code de n'importe quel agent. Le chat Claude de VS Code peut lancer le workflow choisi, ou parler directement à un agent.
- **Brains** : un dépôt Git de contexte partagé (rôles des agents, workflows, infrastructure, notes des projets). Seul le hub y écrit, après ta relecture. Tu peux le parcourir et le modifier dans **Obsidian**, qui tourne dans son propre conteneur. Tes changements apparaissent sous forme de diff, à publier ou à annuler. Un skill, un rôle ou un workflow ajouté sur GitHub depuis un autre poste arrive tout seul dans le hub (toutes les deux minutes), puis sur tes machines.

<p align="center"><img src="docs/screenshots/activity.png" alt="Le fil d'activité en direct" width="49%"> <img src="docs/screenshots/light-theme.png" alt="Thème clair" width="49%"></p>

### Des équipes d'agents

- Une étape `team` : un agent **manager** découpe la demande en tâches (`.hub/tasks.json`), et jusqu'à N agents **dev** les font en même temps, chacun dans sa branche.
  N vient des réglages du projet (*devs en parallèle*), et les devs ne tournent que sur les serveurs de l'équipe.
  Quand toutes les tâches sont faites, le hub fusionne les branches dans celle du workflow. En cas de conflit, le workflow suit sa flèche `fail` (par exemple, retour au manager) ; sans elle, le hub confie le conflit à un agent.
- Une carte par tâche, avec un robot par dev : qui fait quoi, qui attend une machine libre, qui te pose une question.
- **Plane** (facultatif) : connecte un projet [Plane](https://plane.so/open-source) dans *Connexions*. Au lancement d'un workflow, choisis des tâches ouvertes : le manager les reçoit, les cartes y renvoient, et le hub les passe *En cours* puis *Terminé*, avec un commentaire à chaque étape.

<p align="center"><img src="docs/screenshots/team.png" alt="Une équipe : les tâches du manager, un dev par tâche" width="100%"></p>

### Une VM Docker partagée, nettoyée pour toi

- Ajoute une machine avec la seule capacité `docker`. L'assistant installe Docker, compose et un minuteur de nettoyage.
  Les agents des machines de dev y lancent `docker compose` (`DOCKER_HOST=ssh://…`), chaque machine avec sa propre clé, limitée à `docker system dial-stdio`.
- Chaque conteneur appartient à son workflow (`COMPOSE_PROJECT_NAME=hub-<workflow>`, ou une étiquette `syshub.owner`). Chaque minute, le hub envoie la liste des workflows encore en cours.
  Un conteneur dont plus aucun agent ne se sert est arrêté puis supprimé après un délai de grâce, avec ses réseaux et ses volumes. Si le hub ne donne plus de nouvelles, seuls les conteneurs très anciens sont supprimés.
- La page *Infrastructure* montre en direct les conteneurs de la VM, par workflow : ils apparaissent et disparaissent quand les agents les lancent ou les arrêtent, avec le processeur et la mémoire chaque seconde, et les derniers changements. Elle montre aussi le journal du nettoyage, et permet de donner ou de retirer l'accès de chaque machine (le hub installe le client docker s'il manque).
  Le client docker s'installe avec sudo : coche plutôt « Donner l'accès à la VM Docker » dans l'installation de la machine,
  et le mot de passe admin que tu y donnes sert une seule fois, pour l'installation et pour l'accès.
- Chaque machine dit si elle peut utiliser une VM Docker : une relecture ou une session de debug part sur la première machine
  du projet qui le peut, une seule machine avec l'accès suffit donc. Une application PHP n'est jamais servie sans conteneur.
  Un agent sur une machine sans accès le sait : le hub lance l'application à la relecture, il n'a pas de clé à te demander.
- Plusieurs VM Docker : chaque machine d'agents en utilise une, choisie dans *Infrastructure* (ses conteneurs de test, son navigateur
  de test et les applications des relectures y tournent). Pour lancer les conteneurs des tests sur une machine de test et garder un autre
  serveur pour l'hébergement : ajoute la machine de test une seconde fois, même adresse, autre utilisateur (`agentdocker`), avec la seule
  capacité `docker` ; donne à la machine de test l'accès à celle-ci ; puis, dans les réglages du projet, mets-la en « Test et hébergement »
  et l'autre serveur en « Hébergement seul ».

### Un navigateur de test, à regarder en direct

- Une étape agent avec `browser: true` reçoit son propre Chromium, dans un conteneur de la VM Docker, piloté par Playwright MCP.
- Tu regardes le même navigateur en direct dans le hub. *Prendre la main* te laisse cliquer et taper dedans.
- Le navigateur appartient au workflow : le même nettoyage le supprime.
- Plus utilisé, il s'arrête avant : 2 minutes après la fin de sa session, sauf si une session qui le reprend (réponse, relance) tourne ou attend ta réponse, ou si tu le regardes.

<p align="center"><img src="docs/screenshots/test-browser.png" alt="Le navigateur de test de l'agent, en direct dans le hub" width="100%"></p>

## Comment ça marche

```mermaid
flowchart TB
  UI["Interface web · 127.0.0.1"] <--> HUB
  subgraph HUB["SyS Hub · sur ton Mac"]
    direction LR
    API["API JSON + SSE"] --> ENG["Moteur de workflows"]
    ENG --> DB[("SQLite<br/>lancements · journal")]
    ENG --> BR["Brains<br/>(dépôt Git)"]
  end
  HUB -- "SSH · clé restreinte · commandes fixes seulement" --> DEV & QA
  subgraph DEV["Machine · dev"]
    direction TB
    E1["entry.sh<br/>liste blanche"] --> C1["claude -p<br/>dans un worktree Git"]
  end
  subgraph QA["Machine · qa"]
    direction TB
    E2["entry.sh<br/>liste blanche"] --> C2["claude -p<br/>dans un worktree Git"]
  end
  C1 -- "pousse la branche hub/…" --> GIT[("Dépôt Git")]
  C2 -- "récupère la même branche" --> GIT
```

1. Tu lances un workflow avec une tâche. Le moteur choisit une machine pour chaque étape selon ses capacités déclarées (`build`, `qa`…).
2. Le hub envoie une **commande fixe** en SSH (`start <id>`, `status`, `cancel`, `push`…). Sur la machine, `entry.sh` la vérifie avec une liste blanche. Le prompt passe par stdin, jamais par la ligne de commande.
3. Claude Code tourne sans interface (`claude -p --output-format stream-json`) dans un worktree dédié, avec le rôle écrit dans le Brains.
4. **Le code ne voyage que par des branches Git** (`hub/<nom-de-la-tâche>-<id>`) : le testeur récupère exactement ce que le développeur a commité.
5. Le moteur suit les flèches selon les verdicts, et s'arrête aux portes et aux questions jusqu'à ce que tu agisses.

## Modèle de sécurité

| Principe | Comment |
|---|---|
| Aucun identifiant central | Le hub ne stocke ni compte Claude ni clé d'administration. Chaque machine garde son propre login `claude`, fait par toi, et ses propres accès Git. Un mot de passe ou une clé d'admin donnés dans l'assistant restent en mémoire le temps de l'installation. Seule exception, optionnelle : un jeton GitHub à lecture seule pour lister tes dépôts, gardé dans les données du hub (fichier 600), jamais renvoyé à la page ni donné aux machines. |
| Une clé restreinte par machine | `restrict,command="~/hub/bin/entry.sh"` : pas de shell, pas de redirection de port, seulement des commandes en liste blanche, vérifiées deux fois (hub puis machine). L'une d'elles remplace les scripts du hub (`scripts-update`) : qui a cette clé peut donc lancer du code avec le compte `agent`, jamais en root. La machine vérifie d'abord l'archive (des scripts seulement, complets et lisibles). Pour l'interdire sur une machine : `touch ~/hub/no-update` dessus ; une mise à jour redemande alors un administrateur. |
| Le code passe par Git | Les agents travaillent dans des worktrees et commitent. Le hub pousse les branches `hub/*`, et rien n'est copié à la main. |
| Les agents n'écrivent jamais dans le Brains | Le contexte partagé ne change que par le hub, après une relecture humaine. Les skills trouvés sur internet restent en quarantaine. |
| API locale durcie | JSON seulement, contrôle d'Origin, jeton optionnel comparé en temps constant, corps limité à 1 Mo, CSP stricte (`default-src 'self'`, sans script ni style inline). Ce que disent les agents est toujours affiché comme du texte. |
| Secrets masqués | Les secrets détectés (clés d'API, jetons, clés privées) sont masqués avant d'être stockés ou affichés. |
| Local par défaut | Le hub refuse d'écouter ailleurs que sur `127.0.0.1` sans `HUB_TOKEN`. VS Code et Obsidian sont relayés avec un jeton par session. |
| Accès Docker limité | Sur la VM Docker, la clé d'une machine de dev ne peut lancer que `docker system dial-stdio`, et la machine vérifie l'empreinte de la VM confirmée dans le hub. La clé du hub n'y lance que les commandes de nettoyage et du navigateur de la liste blanche. |
| Les applications de relecture restent dans la VM | L'application de la branche tourne dans un conteneur sans port publié. Le hub la joint par une commande `docker-http` de la liste blanche, seulement pour les conteneurs qu'il a étiquetés. Une VM Docker peut choisir de publier les applications de relecture sur sa propre adresse (un conteneur relais sur un port choisi par Docker, supprimé avec l'application) : elles sont alors joignables sans jeton depuis ton réseau pendant la relecture. Les fichiers compose sont nettoyés avant : ni port publié, ni dossier monté, ni mode privilégié, ni réseau de la VM, ni conteneur d'une autre pile. |
| La page testée n'est pas fiable | Les événements et captures envoyés par la page en relecture sont limités en taille et en débit, nettoyés, gardés comme texte ou images vérifiées, et jamais exécutés. Ce que tu tapes n'est jamais enregistré. |
| Le navigateur en direct reste local | Sa visionneuse n'écoute qu'à l'intérieur de son conteneur. Le hub la relaie sur un port à lui (`127.0.0.1`, ou les ports de relais publiés en conteneur), et chaque requête porte un jeton propre à ce navigateur. |
| Les relais n'ont jamais l'adresse du hub | VS Code, l'application d'une relecture et le navigateur en direct s'ouvrent chacun sur leur propre port : le code écrit par les agents ne tourne jamais à l'adresse du hub. En conteneur, l'application d'une relecture demande en plus un secret, venu du lien du hub (puis un cookie). |
| La clé Plane reste sur le hub | Stockée en mode 600, jamais journalisée ni envoyée à l'interface. Le texte venu de Plane est donné aux agents comme une donnée citée, pas comme une consigne. |

## Démarrage rapide (démo, sans compte)

Prérequis : **Node.js ≥ 22.18** (le TypeScript s'exécute tel quel, sans étape de build), **Git** et **jq**.

```bash
git clone https://github.com/SyncYourSite/sys-hub.git
cd sys-hub
npm install        # yaml, typescript, playwright-core (aucun navigateur téléchargé)
npm run demo       # faux agents, vrais dépôts Git, interface en direct
```

Ouvre l'adresse affichée. Le **cockpit** montre l'équipe de démo au travail : un dev te pose une question
(« Quelle couleur pour le bouton d'envoi ? ») pendant qu'un manager et deux devs construisent un espace client. Réponds
dans le terminal, et le travail passe à `test` et `scan`, puis s'arrête à ta relecture. La page **Tâches** montre le même
travail en cartes, et **Réglages du projet** l'équipe et ses serveurs.
La démo utilise un faux `claude` : elle n'appelle aucune API et ne coûte rien.

**Avec Docker à la place**, sans rien installer d'autre que Docker : `docker compose -f compose.demo.yaml up --build`,
puis ouvre http://127.0.0.1:8799.

## Utiliser pour de vrai

1. Crée un dossier **Brains** (voir [`examples/brains/`](examples/brains)) :
   `global/claude/roles/*.md` (rôles des agents), `projects/<projet>/pipelines/*.yml` (workflows),
   `infra/nodes.yml` (machines), `infra/mcp.yml` (serveurs MCP).
2. Copie [`examples/hub.example.yml`](examples/hub.example.yml) en `hub.yml` (port, dossier de données, dépôt du Brains, propriétaires GitHub autorisés).
3. `npm start`, ouvre http://127.0.0.1:8787, puis **Machines → Ajouter une machine**, et suis l'assistant.
4. Premier vrai test sur chaque machine : `claude -p "réponds ok" --output-format json` doit marcher en SSH non interactif.

**Pour déployer le hub avec Docker Compose** (volumes pour les données, les Brains et les clés, jeton obligatoire,
`127.0.0.1` seulement, HTTPS avec Caddy pour l'accès à distance, sauvegardes), suis [docs/deploy.fr.md](docs/deploy.fr.md).

<details>
<summary><b>Exemple de workflow</b> (<code>examples/brains/projects/demo/pipelines/feature-standard.yml</code>)</summary>

```yaml
name: feature-standard
repo: demo
steps:
  - { id: task,   type: input }
  - { id: build,  type: agent,  role: build, node_cap: build, push: true, tools: ["Edit", "Write", "Bash(git *)"] }
  - { id: test,   type: agent,  role: qa,    node_cap: qa,    verdict: .hub/verdict.json, tools: ["Read", "Bash(npm test)"] }
  - { id: scan,   type: script, script: scan, node_cap: qa }
  - { id: review, type: gate }
  - { id: ship,   type: command, command: ship }
edges:
  - { from: task,   to: build,  label: "Implémente la tâche.", handoff: { task: true } }
  - { from: build,  to: test,   label: "Teste le parcours modifié. Écris .hub/verdict.json.", handoff: { summary: true } }
  - { from: test,   to: build,  when: fail, label: "Les tests échouent : {{from.test.summary}}", max: 3, then: stuck }
  - { from: test,   to: scan,   when: pass, label: "Cherche des secrets dans le diff." }
  - { from: scan,   to: review, when: pass }
  - { from: review, to: ship,   when: ok }
  - { from: review, to: build,  when: fix, label: "Correction demandée : {{human.comment}}" }   # sans limite : tu décides à chaque fois
```

</details>

CLI : `npm run hubctl -- serve | demo | validate <pipeline.yml> | setup <machine> | run <nœud> "<prompt>" | status [id] | tail <id>`.

## Organisation du dépôt

| Dossier | Contenu |
|---|---|
| [`src/`](src) | Le hub : API HTTP et SSE, moteur de workflows, lancements, transport SSH, assistant d'installation, synchronisation MCP, intégrations VS Code / Obsidian / GitHub |
| [`web/`](web) | L'interface : modules ES et CSS simples, sans framework ni bundler |
| [`node/`](node) | Les scripts installés sur chaque machine (liste blanche `entry.sh`, `run.sh`, `clone.sh`, `health.sh`…), les serveurs MCP, le nettoyage de la VM Docker (`docker-host.sh`) et l'image du navigateur de test (`browser/`) |
| [`examples/`](examples) | Un exemple de configuration du hub et un exemple de Brains (rôles, workflows, machines, MCP) |
| [`lab/`](lab) | Un labo local : un faux GitHub et une machine Docker (Docker Compose), plus des VM OrbStack pour une seconde machine et pour la VM Docker partagée |
| [`test/`](test) | Environ 600 tests : moteur, API, scripts des machines, installation, et l'interface dans un vrai Chrome (Playwright), avec un faux `claude` |
| [`Dockerfile`](Dockerfile), [`compose.yaml`](compose.yaml) | L'image du hub et son déploiement Docker Compose ([docs/deploy.fr.md](docs/deploy.fr.md)), plus [`compose.demo.yaml`](compose.demo.yaml) pour la démo |

## Développement

```bash
npm test             # suite complète (~20 min), avec les tests d'interface dans Chrome s'il est installé
npm run test:fast    # sans les tests navigateur
npm run typecheck
```

Le dossier `lab/` monte de vraies machines en local (`lab/up.sh`) : un conteneur Docker et une VM OrbStack, tous deux
avec le vrai Claude Code, plus un faux GitHub. Chaque machine a besoin de son propre `claude login`, fait depuis l'interface du hub.

## État et feuille de route

**Ce qui marche aujourd'hui**, dans le labo local avec le vrai Claude Code : workflows sur plusieurs machines,
questions, autorisations et portes de relecture, reprise après crash, assistant d'installation, synchronisation MCP,
espaces de travail, VS Code dans le navigateur, Brains avec Obsidian, et GitHub par machine.

**Nouveau, moins éprouvé :** le cockpit, le tableau des tâches relié à Git, les réglages du projet (serveurs, skills,
MCP par équipe), le Mac comme serveur iOS, les équipes d'agents, Plane, la VM Docker partagée et le navigateur de test en direct.
Les plus récents : la discussion dans les tâches avec images, le glisser-déposer, le graphe Git, la réutilisation des
sessions, la suppression de projet et le déploiement Docker Compose. La suite
de tests les couvre (faux `claude`, fausse API Plane, faux `docker`). La VM Docker et le navigateur ont aussi été vérifiés
sur une vraie VM (vrai Docker, Chromium et Playwright MCP), mais pas encore pilotés par de vraies sessions Claude.

**Pas encore terminé :**

- Le déploiement Docker Compose est nouveau. L'usage à plusieurs utilisateurs n'a pas été testé.
- L'interface n'existe qu'en français ; une version anglaise est prévue.
- L'installation demande encore quelques étapes manuelles, et la documentation est incomplète.
- Les formats (YAML des workflows, organisation du Brains, API) ne sont pas encore stables.

## Contribuer

Le projet en est à ses débuts. Les issues avec des idées, des questions ou des bugs sont les bienvenues. Pour un
changement important, ouvre d'abord une issue pour qu'on en discute.

## Licence

[GNU AGPL-3.0](LICENSE). Tu peux l'utiliser, l'étudier, le modifier et le partager. Si tu fais tourner une version
modifiée comme service en ligne, tu dois publier tes modifications sous la même licence.

<sub>SyS Hub est un projet indépendant, sans lien avec Anthropic ni soutien de sa part. Claude et Claude Code sont des
produits d'Anthropic. Chaque machine utilise le login Claude Code de son propriétaire, selon les conditions d'Anthropic.</sub>
