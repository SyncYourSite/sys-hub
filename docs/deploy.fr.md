# Déployer SyS Hub avec Docker Compose

[English](deploy.md)

Ce guide fait tourner le hub dans un conteneur :

- tes données, tes Brains et les clés du hub vivent dans des volumes Docker, jamais dans l'image ;
- le hub n'écoute que sur le `127.0.0.1` de ton ordinateur ou de ton serveur ;
- l'accès à distance passe par HTTPS, avec un exemple Caddy prêt à l'emploi ;
- la démo se lance en une commande, sans compte.

| Fichier | À quoi il sert |
|---|---|
| [`compose.yaml`](../compose.yaml) | Le hub |
| [`compose.demo.yaml`](../compose.demo.yaml) | La démo, dans un projet Compose à part |
| [`.env.example`](../.env.example) | Tes réglages, à copier en `.env` : le jeton, les ports, ton dépôt Brains, ton nom de domaine |
| [`compose.override.example.yaml`](../compose.override.example.yaml) | Optionnel, à copier en `compose.override.yaml` : HTTPS avec Caddy, et ton ssh-agent pour l'assistant d'installation |
| [`Dockerfile`](../Dockerfile) | L'image : Node.js 26 LTS sur Debian 12 slim, avec git, le client OpenSSH, jq et tini |

## 1. Ce qu'il te faut

- **Docker avec le plugin Compose.** Sur Mac, Docker Desktop ou OrbStack. Sur Linux, Docker Engine avec le plugin `docker compose`. Vérifie avec `docker compose version` : version 2.24 ou plus récente.
- **Git**, pour cloner ce dépôt.
- **openssl**, pour générer le jeton. Il est déjà installé sur macOS et sur la plupart des Linux.
- **Environ 450 Mo de disque** pour l'image. Le hub lui-même consomme peu de mémoire.

Ça tourne sur les machines `amd64` et `arm64`, donc aussi sur les Mac Apple silicon.

## 2. Essayer la démo (une commande, sans compte)

```sh
git clone https://github.com/SyncYourSite/sys-hub.git
cd sys-hub
docker compose -f compose.demo.yaml up
```

La première fois, Compose construit l'image sur ton ordinateur, ce qui prend environ une minute. Ouvre ensuite http://127.0.0.1:8799. De faux agents travaillent sur trois fausses machines, dans la même image que le vrai hub. La démo n'a besoin ni de `.env` ni de jeton, et rien ne sort du conteneur.

- Pour l'arrêter, fais `Ctrl+C`. Pour la supprimer, lance `docker compose -f compose.demo.yaml down`. Rien n'est gardé.
- Si le port 8799 est pris, lance `DEMO_PORT_PUBLISHED=8800 docker compose -f compose.demo.yaml up`, puis ouvre http://127.0.0.1:8800.

La démo est un projet Compose à part, `sys-hub-demo`. Ses commandes ne touchent jamais ton hub ni ses volumes, même `down -v`. Elle marche aussi quand ton `.env` n'a pas encore de jeton.

La démo n'a pas de jeton : son port n'est donc publié que sur `127.0.0.1`. Garde-le ainsi.

## 3. Démarrage rapide du hub

```sh
git clone https://github.com/SyncYourSite/sys-hub.git
cd sys-hub
(umask 077 && sed "s/^HUB_TOKEN=.*/HUB_TOKEN=$(openssl rand -hex 32)/" .env.example > .env)
docker compose up -d --build
docker compose ps
```

La ligne `sed` copie `.env.example` en `.env`. Elle remplit `HUB_TOKEN` avec une valeur aléatoire, et toi seul peux lire le fichier. Tu peux aussi le faire à la main :

1. Lance `cp .env.example .env && chmod 600 .env`.
2. Lance `openssl rand -hex 32`.
3. Colle le résultat après `HUB_TOKEN=` dans `.env`.

`--build` construit l'image sur ton ordinateur, à partir de ce dossier : aucune image n'est encore publiée. La première construction prend environ une minute. Attends ensuite que `docker compose ps` affiche `healthy`.

Ouvre http://127.0.0.1:8790. La page demande le jeton :

1. Elle affiche « Jeton requis ».
2. Colle le jeton. `grep HUB_TOKEN .env` l'affiche.
3. Clique sur « Entrer ».

Le navigateur garde le jeton pour cet onglet seulement (`sessionStorage`). Un nouvel onglet le redemande. Le jeton n'est jamais mis dans un cookie ni dans l'adresse.

Bon à savoir :

- Dans `docker compose logs hub`, la ligne `Hub prêt: http://0.0.0.0:8790` donne l'adresse vue de l'intérieur du conteneur. Depuis ton ordinateur, utilise http://127.0.0.1:8790, ou le port choisi dans `HUB_PORT_PUBLISHED`.
- **Le hub tourne sur un serveur ?** Son port écoute sur le `127.0.0.1` du serveur. Depuis ton portable, ouvre un tunnel SSH avec `ssh -L 8790:127.0.0.1:8790 toi@serveur.example.com`, puis ouvre http://127.0.0.1:8790 sur ton portable. Pour passer plutôt par HTTPS, vois la [section 8](#8-accès-à-distance-en-https).
- **Après avoir modifié `.env`,** lance `docker compose up -d`. Il recrée le conteneur avec les nouvelles valeurs ; `docker compose restart` ne relit pas `.env`.

## 4. Première installation

Le hub démarre vide, sans machines et sans Brains.

### 4.1 Ton dépôt Brains

Les Brains sont un dépôt Git. On y trouve les rôles de tes agents, tes workflows et la liste de tes machines (`infra/nodes.yml`). Pars de [`examples/brains`](../examples/brains) et pousse-le dans un dépôt **privé**, par exemple `acme/brains`.

Le hub a besoin de son propre clone des Brains, et il doit pouvoir y pousser. Quand tu changes quelque chose dans la page, par exemple quand tu ajoutes une machine, un workflow ou un rôle, le hub fait un commit du changement. Tes machines le récupèrent ensuite.

Dans l'autre sens, ce que tu pousses sur GitHub depuis un autre poste (branche `main`) arrive dans le hub toutes les deux minutes, puis sur chaque machine à son contrôle de santé suivant. Si le hub et GitHub ont changé le même fichier, le hub ne touche à rien : la page **Activité** nomme le fichier à régler.

1. **Donne une clé au hub.** Elle est gardée dans le volume `hub-home` :

   ```sh
   docker compose exec hub ssh-keygen -t ed25519 -N "" -C sys-hub -f /home/node/.ssh/id_ed25519
   docker compose exec hub cat /home/node/.ssh/id_ed25519.pub
   ```

   Sur GitHub, ajoute la clé publique au dépôt : **Settings → Deploy keys → Add deploy key**. Coche **Allow write access**.

2. **Vérifie la clé d'hôte de github.com.** Compare l'empreinte affichée par cette commande avec [celle que publie GitHub](https://docs.github.com/fr/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints) :

   ```sh
   docker compose exec hub sh -c 'ssh-keyscan -t ed25519 github.com >> ~/.ssh/known_hosts && ssh-keygen -lf ~/.ssh/known_hosts'
   ```

3. **Clone les Brains et redémarre le hub :**

   ```sh
   docker compose exec hub git clone git@github.com:acme/brains.git /brains
   docker compose restart hub
   ```

4. **Dis au hub où sont tes Brains.** Dans `.env`, mets `HUB_BRAINS_REPO=git@github.com:acme/brains.git`, puis lance `docker compose up -d`.

   L'assistant d'installation fait cloner ce dépôt par chaque machine, avec **sa propre** clé de déploiement en lecture seule. Le hub ne distribue jamais de clé.

### 4.2 Ajouter tes machines avec l'assistant

Dans la page, ouvre **Administration → Serveurs**, puis clique sur « Ajouter une machine ».

L'assistant se connecte à la nouvelle machine **avec un compte administrateur**. Deux façons de le lui donner :

- **Dans la page (le plus simple, surtout sur un serveur)** : dans la section « Accès administrateur » de l'assistant, choisis « Mot de passe » ou « Clé privée », puis le compte (par exemple `root`). Ajoute le mot de passe sudo s'il est différent. Le hub le garde **en mémoire seulement** : jamais en base, sur le disque ni dans les journaux. Il l'oublie à la fin de l'installation, après 30 minutes sans servir, au redémarrage du hub, ou quand tu cliques « Oublier ». Une clé privée ne passe que par un fichier temporaire (droits 600), effacé dès que `ssh` a fini.
- **Ton ssh-agent**, partagé avec le conteneur (voir plus bas).

Ensuite :

1. Il affiche l'empreinte de la machine, et tu la compares.
2. Il crée un utilisateur sans droits pour les agents.
3. Il installe la clé restreinte du hub. Cette clé est gardée dans `/data/keys` et ne sait lancer que les scripts du hub, et les tenir à jour (avec le compte des agents, jamais en root).
4. Il te demande d'ajouter la clé de déploiement de la machine sur GitHub, et de connecter `claude` sur la machine.

Le hub ne garde jamais ta clé d'admin.

Pour passer par ton ssh-agent plutôt que par la page, le conteneur doit le voir pendant que tu ajoutes des machines :

1. Lance `cp compose.override.example.yaml compose.override.yaml`.
2. Dans `compose.override.yaml`, décommente le bloc `hub:` de la partie 2. Garde la ligne qui correspond à ton système.
3. Si tu n'utilises pas encore HTTPS, supprime le service `caddy` de la partie 1.
4. Lance `docker compose up -d`.

La ligne à garder dépend de ton système :

- **Mac** (Docker Desktop ou OrbStack) : `/run/host-services/ssh-auth.sock:/run/ssh-agent.sock`. L'agent de ton Mac est partagé tel quel.
- **Linux :** `${SSH_AUTH_SOCK:?…}:/run/ssh-agent.sock`. Lance `docker compose` depuis le shell qui a ton agent : ta session de bureau, ou une session `ssh -A` vers le serveur. N'utilise pas `sudo`, qui perd `SSH_AUTH_SOCK`.

  Le conteneur tourne avec l'uid 1000. Si `id -u` n'affiche pas `1000`, donne à l'uid 1000 l'accès à ton agent le temps de l'installation :

  ```sh
  setfacl -m u:1000:rw "$SSH_AUTH_SOCK"
  ```

Pour vérifier, lance `docker compose exec hub ssh-add -l`. Ta clé d'admin doit apparaître. S'il répond « The agent has no identities », lance `ssh-add` sur ton ordinateur.

Quand tes machines sont installées, recommente le bloc et lance `docker compose up -d`.

Le même assistant marche aussi depuis un terminal :

```sh
docker compose exec hub hubctl setup web-1 --add --host web-1.example.com --admin-user admin
```

Il s'arrête chaque fois que c'est à toi d'agir, et reprend là où il s'était arrêté.

### 4.3 Si ton agent n'a pas de clé, ou si tu n'as pas d'agent

**Sur Mac,** un agent tourne toujours, et c'est celui-là que Docker Desktop et OrbStack partagent. Ajoute-lui ta clé d'admin, puis retire la clé quand tes machines sont installées :

```sh
ssh-add ~/.ssh/ta_cle_admin
# … ajoute tes machines …
ssh-add -d ~/.ssh/ta_cle_admin
```

Sur Mac, ne lance pas de nouvel agent avec `eval "$(ssh-agent -s)"` : le conteneur ne le voit pas.

**Sur Linux,** lance un agent juste pour l'installation, dans le shell d'où tu lances `docker compose`. Arrête-le ensuite :

```sh
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/ta_cle_admin
docker compose up -d        # avec la ligne Linux du bloc agent de compose.override.yaml
# … ajoute tes machines …
ssh-agent -k
```

`hubctl bootstrap --plan` affiche un plan pour préparer une machine entièrement à la main. Ce plan est écrit pour un hub qui tourne directement sur ton ordinateur : ses commandes ne marchent pas avec le conteneur. Avec le conteneur, utilise l'assistant.

### 4.4 Optionnel : `hub.yml`

Tout ce qu'il te faut est dans `.env`. Un seul réglage n'a pas de variable : les propriétaires GitHub que tes machines ont le droit de cloner (`github_owners`). Pour le régler, crée à côté de `compose.yaml` un `hub.yml` qui contient seulement :

```yaml
github_owners: [acme]
```

Puis monte ce fichier dans `compose.override.yaml` :

```yaml
services:
  hub:
    volumes:
      - ./hub.yml:/app/hub.yml:ro
```

Dans ce `hub.yml`, ne mets ni `data`, ni `brains`, ni `host`, ni `port`, ni `ssh.control_dir` : le conteneur les fixe. Git ignore `hub.yml`.

## 5. Au quotidien

| Commande | Ce qu'elle fait |
|---|---|
| `docker compose ps` | Montre l'état et la santé des conteneurs |
| `docker compose logs -f hub` | Suit le journal du hub. Les journaux tournent : 5 fichiers de 10 Mo |
| `docker compose exec hub hubctl status` | Liste les runs, avec l'outil en ligne de commande du hub, dans le conteneur |
| `docker compose stop` puis `docker compose start` | Arrête puis relance le hub |
| `docker compose down` | Supprime le conteneur. **Les volumes restent.** |

`docker compose down -v` **supprime les volumes** : ta base, ton clone des Brains et les clés du hub. Ne l'utilise que pour tout effacer.

**Modifier ou retirer une machine** : boutons « Modifier » et « Retirer… » sur sa carte (Serveurs). Capacités et sessions en parallèle s'appliquent tout de suite. Une nouvelle adresse ou un nouveau port font refaire l'empreinte et l'installation (c'est peut-être une autre machine). Un nouvel utilisateur des agents fait reprendre l'installation à sa création. « Retirer… » demande de taper le nom de la machine. Il efface du hub sa clé restreinte, son empreinte et son état d'installation, et signale les projets qui l'utilisaient. Rien n'est effacé sur la machine : les commandes pour le faire s'affichent ensuite. C'est refusé tant qu'une session y tourne.

**Les conteneurs de tes machines** se gèrent depuis la page : **Serveurs → Conteneurs** sur la carte d'une machine. Tu y vois tous ses conteneurs Docker (état, ports, projet compose, redémarrage automatique). Tu peux les démarrer, les arrêter, les redémarrer, les supprimer, changer leur redémarrage automatique et lire leur journal. Ceux d'un workflow en cours sont signalés, et la suppression demande une confirmation. Il faut que Docker tourne sur la machine et que son utilisateur sans droits (celui des agents) puisse s'en servir (groupe `docker`).

### Tes dépôts GitHub dans « Ajouter un projet »

Dans **Connexions → Compte GitHub → Hub**, colle un jeton GitHub *fine-grained* à lecture seule (GitHub → Settings → Developer settings → Fine-grained tokens : les dépôts voulus, permission « Metadata » en lecture). Tu peux aussi le coller directement dans « Ajouter un projet ». Le hub s'en sert seulement pour lister tes dépôts : il le garde dans `/data/github/hub.json` (droits 600), ne le renvoie jamais à la page, ne l'écrit pas dans les journaux et ne le donne à aucune machine. Les machines clonent et poussent toujours avec leurs propres accès. « Déconnecter » l'efface du hub ; révoque-le aussi sur github.com.

### Obsidian (page Brains)

Le service `obsidian` de `compose.yaml` ouvre les Brains dans Obsidian, dans ton navigateur. Il est joignable **par le hub seul** : réseau interne, aucun port publié, pas d'accès à Internet. Le hub le sert sous `/obsidian/`, sur sa propre adresse, après son jeton : il passe donc par le même HTTPS ou tunnel que le hub, sans rien configurer de plus. Le premier démarrage télécharge l'image (environ 2,4 Go sur le disque).

- Il demande environ 1 Go de mémoire. Pour t'en passer : `OBSIDIAN_REPLICAS=0` dans `.env`, puis `docker compose up -d`.
- `OBSIDIAN_PASSWORD` (optionnel) ajoute un mot de passe entre le hub et Obsidian.
- Obsidian est servi sur la même adresse que le hub : n'y installe que des extensions de confiance.

## 6. Mettre à jour

```sh
git pull
docker compose exec hub hubctl backup /data/backups/avant-maj-$(date +%F).sqlite
docker compose up -d --build
```

Si la nouvelle version en a besoin, le hub met sa base à jour au démarrage.

Le hub met ensuite ses scripts à jour sur chaque machine, tout seul, avec sa clé SSH : aucun mot de passe, et les agents au travail finissent normalement. « Serveurs » affiche « Scripts du hub : à jour ». Une machine installée avant cette fonction affiche « anciens » : clique sur « Mettre à jour les scripts » et donne un compte administrateur une dernière fois.

L'image de base Node est figée. Elle avance quand tu fais `git pull`. Les correctifs de sécurité de Debian sont installés quand l'image est construite. Docker réutilise les étapes qu'il a déjà construites : pour avoir les correctifs les plus récents, reconstruis de zéro de temps en temps :

```sh
docker compose build --no-cache hub && docker compose up -d
```

## 7. Sauvegarder et restaurer

Le hub garde son état dans trois volumes. Leurs noms complets commencent par `sys-hub_`.

| Volume | Monté sur | Ce qu'il contient |
|---|---|---|
| `hub-data` | `/data` | la base SQLite `hub.sqlite`, la clé SSH du hub pour chaque machine (`keys/`), les clés d'hôte des machines que tu as confirmées (`known_hosts`), les fichiers des tâches, les envois, `backups/` |
| `hub-brains` | `/brains` | le clone de ton dépôt Brains |
| `hub-home` | `/home/node` | `.ssh/` : la clé de déploiement des Brains et la clé d'hôte de github.com |

### La base, hub en marche

`hubctl backup` écrit une copie cohérente et la vérifie. On peut le lancer pendant que le hub travaille, et il n'écrase jamais un fichier.

```sh
docker compose exec hub hubctl backup /data/backups/hub-$(date +%F).sqlite
mkdir -p -m 700 backups && docker compose cp hub:/data/backups/hub-$(date +%F).sqlite backups/
```

Ne copie jamais `hub.sqlite` directement pendant que le hub tourne : la copie pourrait être cassée.

Pour restaurer une copie de la base :

```sh
docker compose stop hub
docker compose run --rm --no-deps -T --entrypoint sh hub \
  -c 'cat > /data/hub.sqlite.new && mv /data/hub.sqlite.new /data/hub.sqlite && rm -f /data/hub.sqlite-wal /data/hub.sqlite-shm' \
  < backups/hub-2026-12-18.sqlite
docker compose start hub
```

### Tout : base, Brains et clés

Arrête le hub quelques secondes, pour que la copie soit cohérente :

```sh
docker compose stop hub
mkdir -p -m 700 backups
(umask 077 && docker compose run --rm --no-deps -T --entrypoint tar hub -czf - -C / data brains home/node > backups/sys-hub-$(date +%F).tgz)
docker compose start hub
```

Pour la restaurer, par exemple sur un nouveau serveur, prépare d'abord `.env` et lance une fois `docker compose up -d --build`. Ensuite :

```sh
docker compose stop hub
docker compose run --rm --no-deps -T --entrypoint sh hub \
  -c 'rm -f /data/hub.sqlite-wal /data/hub.sqlite-shm && tar -xzf - -C /' \
  < backups/sys-hub-2026-12-18.tgz
docker compose start hub
```

Ces sauvegardes contiennent des secrets : les clés du hub vers tes machines et la clé de déploiement de tes Brains. Garde-les privées (`chmod 600`), et chiffre-les si elles quittent le serveur. Git ignore le dossier `backups/`.

## 8. Accès à distance en HTTPS

Ne publie jamais le port du hub sur une adresse publique : le jeton circulerait en clair. Mets plutôt HTTPS devant le hub, avec Caddy. Caddy obtient un certificat Let's Encrypt gratuit et le renouvelle.

Il te faut trois choses :

- un nom de domaine qui pointe vers le serveur, par exemple `hub.example.com` ;
- les ports 80 et 443 ouverts sur Internet ;
- le même `compose.override.yaml` qu'en [4.2](#42-ajouter-tes-machines-avec-lassistant).

Ensuite :

1. Dans `.env`, mets `HUB_DOMAIN=hub.example.com`.
2. Lance `cp compose.override.example.yaml compose.override.yaml`, sauf si tu en as déjà un. Garde le service `caddy`.
3. Lance `docker compose up -d`.

Ouvre https://hub.example.com et entre le jeton, comme au démarrage rapide. Si Caddy n'obtient pas de certificat, lance `docker compose logs caddy`.

Caddy garde l'adresse de la page, donc la protection du hub contre les requêtes venues d'autres sites continue de marcher. Les mises à jour en direct de la page passent aussi par Caddy. Caddy envoie en plus HSTS : les navigateurs n'utilisent alors plus que HTTPS pour ce domaine.

## 9. Sécurité

- **Le jeton ouvre tout.** Qui a `HUB_TOKEN` peut piloter des agents sur toutes tes machines. Traite-le comme un mot de passe : une longue valeur aléatoire, un `.env` lisible par toi seul, et jamais de commit (Git ignore `.env`). Pour le changer, modifie `.env`, lance `docker compose up -d`, puis entre le nouveau jeton dans la page.
- **Ports :** le hub, ses ports de relais ([section 10](#10-vs-code-lapplication-dune-relecture-et-le-navigateur-en-direct)) et la démo ne sont publiés que sur `127.0.0.1`. Docker publie ses ports en passant outre les pare-feu de l'hôte, comme ufw ou firewalld. Avec HTTPS, les 80 et 443 de Caddy sont les seuls ports publics.
- **Le conteneur :**
  - il tourne avec un utilisateur sans droits (uid 1000), sur un système de fichiers en lecture seule ;
  - il n'a aucune capacité Linux, et `no-new-privileges` est activé ;
  - tini tourne comme processus 1 ;
  - `/tmp` est un petit système de fichiers temporaire, d'où rien ne peut être exécuté.
- **L'image ne contient aucun secret.** Le contexte de build est une liste blanche (`.dockerignore`) : `.env`, `hub.yml` et les données locales n'y entrent jamais. Les secrets ne vivent que dans les volumes : protège donc les volumes et tes sauvegardes.
- **Ton ssh-agent :** tant qu'il est partagé avec le conteneur, le hub peut utiliser tes clés. Ne le partage que pendant l'ajout de machines.
- **Un mot de passe ou une clé d'admin donnés dans la page** ne sont gardés qu'en mémoire, le temps de l'installation (30 minutes au plus sans servir). Ils ne passent jamais dans la ligne de commande, la base ou les journaux.
- **Ne monte jamais le socket Docker** dans le hub : ce serait un accès root à l'hôte. Obsidian tourne pour ça dans son propre service, que le hub ne pilote pas.
- **La démo** n'a pas de jeton : garde son port sur `127.0.0.1`.

## 10. VS Code, l'application d'une relecture et le navigateur en direct

Trois fonctions s'ouvrent sur un port à elles, à côté de celui du hub :

- l'application d'une branche, avec « Ouvrir l'application » pendant une relecture ;
- VS Code dans le navigateur ;
- le navigateur de test en direct.

Chacune a sa propre adresse (son port), jamais celle du hub. L'application écrite par les agents, ou une extension de VS Code, ne peut donc jamais lire le jeton du hub. En conteneur, le hub prend ces ports dans `HUB_RELAY_PORTS` (par défaut `8800-8819`, 200 ports au plus), et Compose les publie comme le port du hub, sur `127.0.0.1`. Les liens prennent l'adresse que tu utilises pour le hub : depuis http://127.0.0.1:8790, tu obtiens http://127.0.0.1:8801 ; depuis http://10.0.0.5:8790, http://10.0.0.5:8801.

- **Les mêmes numéros dedans et dehors.** Le hub fait les liens avec le port sur lequel il écoute : publie donc `8800-8819` en `8800-8819`. Pour en changer, mets `HUB_RELAY_PORTS` dans `.env`, puis lance `docker compose up -d`.
- **Si tu joins le hub depuis un autre ordinateur** de ton réseau local, publie ces ports de la même façon que le port du hub. Par exemple, mets `HUB_RELAY_BIND=0.0.0.0` dans `.env` (réseau de confiance seulement), puis lance `docker compose up -d`. Ouvre aussi ces ports dans le pare-feu du serveur, s'il en a un.
- **Hub déployé par une plateforme (Dokploy, Portainer…) avec sa propre copie du fichier compose :** ajoute les deux mêmes choses dans cette copie, sous le service `hub` : `HUB_RELAY_PORTS: "8800-8819"` dans `environment`, et `- "8800-8819:8800-8819"` dans `ports` (avec la même adresse que le port du hub). Puis redéploie.
- **Chacune a son propre verrou.** L'application d'une relecture demande le lien de la relecture (un secret, puis un cookie) : sans lui, la page dit de l'ouvrir depuis le hub. VS Code vérifie son propre jeton, et le navigateur en direct un jeton propre à chaque navigateur.
- **En http simple depuis un autre ordinateur :** Chrome ne juge sûres que les adresses `https://`, `127.0.0.1` et `localhost`. Les panneaux de VS Code, dont le chat Claude, en ont besoin. La page VS Code du hub te donne alors l'adresse à ajouter dans `chrome://flags/#unsafely-treat-insecure-origin-as-secure` (une par machine).
- **Derrière HTTPS (Caddy, [section 8](#8-accès-à-distance-en-https))**, ces trois fonctions restent en http simple sur leurs propres ports : elles ne passent pas encore par Caddy.
- **L'application d'une relecture directement depuis la VM Docker (au choix, par VM).** Dans Infrastructure, « Modifier » sur la VM Docker, coche « Publier les applications des relectures sur l'adresse de cette machine ». « Ouvrir l'application » va alors directement à `http://<adresse de la VM>:<port>` : un petit conteneur relais à côté de l'application, publié sur un port choisi par Docker (en général entre 32768 et 60999), supprimé avec l'application quand tu décides. C'est plus rapide que le relais du hub, et les websockets marchent. En contrepartie, pendant la relecture, tout ordinateur qui joint la VM ouvre l'application sans jeton, et les erreurs de la page ne sont pas enregistrées pour la relecture. Le hub vérifie le lien avant de l'afficher ; si la VM n'arrive pas à la publier (scripts d'avant ce réglage, pare-feu), le lien passe par le hub et la relecture dit pourquoi. Après une mise à jour, relance « Scripts du moteur sur la machine » sur la VM.

Obsidian marche en conteneur par le port du hub lui-même : c'est le service `obsidian` (voir [5](#5-au-quotidien)).

L'image n'a pas de navigateur (`playwright-core` est une dépendance de développement). Seule la démo s'en sert, pour prendre de vraies captures. Sans lui, la démo montre des captures dessinées à la place.

## 11. En cas de problème

| Tu vois | Que faire |
|---|---|
| `required variable HUB_TOKEN is missing a value` | Tu n'as pas de `.env`, ou `HUB_TOKEN` y est vide. Mets-le comme au [démarrage rapide](#3-démarrage-rapide-du-hub). La démo n'a pas besoin de jeton : `docker compose -f compose.demo.yaml up`. |
| `pull access denied for sys-hub`, puis `Building` | Sans gravité. Aucune image n'est encore publiée : Compose l'a d'abord cherchée sur Docker Hub, puis l'a construite sur ton ordinateur. `docker compose up -d --build` la construit directement. |
| `port is already allocated` ou `address already in use` | Un autre programme utilise le port. Mets `HUB_PORT_PUBLISHED=8791` dans `.env`, puis lance `docker compose up -d`. Pour la démo, vois la [section 2](#2-essayer-la-démo-une-commande-sans-compte). |
| Le journal indique `http://0.0.0.0:8790` | Cette adresse est vue de l'intérieur du conteneur. Ouvre http://127.0.0.1:8790. |
| La page redemande sans cesse « Jeton requis » | Le jeton ne correspond pas à `.env`. Recopie-le, sans espace ni guillemets. Après avoir modifié `.env`, lance `docker compose up -d`, pas `restart`. |
| `unhealthy`, ou le conteneur redémarre en boucle | Lance `docker compose logs --tail=50 hub`. |
| `Permission denied` dans `/data`, `/brains` ou `/home/node`, ou git dit `dubious ownership` | Les fichiers des volumes doivent appartenir à l'uid 1000. Si tu as monté un dossier de l'hôte à la place d'un volume, lance `sudo chown -R 1000:1000 <dossier>`. Pour un volume, lance `docker compose run --rm --no-deps --user 0 --cap-add CHOWN --cap-add DAC_READ_SEARCH --entrypoint chown hub -R 1000:1000 /data /brains /home/node`. |
| `Host key verification failed`, ou l'empreinte d'une machine a changé | Demande à qui gère la machine si elle a été réinstallée. Si oui, retire l'ancienne clé avec `docker compose exec hub ssh-keygen -R web-1.example.com -f /data/known_hosts` (`-R '[web-1.example.com]:2222'` pour un autre port). Confirme ensuite la nouvelle empreinte dans l'assistant. |
| `ssh-add -l` dans le conteneur : « Could not open a connection » | L'agent n'est pas partagé. Vérifie `compose.override.yaml` et lance `docker compose up -d` depuis un shell où `SSH_AUTH_SOCK` est défini. |
| `ssh-add -l` dans le conteneur : « Permission denied » | Linux : donne à l'uid 1000 l'accès au socket, avec `setfacl` comme en [4.2](#42-ajouter-tes-machines-avec-lassistant). |
| Le `git push` des Brains échoue | La clé de déploiement du hub doit avoir l'accès en **écriture** sur le dépôt Brains (voir [4.1](#41-ton-dépôt-brains)). |
| « Ouvrir l'application », VS Code ou le navigateur en direct ne s'ouvrent pas | Leurs ports (`8800-8819`) doivent être joignables depuis ton navigateur, comme celui du hub : vois la [section 10](#10-vs-code-lapplication-dune-relecture-et-le-navigateur-en-direct). « plus de port libre dans la plage » : ferme un VS Code, une relecture ou un navigateur en direct, ou agrandis `HUB_RELAY_PORTS`. |
