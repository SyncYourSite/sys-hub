#!/usr/bin/env bash
# Application PHP ou Laravel dans la VM Docker (lu par scripts/preview.sh, dont il utilise say, step, fail, to, last, slug et
# docker_stack). Il écrit une pile complète (.hub/laravel.compose.json: application, base, redis, file d'attente), lancée
# ensuite comme une recette de relecture. Dans l'ordre:
#   1. le fichier compose du projet, s'il lance vraiment l'application sans dossier monté (le code doit être dans l'image);
#   2. son Dockerfile, s'il sert des pages (pas php-fpm seul), avec une base à côté;
#   3. sinon une image construite par le hub (sim/Dockerfile.php): bonne version de PHP, extensions, Composer, Vite.
# Jamais les vraies valeurs du projet: un .env de test est écrit s'il manque, la base est toujours celle de la pile (même si un
# .env du dépôt en désigne une vraie), les e-mails vont au journal, une clé de production est vidée.
# Puis sim/laravel.php prépare la base dans le conteneur: migrations, données de départ, comptes de démonstration.
LV_KIND=""; LV_DIR=""; LV_APP=""; LV_SVC=app; LV_HOW=""; LV_PORT=0; LV_WAIT=0; LV_BASE=""; LV_EX=0; LV_E='{}'
LV_JQ='def envmap: if type == "array" then map(split("=") | {key: .[0], value: (.[1:] | join("="))}) | from_entries else (. // {}) end;
  def eng: ((.image // "") | tostring | sub("@.*$"; "") | sub("^.*/"; "") | sub(":.*$"; "")) as $i
    | if ($i | test("^(mysql|percona)")) then "mysql" elif ($i | test("^mariadb")) then "mariadb" elif ($i | test("^(postgres|postgis|timescaledb|pgvector)")) then "pgsql" elif ($i | test("^(redis|valkey|keydb)")) then "redis" else "" end;'

# Une application PHP ici? (« demo » du package.json garde la priorité quand PHP n'est pas à la racine ou est un simple site)
lv_here() {
  LV_KIND=""; IFS=$'\t' read -r LV_KIND LV_DIR < <(php_where "$PWD")
  [[ -n "$LV_KIND" ]] || return 1
  [[ "${pkg:-}" == demo && ( $LV_KIND == php || "$LV_DIR" != . ) ]] && { LV_KIND=""; return 1; }
  LV_APP="$PWD"; [[ "$LV_DIR" == . ]] || LV_APP="$PWD/$LV_DIR"
}
lv_get() { [[ -n "$LV_BASE" ]] && sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$LV_BASE" | tail -1 | tr -d "\"'\r"; }

# Clé et mot de passe de la base de test: tirés une fois par projet et par machine, gardés (sinon chaque relecture change le .env
# copié dans l'image, donc refait toute la construction). Ils n'ouvrent que des bases jetées ensuite.
lv_secrets() {
  local d="${HUB_HOME:-$HOME/hub}/docker/laravel" f
  f="$d/$(slug "${HUB_PROJECT:-projet}")"; mkdir -p "$d" 2>/dev/null
  [[ -s "$f" ]] || ( umask 077; { head -c 32 /dev/urandom | base64 | tr -d '\n'; echo; od -An -N16 -tx1 /dev/urandom | tr -d ' \n'; echo; } >"$f.$$" && mv -f "$f.$$" "$f" ) 2>/dev/null
  { read -r LV_KEY; read -r LV_PASS; } <"$f" 2>/dev/null
  [[ ${#LV_KEY} -ge 40 && ${#LV_PASS} -ge 16 ]] || fail "secret de test impossible à écrire dans $d"
}

# Base de l'application: ce que son fichier compose lui dit, sinon son .env, sinon la base de ce fichier compose, sinon
# config/database.php. Un simple exemple qui dit « sqlite » (celui de Laravel, jamais retouché) cède à une base du compose.
lv_engine() {   # $1 = bases du fichier compose, une par ligne; $2 = DB_CONNECTION du service, dans ce fichier
  local x c; x=$(lv_get DB_CONNECTION); c=$(grep -m1 -E '^(mysql|mariadb|pgsql)$' <<<"${1:-}")
  if [[ "${2:-}" =~ ^(\$\{DB_CONNECTION:?-)?(mysql|mariadb|pgsql|sqlite)\}?$ && "${BASH_REMATCH[2]}" != "$x" ]] && [[ -z "${BASH_REMATCH[1]}" || -z "$x" || ( "$x" == sqlite && $LV_EX == 1 ) ]]; then echo "${BASH_REMATCH[2]}"; return; fi
  [[ -n "$c" ]] && [[ -z "$x" || ( "$x" == sqlite && $LV_EX == 1 ) ]] && x="$c"
  [[ -n "$x" ]] || x=$(sed -n "s/.*'default' *=> *env( *'DB_CONNECTION' *, *'\([a-z]*\)' *).*/\1/p" "$LV_APP/config/database.php" 2>/dev/null | head -1)
  echo "${x:-sqlite}"
}
lv_redis() { grep -qsE '^[[:space:]]*(CACHE_STORE|CACHE_DRIVER|SESSION_DRIVER|QUEUE_CONNECTION)[[:space:]]*=[[:space:]]*"?redis' "$LV_BASE" 2>/dev/null; }

# Clés de chiffrement du projet lui-même (« APPLICATION_HASH_KEY »…), lues dans config/ sans valeur par défaut et que rien ici ne
# donne: une valeur de test (32 caractères, 64 en hexadécimal pour CipherSweet), sinon l'application refuse d'écrire ses données.
# Pas celles d'un service externe (paiement, stockage): inventées, elles ne serviraient à rien.
lv_own() {
  local k v o='{}'
  while IFS= read -r k; do
    [[ -n "$k" && -z "$(lv_get "$k")" ]] || continue
    v="$LV_PASS"; [[ "$k" == CIPHERSWEET* ]] && v="$LV_PASS$LV_PASS"
    o=$(jq -c --arg k "$k" --arg v "$v" '.[$k] = $v' <<<"$o")
  done < <(grep -rhoE --include='*.php' "env\( *['\"][A-Z][A-Z0-9_]*['\"] *(, *(null|''|\"\") *)?\)" "$LV_APP/config" 2>/dev/null | grep -oE '[A-Z][A-Z0-9_]+' \
    | grep -E '(^|_)(HASH|HASHING|ENCRYPT|ENCRYPTION|CRYPT|CIPHER|CIPHERSWEET|PEPPER|HMAC|BLIND_INDEX)(_|$)' | grep -E '(KEY|SECRET|SALT|PEPPER)$' | grep -vE '^(AWS|S3|AZURE|GOOGLE|GCP)_' | sort -u)
  echo "$o"
}

# Variables de test (JSON), communes au .env et aux conteneurs
lv_vars() {   # $1 = Dockerfile du projet, ou rien
  local env=local
  # sans les paquets de développement, un service « local » qui en a besoin planterait au démarrage
  [[ -n "${1:-}" ]] && grep -qE 'composer.*--no-dev' "$1" 2>/dev/null && env=staging
  LV_E=$(jq -nc --arg env "$env" --arg key "base64:$LV_KEY" --arg pass "$LV_PASS" --arg jwt "$(grep -qsE '^[[:space:]]*JWT_SECRET[[:space:]]*=' "$LV_BASE" && echo 1)" --arg disk "$(lv_get FILESYSTEM_DISK)" --argjson sim "$SIM" --argjson own "$(lv_own)" '
    $own + {APP_ENV: $env, APP_DEBUG: "true", APP_KEY: $key, LOG_CHANNEL: "stderr", SESSION_DOMAIN: "null", SESSION_SECURE_COOKIE: "false", MAIL_MAILER: "log", BROADCAST_CONNECTION: "log", BROADCAST_DRIVER: "log", SCOUT_DRIVER: "collection", DB_URL: "", DATABASE_URL: "", REDIS_URL: ""}
    + (if $jwt == "1" then {JWT_SECRET: ($pass + $pass)} else {} end)
    + (if $disk == "s3" and $sim == 0 then {FILESYSTEM_DISK: "public"} else {} end)')
}
# .env de test: celui du projet (ou son exemple) avec nos valeurs. Une clé « live », ou une base sur un vrai serveur, est vidée:
# « artisan serve » ne lit que ce fichier, il ne doit jamais y trouver la production.
lv_clean() { tr -d '\r' | sed -E 's/^([[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*[^A-Za-z0-9])?(live_|(sk|rk|pk)_live).*$/\1=/; s#^([[:space:]]*(export[[:space:]]+)?([A-Za-z0-9_]*_)?(DB_HOST|DB_HOST_READ|DB_HOST_WRITE|DB_URL|DATABASE_URL|REDIS_HOST|REDIS_URL|MAIL_HOST))[[:space:]]*=[[:space:]]*["'"'"']?([a-z0-9+]+://|[^[:space:]]*[A-Za-z0-9-]+\.[A-Za-z]{2,}|[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+).*$#\1=#'; }
lv_dotenv() {   # $1 = variables en plus (JSON); $2 = fichier de départ → sur la sortie
  local all keys x="${1:-}" base="${2:-$LV_BASE}"; [[ -n "$x" ]] || x='{}'
  all=$(jq -c --argjson x "$x" '. + $x' <<<"$LV_E"); keys=$(jq -r 'keys | join("|")' <<<"$all")
  [[ -n "$base" && -f "$base" ]] && grep -vE "^[[:space:]]*(#[[:space:]]*)?(export[[:space:]]+)?($keys)[[:space:]]*=" "$base" | lv_clean
  echo; jq -r 'to_entries[] | "\(.key)=\(.value)"' <<<"$all"
}
lv_put() { lv_dotenv "$1" "$([[ -f "$2" ]] && echo "$2")" >"$2.hub" && mv -f "$2.hub" "$2"; }     # $2: écrit, ou réécrit sur sa propre base
# Les autres .env du dépôt (.env.local, .env.staging…), que Laravel lit aussi selon APP_ENV
lv_scrub() { local f; for f in "$LV_APP"/.env.*; do [[ -f "$f" && ! -L "$f" ]] || continue; case "$f" in *.example|*.dist|*.sample|*.hub) continue ;; esac; lv_clean <"$f" >"$f.hub" && mv -f "$f.hub" "$f"; done; }

# Le Dockerfile met-il le code dans l'image? (« COPY . . », ou les dossiers de Laravel)
lv_copies() { [[ -f "$1" ]] && grep -qiE '^[[:space:]]*(COPY|ADD)[[:space:]]+(--[^[:space:]]+[[:space:]]+)*(\[[[:space:]]*")?(\./?|\./?(app|public|artisan)/?|(app|public)/?|artisan'"${2:+|(\./)?$2/?}"')("[[:space:]]*,|[[:space:]])' "$1"; }
# Port où ce Dockerfile sert des pages, rien s'il n'en sert pas (php-fpm seul parle à un autre serveur)
lv_http() {
  local p base
  p=$(sed -nE 's/^[[:space:]]*[Ee][Xx][Pp][Oo][Ss][Ee][[:space:]]+(.*)$/\1/p' "$1" | tr -s ' \t' '\n\n' | sed -E 's#/(tcp|udp)$##' | grep -E '^[0-9]+$' | grep -vxE '9000|443|22' | head -1)
  [[ -n "$p" ]] || p=$(grep -oE -- '--port[= ]"?,? ?"?[0-9]{2,5}' "$1" | grep -oE '[0-9]+' | tail -1)
  base=$(grep -iE '^[[:space:]]*FROM[[:space:]]' "$1" | tail -1)
  [[ -z "$p" && "$base" =~ (apache|frankenphp) ]] && p=80
  [[ -n "$p" ]] && echo "$p"
}

# Le service de base ou de cache que le hub ajoute, quand le projet n'en a pas
lv_db_service() {   # $1 = moteur, $2 = image du projet
  jq -nc --arg e "$1" --arg i "${2:-}" --arg pw "$LV_PASS" '
    if $e == "mysql" or $e == "mariadb" then {image: (if $i != "" then $i elif $e == "mysql" then "mysql:8.4" else "mariadb:11" end), command: ["--skip-log-bin"], environment: {MYSQL_DATABASE: "laravel", MYSQL_USER: "laravel", MYSQL_PASSWORD: $pw, MYSQL_RANDOM_ROOT_PASSWORD: "yes"},
        healthcheck: {test: ["CMD-SHELL", "$$(command -v mariadb-admin || command -v mysqladmin) ping -h 127.0.0.1 -u$$MYSQL_USER -p$$MYSQL_PASSWORD --silent"], interval: "3s", timeout: "5s", retries: 60}}
    elif $e == "pgsql" then {image: (if $i != "" then $i else "postgres:17-alpine" end), environment: {POSTGRES_DB: "laravel", POSTGRES_USER: "laravel", POSTGRES_PASSWORD: $pw},
        healthcheck: {test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U laravel -d laravel"], interval: "2s", timeout: "5s", retries: 60}}
    else {image: "redis:7-alpine", healthcheck: {test: ["CMD", "redis-cli", "ping"], interval: "2s", timeout: "5s", retries: 60}} end'
}
lv_db_vars() {   # $1 = moteur
  case "$1" in
    sqlite) echo '{"DB_CONNECTION":"sqlite","DB_DATABASE":"/tmp/hub-db.sqlite"}' ;;
    *) jq -nc --arg e "$1" --arg pw "$LV_PASS" '{DB_CONNECTION: $e, DB_HOST: "db", DB_PORT: (if $e == "pgsql" then "5432" else "3306" end), DB_DATABASE: "laravel", DB_USERNAME: "laravel", DB_PASSWORD: $pw, DB_SOCKET: ""}' ;;
  esac
}
lv_public() {   # adresses vues du navigateur; $1 = service Laravel, $2 = service du front s'il y en a un
  jq -nc --arg w "$(upname "$1")" --arg f "${2:+$(upname "$2")}" '("${HUB_DOCKER_ADDR}:${HUB_PORT_" + $w + "}") as $me | (if $f != "" then "${HUB_DOCKER_ADDR}:${HUB_PORT_" + $f + "}" else "" end) as $front
    | {APP_URL: ("http://" + $me), SANCTUM_STATEFUL_DOMAINS: ([$me, $front, "localhost"] | map(select(. != "")) | join(","))} + (if $front != "" then {FRONTEND_URL: ("http://" + $front)} else {} end)'
}

# 1. Le fichier compose du projet ($1). Sortie 1: il ne peut pas servir ici (dossiers montés, php-fpm derrière nginx, Sail…).
lv_compose() {
  local cf="$1" src=.hub/laravel.src.json raw=.hub/laravel.raw.json i miss svc ctx df tg port d web="" webport="" webdf="" apps='[]' front="" db="" eng redis vars made=() ok=0
  lv_vars ""                                                # un .env d'abord: « env_file: .env » absent, le fichier est refusé
  for i in 1 2 3 4; do
    to 120 docker compose -f "$cf" --project-directory "$PWD" config --no-interpolate --format json >"$raw" 2>.hub/preview-docker.log && { ok=1; break; }
    miss=$(sed -nE 's/.*env file (.*) not found.*/\1/p' .hub/preview-docker.log | head -1); [[ "$miss" == "$PWD"/* && "$miss" != *..* && ! -e "$miss" ]] || break
    lv_dotenv >"$miss" 2>/dev/null || break; made+=("$miss")
  done
  if (( ok )); then
    while IFS=$'\t' read -r svc ctx df tg port; do
      [[ "$svc" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || continue
      d="$df"; [[ "$d" == /* ]] || d="$ctx/$df"
      if [[ -f "$ctx/artisan" ]] || { [[ "$LV_DIR" != . && "$LV_APP" == "$ctx"/* ]] && lv_copies "$d" "$LV_DIR"; }; then
        lv_copies "$d" "${LV_DIR#.}" || continue
        apps=$(jq -c --arg s "$svc" '. + [$s]' <<<"$apps")
        if [[ -z "$web" && "$port" =~ ^[0-9]+$ && "$port" != 9000 ]]; then web="$svc"; webport="$port"; webdf="$d"; fi
      elif [[ -z "$front" && "$port" =~ ^[0-9]+$ && -f "$ctx/package.json" ]] && grep -qiE '(^|[-_])(front|frontend|web|client|ui|nuxt|next|spa)([-_]|$)' <<<"$svc"; then front="$svc"; fi
    done < <(jq -r '(.services // {}) | to_entries[] | .key as $k | .value as $v | $v.build | select(. != null) | (if type == "string" then {context: .} else . end) | select(.dockerfile_inline == null)
      | [$k, (.context // "."), (.dockerfile // "Dockerfile"), (.target // "-"), (($v.ports // [])[0] | if type == "object" then (.target | tostring) elif type == "string" then (split("/")[0] | split(":") | last) else "-" end // "-")] | @tsv' "$raw" 2>/dev/null)
  fi
  if [[ -z "$web" ]]; then for i in ${made[@]+"${made[@]}"}; do rm -f "$i"; done; return 1; fi
  # maintenant que les services sont connus: les bonnes adresses dans le .env, puis le fichier lu pour de bon
  eng=$(lv_engine "$(jq -r "$LV_JQ"' .services[] | eng' "$raw")" "$(jq -r --arg w "$web" "$LV_JQ"' .services[$w].environment | envmap | .DB_CONNECTION // empty' "$raw")"); lv_vars "$webdf"
  db=$(jq -r --arg e "$eng" "$LV_JQ"' [.services | to_entries[] | (.value | eng) as $x | select($x != "" and $x != "redis") | {k: .key, x: $x}] | ((map(select(.x == $e)) + map(select(.x != $e and ($e == "mysql" or $e == "mariadb") and (.x == "mysql" or .x == "mariadb"))))[0].k) // empty' "$raw")
  redis=$(jq -r "$LV_JQ"' [.services | to_entries[] | select((.value | eng) == "redis") | .key][0] // empty' "$raw")
  vars=$(lv_db_vars "$eng"); [[ -n "$db" ]] && vars=$(jq -c --arg h "$db" '.DB_HOST = $h' <<<"$vars")
  [[ -n "$redis" ]] && vars=$(jq -c --arg h "$redis" '. + {REDIS_HOST: $h, REDIS_PORT: "6379", REDIS_PASSWORD: "null"}' <<<"$vars")
  for i in ${made[@]+"${made[@]}"}; do lv_dotenv "$vars" >"$i"; done
  for i in "$PWD/.env" "$LV_APP/.env"; do printf '%s\n' ${made[@]+"${made[@]}"} | grep -qxF -- "$i" || lv_put "$vars" "$i"; made+=("$i"); done
  to 120 docker compose -f "$cf" --project-directory "$PWD" config --format json >"$src" 2>.hub/preview-docker.log || fail "fichier $cf illisible : $(last .hub/preview-docker.log)"
  jq --argjson apps "$apps" --arg web "$web" --arg front "$front" --arg db "$db" --arg eng "$eng" --argjson E "$LV_E" --argjson pub "$(lv_public "$web" "$front")" --argjson dbv "$vars" --arg pw "$LV_PASS" --argjson svc "$([[ -z "$db" && "$eng" != sqlite ]] && lv_db_service "$eng" || echo null)" "$LV_JQ"'
    def esc: map_values(tostring | gsub("\\$"; "$$"));
    def test_only: if type == "string" and test("(^|[^A-Za-z0-9])(live_|(sk|rk|pk)_live)") then "" else . end;
    # « http://localhost:8000 » écrit pour le navigateur: la vraie adresse de ce service dans cette relecture
    ([.services | to_entries[] | select(.value.build) | {k: (.key | ascii_upcase | gsub("[^A-Z0-9]"; "_")), p: (.value.ports // [])[0]} | select((.p | type) == "object" and .p.published != null) | {k, p: (.p.published | tostring)}]) as $pubs
    | def here: if type == "string" then reduce $pubs[] as $x (.; gsub("(?<a>^|//|[ ,;=])(localhost|127\\.0\\.0\\.1):\($x.p)(?<b>[^0-9]|$)"; "\(.a)${HUB_DOCKER_ADDR}:${HUB_PORT_\($x.k)}\(.b)")) else . end;
    def set($k): (.[$k] // "" | tostring) != "";
    def first($a; $b): if set($a) then .[$a] elif set($b) then .[$b] else "" end;
    # une base sans mot de passe refuse de démarrer: une variable que personne ici ne connaît est restée vide
    def ready($t): envmap | if any(keys[]; endswith("_FILE")) then .
      elif $t == "pgsql" then (if set("POSTGRES_PASSWORD") or .POSTGRES_HOST_AUTH_METHOD == "trust" then . else .POSTGRES_PASSWORD = $pw end)
      else first("MYSQL_USER"; "MARIADB_USER") as $u | first("MYSQL_PASSWORD"; "MARIADB_PASSWORD") as $p | first("MYSQL_DATABASE"; "MARIADB_DATABASE") as $n
        | (["MYSQL_ROOT_PASSWORD", "MARIADB_ROOT_PASSWORD", "MARIADB_ROOT_PASSWORD_HASH", "MYSQL_ALLOW_EMPTY_PASSWORD", "MARIADB_ALLOW_EMPTY_ROOT_PASSWORD", "MYSQL_RANDOM_ROOT_PASSWORD", "MARIADB_RANDOM_ROOT_PASSWORD"] as $w | . as $e | any($w[]; . as $k | $e | set($k))) as $root
        | del(.MYSQL_USER, .MARIADB_USER, .MYSQL_PASSWORD, .MARIADB_PASSWORD, .MARIADB_DATABASE) | .MYSQL_DATABASE = (if $n != "" then $n else "laravel" end)
        | (if $u != "" and $u != "root" then . + {MYSQL_USER: $u, MYSQL_PASSWORD: (if $p != "" then $p else $pw end)} else . end)
        | (if $root then . else .MYSQL_ROOT_PASSWORD = (if $u == "root" and $p != "" then $p else $pw end) end) end;
    .services |= map_values(eng as $t | if $t != "" and $t != "redis" and .build == null then .environment |= ready($t) else . end)
    | (.services | to_entries | map(select(.value.build) | .value.image // empty)) as $built
    | ([.services[$apps[]].image // empty]) as $img
    # la base telle que son service la crée: nom, compte et mot de passe viennent de lui
    | (if $db == "" then ($dbv | esc) else (.services[$db].environment | envmap) as $e
        | (if $eng == "pgsql" then ($e | if set("POSTGRES_USER") then .POSTGRES_USER else "postgres" end) as $u | {DB_DATABASE: ($e | if set("POSTGRES_DB") then .POSTGRES_DB else $u end), DB_USERNAME: $u, DB_PASSWORD: ($e.POSTGRES_PASSWORD // "")}
           else ($e | first("MYSQL_USER"; "MARIADB_USER")) as $u | {DB_DATABASE: ($e | first("MYSQL_DATABASE"; "MARIADB_DATABASE") | if . != "" then . else "laravel" end), DB_USERNAME: (if $u != "" then $u else "root" end),
             DB_PASSWORD: ($e | if $u != "" then first("MYSQL_PASSWORD"; "MARIADB_PASSWORD") else first("MYSQL_ROOT_PASSWORD"; "MARIADB_ROOT_PASSWORD") end)} end) as $x
        | (($dbv | esc) + $x) end) as $D
    | (if $svc != null then .services.db = $svc else . end)
    | (if $front != "" then $front else $web end) as $open
    | .services |= with_entries(.key as $k | .value |= (
        .environment |= (envmap | map_values(test_only | here)) | (if (.build | type) == "object" and (.build.args | type) == "object" then .build.args |= map_values(test_only | here) else . end)
        | (if (($apps | index($k)) != null) or ((.build == null) and (.image as $i | $img | index($i)) != null)
          then .environment = ((.environment | envmap) + ($E | esc) + $D + $pub) | (if $svc != null then .depends_on = ((.depends_on // {}) + {db: {condition: "service_healthy", required: true}}) else . end) else . end)
        # seuls les services construits sont publiés; un outil (base, cache, administration de la base) reste dans la pile
        | (if .build == null and ((.ports // []) | length) > 0 then .expose = (((.expose // []) + [.ports[] | .target | tostring]) | unique) | del(.ports) else . end)))
    | ."x-hub-open" = $open' "$src" >.hub/laravel.compose.json 2>>.hub/preview-docker.log || fail "fichier $cf : adaptation impossible pour Laravel : $(last .hub/preview-docker.log)"
  rm -f "$src" "$raw"
  LV_SVC="$web"; LV_PORT="$webport"; LV_WAIT="$webport"; LV_HOW="Laravel, avec le $cf du projet"
}

# 2 et 3. Une image (le Dockerfile du projet, ou celui du hub), et ce qu'il lui faut à côté
lv_image() {
  local cf="$1" df="$LV_APP/Dockerfile" eng=sqlite dbimg="" vars='{}' v exts x redis=0 raw=.hub/laravel.raw.json build cmd=null extra='{}'
  if [[ $LV_KIND == laravel ]]; then
    if [[ -n "$cf" ]]; then                                 # seulement pour savoir quelles bases le projet utilise
      to 120 docker compose -f "$cf" --project-directory "$PWD" config --no-interpolate --no-env-resolution --format json >"$raw" 2>/dev/null || printf '{}' >"$raw"
    else printf '{}' >"$raw"; fi
    eng=$(lv_engine "$(jq -r "$LV_JQ"' (.services // {})[] | eng' "$raw")")
    [[ "$eng" =~ ^(mysql|mariadb|pgsql|sqlite)$ ]] || fail "base de données « $eng » pas prise en charge : écris une recette de relecture dans les Brains (projects/${HUB_PROJECT:-projet}/review.compose.yaml)"
    dbimg=$(jq -r --arg e "$eng" "$LV_JQ"' [(.services // {})[] | eng as $x | select($x == $e or (($e == "mysql" or $e == "mariadb") and ($x == "mysql" or $x == "mariadb"))) | .image | select(test("^[A-Za-z0-9._/:-]+$"))][0] // empty' "$raw")
    { lv_redis || [[ -n "$(jq -r "$LV_JQ"' [(.services // {})[] | select(eng == "redis")][0].image // empty' "$raw")" ]]; } && redis=1
    rm -f "$raw"
  fi
  LV_PORT=""
  if [[ $LV_KIND == laravel ]] && lv_copies "$df"; then LV_PORT=$(lv_http "$df"); fi
  if [[ -n "$LV_PORT" ]]; then
    lv_vars "$df"; LV_WAIT="$LV_PORT"; LV_HOW="Laravel, avec le Dockerfile du projet"
    lv_put "$(lv_db_vars "$eng")" "$LV_APP/.env"
    build=$(jq -nc --arg c "$LV_APP" '{context: $c, dockerfile: "Dockerfile"}')
    grep -qi frankenphp "$df" && extra='{"SERVER_NAME":":80"}'
  else
    v=$(php_version "$LV_APP"); [[ -n "$v" ]] || fail "ce projet demande une version de PHP plus ancienne que PHP 8 : ajoute-lui un Dockerfile, ou une recette de relecture dans les Brains"
    [[ -f "$SIMDIR/Dockerfile.php" ]] || fail "modèle d'image PHP absent sur cette machine : mets à jour ses scripts (page Serveurs)"
    lv_vars ""; LV_PORT=8080; LV_WAIT=0; LV_HOW="$([[ $LV_KIND == laravel ]] && echo "Laravel, PHP $v" || echo "PHP $v")"
    exts=$( { php_exts "$LV_APP"; case "$eng" in (mysql|mariadb) echo pdo_mysql ;; (pgsql) echo pdo_pgsql ;; esac; [[ $LV_KIND == laravel ]] && printf '%s\n' pcntl bcmath
              (( redis )) && ! jq -e '(.require // {}) | has("predis/predis")' "$LV_APP/composer.json" >/dev/null 2>&1 && echo redis; } | sort -u | tr '\n' ' ')
    sed -e "s/%COMPOSER_SHA%/$COMPOSER_SHA/" -e "s/%COMPOSER_V%/$COMPOSER_V/" "$SIMDIR/Dockerfile.php" >.hub/laravel.Dockerfile || fail "Dockerfile impossible à écrire"
    printf '%s\n' .git .hub .env '.env.*' '!.env.example' node_modules vendor public/hot public/storage 'storage/logs/*' 'storage/framework/cache/data/*' 'storage/framework/sessions/*' 'storage/framework/views/*' 'bootstrap/cache/*.php' >.hub/laravel.Dockerfile.dockerignore
    build=$(jq -nc --arg c "$LV_APP" --arg d "$PWD/.hub/laravel.Dockerfile" --arg v "$v" --arg x "${exts% }" '{context: $c, dockerfile: $d, args: {PHP: $v, EXTS: $x}}')
    if [[ $LV_KIND == laravel ]]; then
      # la file d'attente attend que la base soit prête; un travail raté se lit dans le journal
      x='[ -z "$DB_DATABASE" ] || [ "$DB_CONNECTION" != sqlite ] || touch "$DB_DATABASE"
(n=0; while [ ! -f /tmp/hub-ready ] && [ $n -lt 900 ]; do sleep 1; n=$((n+1)); done; while :; do php artisan queue:work --tries=1 --sleep=2 --max-time=3600 --quiet; sleep 5; done) &
s=/app/vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php; [ -f "$s" ] || s=/app/server.php
cd /app/public && exec php -q -S 0.0.0.0:8080 "$s"'
      extra='{"PHP_CLI_SERVER_WORKERS":"6"}'
    else x='cd /app; [ -f public/index.php ] && cd public; exec php -q -S 0.0.0.0:8080'; extra='{"PHP_CLI_SERVER_WORKERS":"6"}'; fi
    cmd=$(jq -nc --arg x "$x" '["sh", "-c", ($x | gsub("\\$"; "$$"))]')
  fi
  if [[ $LV_KIND == laravel ]]; then
    ( umask 077; lv_dotenv "$(lv_db_vars "$eng")" >.hub/laravel.env )
    vars=$(jq -c --argjson d "$(lv_db_vars "$eng")" --argjson p "$(lv_public app)" --argjson r "$redis" 'map_values(gsub("\\$"; "$$")) + $d + $p + (if $r == 1 then {REDIS_HOST: "redis", REDIS_PORT: "6379", REDIS_PASSWORD: "null"} else {} end)' <<<"$LV_E")
    case "$eng" in mysql) LV_HOW+=" et MySQL" ;; mariadb) LV_HOW+=" et MariaDB" ;; pgsql) LV_HOW+=" et PostgreSQL" ;; *) LV_HOW+=" et SQLite" ;; esac
  fi
  jq -n --argjson build "$build" --argjson cmd "$cmd" --argjson env "$vars" --argjson extra "$extra" --arg port "$LV_PORT" --arg ef "$([[ $LV_KIND == laravel ]] && echo "$PWD/.hub/laravel.env")" \
    --argjson db "$([[ $LV_KIND == laravel && "$eng" != sqlite ]] && lv_db_service "$eng" "$dbimg" || echo null)" --argjson redis "$( (( redis )) && lv_db_service redis || echo null)" '
    {services: ({app: ({build: $build, init: true, environment: ({PORT: $port, HUB_PREVIEW: "1"} + $env + $extra), ports: [{target: ($port | tonumber)}],
        depends_on: ((if $db then {db: {condition: "service_healthy"}} else {} end) + (if $redis then {redis: {condition: "service_healthy"}} else {} end))}
        + (if $cmd then {command: $cmd} else {} end) + (if $ef != "" then {env_file: [$ef]} else {} end))}
      + (if $db then {db: $db} else {} end) + (if $redis then {redis: $redis} else {} end)), "x-hub-open": "app"}' >.hub/laravel.compose.json || fail "pile Laravel impossible à écrire"
  LV_SVC=app
}

# Tout le lancement. $1 = fichier compose du projet, ou rien.
lv_stack() {
  local cf="${1:-}" x
  command -v base64 >/dev/null 2>&1 || fail "base64 manque sur cette machine"
  lv_secrets
  for x in .env .env.example .env.dist .env.sample .env.local.example; do [[ -f "$LV_APP/$x" ]] && { cp "$LV_APP/$x" .hub/laravel.base && LV_BASE="$PWD/.hub/laravel.base"; [[ "$x" == .env ]] || LV_EX=1; break; }; done
  [[ $LV_KIND == laravel ]] && lv_scrub
  step "Application $([[ $LV_KIND == laravel ]] && echo Laravel || echo PHP) reconnue : préparation…"
  if ! { [[ $LV_KIND == laravel && -n "$cf" ]] && lv_compose "$cf"; }; then lv_image "$cf"; fi
  rm -f .hub/laravel.base
  docker_stack .hub/laravel.compose.json "$LV_HOW"
}

# Base prête, données de départ, comptes: dans le conteneur, une fois la pile démarrée (docker_stack). Rien ici n'arrête
# l'application: une migration en échec se dit, et la page montre l'erreur de Laravel.
lv_prepare() {
  local c r x
  [[ $LV_KIND == laravel ]] || return 0
  c=$(to 60 docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$LV_SVC" 2>/dev/null | head -1)
  [[ -n "$c" ]] || return 0
  step "Préparation de la base de données (migrations, données de départ)…"
  to 1200 docker exec -i -e "HUB_WAIT=$LV_WAIT" "$c" php <"$SIMDIR/laravel.php" >.hub/laravel.log 2>&1
  r=$(tail -n 1 .hub/laravel.log | jq -c 'select(type == "object")' 2>/dev/null)
  if [[ -z "$r" ]]; then say "Préparation de la base impossible : $(last .hub/laravel.log)"; to 30 docker exec "$c" touch /tmp/hub-ready >/dev/null 2>&1; return 0; fi
  x=$(jq -r '.error // empty' <<<"$r"); [[ -n "$x" ]] && say "Attention, $x"
  x=$(jq -r '[(.accounts // [])[0:6][] | "\(.email) / \(.pass)" + (if .role != "" then " (\(.role))" else "" end)] | join(" · ")' <<<"$r")
  [[ -n "$x" ]] && say "Comptes de démonstration : $x"
  return 0
}
