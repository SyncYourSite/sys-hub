#!/usr/bin/env bash
# Relais HTTP de la relecture: une requête du navigateur (JSON sur stdin: method, path, headers [[nom, valeur]…], body en
# base64) envoyée à l'application de la branche, réponse au format lu par le hub (parseRelay): en-têtes de curl, séparateur,
# corps en base64. Appelé par run.sh (aperçu sur 127.0.0.1 de la machine) et docker-host.sh (conteneur de la VM Docker,
# par son adresse sur le réseau Docker). Jamais directement par le hub: entry.sh ne connaît pas ce script.
set -uo pipefail
base="${1:-}"
[[ "$base" =~ ^http://[0-9]{1,3}(\.[0-9]{1,3}){3}:[1-9][0-9]{0,4}$ ]] || { echo "adresse invalide" >&2; exit 64; }
command -v curl >/dev/null 2>&1 || { echo "curl absent sur cette machine (nécessaire à l'aperçu)" >&2; exit 7; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
head -c 12000000 >"$tmp/req.json"
method=$(jq -r '.method // "GET"' "$tmp/req.json"); path=$(jq -r '.path // "/"' "$tmp/req.json")
[[ "$method" =~ ^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$ ]] || { echo "méthode refusée" >&2; exit 64; }
[[ "$path" =~ ^/[^[:space:][:cntrl:]]*$ && "$path" != //* ]] || { echo "chemin refusé" >&2; exit 64; }
H=()
while IFS= read -r -d '' x; do H+=(-H "$x"); done < <(jq -j '.headers[]? | select(type == "array" and ((.[0] | tostring) | test("^[A-Za-z0-9-]{1,64}$")) and ((.[1] | tostring) | test("^[^\\r\\n]{0,8000}$"))) | "\(.[0]): \(.[1])\u0000"' "$tmp/req.json")
args=(-sS --max-time 60 --max-filesize 40000000 -D "$tmp/h" -o "$tmp/b")
if [[ "$method" == HEAD ]]; then args+=(-I); else args+=(-X "$method"); fi
if [[ -n "$(jq -r '.body // empty' "$tmp/req.json")" ]]; then jq -r '.body' "$tmp/req.json" | base64 -d >"$tmp/in"; args+=(--data-binary "@$tmp/in"); fi
curl "${args[@]}" ${H[@]+"${H[@]}"} "$base$path" || { echo "application injoignable" >&2; exit 7; }
[[ -f "$tmp/b" ]] || : >"$tmp/b"
cat "$tmp/h"; printf '\n--SYSHUB-BODY--\n'; base64 <"$tmp/b"
