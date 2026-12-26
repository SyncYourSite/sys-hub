#!/usr/bin/env bash
# Aperçu pour la relecture humaine: démarre l'application de la branche avec ses données de démo. Le hub la relaie vers le
# navigateur de l'humain: aucun port n'est ouvert sur le réseau, aucun forwarding SSH.
#  - Relecture d'un projet qui a un serveur « Test et hébergement » (run.sh donne HUB_PREVIEW_APP et, si cette machine a
#    l'accès, DOCKER_HOST et HUB_DOCKER_OWNER = ce run): l'application tourne dans un CONTENEUR de la VM Docker. Le code
#    part d'ici (image construite, ou docker cp: aucun dossier monté, le disque est celui de la VM), aucun port n'est publié
#    sur la VM: le hub joint le conteneur par son adresse sur le réseau Docker (commande docker-http de la VM).
#      0. recette de relecture du projet dans les Brains (projects/<projet>/review.compose.yaml) → l'application COMPLÈTE
#         (front, API des dépôts liés, base), ses services publiés sur l'adresse de la VM (voir docker_stack)
#      0 bis. projet Laravel → la même chose sans recette: application, base, file d'attente, migrations et données de départ
#         (bin/laravel.sh); un simple site PHP passe aussi par là quand il n'a ni fichier compose ni Dockerfile
#    Construit vite: rien de ce qui change à chaque relecture n'entre dans les images (ignore_in), cache d'un front Next.js
#    gardé (keep_next_cache), mêmes ports d'une relecture à l'autre (pick_ports), dernière image de chaque service gardée
#    sur la VM (cache_images).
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
PHPLIB=0; for f in php laravel; do [[ -f "${HUB_HOME:-$HOME/hub}/bin/$f.sh" ]] && . "${HUB_HOME:-$HOME/hub}/bin/$f.sh" && PHPLIB=$((PHPLIB + 1)); done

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

# ───── mode debug (src/debug.ts) ─────
# HUB_DEBUG: {sims, simEnv, hosts, env, browser}, écrit par le hub et effacé dès qu'il est lu (il peut contenir des clés de
# test: jamais dans une commande ni un journal). Les faux services externes (node/sim) tournent dans un conteneur « hub-sim » à
# côté de l'application, dont les variables les désignent; un service écrit en dur dans le code est détourné (preload.mjs).
DBG=""; SIM=0; DBROWSER=""; SIMDIR="${HUB_HOME:-$HOME/hub}/sim"; DNET="hub-$owner-debug"; DARGS=()
if [[ -n "${HUB_DEBUG:-}" ]]; then
  umask 077; DBG=$(jq -ce 'select(type == "object")' "$HUB_DEBUG" 2>/dev/null); rm -f "$HUB_DEBUG"
  # jamais sans ses réglages: l'application partirait sans simulateurs, avec de vrais envois possibles
  [[ -n "$DBG" ]] || fail "réglages du mode debug absents ou illisibles : relance la session"
  [[ "$(jq -r '.sims // false' <<<"$DBG")" == true ]] && SIM=1
  DBROWSER=$(jq -r '.browser // empty' <<<"$DBG"); [[ "$DBROWSER" =~ ^syshub-browser-r_[a-z0-9]{6,40}$ ]] || DBROWSER=""
  SIM_SECRET=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
fi
unset HUB_DEBUG
DEBUG_JQ='def esc: tostring | gsub("\\$"; "$$");
  def fill: tostring | gsub("%SIM%"; "http://hub-sim:8026") | gsub("%SIM_PUBLIC%"; $pub) | gsub("%SIM_SECRET%"; $sec);
  def envmap: if type == "array" then map(split("=") | {key: .[0], value: (.[1:] | join("="))}) | from_entries else (. // {}) end;
  def hosts($D): ($D.hosts // {}) | map_values(fill);
  def simenv($D): if $D.sims == true then (($D.simEnv // {}) | map_values(fill)) else {} end;
  def phpenv($D): if $D.sims == true then (($D.phpEnv // {}) | map_values(fill)) else {} end;
  def redirect($D; $e): if $D.sims == true and ((hosts($D)) | length) > 0 then {NODE_OPTIONS: ([$e.NODE_OPTIONS // empty, $imp] | join(" ")), HUB_SIM_HOSTS: (hosts($D) | tojson), HUB_SIM_URL: "http://hub-sim:8026", HUB_SIM_ADDR: $addr} else {} end;'
debug_args() {   # arguments communs des filtres du mode debug (jq)
  local pub="http://hub-sim:8026"; [[ -n "${HUB_PORT_HUB_SIM:-}" ]] && pub="http://$HUB_DOCKER_ADDR:$HUB_PORT_HUB_SIM"
  DJ=(--arg pub "$pub" --arg sec "$SIM_SECRET" --arg ctx "$SIMDIR" --arg addr "${HUB_DOCKER_ADDR:-}" --arg imp "--import=data:text/javascript;base64,$(base64 <"$SIMDIR/preload.mjs" | tr -d '\n')")
}
# Un service écrit en dur dans du code PHP (« https://api.mollie.com »): sur le réseau de la session, ce nom mène au conteneur
# des simulateurs. Il répond en HTTPS avec un certificat tiré ici, que seuls les conteneurs PHP de la session acceptent (posé
# dans /etc/ssl/certs, où curl et PHP cherchent). Rien n'est changé dans le projet ni dans PHP: vaut pour tous ses appels.
TLS_KEY=""; TLS_CRT=""; TLS_HASH=""
sim_tls() {
  local d h; [[ -z "$TLS_CRT" ]] || return 0
  h=$(jq -r '(.hosts // {}) | keys[] | select(test("^[a-z0-9.-]+$"))' <<<"$DBG"); [[ -n "$h" ]] || return 0
  d=$(mktemp -d "${TMPDIR:-/tmp}/hub-tls.XXXXXX") || return 0
  { printf '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=Simulateurs du hub\n[ext]\nbasicConstraints=critical,CA:TRUE\nsubjectAltName=%s\n' "$(sed 's/^/DNS:/' <<<"$h" | paste -sd, -)"; } >"$d/c"
  if openssl req -x509 -newkey rsa:2048 -nodes -days 30 -config "$d/c" -keyout "$d/k" -out "$d/x" >/dev/null 2>&1; then
    TLS_KEY=$(cat "$d/k"); TLS_CRT=$(cat "$d/x"); TLS_HASH=$(openssl x509 -noout -hash -in "$d/x" 2>/dev/null)
  fi
  rm -rf "$d"; [[ "$TLS_HASH" =~ ^[0-9a-f]{8}$ && "$TLS_KEY" == *PRIVATE* ]] && return 0
  TLS_CRT=""; say "Attention, openssl manque sur cette machine : un appel PHP vers $(tr '\n' ' ' <<<"$h")écrit en dur dans le code irait au vrai service."
}
# Fichier compose (JSON) de la pile: variables de la session dans chaque service, et le conteneur des simulateurs
debug_src() {
  [[ -n "$DBG" ]] || return 0
  (( SIM )) && [[ ! -f "$SIMDIR/server.mjs" ]] && fail "simulateurs absents sur cette machine : relance l'étape « Scripts du moteur sur la machine » de son installation"
  local DJ php='[]' svc ctx; debug_args
  # services PHP: pas de module à charger comme pour Node, c'est le réseau qui les mène aux simulateurs (sim_tls)
  while IFS=$'\t' read -r svc ctx; do [[ -f "$ctx/composer.json" ]] && php=$(jq -c --arg s "$svc" '. + [$s]' <<<"$php"); done \
    < <(jq -r '(.services // {}) | to_entries[] | .key as $k | .value.build | select(. != null) | [$k, (if type == "string" then . else (.context // ".") end)] | @tsv' "$1" 2>/dev/null)
  [[ "$php" == '[]' || $SIM == 0 ]] || sim_tls
  jq "${DJ[@]}" --argjson php "$php" --arg key "$TLS_KEY" --arg crt "$TLS_CRT" --arg hash "$TLS_HASH" --slurpfile d <(printf '%s' "$DBG") "$DEBUG_JQ"'
    $d[0] as $D | ([.services[] | select(.build) | .image // empty]) as $built | ([.services[$php[]].image // empty]) as $phpimg
    | ([.services[] | select(.build) | (.networks // {}) | if type == "array" then .[] else keys[] end] | unique) as $nets
    | .services |= with_entries(.key as $k | .value |= (
        (.environment | envmap) as $e | .image as $i | (.build != null or ($built | index($i)) != null) as $own    # même image qu’un service construit: à nous aussi
        | (($php | index($k)) != null or ($phpimg | index($i)) != null) as $isphp
        | ((if $own then (($D.env["*"] // {}) | map_values(esc)) else {} end) + (($D.env[$k] // {}) | map_values(esc))) as $mine
        | ((if $own then simenv($D) else {} end) + (if $isphp then phpenv($D) else {} end) + $mine) as $over
        | .environment = ($e + $over) | (if $own then .environment += redirect($D; .environment) else . end)
        | (if $isphp and $D.sims == true then
            (((.ports // [])[0] | if type == "object" then .target else null end) // "" | tostring) as $port
            | (if $port != "" then .environment.HUB_SIM_PORT = $port else . end)
            | (if $crt != "" then .configs = ((.configs // []) + [{source: "hub-sim-ca", target: "/etc/ssl/certs/\($hash).0"}]) else . end)
          else . end)
        | (if $own and ((.build | type) == "object") and ((.build.args | type) == "object") then .build.args |= with_entries(if $over[.key] != null then .value = $over[.key] else . end) else . end)
        | (if $own and $D.sims == true then .depends_on = (((.depends_on // {}) | if type == "array" then map({key: ., value: {condition: "service_started", required: true}}) | from_entries else . end) + {"hub-sim": {condition: "service_started", required: true}}) else . end)))
    | (hosts($D) | with_entries(select(.key | startswith("/") | not))) as $far
    | ((.networks // {}) | with_entries(select((.value | type) == "object" and .value.external != null and .value.external != false) | .value = true)) as $shared   # un réseau partagé avec d’autres applications: jamais détourné
    | ([$php[] as $k | .services[$k].environment.HUB_SIM_PORT | select(. != null) | "\($k):\(.)"] | join(" ")) as $apps
    | (if $D.sims == true and $crt != "" then {aliases: ($far | keys)} else null end) as $net
    | (if $net then .configs = ((.configs // {}) + {"hub-sim-ca": {content: $crt}}) else . end)
    | (if $D.sims == true then .services["hub-sim"] = {build: {context: $ctx, dockerfile: "Dockerfile"}, environment: ({SIM_PUBLIC: $pub, SIM_SECRET: $sec, SIM_APPS: $apps} + (if $net then {SIM_TLS_KEY: $key, SIM_TLS_CERT: $crt, SIM_HOSTS: ($far | tojson | esc)} else {} end)),
        ports: [{mode: "ingress", target: 8026, protocol: "tcp"}], expose: ["1025", "8027"], networks: (if ($nets | length) > 0 then ($nets | map({key: ., value: (if $shared[.] then null else $net end)}) | from_entries) else {default: $net} end)} else . end)' \
    "$1" >"$1.dbg" 2>>.hub/preview-docker.log && mv -f "$1.dbg" "$1" || fail "réglages du mode debug impossibles à appliquer : $(last .hub/preview-docker.log)"
}
# Application d'un seul conteneur (Dockerfile, conteneur générique): un réseau à elle, avec les simulateurs
debug_single() {
  [[ -n "$DBG" ]] || return 0
  local DJ; debug_args
  to 60 docker network create --label "com.docker.compose.project=$project" --label "syshub.owner=$owner" "$DNET" >/dev/null 2>>.hub/preview-docker.log || fail "réseau du mode debug impossible à créer : $(last .hub/preview-docker.log)"
  jq -r "${DJ[@]}" --slurpfile d <(printf '%s' "$DBG") -n "$DEBUG_JQ"' $d[0] as $D | (simenv($D) + (($D.env // {}) | [.[]] | add // {})) as $e | ($e + redirect($D; $e)) | to_entries[] | "\(.key)=\(.value)"' >.hub/debug.env 2>>.hub/preview-docker.log \
    || fail "réglages du mode debug illisibles"
  DARGS=(--network "$DNET" --env-file .hub/debug.env)
  (( SIM )) || return 0
  [[ -f "$SIMDIR/server.mjs" ]] || fail "simulateurs absents sur cette machine : relance l'étape « Scripts du moteur sur la machine » de son installation"
  step "Démarrage des simulateurs…"
  to 600 docker build -t "hub-$owner-hub-sim" --label "syshub.owner=$owner" "$SIMDIR" >>.hub/preview-docker.log 2>&1 || fail "simulateurs impossibles à construire : $(last .hub/preview-docker.log)"
  to 120 docker run -d --name "hub-$owner-hub-sim" "${LABELS[@]}" --label com.docker.compose.service=hub-sim --network "$DNET" --network-alias hub-sim -e "SIM_PUBLIC=http://hub-sim:8026" -e "SIM_SECRET=$SIM_SECRET" "hub-$owner-hub-sim" >>.hub/preview-docker.log 2>&1 \
    || fail "les simulateurs ne démarrent pas : $(last .hub/preview-docker.log)"
}
# Le navigateur de test rejoint les réseaux de l'application (il l'ouvre par le nom de son conteneur); fichiers avec les
# variables effacés: l'application tourne, plus rien ne les lit
debug_up() {
  [[ -n "$DBG" ]] || return 0
  rm -f .hub/debug.env .hub/preview-compose.json .hub/preview-compose.src.json .hub/laravel.compose.json .hub/laravel.env
  [[ -n "$DBROWSER" ]] || return 0
  local x; for x in $(to 30 docker network ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null); do to 30 docker network connect "$x" "$DBROWSER" >/dev/null 2>&1; done
}

# Tout ce que cet aperçu a créé sur la VM: conteneurs, réseaux et volumes de la pile, images construites.
docker_down() {
  local ids x
  [[ -n "$DBG" ]] && rm -f .hub/debug.env .hub/preview-compose.json .hub/preview-compose.src.json      # ses variables aussi, même en cas d'échec
  ids=$(to 60 docker ps -aq --filter "label=syshub.owner=$owner" 2>/dev/null)
  # shellcheck disable=SC2086
  [[ -n "$ids" ]] && to 60 docker rm -f -v $ids >/dev/null 2>&1
  for x in $(to 30 docker network ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null); do to 30 docker network rm "$x" >/dev/null 2>&1; done
  for x in $(to 30 docker volume ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null); do to 30 docker volume rm -f "$x" >/dev/null 2>&1; done
  local n
  while read -r x n; do                                    # l'image gardée en cache (syshub-cache/…) reste, pas les noms de cette pile
    case "$n" in ''|syshub-cache/*) ;; '<none>:<none>') to 60 docker image rm -f "$x" >/dev/null 2>&1 ;; *) to 60 docker image rm -f "$n" >/dev/null 2>&1 ;; esac
  done < <( { to 30 docker image ls --filter "label=syshub.owner=$owner" --format '{{.ID}} {{.Repository}}:{{.Tag}}'
              to 30 docker image ls --filter "label=com.docker.compose.project=$project" --format '{{.ID}} {{.Repository}}:{{.Tag}}'; } 2>/dev/null | sort -u)
  to 60 docker image prune -f --filter "label=syshub.app" >/dev/null 2>&1   # l'image en cache d'avant, remplacée par celle-ci
  return 0
}

# ───── construire vite: réutiliser d'une relecture à l'autre ce qui n'a pas changé ─────
slug() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9' '-' | sed 's/^-*//; s/-*$//' | cut -c1-80; }

# Dossiers du hub et lien .git de la copie de travail: jamais dans une image. Ils changent à chaque relecture (journaux,
# ports, secret), et le moindre « COPY . . » refaisait alors toute la construction du front, même à code identique (et y
# laissait le secret de la relecture). Ajoutés au .dockerignore de cette copie, jetée ensuite; celui propre au Dockerfile
# l'emporte s'il existe. Seulement pour nos copies de travail (ce dépôt, les dépôts liés).
ours() {   # $1 = dossier (réel); $2 = in: un dossier à l'intérieur compte aussi (front d'un monorepo)
  local v r
  for v in PWD "${!HUB_REPO_@}"; do
    [[ -n "${!v}" ]] && r=$(cd "${!v}" 2>/dev/null && pwd -P) || continue
    [[ "$1" == "$r" || ( "${2:-}" == in && "$1" == "$r"/* ) ]] && return 0
  done
  return 1
}
ignore_in() {   # $1 = contexte de construction, $2 = Dockerfile
  local ctx df f x
  ctx=$(cd "$1" 2>/dev/null && pwd -P) || return 0; ours "$ctx" || return 0
  df="$2"; [[ "$df" == /* ]] || df="$ctx/$df"
  f="$ctx/.dockerignore"; [[ -f "$df.dockerignore" ]] && f="$df.dockerignore"
  [[ -f "$f" && -n "$(tail -c 1 "$f")" ]] && printf '\n' >>"$f"
  for x in .hub .git; do grep -qxF -- "$x" "$f" 2>/dev/null || printf '%s\n' "$x" >>"$f"; done
}
# Numéro du cache de chaque front (absent: le premier), changé par fresh_next quand un cache est abîmé
NEXT_KEPT=(); NEXT_GEN="${HUB_HOME:-$HOME/hub}/docker/next"
next_name() { slug "${HUB_PROJECT:-projet}-$1"; }
next_num() { head -c 6 "$NEXT_GEN/$(next_name "$1")" 2>/dev/null | tr -cd '0-9'; }
next_id() { local n; n=$(next_num "$1"); printf 'syshub-next-%s%s' "$(next_name "$1")" "${n:+.$n}"; }
# Front Next.js: son cache de construction (.next/cache: types déjà vérifiés, code déjà compilé) gardé d'une relecture à
# l'autre dans un cache de Docker, quand le Dockerfile du projet ne le fait pas. Sans lui, une seule ligne changée
# refaisait toute la vérification des types (plus de 2 minutes sur un gros front). Le Dockerfile n'est changé que dans
# cette copie de travail, jetée ensuite. Laissé tel quel au moindre doute: dossier inconnu (WORKDIR avec variable),
# construction sans droits root ou image de départ inconnue (le dossier créé par Docker lui serait fermé), pas de Next.js,
# construction qui efface elle-même .next (un cache monté ne s'efface pas: elle échouerait).
keep_next_cache() {  # $1 = contexte de construction, $2 = Dockerfile, $3 = service
  local ctx df
  ctx=$(cd "$1" 2>/dev/null && pwd -P) || return 0; ours "$ctx" in || return 0
  df="$2"; [[ "$df" == /* ]] || df="$ctx/$df"; [[ -f "$df" && ! -L "$df" && "$df" == "$ctx"/* && "$df" != *..* ]] || return 0
  jq -e '(.dependencies.next // .devDependencies.next) != null and ((.scripts.build // "") | test("next build"))
    and ("\(.scripts.prebuild // "") \(.scripts.build)" | test("(^|[^a-z])(rm|rimraf|del|del-cli|shx|clean)([^a-z]|$)") | not)' "$ctx/package.json" >/dev/null 2>&1 || return 0
  awk -v id="$(next_id "$3")" '
    function flush(   i) {
      if (!n) return
      if (first ~ /^[ \t]*[Rr][Uu][Nn][ \t]/ && full !~ /\.next\/cache/ && full !~ /(rm|rimraf) .*\.next/ && full !~ /<</ && wd != "" && root &&
          full ~ /(^|[^A-Za-z0-9_-])(next build|(npm|pnpm|yarn|bun)( run)? build)([^A-Za-z0-9_:-]|$)/)
        sub(/^[ \t]*[Rr][Uu][Nn][ \t]+/, "RUN --mount=type=cache,id=" id ",target=" wd "/.next/cache,sharing=private ", line[1])
      for (i = 1; i <= n; i++) print line[i]
      n = 0; full = ""
    }
    !n && /^[ \t]*(#|$)/ { print; next }                                 # commentaire, ligne vide
    { line[++n] = $0; if (n == 1) first = $0; full = full " " $0 }
    /\\[ \t\r]*$/ { next }                                            # instruction sur plusieurs lignes
    {
      k = toupper($1)
      if (n == 1 && k == "FROM") {
        j = 2; while ($j ~ /^--/) j++
        img = $j; wd = (img in dir) ? dir[img] : ""; cur = ""
        root = (img in dir) ? su[img] : (img ~ /^([^ ]*library\/)?node([:@]|$)/ || img ~ /^([^ ]*\/)?oven\/bun([:@]|$)/)
        if (toupper($(j + 1)) == "AS") cur = $(j + 2)
      } else if (n == 1 && k == "WORKDIR") {
        d = $2; gsub(/["\r]/, "", d)
        if (d !~ /^[A-Za-z0-9._\/-]+$/ || NF > 2) wd = ""; else if (d ~ /^\//) wd = d; else if (wd != "") wd = wd "/" d
        sub(/\/+$/, "", wd)
      } else if (n == 1 && k == "USER") root = ($2 ~ /^(root|0)(:|$)/)
      flush(); if (cur != "") { dir[cur] = wd; su[cur] = root }
    }
    END { flush() }' "$df" >"$df.syshub" 2>/dev/null || { rm -f "$df.syshub"; return 0; }
  if [[ -s "$df.syshub" ]] && ! cmp -s "$df" "$df.syshub"; then
    cat "$df.syshub" >"$df"; NEXT_KEPT+=("$df"$'\t'"$3"); say "Front Next.js ($3) : son cache de construction est gardé d'une relecture à l'autre."
  fi
  rm -f "$df.syshub"
}
# Compilateur de Next.js planté (Turbopack), pas une erreur du code: le plus souvent, un cache abîmé par une construction
# coupée net, qui ferait échouer toutes les suivantes. On repart d'un cache neuf, une seule fois par relecture. Toute autre
# erreur (types, code, mémoire) est rendue tout de suite. Sortie 0: à reconstruire.
fresh_next() {
  local x df svc old n redo=1
  (( ${#NEXT_KEPT[@]} )) || return 1
  tail -n 400 .hub/preview-docker.log 2>/dev/null | grep -qE 'TurbopackInternalError|unexpected Turbopack error|panicked at .*turbo|\.next/cache/turbopack' || return 1
  mkdir -p "$NEXT_GEN" 2>/dev/null
  for x in "${NEXT_KEPT[@]}"; do
    IFS=$'\t' read -r df svc <<<"$x"; old=$(next_id "$svc"); n=$(next_num "$svc")
    { echo $(( 10#${n:-0} + 1 )) >"$NEXT_GEN/$(next_name "$svc")"; } 2>/dev/null || continue
    sed "s|id=$old,|id=$(next_id "$svc"),|" "$df" >"$df.syshub" 2>/dev/null && cat "$df.syshub" >"$df" && redo=0
    rm -f "$df.syshub"
  done
  NEXT_KEPT=()
  (( redo == 0 )) && say "Le compilateur du front a planté, sans doute à cause de son cache de construction : nouvel essai avec un cache neuf (une seule fois, plus long)."
  return $redo
}
ready_builds() {  # $1 = fichier compose (JSON): chaque service construit
  local svc ctx df
  while IFS=$'\t' read -r svc ctx df; do ignore_in "$ctx" "$df"; keep_next_cache "$ctx" "$df" "$svc"; done \
    < <(jq -r '(.services // {}) | to_entries[] | .key as $k | .value.build | select(. != null) | if type == "string" then {context: .} else . end | [$k, (.context // "."), (.dockerfile // "Dockerfile")] | @tsv' "$1" 2>/dev/null)
}

# Dernière image construite de chaque service, gardée sous un nom fixe (syshub-cache/<projet>-<service>:last): ses couches
# restent dépaquetées sur la VM, et la prochaine construction du même code ne les dépaquète pas à nouveau (plus d'une minute
# pour une grosse image). Remplacée à chaque construction; le nettoyeur de la VM les retire si son disque se remplit.
cache_images() {
  local n svc
  # mode debug avec des variables à toi: une clé de test peut être entrée dans l'image (argument de construction), rien n'est gardé
  [[ -n "$DBG" ]] && jq -e '(.env // {}) | length > 0' <<<"$DBG" >/dev/null 2>&1 && return 0
  while IFS= read -r n; do
    [[ "$n" == "hub-$owner-"* ]] || continue               # hub-<run>-<service>:latest (compose), hub-<run>-<app>:preview (Dockerfile)
    svc=${n#"hub-$owner-"}; svc=${svc%:*}; to 60 docker tag "$n" "syshub-cache/$(slug "${HUB_PROJECT:-projet}-$svc"):last" >/dev/null 2>&1
  done < <(to 60 docker image ls --filter "label=syshub.owner=$owner" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | sort -u)
}

# Ports publiés sur la VM: les mêmes d'une relecture à l'autre du projet. Un front contient souvent l'adresse de l'API (port
# compris): avec un port au hasard, il se reconstruisait à chaque relecture, même sans changement de code. Lot k: pour chaque
# service, un port tiré du nom du projet, du service et de k (20000 à 29999). Le 1er lot dont tous les ports sont libres
# sert, réservé tant que cette application tourne (deux relectures lancées en même temps d'ici ont chacune le leur).
# « Relancer l'application »: le hub lance celle-ci puis arrête l'ancienne (même branche). On attend qu'elle ait rendu ses
# ports, 45 s au plus, pour les reprendre: sans cela, chaque relance reconstruisait le front.
slot=-1; pmap='{}'
pick_ports() {
  local used k p svc ok m i lock=(-n) f="${HUB_HOME:-$HOME/hub}/docker/ports"
  if (( slot < 0 )) && [[ -n "${HUB_BRANCH:-}" ]]; then
    lock=(-w 10)                                           # ses conteneurs partis, l'ancienne garde encore ses ports le temps de finir son ménage
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
      [[ -n "$(to 60 docker ps -q --filter "label=syshub.preview=$HUB_BRANCH" 2>/dev/null)" ]] || break
      (( i == 1 )) && step "Arrêt de l'application précédente, pour reprendre ses ports…"
      lock=(-w 30); sleep 3 & wait $!
    done
  fi
  used=$(to 60 docker ps --format '{{.Ports}}' 2>/dev/null | grep -oE ':[0-9]+->' | tr -dc '0-9\n'); mkdir -p "$f" 2>/dev/null
  for (( k = slot + 1; k < 50; k++ )); do
    ok=1; m='{}'
    while IFS= read -r svc; do
      p=$(( 20000 + $(printf '%s/%s/%s' "${HUB_PROJECT:-}" "$svc" "$k" | cksum | cut -d' ' -f1) % 10000 ))
      grep -qx "$p" <<<"$used" && { ok=0; break; }
      used+=$'\n'"$p"; m=$(jq -c --arg s "$svc" --argjson p "$p" '. + {($s): $p}' <<<"$m")
    done < <(jq -r '.[]' <<<"$PUB")
    (( ok )) || continue
    if command -v flock >/dev/null 2>&1; then
      { : >>"$f/$(slug "${HUB_PROJECT:-projet}")-$k.lock"; } 2>/dev/null || continue
      exec 8>>"$f/$(slug "${HUB_PROJECT:-projet}")-$k.lock"; flock "${lock[@]}" 8 || continue
      lock=(-n)
    fi
    slot=$k; pmap=$m; return 0
  done
  # aucun lot libre: des ports au hasard, dans la plage de Docker
  m='{}'; for svc in $(jq -r '.[]' <<<"$PUB"); do
    for _ in 1 2 3 4 5 6 7 8 9 10; do p=$(( 32768 + (RANDOM * 32768 + RANDOM) % 28000 )); grep -qx "$p" <<<"$used" || break; done
    used+=$'\n'"$p"; m=$(jq -c --arg s "$svc" --argjson p "$p" '. + {($s): $p}' <<<"$m")
  done
  slot=50; pmap=$m
}

# Où joindre l'application: chaque port TCP exposé des conteneurs donnés, le plus probable d'abord (service dont le compose
# publiait un port, ports web courants), jamais ceux des bases de données. Le hub garde le premier qui répond en HTTP.
targets_of() {
  # shellcheck disable=SC2068
  to 60 docker inspect $@ 2>/dev/null | jq -c --argjson pub "$PUB" '
    def rank($p): ([80, 8080, 3000, 8000, 5000, 4000, 5173, 4200, 8081, 8888, 3001, 9000] | index($p)) // (100 + ($p / 1000 | floor));
    [ .[] | select(.State.Status == "running") | (.Name | ltrimstr("/")) as $c | ((.Config.Labels // {})["com.docker.compose.service"] // "") as $s
      | select($s != "hub-sim") | (.Config.ExposedPorts // {}) | keys[] | select(endswith("/tcp")) | (rtrimstr("/tcp") | tonumber) as $p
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
  debug_single
  to 900 docker create --name "$name" "${LABELS[@]}" ${DARGS[@]+"${DARGS[@]}"} -w /app -e PORT=8080 -e HOST=0.0.0.0 -e HUB_PREVIEW=1 -e "HUB_PKG=$pkg" -e "HUB_NPM_INSTALL=$deps" \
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
  ignore_in "$PWD" Dockerfile; keep_next_cache "$PWD" Dockerfile "$app"
  : >.hub/preview-docker.log
  until to 1800 docker build -t "$image" --label "syshub.owner=$owner" --label "syshub.app=$app" . >>.hub/preview-docker.log 2>&1; do
    fresh_next || fail "construction de l'image impossible : $(last .hub/preview-docker.log)"
  done
  cache_images
  exp=$(to 60 docker image inspect -f '{{json .Config.ExposedPorts}}' "$image" 2>/dev/null)
  [[ -z "$exp" || "$exp" == null || "$exp" == '{}' ]] && env=(-e PORT=8080 --expose 8080)     # rien d'exposé: 8080, annoncé par $PORT
  step "Démarrage du conteneur…"
  debug_single
  to 120 docker run -d --name "$name" "${LABELS[@]}" ${DARGS[@]+"${DARGS[@]}"} -e HOST=0.0.0.0 -e HUB_PREVIEW=1 ${env[@]+"${env[@]}"} "$image" >>.hub/preview-docker.log 2>&1 \
    || fail "le conteneur ne démarre pas : $(last .hub/preview-docker.log)"
  targets=$(targets_of "$name")
}

# VM partagée (agents, autres relectures): ni port publié ni nom fixe; les ports publiés restent exposés, sur le réseau
# de la pile; pas de dossier de cette machine monté (le disque est celui de la VM: le code est dans l'image construite);
# rien qui sorte de la pile: ni mode privilégié, ni capacités ou périphériques en plus, ni réseau/processus/IPC de la VM,
# ni le réseau ou les volumes du conteneur d'une autre pile; étiquettes du hub sur chaque conteneur et image construite.
# (filtre testé par test/review-docker.test.ts)
COMPOSE_CLEAN='([.services | to_entries[] | select(.value.build and .value.image) | {key: .value.image, value: "hub-\($o)-\(.key)"}] | from_entries) as $names
  | .services |= with_entries(.value |= (
    ([(.expose // [])[] | tostring] + [(.ports // [])[] | (.target // empty) | tostring] | unique) as $e
    | del(.ports, .container_name, .privileged, .cap_add, .devices, .device_cgroup_rules, .pid, .ipc, .userns_mode, .cgroup, .cgroup_parent, .uts)
    | (if ((.network_mode // "") | test("^(host|container:)")) then del(.network_mode) else . end)
    | (if .volumes_from then .volumes_from |= map(select(tostring | startswith("container:") | not)) else . end)
    | (if ($e | length) > 0 then .expose = $e else . end)
    | (if .volumes then .volumes |= map(select(if type == "object" then .type != "bind" else (tostring | test("^[./~]") | not) end)) else . end)
    | .labels = ((.labels // {}) + {"syshub.owner": $o, "syshub.app": $a, "syshub.preview": $b})
    # nom fixe: deux relectures en même temps se remplaceraient cette image. Un service qui reprend celle d’un autre suit
    | (.image // "") as $i | (if $names[$i] then .image = $names[$i] else . end)
    | (if .build then .build.labels = ((.build.labels // {}) + {"syshub.owner": $o, "syshub.app": $a}) else . end)))'
compose_up() {   # construit et démarre la pile (cache d'un front abîmé: une deuxième fois, fresh_next)
  until to 1800 docker compose -p "$project" -f .hub/preview-compose.json --project-directory "$PWD" up -d --build >>.hub/preview-docker.log 2>&1; do
    fresh_next || return 1
  done
}
docker_compose() {
  local cf="$1" ids
  how="docker compose ($cf)"
  step "Lecture de ${cf}…"
  to 120 docker compose -f "$cf" config --format json >.hub/preview-compose.src.json 2>.hub/preview-docker.log || fail "fichier $cf illisible : $(last .hub/preview-docker.log)"
  PUB=$(jq -c '[(.services // {}) | to_entries[] | select((.value.ports // []) | length > 0) | .key]' .hub/preview-compose.src.json 2>/dev/null || echo '[]')
  debug_src .hub/preview-compose.src.json
  jq --arg o "$owner" --arg a "$app" --arg b "${HUB_BRANCH:-oui}" "$COMPOSE_CLEAN" \
    .hub/preview-compose.src.json >.hub/preview-compose.json 2>>.hub/preview-docker.log || fail "fichier $cf : adaptation impossible pour la VM partagée"
  step "Construction et démarrage des services (docker compose) sur la VM Docker… cela peut prendre quelques minutes"
  ready_builds .hub/preview-compose.json
  compose_up || { cache_images; fail "docker compose up a échoué : $(last .hub/preview-docker.log)"; }
  cache_images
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
  local rf="$1" ids p svc open what="recette de relecture"
  how="${2:-recette de relecture du projet (Brains)}"; [[ -n "${2:-}" ]] && what="$2"
  [[ "${HUB_DOCKER_ADDR:-}" =~ ^[A-Za-z0-9.-]{1,253}$ ]] || fail "adresse de la VM Docker inconnue sur cette machine : redonne-lui l'accès (Infrastructure → VM Docker)"
  [[ -n "${2:-}" ]] || step "Lecture de la recette de relecture du projet (Brains)…"
  export "HUB_REPO_$(upname "$HUB_PROJECT")=$PWD"
  if [[ -n "${HUB_LINKS:-}" && -f "$HUB_LINKS" ]]; then
    while IFS=$'\t' read -r L LW; do [[ "$L" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && -d "$LW" ]] && export "HUB_REPO_$(upname "$L")=$LW"; done <"$HUB_LINKS"
  fi
  HUB_SECRET=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n'); export HUB_SECRET
  to 120 docker compose -f "$rf" --project-directory "$PWD" config --no-interpolate --format json >.hub/preview-stack.json 2>.hub/preview-docker.log \
    || fail "$what : fichier illisible : $(last .hub/preview-docker.log)"
  PUB=$(jq -c '[(.services // {}) | to_entries[] | select((.value.ports // []) | length > 0) | .key]' .hub/preview-stack.json 2>/dev/null || echo '[]')
  [[ "$PUB" != '[]' ]] || fail "la recette de relecture ne publie aucun service : ajoute « ports » au front et à l'API"
  (( SIM )) && PUB=$(jq -c '. + ["hub-sim"]' <<<"$PUB")
  local try k
  for try in 1 2 3; do
    pick_ports
    while IFS=$'\t' read -r svc p; do export "HUB_PORT_$(upname "$svc")=$p"; done < <(jq -r 'to_entries[] | "\(.key)\t\(.value)"' <<<"$pmap")
    to 120 docker compose -f "$rf" --project-directory "$PWD" config --format json >.hub/preview-compose.src.json 2>>.hub/preview-docker.log \
      || fail "$what : $(last .hub/preview-docker.log)"
    debug_src .hub/preview-compose.src.json
    # mêmes règles que pour un fichier compose (VM partagée), puis le premier port de chaque service publié sur son port
    jq --arg o "$owner" --arg a "$app" --arg b "${HUB_BRANCH:-oui}" --argjson P "$pmap" --slurpfile src .hub/preview-compose.src.json "$COMPOSE_CLEAN"'
      | .services |= with_entries(if $P[.key] then .value.ports = [{mode: "ingress", target: ($src[0].services[.key].ports[0].target), published: ($P[.key] | tostring), protocol: "tcp"}] else . end)' \
      .hub/preview-compose.src.json >.hub/preview-compose.json 2>>.hub/preview-docker.log || fail "$what : adaptation impossible pour la VM partagée"
    ready_builds .hub/preview-compose.json
    (( try == 1 )) && step "Construction et démarrage de l'application complète sur la VM Docker ($what)… cela peut prendre plusieurs minutes"
    if compose_up; then cache_images; break; fi
    cache_images
    # port pris entre le choix et le démarrage (autre machine, conteneur d'un agent): un autre lot, sans reconstruire l'API
    if (( try < 3 )) && tail -n 40 .hub/preview-docker.log | grep -qE 'port is already allocated|address already in use'; then
      say "Un port choisi vient d'être pris sur la VM : nouvel essai avec d'autres ports."; continue
    fi
    fail "docker compose up a échoué : $(last .hub/preview-docker.log)"
  done
  ids=$(to 60 docker ps -q --filter "label=com.docker.compose.project=$project" 2>/dev/null)
  [[ -n "$ids" ]] || fail "$what : aucun service démarré"
  [[ -n "${2:-}" ]] && lv_prepare
  # shellcheck disable=SC2086
  targets=$(targets_of $ids)
  # le service à ouvrir: x-hub-open, sinon le service publié au port le plus « web » (3000 avant 4000…)
  open=$(jq -r '."x-hub-open" // empty' .hub/preview-stack.json 2>/dev/null)
  if [[ -z "$open" ]] || ! jq -e --arg s "$open" 'index($s) != null' <<<"$PUB" >/dev/null; then
    open=$(jq -r --slurpfile src .hub/preview-compose.src.json '
      def rank($p): ([80, 8080, 3000, 8000, 5000, 5173, 4200, 4000] | index($p)) // 100;
      map(select(. != "hub-sim")) | map({s: ., r: rank($src[0].services[.].ports[0].target)}) | sort_by(.r) | .[0].s' <<<"$PUB")
  fi
  STACK_URL="http://$HUB_DOCKER_ADDR:$(jq -r --arg s "$open" '.[$s]' <<<"$pmap")"
}

# Tant que la relecture est ouverte: l'application doit tourner (un conteneur arrêté = échec, avec la fin de son journal).
watch_docker() {
  local names out miss=0 first lg down=0 tries=0 ok=0 x
  names=$(jq -r '[.[].container] | unique | .[]' <<<"$targets"); first=$(head -1 <<<"$names")
  while :; do
    # wait: l'arrêt (SIGINT) est traité tout de suite. 8>&-: ce sleep survit quelques secondes à l'arrêt; il gardait la
    # réservation des ports (pick_ports), et « Relancer » en prenait d'autres: tout le front était reconstruit
    sleep 5 8>&- & wait $!
    if gone; then docker_down; exit 0; fi
    # shellcheck disable=SC2086
    if out=$(to 30 docker inspect -f '{{.State.Status}}' $names 2>.hub/preview-watch.log); then
      miss=0
      # mode debug: un service qui plante est justement ce qu'on cherche. Le hub l'a vu s'arrêter; il est redémarré après
      # quelques secondes (3 fois de suite au plus), la session continue
      if [[ -n "$DBG" ]]; then
        x=$(paste -d' ' <(printf '%s\n' "$out") <(printf '%s\n' "$names") | awk '$1 == "exited" || $1 == "dead" { print $2 }')
        if [[ -z "$x" ]]; then down=0; (( ++ok >= 12 )) && tries=0; continue; fi
        ok=0; (( ++down < 3 )) && continue
        if (( ++tries <= 3 )); then
          down=0; for lg in $x; do say "Le conteneur $lg s'est arrêté : redémarrage."; to 60 docker start "$lg" >/dev/null 2>&1; done; continue
        fi
        first=$(head -1 <<<"$x")
      elif grep -qx running <<<"$out"; then continue; fi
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
[[ -n "$DBG" && $mode != docker ]] && fail "le mode debug a besoin de la VM Docker : ${why:-aucune application à lancer}"

if [[ $mode == docker ]]; then
  trap 'docker_down; jq -nc "{type:\"result\",subtype:\"success\",is_error:false,result:\"aperçu arrêté, conteneur supprimé\"}"; exit 0' INT TERM
  cf=""; for f in compose.yaml compose.yml docker-compose.yaml docker-compose.yml; do [[ -f "$f" ]] && { cf="$f"; break; }; done
  rf="${HUB_BRAINS:-$HOME/brains}/projects/${HUB_PROJECT:-}/review.compose.yaml"
  if [[ "${HUB_PROJECT:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$HUB_PROJECT" != *..* && -f "$rf" ]]; then docker_stack "$rf"
  elif (( PHPLIB == 2 )) && lv_here && [[ $LV_KIND == laravel ]]; then lv_stack "$cf"
  elif [[ -n "$cf" ]]; then docker_compose "$cf"
  elif [[ -f Dockerfile ]]; then docker_image
  elif [[ -n "${LV_KIND:-}" ]]; then lv_stack
  else docker_generic; fi
  debug_up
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
# PHP a besoin de sa version, de ses extensions et de sa base: sans conteneur, « site statique » montrerait ses fichiers
if [[ "$pkg" != demo ]] && (( PHPLIB == 2 )) && lv_here && [[ $LV_KIND == laravel || -z "$pkg" ]]; then
  [[ -n "$why" ]] || why="ce workflow ne passe pas par la VM Docker"
  x=PHP; [[ $LV_KIND == laravel ]] && x=Laravel; fail "une application $x se lance dans des conteneurs, et $why"
fi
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
