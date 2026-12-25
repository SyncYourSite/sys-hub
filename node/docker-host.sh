#!/usr/bin/env bash
# Hôte Docker partagé: une VM dédiée où les agents des machines de dev lancent leurs conteneurs (docker compose…) par SSH.
# Ce script tourne SUR la VM, appelé par le hub (commande forcée entry.sh) ou par le minuteur systemd (nettoyage seul).
#   active        stdin {"owners":[…]}: propriétaires que le hub sait actifs, puis nettoyage
#   reap [timer]  arrête et supprime les conteneurs dont aucun agent ne se sert plus
#   stacks        conteneurs (JSON), avec leur propriétaire
#   stop <owner>  arrête et supprime tout ce qui appartient à ce propriétaire (bouton de l'interface)
#   allow|revoke  stdin: clé publique ssh-ed25519 d'une machine de dev (accès réduit à « docker system dial-stdio »)
#   log           fin du journal du nettoyeur
#   status        versions de docker et compose (JSON)
#   watch         flux en direct tant que le hub lit: une ligne JSON par changement de conteneur (t:"e") et par mesure (t:"s")
#   browser-image                  construit l'image du navigateur de test (une fois par version des fichiers)
#   browser-start <owner> <clé>    navigateur de test d'un agent (conteneur « syshub-browser-<clé> »), idempotent
#   browser-pipe <clé>             relie une connexion du hub à la page de visionnage du conteneur (stdin/stdout)
#   browser-stop <clé>             supprime ce navigateur
#   ps                             tous les conteneurs de la machine (JSON): état, ports, redémarrage auto, propriétaire
#   ctl start|stop|restart|rm <c>  agit sur un conteneur de la machine (bouton « Conteneurs » de l'interface)
#   policy <c> no|always|unless-stopped|on-failure   redémarrage automatique d'un conteneur (docker update --restart)
#   clogs <c> [n]                  fin du journal d'un conteneur (docker logs, 200 ko au plus)
#   tail <owner> <époque>          journaux des conteneurs d'une session depuis cette date, et leur état (JSON par ligne)
#   http <conteneur> <port>        relais HTTP de la relecture (requête JSON sur stdin) vers l'application, dans un conteneur du hub, par son
#                                  adresse sur le réseau Docker: rien n'est publié sur la VM
#   publish <conteneur> <port>     VM réglée « publier les applications des relectures sur son adresse »: un petit relais TCP
#                                  dans un conteneur à côté (même propriétaire, supprimé avec l'application), publié sur un
#                                  port choisi par Docker. Sortie: {"port": <port sur la VM>, "container": <relais>}
# Propriétaire d'un conteneur: l'étiquette syshub.owner, sinon le projet compose « hub-<propriétaire>[-…] » (le hub règle
# COMPOSE_PROJECT_NAME pour chaque agent). Un conteneur sans propriétaire est un orphelin: la VM ne sert qu'aux agents, il
# est supprimé aussi (étiquette syshub.keep=true pour garder un service à toi).
# Règle: supprimé quand son propriétaire n'est plus actif depuis GRACE secondes. Si le hub ne donne plus de nouvelles
# (STALE), on ne devine pas: seuls les conteneurs plus vieux que TTL sont supprimés.
set -uo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; D="$HUB/docker"; mkdir -p "$D"
GRACE="${HUB_DOCKER_GRACE:-300}"; STALE="${HUB_DOCKER_STALE:-900}"; TTL="${HUB_DOCKER_TTL:-21600}"
LOG="$D/reaper.log"; ACTIVE="$D/active.json"; SEEN="$D/seen.json"
OWNER_RE='^[pr]_[a-z0-9]{6,40}$'
cmd="${1:-}"; arg="${2:-}"; arg2="${3:-}"
KEY_RE='^r_[a-z0-9]{6,40}$'; BSRC="$HUB/browser"; BDIR="$D/browsers"
now=$(date +%s)
die() { echo "$*" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || die "docker absent sur cette machine"
command -v jq >/dev/null 2>&1 || die "jq absent sur cette machine"
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >>"$LOG"; if [[ $(wc -c <"$LOG") -gt 1048576 ]]; then tail -n 3000 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"; fi; }

# un seul nettoyage à la fois (hub et minuteur peuvent se croiser)
lock() {
  local l="$D/lock" i
  for i in $(seq 1 30); do
    if mkdir "$l" 2>/dev/null; then trap 'rmdir "$D/lock" 2>/dev/null' EXIT; return 0; fi
    # verrou abandonné (plus de 10 min): repris
    if [[ -d "$l" && $(( now - $(stat -c %Y "$l" 2>/dev/null || stat -f %m "$l" 2>/dev/null || echo "$now") )) -gt 600 ]]; then rmdir "$l" 2>/dev/null; continue; fi
    sleep 1
  done
  die "nettoyage déjà en cours"
}

# tous les conteneurs, avec propriétaire, projet compose, état, ports, date de création (époque)
containers() {
  local ids; ids=$(docker ps -aq --no-trunc 2>/dev/null) || die "docker ne répond pas"
  [[ -z "$ids" ]] && { echo '[]'; return; }
  # shellcheck disable=SC2086
  docker inspect $ids 2>/dev/null | jq -c '[ .[] | (.Config.Labels // {}) as $l | {
      id: .Id[0:12], name: (.Name | ltrimstr("/")), image: .Config.Image, state: .State.Status,
      created: ((.Created // "") | sub("\\.[0-9]+"; "") | (try fromdateiso8601 catch 0)),
      project: ($l["com.docker.compose.project"] // null), service: ($l["com.docker.compose.service"] // null),
      owner: ($l["syshub.owner"] // ([($l["com.docker.compose.project"] // "") | capture("^hub-(?<o>[pr]_[a-z0-9]+)") | .o] | first)),
      keep: ($l["syshub.keep"] == "true"), browser: ($l["syshub.browser"] // null), app: ($l["syshub.app"] // null),
      preview: ($l["syshub.preview"] != null), restart: (.HostConfig.RestartPolicy.Name // "no"), health: (.State.Health.Status // null),
      exit: (.State.ExitCode // null), started: ((.State.StartedAt // "") | sub("\\.[0-9]+"; "") | (try fromdateiso8601 catch 0)),
      ports: [ (.NetworkSettings.Ports // {}) | to_entries[] | select(.value != null) | .key as $k | .value[] | select(.HostIp != "::") | "\(.HostPort):\($k)" ] } ]'
}

fresh() { [[ -f "$ACTIVE" ]] && (( now - $(jq -r '.ts // 0' "$ACTIVE" 2>/dev/null || echo 0) < STALE )); }

# Go libres sur le disque de Docker (vide: inconnu)
free_gb() { [[ -n "${HUB_FREE_GB:-}" ]] && { echo "$HUB_FREE_GB"; return; }; df -Pk /var/lib/docker 2>/dev/null | awk 'NR==2 {print int($4 / 1048576)}'; }
# images d'une pile (étiquette $1): leurs noms retirés, sauf celui gardé en cache pour la prochaine relecture (syshub-cache/…,
# mis par node/scripts/preview.sh): sans lui, chaque relecture dépaquetait à nouveau toute l'image (plus d'une minute)
drop_images() {
  local x n
  docker image ls --filter "$1" --format '{{.ID}} {{.Repository}}:{{.Tag}}' 2>/dev/null | sort -u | while read -r x n; do
    case "$n" in ''|syshub-cache/*) ;; '<none>:<none>') docker image rm "$x" >/dev/null 2>&1 ;; *) docker image rm "$n" >/dev/null 2>&1 ;; esac
  done
}

remove_group() {  # $1 = propriétaire (ou « - » pour un orphelin), $2 = raison, stdin: ids
  local owner="$1" why="$2" ids names projects p
  ids=$(cat); [[ -z "$ids" ]] && return 0
  names=$(docker inspect --format '{{.Name}}' $ids 2>/dev/null | sed 's#^/##' | paste -sd, -)
  projects=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' $ids 2>/dev/null | grep -v '^$' | sort -u)
  # shellcheck disable=SC2086
  docker rm -f -v $ids >/dev/null 2>&1
  # réseaux et volumes de la pile, quand plus aucun conteneur ne l'utilise
  while IFS= read -r p; do
    [[ -z "$p" ]] && continue
    [[ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$p")" ]] && continue
    docker network ls -q --filter "label=com.docker.compose.project=$p" | while read -r x; do docker network rm "$x" >/dev/null 2>&1; done
    docker volume ls -q --filter "label=com.docker.compose.project=$p" | while read -r x; do docker volume rm -f "$x" >/dev/null 2>&1; done
    # images construites par la pile (compose build les étiquette); les images téléchargées (nginx…) restent en cache
    drop_images "label=com.docker.compose.project=$p"
  done <<<"$projects"
  if [[ "$owner" =~ $OWNER_RE ]]; then                     # réseaux et volumes créés à la main avec l'étiquette du propriétaire
    docker network ls -q --filter "label=syshub.owner=$owner" | while read -r x; do docker network rm "$x" >/dev/null 2>&1; done
    docker volume ls -q --filter "label=syshub.owner=$owner" | while read -r x; do docker volume rm -f "$x" >/dev/null 2>&1; done
    drop_images "label=syshub.owner=$owner"
  fi
  docker image prune -f >/dev/null 2>&1                        # couches orphelines laissées par les reconstructions
  # cache de construction: 7 jours tant qu'il y a de la place (une relecture du lundi garde celui du vendredi), sinon un jour
  local g; g=$(free_gb); docker builder prune -f --filter "until=$([[ -n "$g" ]] && (( g >= 30 )) && echo 168h || echo 24h)" >/dev/null 2>&1
  local nm; for nm in ${names//,/ }; do [[ "$nm" == syshub-browser-* ]] && rm -f "$BDIR/${nm#syshub-browser-}.token"; done
  if [[ ",$names" == *",syshub-browser-"* ]]; then             # anciennes images du navigateur, une fois plus aucun conteneur dessus
    local cur; cur=$(browser_tag 2>/dev/null) || cur=""
    [[ -n "$cur" ]] && docker image ls --filter label=syshub.browser-image=1 --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | while read -r x; do
      [[ -n "$x" && "$x" != "$cur" ]] && docker image rm "$x" >/dev/null 2>&1; done
  fi
  log "supprimé owner=$owner raison=\"$why\" conteneurs=$names"
  jq -nc --arg o "$owner" --arg w "$why" --arg n "$names" '{owner:$o, reason:$w, containers:($n | split(",") | map(select(length > 0)))}'
}

reap() {
  lock
  local all isfresh=false act='[]' seen='{}' out='[]'
  fresh && isfresh=true
  $isfresh && act=$(jq -c '.owners // []' "$ACTIVE")
  [[ -f "$SEEN" ]] && seen=$(jq -c . "$SEEN" 2>/dev/null || echo '{}')
  all=$(containers) || exit 1
  # décision par conteneur, puis regroupement par propriétaire
  local plan
  plan=$(jq -c --argjson act "$act" --argjson seen "$seen" --argjson now "$now" --argjson grace "$GRACE" --argjson ttl "$TTL" --argjson fresh "$isfresh" '
    [ .[] | select(.keep | not) |
      . as $c | ($c.owner // "-") as $o |
      if $fresh then
        if ($act | index($o)) then empty
        else (($seen[$o] // $c.created) as $last | if ($now - $last) >= $grace then {id, owner: $o, reason: (if $o == "-" then "orphelin (sans propriétaire)" else "plus aucun agent actif" end)} else empty end)
        end
      else (if ($now - $c.created) > $ttl then {id, owner: $o, reason: "hub sans nouvelles, durée maximale dépassée"} else empty end)
      end ] | group_by(.owner) | map({owner: .[0].owner, reason: .[0].reason, ids: map(.id)})' <<<"$all")
  local n i g
  n=$(jq length <<<"$plan")
  for (( i = 0; i < n; i++ )); do
    g=$(jq -c ".[$i]" <<<"$plan")
    r=$(jq -r '.ids[]' <<<"$g" | remove_group "$(jq -r .owner <<<"$g")" "$(jq -r .reason <<<"$g")")
    [[ -n "$r" ]] && out=$(jq -c --argjson r "$r" '. + [$r]' <<<"$out")
  done
  # disque presque plein: les images gardées en cache et le cache de construction partent (la prochaine relecture les refait)
  g=$(free_gb)
  if [[ -n "$g" ]] && (( g < 10 )) && [[ -n "$(docker image ls -q --filter 'reference=syshub-cache/*' 2>/dev/null)" ]]; then
    docker image ls --filter 'reference=syshub-cache/*' --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | while read -r x; do [[ "$x" == syshub-cache/* ]] && docker image rm "$x" >/dev/null 2>&1; done
    docker image prune -f >/dev/null 2>&1; docker builder prune -f --filter until=1h >/dev/null 2>&1
    log "disque presque plein ($g Go libres) : images gardées pour les relectures et cache de construction retirés"
  fi
  # les propriétaires oubliés depuis longtemps sortent de la mémoire
  jq -c --argjson now "$now" 'with_entries(select(($now - .value) < 86400))' <<<"$seen" >"$SEEN.tmp" && mv "$SEEN.tmp" "$SEEN"
  jq -nc --argjson removed "$out" --argjson fresh "$isfresh" --argjson total "$(jq length <<<"$all")" '{removed:$removed, fresh:$fresh, containers:$total}'
}

# ---------- navigateur de test ----------
browser_tag() {
  [[ -f "$BSRC/Dockerfile" && -f "$BSRC/viewer.mjs" && -f "$BSRC/pipe.mjs" ]] || die "fichiers du navigateur absents ($BSRC) : réinstalle les scripts depuis le hub (assistant de la machine)"
  echo "syshub/browser:$(cat "$BSRC/Dockerfile" "$BSRC/viewer.mjs" "$BSRC/pipe.mjs" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-12)"
}
build_image() {   # synchrone, une construction à la fois
  local tag old; tag=$(browser_tag) || exit 1
  docker image inspect "$tag" >/dev/null 2>&1 && { echo "$tag"; return 0; }
  if ! mkdir "$D/build.lock" 2>/dev/null; then
    (( now - $(stat -c %Y "$D/build.lock" 2>/dev/null || stat -f %m "$D/build.lock" 2>/dev/null || echo "$now") > 1800 )) || die "construction de l'image déjà en cours"
    rmdir "$D/build.lock" 2>/dev/null; mkdir "$D/build.lock" 2>/dev/null || die "construction de l'image déjà en cours"
  fi
  trap 'rmdir "$D/build.lock" 2>/dev/null' EXIT
  rm -f "$D/build.err"; log "construction de l'image du navigateur $tag"
  if docker build -t "$tag" --label syshub.browser-image=1 "$BSRC" >"$D/build.log" 2>&1; then
    docker image ls --filter label=syshub.browser-image=1 --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | while read -r old; do
      [[ -n "$old" && "$old" != "$tag" ]] && docker image rm "$old" >/dev/null 2>&1; done
    log "image du navigateur $tag prête"; echo "$tag"
  else
    tail -n 15 "$D/build.log" >"$D/build.err"; log "échec de la construction de l'image du navigateur (voir $D/build.log)"
    die "construction de l'image du navigateur impossible : $(tail -n 2 "$D/build.log" | tr '\n' ' ' | cut -c1-300)"
  fi
}
browser_start() {
  local owner="$arg" key="$arg2" name tag tok st
  [[ "$owner" =~ $OWNER_RE && "$key" =~ $KEY_RE ]] || die "arguments invalides"
  name="syshub-browser-$key"; mkdir -p "$BDIR"; chmod 700 "$BDIR"
  # déjà là (reprise de la session): le même navigateur, avec ses onglets
  if st=$(docker inspect --format '{{.State.Status}}' "$name" 2>/dev/null) && [[ -s "$BDIR/$key.token" ]]; then
    [[ "$st" == running ]] || docker start "$name" >/dev/null 2>&1 || die "navigateur $name : redémarrage impossible"
    jq -nc --arg n "$name" --arg t "$(tr -cd 'a-f0-9' <"$BDIR/$key.token")" '{container:$n, token:$t, created:false}'; return
  fi
  tag=$(browser_tag) || exit 1
  if ! docker image inspect "$tag" >/dev/null 2>&1; then
    # première fois (ou nouvelle version): construction en arrière-plan, le hub redemande dans quelques secondes
    if [[ -s "$D/build.err" ]]; then local e; e=$(tail -n 3 "$D/build.err" | tr '\n' ' ' | cut -c1-300); rm -f "$D/build.err"; die "construction de l'image du navigateur impossible : $e"; fi
    [[ -d "$D/build.lock" ]] || nohup "$0" browser-image >/dev/null 2>&1 </dev/null &
    jq -nc '{building:true}'; return
  fi
  tok=$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')
  docker rm -f "$name" >/dev/null 2>&1
  docker run -d --name "$name" --label "syshub.owner=$owner" --label "syshub.browser=$key" -e "HUB_VIEW_TOKEN=$tok" \
    --shm-size=1g --memory=2g --pids-limit=512 --cap-drop=ALL --security-opt=no-new-privileges \
    --add-host=host.docker.internal:host-gateway --restart=on-failure:3 "$tag" >/dev/null 2>"$BDIR/$key.err" \
    || die "navigateur : docker run a échoué ($(tail -n 1 "$BDIR/$key.err"))"
  rm -f "$BDIR/$key.err"; (umask 077; printf '%s' "$tok" >"$BDIR/$key.token")
  log "navigateur $name démarré owner=$owner"
  jq -nc --arg n "$name" --arg t "$tok" --arg i "$tag" '{container:$n, token:$t, image:$i, created:true}'
}

# ---------- relecture: l'application de la branche, dans un conteneur ----------
# Seulement un conteneur du hub (étiquette syshub.owner valide), en marche, sur une adresse de son réseau; la requête et la
# réponse passent par http-relay.sh (même format que preview-http des machines).
http_relay() {
  local ctr="$arg" port="$arg2" info ip
  [[ "$ctr" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || die "conteneur invalide"
  [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || die "port invalide (1 à 65535)"
  info=$(docker inspect --type container "$ctr" 2>/dev/null) || die "conteneur introuvable : $ctr"
  [[ "$(jq -r '.[0].Config.Labels["syshub.owner"] // ""' <<<"$info")" =~ $OWNER_RE ]] || die "conteneur sans propriétaire du hub (étiquette syshub.owner) : refusé"
  [[ "$(jq -r '.[0].State.Status // ""' <<<"$info")" == running ]] || die "conteneur arrêté : $ctr"
  ip=$(jq -r '[(.[0].NetworkSettings.Networks // {})[] | .IPAddress // "" | select(length > 0)] | first // ""' <<<"$info")
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "conteneur sans adresse sur un réseau Docker : $ctr"
  exec "$HUB/bin/http-relay.sh" "http://$ip:$port"
}

# Relais TCP du conteneur « publish »: chaque connexion reçue est reliée au port de l'application (T_HOST:T_PORT).
FWD='const net=require("net");const h=process.env.T_HOST,p=+process.env.T_PORT;net.createServer((c)=>{const u=net.connect(p,h);const end=()=>{c.destroy();u.destroy()};c.on("error",end);u.on("error",end);c.on("close",end);u.on("close",end);c.pipe(u);u.pipe(c)}).listen(+process.env.PORT,process.env.HOST)'
FWD_IMAGE=node:22-alpine
publish_port() {
  local ctr="$arg" port="$arg2" info owner net ip app pv name hp
  [[ "$ctr" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || die "conteneur invalide"
  [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || die "port invalide (1 à 65535)"
  info=$(docker inspect --type container "$ctr" 2>/dev/null) || die "conteneur introuvable : $ctr"
  owner=$(jq -r '.[0].Config.Labels["syshub.owner"] // ""' <<<"$info")
  [[ "$owner" =~ $OWNER_RE ]] || die "conteneur sans propriétaire du hub (étiquette syshub.owner) : refusé"
  [[ "$(jq -r '.[0].State.Status // ""' <<<"$info")" == running ]] || die "conteneur arrêté : $ctr"
  read -r net ip < <(jq -r '[(.[0].NetworkSettings.Networks // {}) | to_entries[] | select((.value.IPAddress // "") != "")] | first // empty | "\(.key) \(.value.IPAddress)"' <<<"$info")
  [[ "${net:-}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ && "${ip:-}" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "conteneur sans adresse sur un réseau Docker : $ctr"
  app=$(jq -r '.[0].Config.Labels["syshub.app"] // "app"' <<<"$info" | tr -cd 'A-Za-z0-9_.-' | cut -c1-64)
  pv=$(jq -r '.[0].Config.Labels["syshub.preview"] // "oui"' <<<"$info" | tr -cd 'A-Za-z0-9_./-' | cut -c1-120)
  name="syshub-pub-$(printf '%s' "$ctr:$port" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-12)"
  if [[ "$(docker inspect -f '{{.State.Status}}' "$name" 2>/dev/null)" != running ]]; then
    docker rm -f "$name" >/dev/null 2>&1
    docker image inspect "$FWD_IMAGE" >/dev/null 2>&1 || docker pull -q "$FWD_IMAGE" >/dev/null 2>"$D/publish.err" \
      || die "image $FWD_IMAGE impossible à télécharger sur la VM : $(tail -c 300 "$D/publish.err" | tr '\n' ' ')"
    docker run -d --name "$name" --label "syshub.owner=$owner" --label "syshub.app=$app" --label "syshub.preview=$pv" --label "syshub.publish=$ctr" \
      --network "$net" -p "0.0.0.0::8080" --read-only --cap-drop ALL --security-opt no-new-privileges --memory 64m --pids-limit 64 --user node \
      -e HOST=0.0.0.0 -e PORT=8080 -e "T_HOST=$ip" -e "T_PORT=$port" "$FWD_IMAGE" node -e "$FWD" >/dev/null 2>"$D/publish.err" \
      || die "relais impossible à démarrer sur la VM : $(tail -c 300 "$D/publish.err" | tr '\n' ' ')"
    log "application $ctr (port $port) publiée par $name pour $owner"
  fi
  hp=$(docker port "$name" 8080/tcp 2>/dev/null | sed -n 's/^0\.0\.0\.0:\([0-9][0-9]*\)$/\1/p' | head -1)
  [[ "$hp" =~ ^[0-9]{1,5}$ ]] || die "port publié illisible pour $name"
  jq -nc --argjson p "$hp" --arg c "$name" '{port:$p, container:$c}'
}

case "$cmd" in
  http) http_relay ;;
  publish) publish_port ;;
  browser-image) build_image ;;
  browser-start) browser_start ;;
  browser-pipe)
    [[ "$arg" =~ $KEY_RE ]] || die "arguments invalides"
    exec docker exec -i "syshub-browser-$arg" node /opt/hub/pipe.mjs ;;
  browser-stop)
    [[ "$arg" =~ $KEY_RE ]] || die "arguments invalides"
    docker rm -f "syshub-browser-$arg" >/dev/null 2>&1; rm -f "$BDIR/$arg.token"; log "navigateur syshub-browser-$arg supprimé depuis le hub"
    jq -nc '{ok:true}' ;;
  active)
    input=$(head -c 200000)
    owners=$(jq -c --arg re "$OWNER_RE" '[(.owners // [])[] | strings | select(test($re))] | unique | .[0:2000]' <<<"$input" 2>/dev/null) || die "liste illisible"
    jq -nc --argjson o "$owners" --argjson ts "$now" '{ts:$ts, owners:$o}' >"$ACTIVE.tmp" && mv "$ACTIVE.tmp" "$ACTIVE"
    seen='{}'; [[ -f "$SEEN" ]] && seen=$(jq -c . "$SEEN" 2>/dev/null || echo '{}')
    jq -c --argjson o "$owners" --argjson now "$now" 'reduce $o[] as $x (.; .[$x] = $now)' <<<"$seen" >"$SEEN.tmp" && mv "$SEEN.tmp" "$SEEN"
    reap ;;
  reap) reap ;;
  stacks)
    all=$(containers) || exit 1
    act='[]'; fresh && act=$(jq -c '.owners // []' "$ACTIVE")
    jq -nc --argjson c "$all" --argjson a "$act" --argjson now "$now" --argjson grace "$GRACE" '{now:$now, grace:$grace, active:$a, containers:$c}' ;;
  stop)
    [[ "$arg" =~ $OWNER_RE ]] || die "propriétaire invalide"
    lock
    out=$(containers | jq -r --arg o "$arg" '.[] | select(.owner == $o and (.keep | not)) | .id' | remove_group "$arg" "arrêté depuis le hub")
    jq -nc --argjson r "${out:-null}" '{removed: ([$r] | map(select(. != null)))}' ;;
  allow|revoke)
    key=$(head -c 2000 | head -1 | tr -d '\r')
    [[ "$key" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]{40,100}(\ [A-Za-z0-9._@-]{1,64})?$ ]] || die "clé publique invalide (ssh-ed25519 attendue)"
    body=$(awk '{print $2}' <<<"$key")
    f="$HOME/.ssh/authorized_keys"; mkdir -p "$HOME/.ssh"; chmod 700 "$HOME/.ssh"; touch "$f"; chmod 600 "$f"
    grep -vF -- " $body" "$f" >"$f.tmp" || true                    # jamais deux lignes pour la même clé
    [[ "$cmd" == allow ]] && printf 'restrict,command="docker system dial-stdio" %s\n' "$key" >>"$f.tmp"
    mv "$f.tmp" "$f"; chmod 600 "$f"
    log "accès docker $([[ $cmd == allow ]] && echo donné || echo retiré): ${key##* }"
    jq -nc --arg c "$cmd" '{ok:true, action:$c}' ;;
  log) tail -n "$( [[ "$arg" =~ ^[0-9]{1,4}$ ]] && echo "$arg" || echo 200)" "$LOG" 2>/dev/null || true ;;
  ps)
    v=$(docker version --format '{{.Server.Version}}' 2>/dev/null) || die "docker ne répond pas (démon arrêté, ou l'utilisateur $(id -un) n'est pas dans le groupe docker)"
    all=$(containers) || exit 1
    jq -nc --arg v "$v" --argjson c "$all" --argjson now "$now" '{docker:$v, now:$now, containers:$c}' ;;
  ctl|policy|clogs)
    # un conteneur de la machine, par son nom ou son identifiant (jamais une option ni un motif)
    if [[ "$cmd" == ctl ]]; then c="$arg2"; else c="$arg"; fi
    [[ "$c" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || die "conteneur invalide"
    name=$(docker inspect --format '{{.Name}}' "$c" 2>/dev/null) || die "conteneur introuvable : $c"; name="${name#/}"
    case "$cmd" in
      ctl)
        case "$arg" in
          start|stop|restart) docker "$arg" "$c" >/dev/null 2>"$D/ctl.err" || die "docker $arg : $(tail -n 1 "$D/ctl.err")" ;;
          rm) docker rm -f "$c" >/dev/null 2>"$D/ctl.err" || die "docker rm : $(tail -n 1 "$D/ctl.err")" ;;
          *) die "action invalide" ;;
        esac
        log "conteneur $name : $arg depuis le hub"
        st=$(docker inspect --format '{{.State.Status}}' "$c" 2>/dev/null || echo removed)
        jq -nc --arg n "$name" --arg a "$arg" --arg s "$st" '{ok:true, name:$n, action:$a, state:$s}' ;;
      policy)
        [[ "$arg2" =~ ^(no|always|unless-stopped|on-failure)$ ]] || die "redémarrage invalide (no, always, unless-stopped, on-failure)"
        docker update --restart="$arg2" "$c" >/dev/null 2>"$D/ctl.err" || die "docker update : $(tail -n 1 "$D/ctl.err")"
        log "conteneur $name : redémarrage automatique $arg2 depuis le hub"
        jq -nc --arg n "$name" --arg p "$arg2" '{ok:true, name:$n, restart:$p}' ;;
      clogs)
        n=200; [[ "$arg2" =~ ^[0-9]{1,4}$ ]] && n="$arg2"
        docker logs --tail "$n" --timestamps "$c" 2>&1 | tail -c 200000 ;;
    esac ;;
  tail)
    [[ "$arg" =~ $OWNER_RE && "$arg2" =~ ^[1-9][0-9]{9}$ ]] || die "arguments invalides"
    containers | jq -r --arg o "$arg" '.[] | select(.owner == $o and .browser == null) | [.name, (.service // .name), .state, (.exit // 0 | tostring)] | @tsv' \
      | while IFS=$'\t' read -r n s t x; do
          jq -nc --arg n "$n" --arg s "$s" --arg t "$t" --arg x "$x" '{t:"c", name:$n, service:$s, state:$t, exit:($x | tonumber)}'
          docker logs --since "$arg2" --tail 400 --timestamps "$n" 2>&1 </dev/null | tail -c 60000 | jq -R -c --arg s "$s" '{t:"l", s:$s, l:.[0:2000]}'
        done ;;
  watch)
    # flux abandonnés par une version d'avant de ce script (hub redémarré, connexion coupée: leur parent est devenu 1).
    # Bloqués dans « kill -0 %1 » (voir plus bas), ils ignorent SIGTERM: arrêtés de force, avec leurs docker events/stats
    for p in $(pgrep -u "$(id -u)" -P 1 -f 'docker-host.sh watch' 2>/dev/null); do pkill -KILL -P "$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null; done
    trap 'pkill -P $$ 2>/dev/null; exit 0' TERM HUP INT PIPE      # le hub arrête le flux: rien ne reste derrière
    # changements de conteneurs (pas les « exec »: Playwright MCP passe par docker exec à chaque commande de l'agent)
    docker events --format '{{json .}}' --filter type=container --filter event=create --filter event=start --filter event=die \
        --filter event=destroy --filter event=pause --filter event=unpause --filter event=oom --filter event=health_status 2>/dev/null \
      | jq -c --unbuffered '{t:"e", action:.Action, id:(.Actor.ID // "")[0:12], name:(.Actor.Attributes.name // ""),
          owner:(.Actor.Attributes["syshub.owner"] // null), project:(.Actor.Attributes["com.docker.compose.project"] // null),
          exit:(.Actor.Attributes.exitCode // null), time:.time}' &
    ev=$!
    # mesures: docker stats réécrit l'écran à chaque tour (séquence ESC[H): elle marque le début d'une nouvelle série
    docker stats --format '{{json .}}' 2>/dev/null \
      | jq -R -c --unbuffered 'capture("^(?<f>(\u001b\\[[0-9;]*[A-Za-z])*)(?<j>\\{.*\\})") | (.f | test("\u001b\\[H")) as $new | (.j | fromjson)
          | {t:"s", new:$new, id:.ID, name:.Name, cpu:.CPUPerc, mem:.MemUsage, memp:.MemPerc, net:.NetIO, pids:.PIDs}' &
    st=$!
    # le hub ferme la connexion (plus personne ne regarde, hub redémarré): l'écriture suivante échoue, on arrête tout.
    # Le PID de chaque jq (dernière commande du tube), jamais « kill -0 %1 »: en bash 5.2, si la 2e commande d'un tube est
    # morte et pas la 1re (jq tué par la coupure, docker events encore là), il tourne sans fin à 100 % de CPU.
    # Sans conteneur, rien ne s'écrit: un signe de vie (ignoré par le hub) fait voir la coupure en quelques secondes
    beat="${HUB_DOCKER_BEAT:-10}"; [[ "$beat" =~ ^[1-9][0-9]{0,2}$ ]] || beat=10; n=0
    while kill -0 "$ev" 2>/dev/null && kill -0 "$st" 2>/dev/null; do
      sleep 1; (( ++n % beat )) || printf '{"t":"k"}\n' || break
    done
    pkill -P $$ 2>/dev/null; exit 0 ;;
  status)
    # sans accès au démon, docker échoue ET écrit une ligne vide
    dv=$(docker version --format '{{.Server.Version}}' 2>/dev/null | grep . || echo absent)
    cv=$(docker compose version --short 2>/dev/null | grep . || echo absent)
    n=$(docker ps -q 2>/dev/null | wc -l | tr -d ' ')
    jq -nc --arg d "$dv" --arg c "$cv" --arg n "${n:-0}" --argjson fresh "$(fresh && echo true || echo false)" '{docker:$d, compose:$c, running:($n|tonumber), fresh:$fresh}' ;;
  *) die "commande inconnue" ;;
esac
