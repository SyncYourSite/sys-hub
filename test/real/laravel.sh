#!/usr/bin/env bash
# Real check of PHP and Laravel support, with real containers (CI job "laravel"; nothing here is faked but the outside world).
#   test/real/laravel.sh generated   no Docker file in the project: image built by the hub, MySQL next to it, debug mode
#   test/real/laravel.sh compose     the project's own docker-compose.yml (php artisan serve, a queue on the same image), debug mode
#   test/real/laravel.sh dockerfile  the project's own Dockerfile (Apache) with PostgreSQL, then a plain PHP site
#   test/real/laravel.sh machine     PHP and Composer installed on this machine without root (Debian or Ubuntu)
# Needs docker, jq, git, node and the network. Everything it creates is removed at the end.
set -euo pipefail
R=$(cd "$(dirname "$0")/../.." && pwd); T=$(mktemp -d "${TMPDIR:-/tmp}/hub-laravel.XXXXXX"); T=$(cd "$T" && pwd -P); mode="${1:-generated}"; pid=""
export HUB_HOME="$T/hub" HUB_BRAINS="$T/brains" HUB_DOCKER_ADDR=127.0.0.1 COMPOSE_PROGRESS=quiet
DOCKER_HOST="${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || echo unix:///var/run/docker.sock)}"; export DOCKER_HOST
end() { [[ -n "$pid" ]] && { kill -TERM "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }; rm -rf "$T"; }; trap end EXIT
die() {
  trap - ERR; set +e; { echo "FAILED: $1"; tail -n 40 "$T/out.log" "$T"/w-*/.hub/preview-docker.log "$T"/w-*/.hub/laravel.log 2>/dev/null
    docker ps -a; [[ -n "${W:-}" ]] && docker logs --tail 60 "$(web 2>/dev/null)" 2>&1; } >&2
  exit 1
}
ok() { echo "ok - $1"; }
mkdir -p "$HUB_HOME/bin" "$HUB_HOME/scripts"; cp "$R"/node/*.sh "$HUB_HOME/bin/"; cp "$R"/node/scripts/*.sh "$HUB_HOME/scripts/"; cp -R "$R/node/sim" "$HUB_HOME/sim"

if [[ $mode == machine ]]; then
  v=$("$HUB_HOME/bin/php.sh" install); [[ "$v" =~ ^8\. ]] || die "PHP version: $v"; ok "PHP $v installed without root"
  mkdir "$T/app"; echo '{"require":{"php":"^8.1","psr/log":"^3.0"}}' >"$T/app/composer.json"
  (cd "$T/app" && PATH="$HUB_HOME/php/bin:$PATH" && composer install --no-interaction -q && php -r 'require "vendor/autoload.php"; exit(interface_exists("Psr\\Log\\LoggerInterface") && extension_loaded("pdo_mysql") ? 0 : 1);') || die "composer install"
  ok "Composer installs a package"; touch "$HUB_HOME/no-php"; "$HUB_HOME/bin/php.sh" install 2>/dev/null && die "~/hub/no-php ignored"; ok "~/hub/no-php is respected"; exit 0
fi

# ── a Laravel project that talks to the outside world the way real ones do ──
project() {   # $1 = folder
  [[ -d "$T/skel" ]] || git clone -q --depth 1 https://github.com/laravel/laravel "$T/skel"
  cp -R "$T/skel" "$1"; rm -rf "$1/.git"; cd "$1"
  jq '.require["league/flysystem-aws-s3-v3"] = "^3.0"' composer.json >c.tmp && mv c.tmp composer.json
  cat >>routes/web.php <<'PHP'

Route::get('/hub-check', function () {
    $out = ['users' => App\Models\User::count(), 'env' => app()->environment(), 'db' => DB::connection()->getDriverName(), 'url' => config('app.url')];
    DB::table('jobs')->count(); dispatch(function () { Cache::forever('job', 'done'); }); $out['job'] = Cache::get('job');
    if (request('sims')) {
        Mail::raw('Bonjour de Laravel', fn ($m) => $m->to('client@exemple.test')->subject('Test du hub'));
        $d = Storage::disk('s3'); $d->put('photos/un.txt', 'contenu'); $d->copy('photos/un.txt', 'photos/deux.txt');
        $out['files'] = $d->files('photos'); $out['read'] = $d->get('photos/deux.txt'); $out['missing'] = $d->exists('photos/trois.txt'); $out['file_url'] = $d->url('photos/un.txt');
        $r = Http::withToken((string) env('MOLLIE_KEY'))->post('https://api.mollie.com/v2/payments', ['amount' => ['currency' => 'EUR', 'value' => '10.00'], 'description' => 'Essai', 'redirectUrl' => url('/')]);
        $out['mollie'] = $r->json('id'); $out['host'] = parse_url((string) $r->json('_links.checkout.href'), PHP_URL_PATH);
        $c = curl_init('https://api.mollie.com/v2/payments?limit=1'); curl_setopt($c, CURLOPT_RETURNTRANSFER, true); curl_setopt($c, CURLOPT_HTTPHEADER, ['Authorization: Bearer ' . env('MOLLIE_KEY')]); $out['curl'] = json_decode((string) curl_exec($c), true)['count'] ?? curl_error($c);
        $out['real'] = Http::get('https://getcomposer.org/versions')->ok();
    }
    return $out;
});
Route::get('/hub-error', fn () => throw new RuntimeException('Panne voulue'));
PHP
}
web() { jq -r '.docker.targets[0].container' "$W/.hub/preview.json"; }
launch() {   # $1 = name, $2 = debug settings (JSON) or nothing → W, URL
  W="$T/w-$1"; cd "$W"; export HUB_PROJECT="$1" HUB_BRANCH="check-$1" HUB_PREVIEW_APP="$1" HUB_DOCKER_OWNER="p_check$1" COMPOSE_PROJECT_NAME="hub-p_check$1"; unset HUB_DEBUG
  if [[ -n "${2:-}" ]]; then printf '%s' "$2" >"$T/debug.json"; export HUB_DEBUG="$T/debug.json"; fi
  bash "$HUB_HOME/scripts/preview.sh" >"$T/out.log" 2>&1 & pid=$!
  for _ in $(seq 1 600); do
    jq -e '.ready == true' .hub/preview.json >/dev/null 2>&1 && break; kill -0 "$pid" 2>/dev/null || die "the launch stopped"; sleep 1
  done
  URL=$(jq -r '.url // empty' .hub/preview.json); [[ -n "$URL" ]] || die "not ready"; jq -r '.how' .hub/preview.json
  for _ in $(seq 1 60); do curl -fsS -o /dev/null -m 10 "$URL/" 2>/dev/null && break; sleep 1; done
  curl -fsS -o /dev/null -m 20 "$URL/" || die "the home page does not answer"; ok "$1: home page"
}
stop() {
  kill -TERM "$pid"; wait "$pid" || true; pid=""
  [[ -z "$(docker ps -aq --filter "label=syshub.owner=p_check$1")$(docker network ls -q --filter "label=com.docker.compose.project=hub-p_check$1")$(docker volume ls -q --filter "label=com.docker.compose.project=hub-p_check$1")" ]] || die "$1: something is left behind"
  ok "$1: containers, networks and volumes removed"
}
get() { curl -sS -m 40 "$URL$1"; }
debug_json() { (cd "$R" && node --disable-warning=ExperimentalWarning -e 'import("./src/sims.ts").then((m) => process.stdout.write(JSON.stringify(m.debugPayload(m.SIM_IDS, [], "", "seed"))))'); }
check() {   # $1 = name, $2 = database, $3 = sims
  local j
  j=$(get "/hub-check${3:+?sims=1}"); echo "$j" | cut -c1-600
  jq -e --arg db "$2" --arg u "$URL" '.db == $db and .url == $u and .users >= 1' <<<"$j" >/dev/null || die "$1: database, address or seed data"
  grep -q 'test@example.com / password' "$T/out.log" || die "$1: demo account not found"; ok "$1: database ready, seed data, demo account"
  for _ in $(seq 1 30); do [[ "$(get /hub-check | jq -r '.job')" == done ]] && break; sleep 1; done; [[ "$(get /hub-check | jq -r '.job')" == done ]] || die "$1: the queue does not run"; ok "$1: queue"
  curl -fsS -o /dev/null "$URL$(get / | grep -oE '/build/assets/[^"]+\.css' | head -1)" || die "$1: front-end files"; ok "$1: front-end files (Vite)"
  [[ -z "${3:-}" ]] && return 0
  jq -e '.files == ["photos/deux.txt", "photos/un.txt"] and .read == "contenu" and .missing == false and ((.mollie // "") | startswith("tr_")) and .curl == 1 and .real == true' <<<"$j" >/dev/null || die "$1: simulators"
  [[ "$(curl -fsS "$(jq -r .file_url <<<"$j")")" == contenu ]] || die "$1: public address of a file"
  docker exec "$(docker ps -q --filter "label=syshub.owner=p_check$1" --filter label=com.docker.compose.service=hub-sim)" node -e 'fetch("http://127.0.0.1:8027/_box?after=0").then((r) => r.text()).then(console.log)' >"$T/box.json"
  jq -e '([.items[] | select(.kind == "mail" and .subject == "Test du hub" and (.to | test("client@exemple.test")))] | length) == 1' "$T/box.json" >/dev/null || { cat "$T/box.json"; die "$1: mailbox"; }
  ok "$1: e-mail, files and Mollie went to the simulators, a real site is still reached"
  # grep reads to the end: with -q it stops early, "docker logs" is cut and pipefail calls that a failure
  get /hub-error >/dev/null; sleep 1; docker logs "$(web)" 2>&1 | grep 'Panne voulue' >/dev/null || die "$1: errors are not in the container's log"; ok "$1: errors in the container's log"
}

case "$mode" in
  generated)
    project "$T/w-gen"; sed -i.bak -e 's/^DB_CONNECTION=.*/DB_CONNECTION=mysql/' -e 's/^FILESYSTEM_DISK=.*/FILESYSTEM_DISK=s3/' .env.example; rm -f .env.example.bak
    launch gen "$(debug_json)"; check gen mysql sims; stop gen ;;
  compose)
    project "$T/w-comp"
    cat >Dockerfile <<'D'
FROM node:22-bookworm-slim AS front
WORKDIR /b
COPY . .
RUN npm install --no-audit --no-fund && npm run build
FROM php:8.4-cli
RUN apt-get update -qq && apt-get install -y -qq unzip git && docker-php-ext-install pdo_mysql
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
WORKDIR /srv/app
COPY . .
COPY --from=front /b/public/build public/build
RUN composer install --no-interaction --no-progress
EXPOSE 8000
D
    cat >docker-compose.yml <<'Y'
services:
  mysql:
    image: mysql:8.4
    ports: ["3306:3306"]
    environment: { MYSQL_DATABASE: "${DB_DATABASE}", MYSQL_USER: "${DB_USERNAME}", MYSQL_PASSWORD: "${DB_PASSWORD}", MYSQL_ROOT_PASSWORD: "${DB_PASSWORD}" }
    healthcheck: { test: ["CMD-SHELL", "mysqladmin ping -h 127.0.0.1 -p$$MYSQL_ROOT_PASSWORD --silent"], interval: 3s, retries: 60 }
  app:
    build: .
    image: my-app:latest
    container_name: my-app
    env_file: .env
    ports: ["8000:8000"]
    volumes: ["./storage:/srv/app/storage"]
    depends_on: { mysql: { condition: service_healthy } }
    command: sh -c "php artisan migrate --force && php artisan serve --host=0.0.0.0 --port=8000"
  queue:
    image: my-app:latest
    env_file: .env
    depends_on: { app: { condition: service_started }, mysql: { condition: service_healthy } }
    command: sh -c "sleep 15; php artisan queue:work --sleep=1"
Y
    launch comp "$(debug_json)"; check comp mysql sims; stop comp
    docker image inspect my-app:latest >/dev/null 2>&1 && die "the project's image name was taken on the shared machine"; ok "comp: no fixed image name" ;;
  dockerfile)
    project "$T/w-dock"; sed -i.bak -e 's/^DB_CONNECTION=.*/DB_CONNECTION=pgsql/' -e 's/^QUEUE_CONNECTION=.*/QUEUE_CONNECTION=sync/' .env.example; rm -f .env.example.bak
    # a .env in Git, with a real server and a live key: neither may be used
    { cat .env.example; echo 'DB_HOST=db.production.example.com'; echo 'PAY_KEY=live_abcdefghijklmnopqrstuvwxyz012345'; } >.env
    cat >Dockerfile <<'D'
FROM node:22-bookworm-slim AS front
WORKDIR /b
COPY . .
RUN npm install --no-audit --no-fund && npm run build
FROM php:8.4-apache
RUN apt-get update -qq && apt-get install -y -qq unzip git libpq-dev && docker-php-ext-install pdo_pgsql && a2enmod rewrite && sed -ri 's!/var/www/html!/var/www/html/public!g' /etc/apache2/sites-available/*.conf
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
COPY --chown=www-data:www-data . .
COPY --from=front /b/public/build public/build
RUN composer install --no-interaction --no-progress && chown -R www-data:www-data storage bootstrap/cache
D
    launch dock; check dock pgsql
    docker exec "$(web)" sh -c '! grep -rqE "production.example.com|live_abc" /var/www/html/.env' || die "the project's own .env reached the container"; ok "dock: nothing of the committed .env"
    stop dock
    mkdir -p "$T/w-site/inc"; echo '<?php echo "Bonjour ", PHP_VERSION;' >"$T/w-site/index.php"; echo '{"require":{"php":"^8.2"}}' >"$T/w-site/composer.json"
    launch site; [[ "$(get /)" == "Bonjour 8.4"* ]] || die "plain PHP site: $(get /)"; ok "site: plain PHP"; stop site ;;
  *) echo "usage: $0 generated|compose|dockerfile|machine" >&2; exit 64 ;;
esac
