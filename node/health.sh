#!/usr/bin/env bash
# État de santé du nœud, en JSON. Sans argument: aucun appel à l'API Anthropic.
# Avec "deep": un claude -p minimal pour prouver que le login marche (consomme un peu d'usage).
set -uo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; WORK="${WORK_HOME:-$HOME/work}"; BRAINS="${BRAINS_HOME:-$HOME/brains}"
mode="${1:-}"
to() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; else shift; "$@"; fi; }

ver=$(claude --version 2>/dev/null | head -1); ver=${ver:-absent}
# mode auto des agents: ces scripts savent le lancer; il faut aussi un Claude Code assez récent (vérifie ses commandes côté
# serveur, encore admis après février 2027)
auto=false
if [[ "$ver" =~ ^([0-9]{1,6})\.([0-9]{1,6})\.([0-9]{1,6})([^0-9]|$) ]]; then
  a=$((10#${BASH_REMATCH[1]})); b=$((10#${BASH_REMATCH[2]})); c=$((10#${BASH_REMATCH[3]}))
  if (( a > 2 || (a == 2 && (b > 1 || (b == 1 && c >= 345))) )); then auto=true; fi
fi
jqv=$(jq --version 2>/dev/null); gitv=$(git --version 2>/dev/null | awk '{print $3}')
disk=$(df -Pk "$WORK" 2>/dev/null | awk 'NR==2{printf "%.1f", $4/1048576}')
load=$(uptime | sed 's/.*load averages*: //' | awk '{gsub(",", ""); print $1}')   # Linux: "0.5, 0.6" / macOS: "0.5 0.6"
brains=$(git -C "$BRAINS" rev-parse --short HEAD 2>/dev/null || echo none)

mcp_hash=$(jq -r '.hash // "none"' "$HUB/mcp-state/state.json" 2>/dev/null || echo none)
node_v=$(node --version 2>/dev/null || echo absent)
npm_v=$(npm --version 2>/dev/null || echo absent)
os=$( (. /etc/os-release 2>/dev/null && echo "${PRETTY_NAME:-}") ); [[ -z "$os" ]] && os=$(sw_vers -productVersion 2>/dev/null | sed 's/^/macOS /'); os=${os:-inconnu}
arch=$(uname -m 2>/dev/null || echo ?)
virt=machine; dv=$(systemd-detect-virt 2>/dev/null || true)
if [[ -f /.dockerenv || -f /run/.containerenv || "$dv" =~ ^(docker|podman)$ ]]; then virt=conteneur
elif [[ "$dv" =~ ^(lxc|lxc-libvirt|systemd-nspawn|openvz)$ ]]; then virt=systeme
elif [[ -n "$dv" && "$dv" != none ]]; then virt=vm; fi
hostv=""; case "$(uname -r 2>/dev/null)" in *orbstack*) hostv=OrbStack ;; *microsoft*|*WSL*) hostv=WSL ;; esac
cpus=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 0)
mem=$(awk '/MemTotal/{printf "%.1f", $2/1048576}' /proc/meminfo 2>/dev/null); [[ -z "$mem" ]] && mem=$(sysctl -n hw.memsize 2>/dev/null | awk '{printf "%.1f", $1/1073741824}'); mem=${mem:-0}
wts=$(ls -1 "$WORK/.wt" 2>/dev/null | wc -l | tr -d ' ')
wt_list=$(ls -1 "$WORK/.wt" 2>/dev/null | grep -E '^[A-Za-z0-9_-]{8,64}$' | head -500 | jq -R . | jq -sc . 2>/dev/null); wt_list=${wt_list:-[]}

# PHP et Composer (projets PHP, Laravel): ceux de la machine, ou ceux que le hub y a mis (php.sh)
if [[ -f "$HUB/bin/php.sh" ]]; then . "$HUB/bin/php.sh"; else php_stack() { :; }; fi
php_v=$(to 10 php -r 'echo PHP_VERSION;' 2>/dev/null); [[ "$php_v" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] && php_v=${BASH_REMATCH[0]} || php_v=absent
comp_v=$(to 20 composer --version --no-ansi 2>/dev/null </dev/null | sed -n 's/^Composer version \([0-9.]*\).*/\1/p' | head -1); comp_v=${comp_v:-absent}

repos='{}'; bases='{}'; stacks='{}'
for d in "$WORK"/*/; do
  # un clone, comme pour repo.sh: son .git est un vrai dossier. Un espace de travail d'un autre dépôt (« git worktree add
  # ../x » fait à la main: un fichier .git) ou un .git en lien n'est pas un projet: il ne s'affiche pas dans le hub
  [[ -d "$d/.git" && ! -L "${d%/}/.git" ]] || continue
  n=$(basename "$d")
  st=$(php_stack "${d%/}"); [[ -n "$st" ]] && stacks=$(jq -c --arg n "$n" --arg s "$st" '.[$n]=$s' <<<"$stacks")
  # une seule lecture d'origin: l'accès au dépôt, et sa branche par défaut (« ref: refs/heads/dev<TAB>HEAD »)
  if o=$(to 10 git -C "$d" ls-remote --symref origin HEAD 2>/dev/null); then s=ok; else s=ko; o=''; fi
  repos=$(jq -c --arg n "$n" --arg s "$s" '.[$n]=$s' <<<"$repos")
  b=''; while IFS= read -r l; do [[ "$l" == "ref: refs/heads/"*$'\t'HEAD ]] && { b=${l#ref: refs/heads/}; b=${b%$'\t'HEAD}; break; }; done <<<"$o"
  if [[ -z "$b" ]]; then b=$(git -C "$d" symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true); b=${b#origin/}; fi
  [[ "$b" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$ && "$b" != *..* && "$b" != HEAD ]] && bases=$(jq -c --arg n "$n" --arg b "$b" '.[$n]=$b' <<<"$bases")
done

# un projet PHP ici, et PHP ou Composer absents (ou ceux du hub vieux de plus d'un mois): le hub les installe, sans mot de
# passe (commande « php-install »). Debian et Ubuntu seulement; interdit par ~/hub/no-php
php_want=false
if [[ "$stacks" != '{}' && ! -e "$HUB/no-php" ]] && command -v apt-get >/dev/null 2>&1 && command -v dpkg-deb >/dev/null 2>&1; then
  if [[ "$php_v" == absent || "$comp_v" == absent ]]; then php_want=true
  elif [[ "$(command -v php)" == "$HUB/php/"* && -n "$(find "$HUB/php/bin" -maxdepth 0 -mtime +30 2>/dev/null)" ]]; then php_want=true; fi
fi

# identité Git des commits (celle que run.sh donnera aux agents): « Nom <adresse> », vide si elle manque
gn=${GIT_AUTHOR_NAME:-$(git -C / config --get user.name 2>/dev/null)}; ge=${GIT_AUTHOR_EMAIL:-$(git -C / config --get user.email 2>/dev/null)}
gid=''; [[ -n "$gn" && -n "$ge" ]] && gid="$gn <$ge>"

# connexion du compte Claude: lecture locale (claude auth status), sans appel facturé. Le faux claude n'en a pas.
auth='{}'
if [[ "$ver" != absent && "$ver" != *lab-stub* ]]; then
  a=$(to 15 claude auth status 2>/dev/null) || true
  auth=$(jq -c '{loggedIn:(.loggedIn == true), method:(.authMethod // "none"), plan:(.subscriptionType // null)}' <<<"$a" 2>/dev/null) || auth='{}'
  [[ -n "$auth" ]] || auth='{}'
fi

# scripts du hub installés ici, et si le hub peut les remplacer lui-même (update.sh, interdit par ~/hub/no-update)
sv=$(head -c 12 "$HUB/VERSION" 2>/dev/null || true); [[ "$sv" =~ ^[0-9a-f]{12}$ ]] || sv=''
upd=true; [[ -e "$HUB/no-update" ]] && upd=false

# accès à une VM Docker (docker-client.sh): l'adresse de cette VM, vide si cette machine ne peut pas y lancer de conteneurs
dkr=''; command -v docker >/dev/null 2>&1 && grep -qsx 'DOCKER_HOST=ssh://syshub-docker' "$HUB/docker/env" && dkr=$(sed -n 's/^HUB_DOCKER_ADDR=\([A-Za-z0-9.-]\{1,253\}\)$/\1/p' "$HUB/docker/env" | head -1)

login=unknown
if [[ "$mode" == deep ]]; then
  if to 90 claude -p "réponds ok" --output-format json >/dev/null 2>&1; then login=ok; else login=ko; fi
fi

jq -nc --arg claude "$ver" --arg jq "${jqv:-absent}" --arg git "${gitv:-absent}" \
  --arg disk "${disk:-0}" --arg load "${load:-0}" --arg brains "$brains" --arg login "$login" \
  --arg mcp "$mcp_hash" --arg nodev "$node_v" --argjson repos "$repos" --argjson bases "$bases" \
  --arg npmv "$npm_v" --arg os "$os" --arg arch "$arch" --arg virt "$virt" --arg hostv "$hostv" --argjson wtl "$wt_list" --argjson auth "$auth" --arg gid "${gid:0:200}" --arg cpus "${cpus:-0}" --arg mem "$mem" --arg wts "${wts:-0}" --argjson automode "$auto" --arg sv "$sv" --argjson upd "$upd" \
  --arg phpv "$php_v" --arg compv "$comp_v" --argjson stacks "$stacks" --argjson phpw "$php_want" --arg dkr "$dkr" \
  '{claude_version:$claude, jq:$jq, git:$git, disk_free_gb:($disk|tonumber), load:($load|tonumber? // 0),
    brains_commit:$brains, claude_login:$login, mcp_hash:$mcp, node:$nodev, repos:$repos, bases:$bases,
    npm:$npmv, os:$os, arch:$arch, virt:$virt, host:$hostv, cpus:($cpus|tonumber? // 0), mem_gb:($mem|tonumber? // 0), workspaces:($wts|tonumber? // 0), wt_ids:$wtl, claude_auth:$auth, git_ident:$gid, auto_mode:$automode, scripts:$sv, self_update:$upd,
    php:$phpv, composer:$compv, stacks:$stacks, php_want:$phpw, docker_addr:$dkr}'
