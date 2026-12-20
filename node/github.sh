#!/usr/bin/env bash
# Compte GitHub de cette machine, piloté depuis l'interface du hub (comme la connexion de claude).
# Outil: gh, le client officiel de GitHub (installé ici sans droits root si absent). Le jeton reste sur la machine
# (~/.config/gh de l'utilisateur agent): le hub ne le voit jamais et ne le stocke pas. Une fois connecté, git utilise
# ce compte pour https://github.com (gh auth setup-git), le compte est ajouté aux propriétaires autorisés pour « clone »,
# et il devient l'identité Git des commits (user.name, user.email « noreply ») si la machine n'en a pas.
set -euo pipefail
HUB="${HUB_HOME:-$HOME/hub}"
VER="${HUB_GH_VERSION:-2.106.1}"; DIR="$HUB/gh"
export GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 GH_SPINNER_DISABLED=1 NO_COLOR=1 GIT_TERMINAL_PROMPT=0
ghbin() { if [[ -x "$DIR/bin/gh" ]]; then echo "$DIR/bin/gh"; else command -v gh 2>/dev/null || true; fi; }
need() { [[ -n "$(ghbin)" ]] || { echo "gh n'est pas installé sur cette machine" >&2; exit 4; }; }
gh_() { "$(ghbin)" "$@"; }
logged() { gh_ auth status --hostname github.com >/dev/null 2>&1; }
whoami_() { gh_ api user --jq .login 2>/dev/null | tr -cd 'A-Za-z0-9-' | head -c 39; }
# Identité Git de l'utilisateur agent (auteur des commits des agents et du hub), si elle manque: le compte GitHub, avec
# son adresse « noreply » de GitHub (id+login@users.noreply.github.com: les commits sont reliés au compte, et son adresse
# privée n'est jamais lue). Une identité déjà réglée n'est jamais écrasée.
ident() {
  local who uid
  [[ -n "$(git -C / config --get user.name 2>/dev/null)" && -n "$(git -C / config --get user.email 2>/dev/null)" ]] && return 0
  who=$(whoami_); [[ -n "$who" ]] || return 0
  uid=$(gh_ api user --jq .id 2>/dev/null | tr -cd '0-9' | head -c 20)
  [[ -n "$(git -C / config --get user.name 2>/dev/null)" ]] || git config --global user.name "$who" 2>/dev/null || true
  [[ -n "$(git -C / config --get user.email 2>/dev/null)" ]] || git config --global user.email "${uid:+$uid+}$who@users.noreply.github.com" 2>/dev/null || true
}
# après connexion: git passe par ce compte pour github.com, le compte devient un propriétaire autorisé pour « clone », et
# il donne son identité aux commits si la machine n'en a pas
after() {
  gh_ auth setup-git --hostname github.com >/dev/null 2>&1 || true
  ident
  local who; who=$(whoami_)
  if [[ -n "$who" ]]; then touch "$HUB/owners.allow"; grep -qxF -- "$who" "$HUB/owners.allow" || echo "$who" >>"$HUB/owners.allow"; fi
  printf '{"ok":true,"login":"%s"}\n' "$who"
}
# connexion par code en cours: son gh est arrêté si on annule (depuis le hub) ou si une nouvelle connexion commence
PIDF="$HUB/gh-login.pid"
stop_login() {
  local p; p=$(cat "$PIDF" 2>/dev/null || true)
  if [[ "$p" =~ ^[0-9]+$ ]] && ps -o args= -p "$p" 2>/dev/null | grep -q -- 'auth login'; then kill "$p" 2>/dev/null || true; fi
  rm -f "$PIDF"
}
arch() {
  case "$(uname -m)" in x86_64|amd64) echo amd64 ;; aarch64|arm64) echo arm64 ;; armv7l|armv6l) echo armv6 ;;
    *) echo "architecture non prise en charge: $(uname -m)" >&2; exit 2 ;; esac
}

case "${1:-}" in
  install)
    if [[ -n "$(ghbin)" ]]; then echo "gh déjà installé ($("$(ghbin)" --version | head -n1))"; exit 0; fi
    [[ "$(uname -s)" == Linux ]] || { echo "installation automatique: machines Linux seulement (installe gh toi-même)" >&2; exit 2; }
    a=$(arch); base="https://github.com/cli/cli/releases/download/v$VER"; file="gh_${VER}_linux_$a.tar.gz"
    tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
    echo "téléchargement de gh $VER ($a)…"
    curl -fsSL --retry 2 --max-time 300 "$base/$file" -o "$tmp/$file" || { echo "téléchargement impossible: $base/$file" >&2; exit 3; }
    curl -fsSL --retry 2 --max-time 60 "$base/gh_${VER}_checksums.txt" -o "$tmp/sums" || { echo "liste des empreintes introuvable" >&2; exit 3; }
    want=$(awk -v f="$file" '$2 == f { print $1 }' "$tmp/sums"); got=$(sha256sum "$tmp/$file" | awk '{ print $1 }')
    [[ -n "$want" && "$want" == "$got" ]] || { echo "empreinte SHA-256 incorrecte: archive refusée" >&2; exit 3; }
    tar -xzf "$tmp/$file" -C "$tmp"; rm -rf "$DIR"; mkdir -p "$DIR"; cp -R "$tmp/gh_${VER}_linux_$a/." "$DIR/"
    mkdir -p "$HOME/.local/bin"; ln -sf "$DIR/bin/gh" "$HOME/.local/bin/gh"     # aussi dans le terminal (VS Code, hub-console)
    echo "gh $VER installé" ;;
  status)
    b=$(ghbin); inst=false; ver=""; ok=false; who=""; scopes=""
    if [[ -n "$b" ]]; then
      inst=true; ver=$("$b" --version 2>/dev/null | head -n1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1 || true)
      if logged; then
        ok=true; who=$(whoami_)
        scopes=$(gh_ api -i user 2>/dev/null | tr -d '\r' | awk -F': ' 'tolower($1) == "x-oauth-scopes" { print $2 }' | tr -cd 'a-z:_, -' | head -c 200 || true)
      fi
    fi
    printf '{"installed":%s,"version":"%s","logged":%s,"login":"%s","scopes":"%s"}\n' "$inst" "$ver" "$ok" "$who" "$scopes" ;;
  login)
    # connexion par code (« device flow »): gh affiche un code et l'adresse github.com/login/device; tu autorises depuis
    # ton navigateur, gh attend la confirmation puis enregistre le jeton ici
    need
    if logged; then after; exit 0; fi
    stop_login
    "$(ghbin)" auth login --hostname github.com --git-protocol https --web --skip-ssh-key 2>&1 </dev/null &
    pid=$!; echo "$pid" >"$PIDF"
    trap 'kill "$pid" 2>/dev/null; rm -f "$PIDF"; exit 6' TERM HUP INT
    wait "$pid" || true
    trap - TERM HUP INT; rm -f "$PIDF"
    logged || { echo "connexion GitHub non terminée" >&2; exit 5; }
    after ;;
  token)
    # jeton collé dans l'interface (stdin, une ligne): conseillé « fine-grained », limité aux dépôts du projet
    need
    IFS= read -r tok || true
    [[ "$tok" =~ ^(gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})$ ]] || { echo "jeton GitHub au format inattendu" >&2; exit 64; }
    printf '%s\n' "$tok" | gh_ auth login --hostname github.com --git-protocol https --with-token >/dev/null 2>&1 \
      || { echo "GitHub a refusé ce jeton (expiré, révoqué ou mal copié ?)" >&2; exit 5; }
    unset tok; after ;;
  cancel) stop_login; echo '{"ok":true}' ;;
  ident)  # identité Git manquante (run.sh, avant un commit): réglée depuis le compte connecté, si la machine en a un
    need; logged || exit 5; ident
    jq -nc --arg n "$(git -C / config --get user.name 2>/dev/null)" --arg e "$(git -C / config --get user.email 2>/dev/null)" '{name:$n, email:$e}' ;;
  logout)
    need; stop_login
    if logged; then gh_ auth logout --hostname github.com >/dev/null 2>&1 || true; fi
    echo '{"ok":true}' ;;
  repos)
    need; logged || { echo "pas de compte GitHub connecté sur cette machine" >&2; exit 5; }
    gh_ repo list --limit 200 --json nameWithOwner,description,isPrivate,updatedAt ;;
  *) echo "usage: github.sh install|status|login|cancel|token|logout|repos|ident" >&2; exit 64 ;;
esac
