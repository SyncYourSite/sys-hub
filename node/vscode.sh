#!/usr/bin/env bash
# VS Code dans le navigateur (openvscode-server, la version web open source de VS Code), sur cette machine, sous
# l'utilisateur agent: le projet, les espaces de travail des agents (.wt/<run>) et hub-console dans son terminal.
# Il n'écoute que 127.0.0.1 et exige un jeton. Le hub y relaie le navigateur par la commande « vscode-pipe » de entry.sh
# (clé restreinte: jamais de redirection de port ssh).
set -euo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; WORK="${WORK_HOME:-$HOME/work}"
VER="${HUB_VSCODE_VERSION:-1.109.5}"; PORT="${HUB_VSCODE_PORT:-3417}"
DIR="$HUB/vscode"; BIN="$DIR/openvscode-server-v$VER"
TOK="$DIR/token"; PIDF="$DIR/pid"; LOG="$DIR/server.log"
exe() { if [[ -n "${HUB_VSCODE_BIN:-}" ]]; then echo "$HUB_VSCODE_BIN"; else echo "$BIN/bin/openvscode-server"; fi; }
installed() { [[ -x "$(exe)" ]]; }
# le chat Claude dans VS Code: l'extension officielle d'Anthropic (registre Open VSX), qui utilise le claude et la connexion
# de cette machine (~/.claude de l'utilisateur agent, faite depuis le hub)
EXT="anthropic.claude-code"; DATA="${HUB_VSCODE_DATA:-$HOME/.openvscode-server}"
has_ext() { compgen -G "$DATA/extensions/$EXT-*" >/dev/null; }
add_ext() {
  has_ext && return 0
  [[ -z "${HUB_VSCODE_BIN:-}" ]] || return 0                 # serveur factice (tests): pas d'extension
  echo "ajout du chat Claude (extension $EXT)…"
  "$(exe)" --install-extension "$EXT" >/dev/null 2>&1 && { echo "chat Claude ajouté"; return 0; }
  echo "chat Claude: extension non installée (registre Open VSX injoignable ?)" >&2; return 1
}
running() { [[ -f "$PIDF" ]] && kill -0 "$(cat "$PIDF")" 2>/dev/null; }
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; }
# bin/openvscode-server est un script sh qui lance node en enfant: on arrête tout le groupe, et tout serveur resté sur ce port
halt() {
  if [[ -f "$PIDF" ]]; then local p; p=$(cat "$PIDF"); kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true; fi
  pkill -TERM -u "$(id -u)" -f -- "--port $PORT --connection-token-file $TOK" 2>/dev/null || true
  rm -f "$PIDF"
  for _ in $(seq 1 25); do listening || return 0; sleep 0.2; done
  pkill -KILL -u "$(id -u)" -f -- "--port $PORT --connection-token-file $TOK" 2>/dev/null || true
}
arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo x64 ;; aarch64|arm64) echo arm64 ;; armv7l) echo armhf ;;
    *) echo "architecture non prise en charge: $(uname -m)" >&2; exit 2 ;;
  esac
}
case "${1:-}" in
  install)
    # l'archive se décompresse dans openvscode-server-v<VER>-linux-<arch>: renommé une fois pour toutes
    adopt() { for d in "$DIR"/openvscode-server-v"$VER"-linux-*; do [[ -d "$d" && ! -e "$BIN" ]] && mv "$d" "$BIN"; done; return 0; }
    adopt
    if installed; then echo "VS Code $VER déjà installé"; add_ext || true; exit 0; fi
    [[ "$(uname -s)" == Linux ]] || { echo "VS Code dans le navigateur: machines Linux seulement" >&2; exit 2; }
    a=$(arch); url="https://github.com/gitpod-io/openvscode-server/releases/download/openvscode-server-v$VER/openvscode-server-v$VER-linux-$a.tar.gz"
    mkdir -p "$DIR"; tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
    echo "téléchargement de VS Code $VER ($a)…"
    curl -fsSL --retry 2 --max-time 900 "$url" -o "$tmp/s.tgz" || { echo "téléchargement impossible: $url" >&2; exit 3; }
    tar -xzf "$tmp/s.tgz" -C "$DIR"; adopt
    installed || { echo "archive inattendue" >&2; exit 3; }
    echo "VS Code $VER installé"; add_ext || true ;;
  start)
    installed || { echo "VS Code n'est pas installé sur cette machine" >&2; exit 4; }
    if running && listening; then echo "déjà lancé"; exit 0; fi
    add_ext || true                                        # chat Claude, si VS Code a été installé avant
    halt                                                   # serveur orphelin d'un lancement précédent
    mkdir -p "$DIR" "$WORK"; chmod 700 "$DIR"
    [[ -s "$TOK" ]] || (umask 077; head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$TOK")
    # réglages par défaut (ajoutés seulement s'ils manquent: tes propres réglages gardent la main)
    #  - pas d'écran d'accueil ni du chat Copilot intégré; le chat Claude (extension) s'ouvre dans la barre latérale de droite.
    #    La question « faire confiance aux auteurs ? »
    #    est coupée par --disable-workspace-trust: VS Code tourne sous le même utilisateur que les agents, elle ne protège rien ici
    # (VS Code web garde les réglages utilisateur dans le navigateur: ceux-ci vont dans la portée « machine », lue par le serveur)
    us="$DATA/data/Machine/settings.json"; mkdir -p "$(dirname "$us")"
    node -e '
      const fs = require("fs"); const f = process.argv[1]; let s = {};
      try { if (fs.existsSync(f)) s = JSON.parse(fs.readFileSync(f, "utf8") || "{}"); } catch { process.exit(0); }   // fichier commenté: on n y touche pas
      const def = { "security.workspace.trust.enabled": false, "workbench.startupEditor": "none", "chat.disableAIFeatures": true,
        "workbench.colorTheme": "Default Dark Modern", "git.openRepositoryInParentFolders": "always", "telemetry.telemetryLevel": "off",
        "claudeCode.preferredLocation": "sidebar", "claudeCode.hideOnboarding": true, "workbench.secondarySideBar.defaultVisibility": "visible",
        "workbench.welcomePage.walkthroughs.openOnInstall": false, "workbench.tips.enabled": false };
      // le chat Claude parle a l agent choisi dans le hub (vscode-claude.sh): impose, cest ce qui le relie au hub
      s["claudeCode.claudeProcessWrapper"] = process.argv[2];
      let changed = false; for (const [k, v] of Object.entries(def)) if (!(k in s)) { s[k] = v; changed = true; }
      changed = true; fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\n");' "$us" "$HUB/bin/vscode-claude.sh" || true
    # setsid: le serveur survit à la fin de la session ssh qui l'a lancé
    detach=(nohup); command -v setsid >/dev/null 2>&1 && detach=(setsid nohup)
    "${detach[@]}" "$(exe)" --host 127.0.0.1 --port "$PORT" --connection-token-file "$TOK" \
      --accept-server-license-terms --telemetry-level off --disable-workspace-trust --default-folder "$WORK" >"$LOG" 2>&1 </dev/null &
    echo $! >"$PIDF"
    for _ in $(seq 1 75); do listening && { echo "VS Code lancé"; exit 0; }; sleep 0.2; done
    echo "VS Code ne répond pas: $(tail -n 5 "$LOG" 2>/dev/null)" >&2; exit 5 ;;
  stop) halt; echo "VS Code arrêté" ;;
  focus)
    # l'agent auquel parle le chat Claude de VS Code (JSON sur stdin, écrit par le hub): {run, role, step, pipeline, task}
    mkdir -p "$DIR"; in=$(head -c 8192)
    out=$(jq -c '{run: (.run // "" | tostring | select(test("^(r_[A-Za-z0-9_-]{6,60})?$"))),
                  role: (.role // "build" | tostring | select(test("^[a-z0-9_-]{1,40}$"))),
                  step: (.step // "" | tostring | .[0:64]), pipeline: (.pipeline // "" | tostring | .[0:64]), task: (.task // "" | tostring | .[0:300]),
                  mode: (.mode // "workflow" | tostring | select(test("^(workflow|chat)$"))),
                  wf: (.wf // "" | tostring | select(test("^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\\.ya?ml)?$"))),
                  repo: (.repo // "" | tostring | select(test("^([A-Za-z0-9][A-Za-z0-9._-]{0,99})?$")) | select(test("[.][.]") | not))}' <<<"$in" 2>/dev/null) \
      || { echo "agent visé invalide" >&2; exit 64; }
    [[ -n "$out" ]] || { echo "agent visé invalide" >&2; exit 64; }
    # (une session qui démarre n'a pas encore son dossier: vscode-claude.sh vérifie au moment d'ouvrir la conversation)
    printf '%s\n' "$out" >"$DIR/focus.tmp" && mv "$DIR/focus.tmp" "$DIR/focus"; echo "$out" ;;
  requests)
    # demandes déposées par le chat Claude (outil lancer_workflow): rendues au hub puis effacées
    d="$HUB/requests"; first=1; printf '['
    for f in "$d"/*.json; do
      [[ -f "$f" ]] || continue
      if (( $(stat -c %s "$f" 2>/dev/null || stat -f %z "$f") <= 16384 )) && jq -e 'type == "object"' "$f" >/dev/null 2>&1; then
        (( first )) || printf ','; first=0; jq -c . "$f"
      fi
      rm -f "$f"
    done
    printf ']\n' ;;
  status)
    inst=false; installed && inst=true
    run=false; running && listening && run=true
    tok=""; [[ "$run" == true && -s "$TOK" ]] && tok=$(tr -cd 'a-f0-9' <"$TOK")
    # les projets clonés sur la machine (dossiers git de WORK, noms simples seulement)
    repos=""; for d in "$WORK"/*/; do n=$(basename "$d"); [[ -e "$d/.git" && "$n" =~ ^[A-Za-z0-9._-]+$ ]] && repos+="${repos:+,}\"$n\""; done
    claude=false; has_ext && claude=true
    printf '{"installed":%s,"running":%s,"version":"%s","token":"%s","work":"%s","repos":[%s],"claude":%s}\n' "$inst" "$run" "$VER" "$tok" "$WORK" "$repos" "$claude" ;;
  pipe)
    # une connexion du navigateur (via le hub) ↔ le port local de VS Code, rien d'autre
    running || { echo "VS Code n'est pas lancé" >&2; exit 4; }
    exec node -e '
      const s = require("net").connect(Number(process.argv[1]), "127.0.0.1");
      process.stdin.pipe(s); s.pipe(process.stdout);
      process.stdin.on("end", () => s.end());
      s.on("error", () => process.exit(1)); s.on("close", () => process.exit(0));' "$PORT" ;;
  *) echo "usage: vscode.sh install|start|stop|status|pipe|focus|requests" >&2; exit 64 ;;
esac
