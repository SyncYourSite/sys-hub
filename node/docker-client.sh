#!/usr/bin/env bash
# Accès d'une machine de dev à la VM Docker partagée (les conteneurs des agents tournent là-bas, pas ici).
#   key     crée (si besoin) la clé SSH dédiée ~/.ssh/id_ed25519_hub_docker et affiche sa partie publique
#   config  stdin {"host","port","user","known_hosts":[…]}: bloc géré « Host syshub-docker » dans ~/.ssh/config,
#           empreinte de la VM dans ~/hub/docker/known_hosts (vérification stricte), ~/hub/docker/env lu par run.sh
#   status  docker présent ? VM joignable ? (JSON)
#   remove  retire l'accès (bloc, env, empreinte; la clé reste, inutile sans l'accord de la VM)
# Côté VM, cette clé ne peut lancer que « docker system dial-stdio » (aucun shell): elle sert à docker, à rien d'autre.
set -uo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; D="$HUB/docker"; mkdir -p "$D"
K="$HOME/.ssh/id_ed25519_hub_docker"; CFG="$HOME/.ssh/config"
BEGIN='# >>> sys-hub docker (géré par le hub, ne pas modifier) >>>'; END='# <<< sys-hub docker <<<'
die() { echo "$*" >&2; exit 1; }
to() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; else shift; "$@"; fi; }
strip_block() { [[ -f "$CFG" ]] || return 0; awk -v b="$BEGIN" -v e="$END" '$0==b{s=1;next} $0==e{s=0;next} !s' "$CFG" >"$CFG.tmp" && mv "$CFG.tmp" "$CFG"; chmod 600 "$CFG"; }

case "${1:-}" in
  key)
    mkdir -p "$HOME/.ssh"; chmod 700 "$HOME/.ssh"
    [[ -f "$K" ]] || ssh-keygen -q -t ed25519 -N "" -C "hub-docker-$(hostname -s 2>/dev/null || hostname)" -f "$K" || die "ssh-keygen impossible"
    cat "$K.pub" ;;
  config)
    j=$(head -c 20000)
    host=$(jq -r '.host // empty' <<<"$j"); port=$(jq -r '.port // 22' <<<"$j"); user=$(jq -r '.user // "agent"' <<<"$j")
    [[ "$host" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$ ]] || die "hôte invalide"
    [[ "$port" =~ ^[0-9]{1,5}$ && "$port" -ge 1 && "$port" -le 65535 ]] || die "port invalide"
    [[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "utilisateur invalide"
    : >"$D/known_hosts.tmp"
    while IFS= read -r l; do
      [[ ${#l} -le 1200 && "$l" =~ ^[][A-Za-z0-9.:,-]+\ (ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ssh-rsa)\ [A-Za-z0-9+/=]+$ ]] || die "empreinte invalide"
      printf '%s\n' "$l" >>"$D/known_hosts.tmp"
    done < <(jq -r '(.known_hosts // [])[]' <<<"$j")
    [[ -s "$D/known_hosts.tmp" ]] || die "empreinte de la VM manquante (confirme-la d'abord dans le hub)"
    mv "$D/known_hosts.tmp" "$D/known_hosts"; chmod 600 "$D/known_hosts"
    [[ -f "$K" ]] || die "clé absente: lance d'abord « key »"
    mkdir -p "$HOME/.ssh"; chmod 700 "$HOME/.ssh"; touch "$CFG"; strip_block
    # en tête du fichier: la première valeur trouvée gagne dans ssh_config. Pas de ControlPersist: la connexion maîtresse
    # gardée en arrière-plan retient la sortie d'erreur que docker attend, et la 1re commande restait bloquée.
    { printf '%s\n' "$BEGIN" "Host syshub-docker" "  HostName $host" "  Port $port" "  User $user" "  IdentityFile $K" "  IdentitiesOnly yes" \
        "  UserKnownHostsFile $D/known_hosts" "  StrictHostKeyChecking yes" "  BatchMode yes" "  ControlMaster no" "$END"; cat "$CFG"; } >"$CFG.tmp"
    mv "$CFG.tmp" "$CFG"; chmod 600 "$CFG"
    printf 'DOCKER_HOST=ssh://syshub-docker\nHUB_DOCKER_ADDR=%s\n' "$host" >"$D/env.tmp" && mv "$D/env.tmp" "$D/env"
    jq -nc --arg h "$host" '{ok:true, host:$h}' ;;
  status)
    cli=$(docker --version 2>/dev/null | sed 's/^Docker version //; s/,.*//'); cli=${cli:-absent}
    comp=$(docker compose version --short 2>/dev/null || echo absent)
    host=""; reach=none; server=""
    if [[ -f "$D/env" ]]; then
      host=$(sed -n 's/^HUB_DOCKER_ADDR=//p' "$D/env")
      if [[ "$cli" != absent ]]; then
        if server=$(to 20 docker --host ssh://syshub-docker version --format '{{.Server.Version}}' 2>"$D/status.err"); then reach=ok; else reach=ko; server=""; fi
      fi
    fi
    err=$(tail -c 300 "$D/status.err" 2>/dev/null | tr '\n' ' ')
    jq -nc --arg cli "$cli" --arg comp "$comp" --arg host "$host" --arg reach "$reach" --arg server "$server" --arg err "${err:-}" --argjson key "$([[ -f "$K" ]] && echo true || echo false)" \
      '{cli:$cli, compose:$comp, configured:($host != ""), host:$host, reach:$reach, server:$server, key:$key, error:(if $reach == "ko" then $err else null end)}' ;;
  remove)
    strip_block; rm -f "$D/env" "$D/known_hosts"
    jq -nc '{ok:true}' ;;
  *) die "commande inconnue" ;;
esac
