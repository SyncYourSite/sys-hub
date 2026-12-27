#!/usr/bin/env bash
# PHP et Laravel sur une machine d'agents. Deux usages:
#  - lu par run.sh, health.sh et laravel.sh (« . php.sh »): reconnaître un projet PHP, choisir sa version, ses extensions;
#  - lancé par le hub (commande forcée « php-install »): PHP et Composer pour les agents, SANS mot de passe ni droits
#    d'administrateur. Les paquets officiels de la distribution (Debian, Ubuntu) sont téléchargés et vérifiés par apt (signature
#    du dépôt), puis dépaquetés dans ~/hub/php au lieu d'être installés: le système n'est pas touché. Composer vient de son
#    site, à une version fixe dont l'empreinte est vérifiée. Un PHP déjà installé sur la machine garde la priorité (PATH).
#    Pour l'interdire sur cette machine: touch ~/hub/no-php
PHP_HOME="${HUB_HOME:-$HOME/hub}/php"
COMPOSER_V=2.11.4; COMPOSER_SHA=564e8ef1c09f08d3e3244b652e61379ee5153a8ea014debce0490ac9f81ec8de

# Où est l'application PHP d'un dépôt: « laravel<TAB>dossier » ou « php<TAB>dossier » (« . »: la racine), rien sinon. Laravel:
# un fichier artisan à côté d'un composer.json qui demande laravel/framework, à la racine ou deux dossiers plus bas.
# PHP simple: un index.php à la racine ou dans public/.
php_where() {
  local d="$1" f x
  for f in "$d"/artisan "$d"/*/artisan "$d"/*/*/artisan; do
    [[ -f "$f" ]] || continue; x=$(dirname "$f"); case "/${x#"$d"}/" in */vendor/*|*/node_modules/*) continue ;; esac
    jq -e '(.require // {}) | has("laravel/framework")' "$x/composer.json" >/dev/null 2>&1 || continue
    x="${x#"$d"}"; x="${x#/}"; printf 'laravel\t%s\n' "${x:-.}"; return 0
  done
  [[ -f "$d/public/index.php" || -f "$d/index.php" ]] && printf 'php\t.\n'
  return 0
}

# Version de PHP d'un projet: celle qui respecte le plus de contraintes de composer.json et composer.lock (à égalité, la
# première de la liste: la plus répandue avant la plus récente). config.platform.php l'emporte. Rien si le projet refuse PHP 8.
PHP_PICK='
  def nums: ltrimstr("v") | sub("[-@+].*$"; "") | split(".") | map(select(test("^[0-9]+$")) | tonumber);
  def p3: (. + [0, 0, 0])[0:3];
  def one($m): [8, $m, 99] as $hi | [8, $m, 0] as $lo |
    if . == "" or . == "*" then true
    elif startswith("^") then (.[1:] | nums) as $n | $n[0] == 8 and $hi >= ($n | p3)
    elif startswith("~") then (.[1:] | nums) as $n | $n[0] == 8 and $hi >= ($n | p3) and (($n | length) < 3 or $n[1] == $m)
    elif startswith(">=") then $hi >= (.[2:] | nums | p3)
    elif startswith("<=") then (.[2:] | nums) as $n | if ($n | length) < 3 then [8, $m] <= (($n + [99])[0:2]) else $lo <= $n end
    elif startswith("!=") or startswith("<>") then true
    elif startswith(">") then $hi > (.[1:] | nums | p3)
    elif startswith("<") then $lo < (.[1:] | nums | p3)
    else (sub("^=+"; "") | nums) as $n | $n[0] == 8 and (($n | length) < 2 or $n[1] == $m) end;
  def sat($m): gsub("(?<o>[<>=!^~])\\s+"; .o) | gsub("(?<a>[0-9.]+)\\s+-\\s+(?<b>[0-9.]+)"; ">=\(.a) <=\(.b)") | gsub("\\|+"; "|") | split("|")
    | any(.[]; gsub("[, ]+"; " ") | ltrimstr(" ") | rtrimstr(" ") | split(" ") | all(.[]; one($m)));
  (.[0] // {}) as $c | (.[1] // {}) as $l | ($c.config.platform.php // "" | tostring) as $fix
  | if ($fix | test("^8\\.[0-9]")) then $fix | capture("^(?<v>8\\.[0-9]+)").v
    else ([$c.require.php] + [($l.packages // [])[], ($l["packages-dev"] // [])[] | .require.php?] | map(select(type == "string"))) as $all
      | [[4, 3, 5, 2, 1, 0][] | . as $m | {m: $m, n: ([$all[] | select(sat($m))] | length)}] as $r
      | if ($c.require.php | type) == "string" and ([$r[] | .m as $m | $c.require.php | sat($m)] | any | not) then empty
        else ($r | (map(.n) | max) as $top | map(select(.n == $top))[0].m) | "8.\(.)" end end'
php_version() {   # $1 = dossier de l'application
  local c='{}' l='{}'
  [[ -f "$1/composer.json" ]] && c=$(cat "$1/composer.json"); [[ -f "$1/composer.lock" ]] && l=$(cat "$1/composer.lock")
  printf '%s\n%s\n' "$c" "$l" | jq -rs "$PHP_PICK" 2>/dev/null
}
# Extensions demandées par le projet et ses paquets, celles que l'image officielle de PHP n'a pas déjà
php_exts() {
  local f
  for f in "$1/composer.json" "$1/composer.lock"; do [[ -f "$f" ]] && cat "$f"; done 2>/dev/null | jq -rs '
    [ .[] | (.require // {}), ((.packages // [])[] | .require // {}) | if type == "object" then keys[] else empty end | select(startswith("ext-")) | .[4:] | ascii_downcase ] | unique
    | map(select(. as $x | ["bcmath","bz2","calendar","exif","gettext","gmp","gd","igbinary","imagick","imap","intl","ldap","memcached","mongodb","mysqli","pcntl","pdo_mysql","pdo_pgsql","pgsql","redis","soap","sockets","xsl","zip"] | index($x)))
    | .[]' 2>/dev/null
}
# Un clone de cette machine contient-il du PHP? (health.sh: « laravel », « php » ou rien)
php_stack() { php_where "$1" | cut -f1; }

# Ce qu'un agent doit savoir d'un projet PHP (ajouté à sa consigne par run.sh). $1 dépôt, $2 dossier, $3 laravel|php, $4 sous-dossier
php_brief() {
  local have want at=""; have=$(php -r 'echo PHP_VERSION;' 2>/dev/null) || have=""; want=$(php_version "$2/$4") || want=""; [[ "$4" == . ]] || at=" (dossier $4)"
  printf '\n## Projet %s : %s%s\n' "$([[ "$3" == laravel ]] && echo Laravel || echo PHP)" "$1" "$at"
  if [[ -n "$have" ]] && command -v composer >/dev/null 2>&1; then
    printf -- '- PHP %s et Composer sont installés sur cette machine%s.\n' "$have" "${want:+ ; le projet vise PHP $want}"
    [[ -n "$want" && "$(printf '%s\n' "$want" "${have%.*}" | sort -V | head -1)" != "$want" ]] && printf -- "- Cette version est plus ancienne : si Composer refuse, lance-le dans Docker (image composer:2) ou avec --ignore-platform-req=php.\n"
  else printf -- "- PHP ou Composer manque encore sur cette machine : utilise Docker (images php:%s-cli et composer:2). N'essaie pas d'installer PHP toi-même.\n" "${want:-8.4}"; fi
  printf -- "- vendor/ et node_modules/ ne sont pas dans Git : commence par \`composer install\`. Ne commite jamais vendor/, .env, ni une clé.\n"
  printf -- "- Pas besoin de script npm « demo » ni de Dockerfile pour la relecture : le hub sait lancer ce projet.\n"
  [[ "$3" == laravel ]] || return 0
  cat <<'NOTE'
- Pas de .env ? Copie `.env.example`, puis `php artisan key:generate`. Pour une base sans serveur : `DB_CONNECTION=sqlite`, `touch database/database.sqlite`, `php artisan migrate --seed`. Jamais une vraie base.
- Une variable que l'application exige pour démarrer doit être dans `.env.example`, avec une valeur de test : la relecture part de ce fichier. Jamais une vraie clé.
- Teste avec `php artisan test` ; si le front change, `npm install` puis `npm run build` doit passer.
- La relecture et le mode debug lancent l'application sur une base neuve : `migrate`, puis `db:seed`. Tout changement de la base passe donc par une migration, et ce qu'il faut pour essayer ta fonction (données, un compte par rôle) par les seeders.
NOTE
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
# ───────────── php-install (commande du hub) ─────────────
set -uo pipefail
export LC_ALL=C
[[ "${1:-}" == install ]] || { echo "usage: php.sh install" >&2; exit 64; }
no() { rm -rf "${T:-}" 2>/dev/null; rmdir "$PHP_HOME/.lock" 2>/dev/null; echo "PHP pas installé : $1" >&2; exit "${2:-1}"; }
mkdir -p "$PHP_HOME"
[[ ! -e "${HUB_HOME:-$HOME/hub}/no-php" ]] || no "interdit sur cette machine (~/hub/no-php)" 77
for x in apt-get apt-cache dpkg-deb curl; do command -v "$x" >/dev/null 2>&1 || no "$x manque (installation automatique seulement sur Debian et Ubuntu)" 69; done
# le PHP de ces distributions lit les fuseaux horaires du système, et plante au démarrage sans eux
[[ -e /usr/share/zoneinfo/UTC ]] || no "les fuseaux horaires manquent sur cette machine (paquet tzdata)" 69
[[ "$(df -Pk "$PHP_HOME" | awk 'NR==2{print $4}')" -gt 600000 ]] || no "moins de 600 Mo libres sur le disque" 75
find "$PHP_HOME" -maxdepth 1 \( -name '.lock' -o -name '.new.*' \) -mmin +20 -exec rm -rf {} + 2>/dev/null      # restes d'une installation coupée
mkdir "$PHP_HOME/.lock" 2>/dev/null || { echo "PHP pas installé : une installation est déjà en cours" >&2; exit 75; }
T=$(mktemp -d "$PHP_HOME/.new.XXXXXX") || no "dossier impossible à créer"
trap 'rm -rf "$T"; rmdir "$PHP_HOME/.lock" 2>/dev/null' EXIT
last() { grep -vE '^(W:|N:|$)' "$T/log" | tail -n 2 | tr '\n' ' ' | cut -c1-300; }
mkdir -p "$T/lists/partial" "$T/cache/archives/partial" "$T/debs" "$T/v/ini"
# listes et cache à lui (rien de /var); les dépôts, leurs clés et les paquets déjà installés sont ceux du système
O=(-o "Dir::State::Lists=$T/lists" -o "Dir::Cache=$T/cache" -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= -o Debug::NoLocking=1 -o APT::Sandbox::User= -o Acquire::Languages=none -o Acquire::Retries=2)
apt-get "${O[@]}" -qq update >"$T/log" 2>&1 || no "liste des paquets illisible : $(last)"
v=$(apt-cache "${O[@]}" search --names-only '^php8\.[0-9]+-cli$' 2>/dev/null | sed -n 's/^php\(8\.[0-9]*\)-cli .*/\1/p' | sort -V | tail -1)
[[ "$v" =~ ^8\.[0-9]+$ ]] || no "la distribution de cette machine n'a pas PHP 8" 69
want=("php$v-cli"); for x in curl mbstring xml zip intl gd mysql pgsql sqlite3 bcmath; do want+=("php$v-$x"); done
# ce qu'apt installerait en plus de ce que le système a déjà (simulation, sans droits)
apt-get "${O[@]}" -s install --no-install-recommends "${want[@]}" 2>"$T/log" | sed -n 's/^Inst \([^ ]*\) .*(\([^ ]*\) .*/\1=\2/p' >"$T/pkgs"
[[ -s "$T/pkgs" ]] || no "paquets de PHP $v introuvables : $(last)"
(cd "$T/debs" && xargs apt-get "${O[@]}" -qq download <"$T/pkgs") >"$T/log" 2>&1 || no "téléchargement impossible : $(last)"
for d in "$T"/debs/*.deb; do dpkg-deb -x "$d" "$T/v" 2>"$T/log" || no "paquet illisible : $(basename "$d")"; done
curl -fsSL --retry 2 --max-time 120 -o "$T/v/composer.phar" "https://getcomposer.org/download/$COMPOSER_V/composer.phar" 2>"$T/log" || no "Composer introuvable : $(last)"
[[ "$(sha256sum "$T/v/composer.phar" | cut -d' ' -f1)" == "$COMPOSER_SHA" ]] || no "Composer : l'empreinte du fichier n'est pas la bonne"
id="$v-$(date +%Y%m%d%H%M%S)"; D="$PHP_HOME/$id"
e=$(cd "$T/v" && ls -d usr/lib/php/2* 2>/dev/null | head -1); [[ -n "$e" ]] || no "extensions de PHP introuvables"
printf 'extension_dir=%s\nmemory_limit=1G\n' "$D/$e" >"$T/v/ini/00-hub.ini"
while IFS= read -r f; do
  p=$(sed -n 's/^; *priority=\([0-9]\{1,3\}\).*/\1/p' "$f" | head -1); cp "$f" "$T/v/ini/${p:-20}-$(basename "$f")"
done < <(find "$T/v/usr/share" -path "*/php$v-*" -name '*.ini' ! -name 'php.ini*')
libs=$(cd "$T/v" && find usr/lib lib -maxdepth 1 -name '*-linux-gnu*' -type d 2>/dev/null | sed "s|^|$D/|" | tr '\n' ':')
mkdir -p "$T/v/bin"
cat >"$T/v/bin/php" <<PHP
#!/bin/sh
LD_LIBRARY_PATH="${libs}\${LD_LIBRARY_PATH:-}"; PHP_INI_SCAN_DIR="$D/ini"; export LD_LIBRARY_PATH PHP_INI_SCAN_DIR
exec "$D/usr/bin/php$v" "\$@"
PHP
printf '#!/bin/sh\nexec "%s/bin/php" "%s/composer.phar" "$@"\n' "$D" "$D" >"$T/v/bin/composer"
chmod 755 "$T/v/bin/php" "$T/v/bin/composer"; mv "$T/v" "$D" || no "déplacement impossible"
# il doit vraiment tourner ici, avec ses extensions, avant de servir
got=$("$D/bin/php" -r 'foreach (["mbstring","curl","dom","intl","zip","pdo_mysql","pdo_sqlite","openssl","tokenizer"] as $x) if (!extension_loaded($x)) { echo "sans $x"; exit(1); } date("c"); echo PHP_VERSION;' 2>&1) \
  || { rm -rf "$D"; no "il ne démarre pas : $(tr '\n' ' ' <<<"$got" | cut -c1-200)"; }
"$D/bin/composer" --version >"$T/log" 2>&1 || { rm -rf "$D"; no "Composer ne démarre pas : $(last)"; }
ln -sfn "$id/bin" "$PHP_HOME/bin"                           # un agent au travail garde l'ancienne version jusqu'au prochain ménage
find "$PHP_HOME" -mindepth 1 -maxdepth 1 -type d -name '8.*' ! -name "$id" -mtime +2 -exec rm -rf {} + 2>/dev/null
echo "$got"
