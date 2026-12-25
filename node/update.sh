#!/usr/bin/env bash
# Les scripts du hub sur cette machine: ce qui est installé, et leur mise à jour demandée par le hub avec SA clé restreinte
# (commande forcée, entry.sh). Aucun mot de passe et aucun droit d'administrateur: tout se passe dans ~/hub, avec le compte
# sans droits des agents, et seuls les fichiers des scripts (bin, scripts, mcp, browser, sim, VERSION) sont remplacés.
# Pour l'interdire sur cette machine: touch ~/hub/no-update (une mise à jour redemande alors un accès administrateur).
#
#   status [docker]     version, outils, Brains, propriétaires autorisés: une ligne « clé=valeur » chacun (docker: une VM Docker)
#   apply <version>     archive tar.gz (en base64) sur stdin; tout est vérifié avant de toucher au premier fichier
set -euo pipefail
export LC_ALL=C
HUB="${HUB_HOME:-$HOME/hub}"; BRAINS="${BRAINS_HOME:-$HOME/brains}"
have() { command -v "$1" >/dev/null 2>&1; }

case "${1:-}" in
  status)
    v=$(head -c 12 "$HUB/VERSION" 2>/dev/null || true); [[ "$v" =~ ^[0-9a-f]{12}$ ]] || v=none
    echo "version=$v"
    if [[ -e "$HUB/no-update" ]]; then echo update=no; else echo update=yes; fi
    echo "who=$(id -un)"; echo "os=$(uname -s)"; echo "home=$HOME"
    echo "owners=$(tr '\n' ' ' <"$HUB/owners.allow" 2>/dev/null || true)"
    for t in git jq curl node claude; do if have "$t"; then echo "$t=$("$t" --version 2>/dev/null | head -1 || true)"; else echo "$t=absent"; fi; done
    if [[ -d "$BRAINS/.git" ]]; then echo "brains=$(git -C "$BRAINS" rev-parse --short HEAD 2>/dev/null || echo none)"; else echo brains=none; fi
    if [[ "${2:-}" == docker ]]; then
      # « docker version » sans accès au démon échoue ET écrit une ligne vide: grep . en fait un « absent »
      echo "docker=$(docker version --format '{{.Server.Version}}' 2>/dev/null | grep . || echo absent)"
      echo "compose=$(docker compose version --short 2>/dev/null | grep . || echo absent)"
      if [[ -d /run/systemd/system ]]; then echo systemd=yes; else echo systemd=no; fi
      if systemctl is-enabled syshub-docker-reap.timer >/dev/null 2>&1; then echo timer=yes; else echo timer=no; fi
    fi ;;
  apply)
    want="${2:-}"; [[ "$want" =~ ^[0-9a-f]{12}$ ]] || { echo "version invalide" >&2; exit 64; }
    [[ ! -e "$HUB/no-update" ]] || { echo "mise à jour par le hub interdite sur cette machine (~/hub/no-update)" >&2; exit 77; }
    no() { echo "mise à jour refusée, rien n'a changé : $1" >&2; exit 65; }
    find "$HUB" -maxdepth 1 -name '.update.*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true      # restes d'une mise à jour coupée
    T=$(mktemp -d "$HUB/.update.XXXXXX"); trap 'rm -rf "$T"' EXIT
    head -c 12000000 >"$T/b64"
    # base64 -d (GNU, BusyBox, macOS récent) sinon -D (ancien macOS)
    base64 -d <"$T/b64" >"$T/a.tgz" 2>/dev/null || base64 -D <"$T/b64" >"$T/a.tgz" 2>/dev/null || no "archive illisible (base64)"
    tar -tzf "$T/a.tgz" >"$T/list" 2>/dev/null || no "archive incomplète"
    # des noms simples dans les dossiers des scripts, rien d'autre: ni chemin absolu, ni « .. », ni autre dossier de ~/hub
    while IFS= read -r f; do
      [[ "$f" == VERSION || "$f" =~ ^(bin|scripts|mcp|browser|sim)/([A-Za-z0-9][A-Za-z0-9._-]*)?$ ]] || no "fichier inattendu dans l'archive"
    done <"$T/list"
    mkdir "$T/x"; tar -xzf "$T/a.tgz" -C "$T/x" 2>/dev/null || no "archive illisible"
    [[ -z "$(find "$T/x" ! -type f ! -type d | head -1)" ]] || no "lien ou fichier spécial dans l'archive"
    [[ "$(cat "$T/x/VERSION" 2>/dev/null)" == "$want" ]] || no "ce n'est pas la version annoncée"
    for f in entry.sh run.sh health.sh update.sh; do [[ -s "$T/x/bin/$f" ]] || no "bin/$f manque"; done
    # un script coupé ou illisible ici couperait le hub de cette machine
    for f in "$T"/x/*/*.sh; do bash -n "$f" 2>/dev/null || no "$(basename "$f") est illisible"; done
    # chaque fichier est remplacé d'un coup (mv): un script en marche garde l'ancien jusqu'à sa fin. La porte d'entrée puis
    # la version en dernier: coupée au milieu, la mise à jour se refait
    put() {
      case "$1" in *.sh|mcp/*.mjs) chmod 755 "$T/x/$1" ;; *) chmod 644 "$T/x/$1" ;; esac
      mkdir -p "$HUB/$(dirname "$1")"; mv -f "$T/x/$1" "$HUB/$1"
    }
    (cd "$T/x" && find . -type f) | sed 's|^\./||' | sort >"$T/files"
    while IFS= read -r f; do case "$f" in VERSION|bin/entry.sh) ;; *) put "$f" ;; esac; done <"$T/files"
    put bin/entry.sh; put VERSION
    echo "$want" ;;
  *) echo "usage: update.sh status [docker] | apply <version>" >&2; exit 64 ;;
esac
