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
sécurité → ta relecture → livraison), sur **tes propres machines**, en SSH. Tu vois chaque agent travailler en direct, tu
réponds à ses questions, tu acceptes ou refuses ce qu'il demande, et tu relis le résultat avant toute livraison.

Le hub lui-même ne garde jamais de compte Claude, de jeton GitHub ni ta clé SSH d'administration.

> [!WARNING]
> **Ce projet est en cours de développement et n'est pas terminé.** Il fonctionne de bout en bout dans un labo local,
> mais il n'est pas prêt pour la production. Les formats YAML, l'API et l'interface peuvent encore changer sans préavis.
> Retours et issues bienvenus, mais ne l'utilise pas encore pour un travail critique.

<p align="center">
  <img src="docs/screenshots/workflow-question.png" alt="Un workflow en cours : l'agent build pose une question et attend ta réponse" width="100%">
  <br><sub>Un workflow en cours. L'agent <code>build</code> a besoin d'une décision : il pose la question et attend. À droite, l'activité en direct.</sub>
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

### Des workflows lisibles

- Un workflow est un petit fichier YAML : des **étapes** (`input`, `agent`, `script`, `gate`, `command`) reliées par des
  **flèches** qui portent la mission donnée à l'agent suivant (`{{task}}`, `{{from.build.summary}}`, `{{human.comment}}`…).
- Les flèches peuvent dépendre du résultat (`pass`, `fail`, `ok`, `fix`). Toute boucle doit déclarer un `max` : un agent ne tourne jamais en rond indéfiniment.
- Un éditeur visuel (formulaire, YAML ou graphe). Une session Claude peut aussi **proposer** un workflow à partir de
  l'objectif que tu décris. Tu le relis, et rien n'est enregistré sans ton accord.
- Le verdict d'un test vient d'un fichier écrit par l'agent (`.hub/verdict.json`), pas d'une interprétation de sa prose.

<p align="center"><img src="docs/screenshots/workflow-editor.png" alt="L'éditeur de workflows" width="100%"></p>

### L'humain reste aux commandes

- **Questions** : quand un agent a besoin d'une décision, il te la pose (`.hub/question.json`) et s'arrête. Tu réponds depuis l'interface, et sa session reprend.
- **Autorisations** : une commande refusée devient une demande d'autorisation. « Autoriser et reprendre » ajoute la règle et relance la session.
- **Portes de relecture** : le hub démarre l'application de la branche pour toi, avec une liste de vérifications préparée par l'agent. Ensuite, tu valides ou tu demandes une correction.
- **À traiter et alertes** : un seul endroit liste tout ce qui t'attend.

<p align="center"><img src="docs/screenshots/workflow-review.png" alt="La porte de relecture humaine en fin de workflow" width="100%"></p>

### Tout en direct

- **Activité** : un journal unique, diffusé en direct (SSE). Il contient chaque commande envoyée à une machine, chaque ligne d'agent, chaque question et chaque refus.
- **Espaces de travail** : chaque lancement a sa propre copie Git (worktree). De petits robots montrent qui travaille, qui attend et qui a échoué. Chacun affiche sa dernière action en clair.
- **Reprise après crash** : si le hub redémarre, il reprend les lancements et les workflows là où ils en étaient.

<p align="center"><img src="docs/screenshots/workspaces.png" alt="Les espaces de travail : une carte par copie du code d'un agent" width="100%"></p>

### Tes machines, installées pour toi

- Un **assistant d'installation** prépare chaque machine en SSH : un utilisateur `agent` dédié, une clé restreinte, les scripts, les outils, les dépôts, les MCP et un contrôle de santé.
- Il **s'arrête sur ce qui doit rester humain** : confirmer l'empreinte SSH, ajouter la clé de déploiement, et `claude login` sur la machine.
  Relancé, il reprend où il s'était arrêté.
- **MCP réglés une fois, appliqués partout** : tu configures tes serveurs MCP sur le hub. Chaque machine les reçoit, garde le dernier mot (`mcp.allow`), et est signalée si elle dérive.
- **GitHub par machine** : connecte un compte GitHub sur une machine avec le code d'appareil, depuis l'interface. Le jeton reste sur cette machine.

### Des outils autour des agents

- **VS Code dans le navigateur** (openvscode-server, relayé par le hub) : ouvre la copie du code de n'importe quel agent. Le chat Claude de VS Code peut lancer le workflow choisi, ou parler directement à un agent.
- **Brains** : un dépôt Git de contexte partagé (rôles des agents, workflows, infrastructure, notes des projets). Seul le hub y écrit, après ta relecture. Tu peux le parcourir et le modifier dans **Obsidian**, qui tourne dans son propre conteneur. Tes changements apparaissent sous forme de diff, à publier ou à annuler.

<p align="center"><img src="docs/screenshots/activity.png" alt="Le fil d'activité en direct" width="49%"> <img src="docs/screenshots/light-theme.png" alt="Thème clair" width="49%"></p>

### Des équipes d'agents

- Une étape `team` : un agent **manager** découpe la demande en tâches (`.hub/tasks.json`), et jusqu'à N agents **dev** les font en même temps, chacun dans sa branche.
  Quand toutes les tâches sont faites, le hub fusionne les branches dans celle du workflow. En cas de conflit, le workflow suit sa flèche `fail` (par exemple, retour au manager).
- Une carte par tâche, avec un robot par dev : qui fait quoi, qui attend une machine libre, qui te pose une question.
- **Plane** (facultatif) : connecte un projet [Plane](https://plane.so/open-source) dans *Connexions*. Au lancement d'un workflow, choisis des tâches ouvertes : le manager les reçoit, les cartes y renvoient, et le hub les passe *En cours* puis *Terminé*, avec un commentaire à chaque étape.

<p align="center"><img src="docs/screenshots/team.png" alt="Une équipe : les tâches du manager, un dev par tâche" width="100%"></p>

### Une VM Docker partagée, nettoyée pour toi

- Ajoute une machine avec la seule capacité `docker`. L'assistant installe Docker, compose et un minuteur de nettoyage.
  Les agents des machines de dev y lancent `docker compose` (`DOCKER_HOST=ssh://…`), chaque machine avec sa propre clé, limitée à `docker system dial-stdio`.
- Chaque conteneur appartient à son workflow (`COMPOSE_PROJECT_NAME=hub-<workflow>`, ou une étiquette `syshub.owner`). Chaque minute, le hub envoie la liste des workflows encore en cours.
  Un conteneur dont plus aucun agent ne se sert est arrêté puis supprimé après un délai de grâce, avec ses réseaux et ses volumes. Si le hub ne donne plus de nouvelles, seuls les conteneurs très anciens sont supprimés.
- La page *Infrastructure* montre les conteneurs par workflow et le journal du nettoyage, et permet de donner ou de retirer l'accès de chaque machine.

### Un navigateur de test, à regarder en direct

- Une étape agent avec `browser: true` reçoit son propre Chromium, dans un conteneur de la VM Docker, piloté par Playwright MCP.
- Tu regardes le même navigateur en direct dans le hub. *Prendre la main* te laisse cliquer et taper dedans.
- Le navigateur appartient au workflow : le même nettoyage le supprime.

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
4. **Le code ne voyage que par des branches Git** (`hub/<id>`) : le testeur récupère exactement ce que le développeur a commité.
5. Le moteur suit les flèches selon les verdicts, et s'arrête aux portes et aux questions jusqu'à ce que tu agisses.

## Modèle de sécurité

| Principe | Comment |
|---|---|
| Aucun identifiant central | Le hub ne stocke ni compte Claude, ni jeton GitHub, ni clé d'administration. Chaque machine garde son propre login `claude`, fait par toi. |
| Une clé restreinte par machine | `restrict,command="~/hub/bin/entry.sh"` : pas de shell, pas de redirection de port, seulement des commandes en liste blanche, vérifiées deux fois (hub puis machine). |
| Le code passe par Git | Les agents travaillent dans des worktrees et commitent. Le hub pousse les branches `hub/*`, et rien n'est copié à la main. |
| Les agents n'écrivent jamais dans le Brains | Le contexte partagé ne change que par le hub, après une relecture humaine. Les skills trouvés sur internet restent en quarantaine. |
| API locale durcie | JSON seulement, contrôle d'Origin, jeton optionnel comparé en temps constant, corps limité à 1 Mo, CSP stricte (`default-src 'self'`, sans script ni style inline). Ce que disent les agents est toujours affiché comme du texte. |
| Secrets masqués | Les secrets détectés (clés d'API, jetons, clés privées) sont masqués avant d'être stockés ou affichés. |
| Local par défaut | Le hub refuse d'écouter ailleurs que sur `127.0.0.1` sans `HUB_TOKEN`. VS Code et Obsidian sont relayés avec un jeton par session. |
| Accès Docker limité | Sur la VM Docker, la clé d'une machine de dev ne peut lancer que `docker system dial-stdio`, et la machine vérifie l'empreinte de la VM confirmée dans le hub. La clé du hub n'y lance que les commandes de nettoyage et du navigateur de la liste blanche. |
| Le navigateur en direct reste local | Sa visionneuse n'écoute qu'à l'intérieur de son conteneur. Le hub la relaie sur `127.0.0.1`, et chaque requête porte un jeton propre à ce navigateur. |
| La clé Plane reste sur le hub | Stockée en mode 600, jamais journalisée ni envoyée à l'interface. Le texte venu de Plane est donné aux agents comme une donnée citée, pas comme une consigne. |

## Démarrage rapide (démo, sans compte)

Prérequis : **Node.js ≥ 22.18** (le TypeScript s'exécute tel quel, sans étape de build), **Git** et **jq**.

```bash
git clone https://github.com/SyncYourSite/sys-hub.git
cd sys-hub
npm install        # yaml, typescript, playwright-core (aucun navigateur téléchargé)
npm run demo       # faux agents, vrais dépôts Git, interface en direct
```

Ouvre l'adresse affichée, va dans **Projets → demo → demo-live** et lance-le. L'agent `build` te pose une question
(« Quelle couleur pour le bouton d'envoi ? »). Réponds-y, et le travail passe à `test` et `scan`, puis s'arrête à ta relecture.
La démo utilise un faux `claude` : elle n'appelle aucune API et ne coûte rien.

## Utiliser pour de vrai

1. Crée un dossier **Brains** (voir [`examples/brains/`](examples/brains)) :
   `global/claude/roles/*.md` (rôles des agents), `projects/<projet>/pipelines/*.yml` (workflows),
   `infra/nodes.yml` (machines), `infra/mcp.yml` (serveurs MCP).
2. Copie [`examples/hub.example.yml`](examples/hub.example.yml) en `hub.yml` (port, dossier de données, dépôt du Brains, propriétaires GitHub autorisés).
3. `npm start`, ouvre http://127.0.0.1:8787, puis **Machines → Ajouter une machine**, et suis l'assistant.
4. Premier vrai test sur chaque machine : `claude -p "réponds ok" --output-format json` doit marcher en SSH non interactif.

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
  - { from: review, to: build,  when: fix, label: "Correction demandée : {{human.comment}}", max: 2, then: stuck }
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
| [`test/`](test) | Environ 245 tests : moteur, API, scripts des machines, installation, et l'interface dans un vrai Chrome (Playwright), avec un faux `claude` |

## Développement

```bash
npm test             # suite complète (~5 min), avec les tests d'interface dans Chrome s'il est installé
npm run test:fast    # sans les tests navigateur
npm run typecheck
```

Le dossier `lab/` monte de vraies machines en local (`lab/up.sh`) : un conteneur Docker et une VM OrbStack, tous deux
avec le vrai Claude Code, plus un faux GitHub. Chaque machine a besoin de son propre `claude login`, fait depuis l'interface du hub.

## État et feuille de route

**Ce qui marche aujourd'hui**, dans le labo local avec le vrai Claude Code : workflows sur plusieurs machines,
questions, autorisations et portes de relecture, reprise après crash, assistant d'installation, synchronisation MCP,
espaces de travail, VS Code dans le navigateur, Brains avec Obsidian, et GitHub par machine.

**Nouveau, moins éprouvé :** les équipes d'agents, Plane, la VM Docker partagée et le navigateur de test en direct. La suite
de tests les couvre (faux `claude`, fausse API Plane, faux `docker`). La VM Docker et le navigateur ont aussi été vérifiés
sur une vraie VM (vrai Docker, Chromium et Playwright MCP), mais pas encore pilotés par de vraies sessions Claude.

**Pas encore terminé :**

- Le déploiement hors du labo local (serveurs distants, plusieurs utilisateurs) n'a pas été testé.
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
