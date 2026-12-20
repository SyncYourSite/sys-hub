#!/usr/bin/env bash
# Aperçu pour la relecture humaine: démarre l'application de la branche avec ses données de démo. Le hub la relaie vers le
# navigateur de l'humain: aucun port n'est ouvert sur le réseau, aucun forwarding SSH.
#  - Relecture d'un projet qui a un serveur « Test et hébergement » (run.sh donne HUB_PREVIEW_APP et, si cette machine a
#    l'accès, DOCKER_HOST et HUB_DOCKER_OWNER = ce run): l'application tourne dans un CONTENEUR de la VM Docker. Le code
#    part d'ici (image construite, ou docker cp: aucun dossier monté, le disque est celui de la VM), aucun port n'est publié
#    sur la VM: le hub joint le conteneur par son adresse sur le réseau Docker (commande docker-http de la VM).
#      0. recette de relecture du projet dans les Brains (projects/<projet>/review.compose.yaml) → l'application COMPLÈTE
#         (front, API des dépôts liés, base), ses services publiés sur l'adresse de la VM (voir docker_stack)
#      1. fichier compose → docker compose up -d --build (projet $COMPOSE_PROJECT_NAME; ports publiés et noms fixes retirés)
#      2. Dockerfile      → docker build, puis le conteneur
#      3. sinon           → conteneur générique node:22-alpine (mêmes règles que ci-dessous), écoute 0.0.0.0:8080
#  - Sinon (bloc « preview » du workflow, ou machine sans accès à la VM): sur un port LOCAL de la machine (127.0.0.1),
#    relayé par preview-http.
# Ce que le projet décide (sur la machine, et dans le conteneur générique), dans cet ordre:
#   1. package.json « scripts.demo »  → npm run demo   (charge les données de démo, écoute sur $PORT et $HOST)
#   2. package.json « scripts.start » → npm start
#   3. sinon: site statique servi depuis la racine du dépôt (liste des fichiers d'un dossier sans index.html)
# .hub/preview.json dit au hub où en est l'aperçu: {ready:false, step} pendant le démarrage, puis {ready:true, how, where:
# "node", port} ou {ready:true, how, where:"docker", docker:{targets:[{container, port, service}]}} (le hub garde la
# première cible qui répond en HTTP). Tourne tant que l'application tourne; le hub l'arrête (SIGINT) quand la relecture
# est décidée: le conteneur, ses réseaux et ses images sont alors supprimés de la VM.
set -uo pipefail
mkdir -p .hub; rm -f .hub/preview.json
mode=node
say() { jq -nc --arg t "$1" '{type:"assistant",message:{content:[{type:"text",text:$t}]}}'; }
fail() { [[ $mode == docker ]] && docker_down; jq -nc --arg t "$1" '{type:"result",subtype:"error",is_error:true,result:$t}'; exit 1; }
state() { jq -nc "$@" >.hub/preview.json.tmp && mv -f .hub/preview.json.tmp .hub/preview.json; }   # jamais lu à moitié écrit
step() { say "$1"; state --arg s "$1" --arg w "$mode" '{ready:false, step:$s, where:$w}'; }
last() { tail -n 4 "$1" 2>/dev/null | tr '\n' ' ' | cut -c1-400; }
# délai maximal d'une commande, sans changer de groupe de processus: l'arrêt de la relecture (SIGINT) l'interrompt aussi
if timeout --foreground 5 true >/dev/null 2>&1; then to() { timeout --foreground "$@"; }; else to() { shift; "$@"; }; fi
here="$PWD"; gone() { [[ ! -d "$here" ]]; }   # espace de travail supprimé (nettoyage, fin d'un test): l'aperçu s'arrête
command -v jq >/dev/null || { echo '{"type":"result","subtype":"error","is_error":true,"result":"jq manque sur cette machine"}'; exit 1; }

# Site statique (Node): sur la machine (127.0.0.1) ou dans le conteneur générique (0.0.0.0). Jamais .git ni .hub.
STATIC='
const http = require("http"), fs = require("fs"), path = require("path"); const root = process.cwd();
const T = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".webp": "image/webp" };
const esc = (x) => x.replace(/[&<>"\x27]/g, (c) => "&#" + c.charCodeAt(0) + ";");
http.createServer((q, s) => {
  const raw = q.url.split("?")[0]; let u; try { u = decodeURIComponent(raw); } catch { s.writeHead(400); return s.end(); }
  if (/(^|\/)\.(git|hub)(\/|$)/.test(u)) { s.writeHead(404); return s.end("introuvable"); }
  let f = path.join(root, path.normalize(u)); if (!f.startsWith(root)) { s.writeHead(403); return s.end(); }
  try {
    if (fs.statSync(f).isDirectory()) {
      if (!fs.existsSync(path.join(f, "index.html"))) {
        if (!raw.endsWith("/")) { s.writeHead(301, { location: raw + "/" }); return s.end(); }
        const list = fs.readdirSync(f, { withFileTypes: true }).filter((d) => !d.name.startsWith(".") && d.name !== "node_modules").sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
        s.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return s.end("<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>Pages de la branche</title><style>body{font:16px/1.6 system-ui,sans-serif;margin:2rem;max-width:44rem}code{font-size:.9em}</style><h1>Pages de la branche</h1><p>" + (u === "/" ? "Pas de page d’accueil (index.html) : choisis une page." : "Dossier <code>" + esc(u) + "</code>, sans page d’accueil : choisis une page.") + "</p><ul>" +
          list.map((d) => { const n = d.name + (d.isDirectory() ? "/" : ""); return "<li><a href=\"" + encodeURIComponent(d.name) + (d.isDirectory() ? "/" : "") + "\">" + esc(n) + "</a></li>"; }).join("") + "</ul>");
      }
      f = path.join(f, "index.html");
    }
    const b = fs.readFileSync(f); s.writeHead(200, { "content-type": T[path.extname(f)] || "application/octet-stream" }); s.end(b);
  } catch { s.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); s.end("introuvable"); }
}).listen(+process.env.PORT, process.env.HOST || "127.0.0.1");'

pkg=""
if [[ -f package.json ]] && jq -e '.scripts.demo' package.json >/dev/null 2>&1; then pkg=demo
elif [[ -f package.json ]] && jq -e '.scripts.start' package.json >/dev/null 2>&1; then pkg=start; fi
deps=0
[[ -n "$pkg" ]] && jq -e '((.dependencies // {}) + (.devDependencies // {})) | length > 0' package.json >/dev/null 2>&1 && deps=1

# ───────────── dans un conteneur de la VM Docker ─────────────
owner="${HUB_DOCKER_OWNER:-}"; app="${HUB_PREVIEW_APP:-app}"; project="${COMPOSE_PROJECT_NAME:-hub-$owner}"
name="hub-$owner-$app"; how=""; targets='[]'; PUB='[]'
LABELS=(--label "syshub.owner=$owner" --label "syshub.app=$app" --label "syshub.preview=${HUB_BRANCH:-oui}")

# Tout ce que cet aperçu a créé sur la VM: conteneurs, réseaux et volumes de la pile, images construites.
docker_down() {
  local ids x
  ids=$(to 60 docker ps -aq --filter "label=syshub.owner=$owner" 2>/dev/null)
  # shellcheck disable=SC2086
  [[ -n "$ids" ]] && to 60 docker rm -f -v $ids >/dev/null 2>&1
  for x in $(to 30 docker network ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null); do to 30 docker network rm "$x" >/dev/null 2>&1; done
  for x in $(to 30 docker volume ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null); do to 30 docker volume rm -f "$x" >/dev/null 2>&1; done
  for x in $( { to 30 docker image ls -q --filter "label=syshub.owner=$owner"; to 30 docker image ls -q --filter "label=com.docker.compose.project=$project"; } 2>/dev/null | sort -u); do
    to 60 docker image rm -f "$x" >/dev/null 2>&1; done
  return 0
}

# Où joindre l'application: chaque port TCP exposé des conteneurs donnés, le plus probable d'abord (service dont le compose
# publiait un port, ports web courants), jamais ceux des bases de données. Le hub garde le premier qui répond en HTTP.
targets_of() {
  # shellcheck disable=SC2068
  to 60 docker inspect $@ 2>/dev/null | jq -c --argjson pub "$PUB" '
    def rank($p): ([80, 8080, 3000, 8000, 5000, 4000, 5173, 4200, 8081, 8888, 3001, 9000] | index($p)) // (100 + ($p / 1000 | floor));
    [ .[] | select(.State.Status == "running") | (.Name | ltrimstr("/")) as $c | ((.Config.Labels // {})["com.docker.compose.service"] // "") as $s
      | (.Config.ExposedPorts // {}) | keys[] | select(endswith("/tcp")) | (rtrimstr("/tcp") | tonumber) as $p
      | select([5432, 3306, 6379, 27017, 11211, 9200, 9300, 5672, 15672, 1433, 2181, 9092, 25, 587, 22] | index($p) | not)
      | {container: $c, port: $p, service: $s, r: ((if ($pub | index($s)) then 0 else 1000 end) + rank($p))} ]
    | sort_by(.r) | map(del(.r)) | .[0:8]' 2>/dev/null || echo '[]'
}

docker_generic() {
  local cmd
  if [[ -n "$pkg" ]]; then
    how="npm run $pkg"
    cmd=(sh -c 'if [ "$HUB_NPM_INSTALL" = 1 ] && [ ! -d node_modules ]; then echo "npm install…"; npm install --no-audit --no-fund || echo "npm install a échoué"; fi; exec npm run "$HUB_PKG"')
  else how="site statique"; cmd=(node -e "$STATIC"); fi
  step "Préparation du conteneur sur la VM Docker ($how)…"
  to 900 docker create --name "$name" "${LABELS[@]}" -w /app -e PORT=8080 -e HOST=0.0.0.0 -e HUB_PREVIEW=1 -e "HUB_PKG=$pkg" -e "HUB_NPM_INSTALL=$deps" \
    --expose 8080 node:22-alpine "${cmd[@]}" >.hub/preview-docker.log 2>&1 || fail "conteneur impossible à créer sur la VM Docker : $(last .hub/preview-docker.log)"
  step "Copie du code de la branche dans le conteneur…"
  COPYFILE_DISABLE=1 tar -C . --exclude .git --exclude .hub --exclude node_modules -cf - . 2>>.hub/preview-docker.log \
    | to 900 docker cp - "$name:/app" >>.hub/preview-docker.log 2>&1 || fail "copie du code dans le conteneur impossible : $(last .hub/preview-docker.log)"
  step "Démarrage du conteneur…"
  to 120 docker start "$name" >>.hub/preview-docker.log 2>&1 || fail "le conteneur ne démarre pas : $(last .hub/preview-docker.log)"
  targets=$(targets_of "$name")
}

docker_image() {
  local image="hub-$owner-$app:preview" exp env=()
  how="Dockerfile"
  step "Construction de l'image (Dockerfile) sur la VM Docker… cela peut prendre quelques minutes"
  to 1800 docker build -t "$image" --label "syshub.owner=$owner" --label "syshub.app=$app" . >.hub/preview-docker.log 2>&1 \
    || fail "construction de l'image impossible : $(last .hub/preview-docker.log)"
  exp=$(to 60 docker image inspect -f '{{json .Config.ExposedPorts}}' "$image" 2>/dev/null)
  [[ -z "$exp" || "$exp" == null || "$exp" == '{}' ]] && env=(-e PORT=8080 --expose 8080)     # rien d'exposé: 8080, annoncé par $PORT
  step "Démarrage du conteneur…"
  to 120 docker run -d --name "$name" "${LABELS[@]}" -e HOST=0.0.0.0 -e HUB_PREVIEW=1 ${env[@]+"${env[@]}"} "$image" >>.hub/preview-docker.log 2>&1 \
    || fail "le conteneur ne démarre pas : $(last .hub/preview-docker.log)"
  targets=$(targets_of "$name")
}

# VM partagée (agents, autres relectures): ni port publié ni nom fixe; les ports publiés restent exposés, sur le réseau
# de la pile; pas de dossier de cette machine monté (le disque est celui de la VM: le code est dans l'image construite);
# rien qui sorte de la pile: ni mode privilégié, ni capacités ou périphériques en plus, ni réseau/processus/IPC de la VM,
# ni le réseau ou les volumes du conteneur d'une autre pile; étiquettes du hub sur chaque conteneur et image construite.
# (filtre testé par test/review-docker.test.ts)
COMPOSE_CLEAN='.services |= with_entries(.value |= (
    ([(.expose // [])[] | tostring] + [(.ports // [])[] | (.target // empty) | tostring] | unique) as $e
    | del(.ports, .container_name, .privileged, .cap_add, .devices, .device_cgroup_rules, .pid, .ipc, .userns_mode, .cgroup, .cgroup_parent, .uts)
    | (if ((.network_mode // "") | test("^(host|container:)")) then del(.network_mode) else . end)
    | (if .volumes_from then .volumes_from |= map(select(tostring | startswith("container:") | not)) else . end)
    | (if ($e | length) > 0 then .expose = $e else . end)
    | (if .volumes then .volumes |= map(select(if type == "object" then .type != "bind" else (tostring | test("^[./~]") | not) end)) else . end)
    | .labels = ((.labels // {}) + {"syshub.owner": $o, "syshub.app": $a, "syshub.preview": $b})
    | (if .build then .build.labels = ((.build.labels // {}) + {"syshub.owner": $o, "syshub.app": $a}) else . end)))'
docker_compose() {
  local cf="$1" ids
  how="docker compose ($cf)"
  step "Lecture de ${cf}…"
  to 120 docker compose -f "$cf" config --format json >.hub/preview-compose.src.json 2>.hub/preview-docker.log || fail "fichier $cf illisible : $(last .hub/preview-docker.log)"
  PUB=$(jq -c '[(.services // {}) | to_entries[] | select((.value.ports // []) | length > 0) | .key]' .hub/preview-compose.src.json 2>/dev/null || echo '[]')
  jq --arg o "$owner" --arg a "$app" --arg b "${HUB_BRANCH:-oui}" "$COMPOSE_CLEAN" \
    .hub/preview-compose.src.json >.hub/preview-compose.json 2>>.hub/preview-docker.log || fail "fichier $cf : adaptation impossible pour la VM partagée"
  step "Construction et démarrage des services (docker compose) sur la VM Docker… cela peut prendre quelques minutes"
  to 1800 docker compose -p "$project" -f .hub/preview-compose.json --project-directory "$PWD" up -d --build >>.hub/preview-docker.log 2>&1 \
    || fail "docker compose up a échoué : $(last .hub/preview-docker.log)"
  ids=$(to 60 docker ps -q --filter "label=com.docker.compose.project=$project" 2>/dev/null)
  [[ -n "$ids" ]] || fail "docker compose n'a démarré aucun service"
  # shellcheck disable=SC2086
  targets=$(targets_of $ids)
}

# Recette de relecture du projet, dans les Brains (projects/<projet>/review.compose.yaml): l'application COMPLÈTE (front,
# API des dépôts liés, base, données de démo), publiée sur l'adresse de la VM pour que ton navigateur joigne aussi l'API.
# Le fichier reçoit ces variables: HUB_DOCKER_ADDR (adresse de la VM), HUB_PORT_<SERVICE> (port de la VM choisi pour chaque
# service qui a « ports »: son premier port y est publié), HUB_REPO_<DÉPÔT> (dossier de chaque dépôt du projet, dépôts
# liés compris), HUB_SECRET (secret propre à cette relecture). « x-hub-open: <service> »: le service que tu ouvres.
# Noms en majuscules, tout autre caractère que A-Z et 0-9 devient « _ » (mon-api → HUB_REPO_MON_API).
upname() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9' '_'; }
STACK_URL=""
docker_stack() {
  local rf="$1" ids used p svc pmap='{}' open
  how="recette de relecture du projet (Brains)"
  [[ "${HUB_DOCKER_ADDR:-}" =~ ^[A-Za-z0-9.-]{1,253}$ ]] || fail "adresse de la VM Docker inconnue sur cette machine : redonne-lui l'accès (Infrastructure → VM Docker)"
  step "Lecture de la recette de relecture du projet (Brains)…"
  export "HUB_REPO_$(upname "$HUB_PROJECT")=$PWD"
  if [[ -n "${HUB_LINKS:-}" && -f "$HUB_LINKS" ]]; then
    while IFS=$'\t' read -r L LW; do [[ "$L" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && -d "$LW" ]] && export "HUB_REPO_$(upname "$L")=$LW"; done <"$HUB_LINKS"
  fi
  HUB_SECRET=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n'); export HUB_SECRET
  to 120 docker compose -f "$rf" --project-directory "$PWD" config --no-interpolate --format json >.hub/preview-stack.json 2>.hub/preview-docker.log \
    || fail "recette de relecture illisible : $(last .hub/preview-docker.log)"
  PUB=$(jq -c '[(.services // {}) | to_entries[] | select((.value.ports // []) | length > 0) | .key]' .hub/preview-stack.json 2>/dev/null || echo '[]')
  [[ "$PUB" != '[]' ]] || fail "la recette de relecture ne publie aucun service : ajoute « ports » au front et à l'API"
  # un port libre de la VM par service publié (ceux déjà publiés par d'autres piles évités), dans la plage de Docker
  used=$(to 60 docker ps --format '{{.Ports}}' 2>/dev/null | grep -oE ':[0-9]+->' | tr -dc '0-9\n')
  for svc in $(jq -r '.[]' <<<"$PUB"); do
    for _ in 1 2 3 4 5 6 7 8 9 10; do p=$(( 32768 + (RANDOM * 32768 + RANDOM) % 28000 )); grep -qx "$p" <<<"$used" || break; done
    used+=$'\n'"$p"; export "HUB_PORT_$(upname "$svc")=$p"; pmap=$(jq -c --arg s "$svc" --argjson p "$p" '. + {($s): $p}' <<<"$pmap")
  done
  to 120 docker compose -f "$rf" --project-directory "$PWD" config --format json >.hub/preview-compose.src.json 2>.hub/preview-docker.log \
    || fail "recette de relecture : $(last .hub/preview-docker.log)"
  # mêmes règles que pour un fichier compose (VM partagée), puis le premier port de chaque service publié sur son port
  jq --arg o "$owner" --arg a "$app" --arg b "${HUB_BRANCH:-oui}" --argjson P "$pmap" --slurpfile src .hub/preview-compose.src.json "$COMPOSE_CLEAN"'
    | .services |= with_entries(if $P[.key] then .value.ports = [{mode: "ingress", target: ($src[0].services[.key].ports[0].target), published: ($P[.key] | tostring), protocol: "tcp"}] else . end)' \
    .hub/preview-compose.src.json >.hub/preview-compose.json 2>>.hub/preview-docker.log || fail "recette de relecture : adaptation impossible pour la VM partagée"
  step "Construction et démarrage de l'application complète (recette de relecture) sur la VM Docker… cela peut prendre plusieurs minutes"
  to 1800 docker compose -p "$project" -f .hub/preview-compose.json --project-directory "$PWD" up -d --build >>.hub/preview-docker.log 2>&1 \
    || fail "docker compose up a échoué : $(last .hub/preview-docker.log)"
  ids=$(to 60 docker ps -q --filter "label=com.docker.compose.project=$project" 2>/dev/null)
  [[ -n "$ids" ]] || fail "la recette de relecture n'a démarré aucun service"
  # shellcheck disable=SC2086
  targets=$(targets_of $ids)
  # le service à ouvrir: x-hub-open, sinon le service publié au port le plus « web » (3000 avant 4000…)
  open=$(jq -r '."x-hub-open" // empty' .hub/preview-stack.json 2>/dev/null)
  if [[ -z "$open" ]] || ! jq -e --arg s "$open" 'index($s) != null' <<<"$PUB" >/dev/null; then
    open=$(jq -r --slurpfile src .hub/preview-compose.src.json '
      def rank($p): ([80, 8080, 3000, 8000, 5000, 5173, 4200, 4000] | index($p)) // 100;
      map({s: ., r: rank($src[0].services[.].ports[0].target)}) | sort_by(.r) | .[0].s' <<<"$PUB")
  fi
  STACK_URL="http://$HUB_DOCKER_ADDR:$(jq -r --arg s "$open" '.[$s]' <<<"$pmap")"
}

# Tant que la relecture est ouverte: l'application doit tourner (un conteneur arrêté = échec, avec la fin de son journal).
watch_docker() {
  local names out miss=0 first lg
  names=$(jq -r '[.[].container] | unique | .[]' <<<"$targets"); first=$(head -1 <<<"$names")
  while :; do
    sleep 5 & wait $!                                     # wait: l'arrêt (SIGINT) est traité tout de suite
    if gone; then docker_down; exit 0; fi
    # shellcheck disable=SC2086
    if out=$(to 30 docker inspect -f '{{.State.Status}}' $names 2>.hub/preview-watch.log); then
      miss=0; grep -qx running <<<"$out" && continue
      lg=$(to 30 docker logs --tail 5 "$first" 2>&1 | tr '\n' ' ' | cut -c1-400)
      fail "l'application s'est arrêtée dans son conteneur${lg:+ : $lg}"   # le nom du conteneur est affiché à côté
    fi
    # la VM répond mais le conteneur n'y est plus (« Arrêter » dans Infrastructure…): ce n'est pas une panne de la VM
    grep -q 'No such object' .hub/preview-watch.log 2>/dev/null && fail "le conteneur de l'application a été supprimé de la VM Docker (bouton « Arrêter » de l'Infrastructure ?)"
    (( ++miss >= 6 )) && fail "la VM Docker ne répond plus"
  done
}

why=""
if [[ -n "${HUB_PREVIEW_APP:-}" ]]; then
  if [[ -z "${DOCKER_HOST:-}" || ! "$owner" =~ ^[pr]_[a-z0-9]{6,40}$ ]]; then why="cette machine n'a pas accès à la VM Docker (Infrastructure → VM Docker → Donner l'accès)"
  elif ! command -v docker >/dev/null 2>&1; then why="le client docker manque sur cette machine"
  elif ! to 30 docker version --format '{{.Server.Version}}' >/dev/null 2>.hub/preview-docker.log; then why="la VM Docker ne répond pas ($(last .hub/preview-docker.log))"
  else mode=docker; fi
fi

if [[ $mode == docker ]]; then
  trap 'docker_down; jq -nc "{type:\"result\",subtype:\"success\",is_error:false,result:\"aperçu arrêté, conteneur supprimé\"}"; exit 0' INT TERM
  cf=""; for f in compose.yaml compose.yml docker-compose.yaml docker-compose.yml; do [[ -f "$f" ]] && { cf="$f"; break; }; done
  rf="${HUB_BRAINS:-$HOME/brains}/projects/${HUB_PROJECT:-}/review.compose.yaml"
  if [[ "${HUB_PROJECT:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$HUB_PROJECT" != *..* && -f "$rf" ]]; then docker_stack "$rf"
  elif [[ -n "$cf" ]]; then docker_compose "$cf"
  elif [[ -f Dockerfile ]]; then docker_image
  else docker_generic; fi
  [[ "$(jq length <<<"$targets")" -gt 0 ]] || fail "aucun port exposé par l'application (ajoute EXPOSE au Dockerfile, ou ports/expose dans le fichier compose)"
  if [[ -n "$STACK_URL" ]]; then                          # publiée sur la VM: lien direct, que le hub vérifie avant de l'annoncer
    state --arg how "$how" --argjson t "$targets" --arg addr "$HUB_DOCKER_ADDR" --arg url "$STACK_URL" '{ready:true, how:$how, where:"docker", addr:$addr, url:$url, docker:{targets:$t}}'
    say "Application complète lancée sur la VM Docker ($how) : $STACK_URL. Le hub ouvre le lien dès qu'elle répond."
  else
    state --arg how "$how" --argjson t "$targets" --arg addr "${HUB_DOCKER_ADDR:-}" '{ready:true, how:$how, where:"docker", addr:$addr, docker:{targets:$t}}'
    say "Application lancée sur la VM Docker ($how, conteneur $(jq -r '.[0].container' <<<"$targets")). Le hub ouvre le lien dès qu'elle répond."
  fi
  watch_docker
fi

# ───────────── sur cette machine (127.0.0.1) ─────────────
if [[ -n "$why" ]]; then                                   # relecture sans conteneur: la raison s'affiche dès le démarrage
  say "Pas de conteneur pour cette relecture : $why. L'application tourne sur cette machine."
  state --arg s "Démarrage de l'application sur cette machine (sans Docker)…" --arg why "$why" '{ready:false, step:$s, where:"node", why:$why}'
fi
command -v curl >/dev/null || fail "curl manque sur cette machine (nécessaire à l'aperçu)"
port=""
for p in $(seq 4100 4199); do (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null || { port=$p; break; }; done
[[ -n "$port" ]] || fail "aucun port libre entre 4100 et 4199"
export PORT="$port" HOST=127.0.0.1 HUB_PREVIEW=1
how=""
if [[ -n "$pkg" && ! -d node_modules && $deps == 1 ]]; then
  if command -v npm >/dev/null; then
    say "Installation des dépendances (npm install)…"
    npm install --no-audit --no-fund >.hub/preview-install.log 2>&1 || say "npm install a échoué (voir .hub/preview-install.log)"
  else say "Attention: le projet a des dépendances mais npm manque sur cette machine (installe le paquet npm)."; fi
fi
if [[ -n "$pkg" ]]; then
  if command -v npm >/dev/null; then how="npm run $pkg"; cmd=(npm run "$pkg")
  else                                                    # sans npm (paquet nodejs d'Ubuntu): même commande que npm run, lancée par sh
    how="script $pkg du package.json, sans npm"; export PATH="$PWD/node_modules/.bin:$PATH"
    cmd=(sh -c "$(jq -r --arg s "$pkg" '.scripts[$s]' package.json)")
  fi
elif command -v node >/dev/null; then
  how="site statique"; cmd=(node -e "$STATIC")
elif command -v python3 >/dev/null; then
  how="site statique"; cmd=(python3 -m http.server "$PORT" --bind 127.0.0.1)
else
  fail "ni package.json (scripts demo/start), ni node, ni python3 pour servir le site"
fi
say "Démarrage de l'aperçu ($how) sur le port ${PORT}…"
"${cmd[@]}" >.hub/preview.log 2>&1 &
child=$!
trap 'kill -INT "$child" 2>/dev/null; wait "$child" 2>/dev/null; jq -nc "{type:\"result\",subtype:\"success\",is_error:false,result:\"aperçu arrêté\"}"; exit 0' INT TERM
ready=""
for _ in $(seq 1 180); do
  gone && { kill -INT "$child" 2>/dev/null; exit 0; }
  if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/"; then ready=1; break; fi
  kill -0 "$child" 2>/dev/null || break
  sleep 1
done
[[ -n "$ready" ]] || fail "l'application n'a pas démarré: $(tail -n 5 .hub/preview.log 2>/dev/null | tr '\n' ' ' | cut -c1-400)"
state --argjson port "$PORT" --arg how "$how" --arg why "$why" '{port:$port, how:$how, ready:true, where:"node"} + (if $why != "" then {why:$why} else {} end)'
say "Application prête ($how). Le hub la relaie vers ton navigateur."
while kill -0 "$child" 2>/dev/null; do
  if gone; then kill -INT "$child" 2>/dev/null; exit 0; fi
  sleep 2 & wait $!
done
wait "$child"; code=$?
fail "l'application s'est arrêtée (code $code): $(tail -n 5 .hub/preview.log 2>/dev/null | tr '\n' ' ' | cut -c1-400)"
