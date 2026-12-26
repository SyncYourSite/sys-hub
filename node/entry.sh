#!/usr/bin/env bash
set -euo pipefail
HUB="${HUB_HOME:-$HOME/hub}"
# sshd lance la commande forcée avec un PATH minimal: y ajouter où se trouvent claude (installeur natif) et Homebrew.
# À la FIN: un PATH fourni explicitement garde la priorité. En tête, ~/.local/bin/claude (le vrai) passait devant le faux
# claude des tests et de la démo sur toute machine où Claude Code est installé: vraies sessions, vrai usage.
# En tout dernier, le PHP et le Composer que le hub installe pour les projets PHP (php.sh): ceux de la machine passent avant.
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HUB/php/bin"
read -r cmd a1 a2 a3 _ <<<"${SSH_ORIGINAL_COMMAND:-}"
bad() { echo "arguments invalides" >&2; exit 64; }
# Journal d'audit local: tout ce que le moteur a demandé à ce nœud (sauf le suivi de routine). Visible via la commande `logs`.
audit() {
  local f="$HUB/audit.log"; mkdir -p "$HUB" 2>/dev/null || return 0
  local c="${SSH_ORIGINAL_COMMAND:-}"; c="${c//[$'\n\r']/ }"
  printf '%s %s\n' "$(date -u +%FT%TZ)" "${c:0:200}" >>"$f" 2>/dev/null || return 0
  if [[ $(wc -c <"$f" 2>/dev/null || echo 0) -gt 1048576 ]]; then tail -n 2000 "$f" >"$f.tmp" && mv "$f.tmp" "$f"; fi
}
case "${cmd:-}" in status|tail|stderr|logs|health|preview-http|docker-http|vscode-pipe|vscode-status|vscode-requests|github-status|docker-active|docker-stacks|docker-status|docker-watch|docker-ps|docker-clogs|docker-tail|docker-client-status|docker-browser-pipe|git-graph|git-branches|git-diff|git-drop-check|repo-check) ;; *) audit ;; esac
id_ok() { [[ "${1:-}" =~ ^[A-Za-z0-9_-]{8,64}$ ]]; }
case "${cmd:-}" in
  start|status|cancel|push|cleanup|commit)
    # commit: message sur stdin, dans l'espace de travail de la session (refusé par le hub si l'agent travaille encore)
    id_ok "$a1" || bad
    exec "$HUB/bin/run.sh" "$cmd" "$a1" ;;
  git-graph|git-branches|git-diff|git-branch|git-push|git-pr|git-drop-check|git-drop)
    # Git du projet depuis le clone principal: arbre, branches d'origin, diff d'une branche, nouvelle branche, push, pull
    # request (gh). Dernier argument facultatif: la branche de base (« git-graph <dépôt> [base] », « git-diff <dépôt>
    # <branche> [base] »…); « git-branches <dépôt> » n'en a pas. « git-drop[-check] <dépôt> [base] »: les branches d'une
    # tâche supprimée, une par ligne sur stdin (git.sh les vérifie).
    [[ "${a1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || bad
    # branche: ni « origin/… », « refs/… », « remotes/… » ni HEAD (une branche locale origin/main masquerait la vraie)
    okb() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$ && "$1" != *..* && ! "$1" =~ ^(origin|refs|remotes)/ && "/$1/" != */HEAD/* ]]; }
    if [[ "$cmd" == git-branches ]]; then [[ -z "${a2:-}" ]] || bad; br=""; base=""
    elif [[ "$cmd" == git-graph || "$cmd" == git-drop || "$cmd" == git-drop-check ]]; then [[ -z "${a3:-}" ]] || bad; br=""; base="${a2:-}"
    else okb "${a2:-}" || bad; br="$a2"; base="${a3:-}"; fi
    [[ -z "$base" ]] || okb "$base" || bad
    exec "$HUB/bin/git.sh" "${cmd#git-}" "$a1" "$br" "$base" ;;
  preview-http)
    id_ok "$a1" && [[ -z "${a2:-}" ]] || bad
    exec "$HUB/bin/run.sh" preview-http "$a1" ;;
  attach)
    # image jointe par l'humain (base64 sur stdin) pour le prochain start de ce run: nom choisi par le hub, image seule
    id_ok "$a1" && [[ "${a2:-}" =~ ^[0-9]{1,2}-[a-z0-9]{4,16}\.(png|jpg|gif|webp)$ ]] || bad
    exec "$HUB/bin/run.sh" attach "$a1" "$a2" ;;
  debug-env)
    # mode debug: simulateurs et variables d'environnement de la session (JSON sur stdin), pour le prochain start de ce run
    [[ "${a1:-}" =~ ^r_[a-z0-9]{6,40}$ && -z "${a2:-}" ]] || bad
    exec "$HUB/bin/run.sh" debug-env "$a1" ;;
  tail|stderr)
    id_ok "$a1" && [[ "${a2:-0}" =~ ^[0-9]+$ ]] || bad
    exec "$HUB/bin/run.sh" "$cmd" "$a1" "${a2:-0}" ;;
  logs)
    [[ -z "${a1:-}" || "$a1" =~ ^[0-9]{1,3}$ ]] || bad
    tail -n "${a1:-200}" "$HUB/audit.log" 2>/dev/null || true ;;
  mcp-apply)  exec "$HUB/bin/mcp-apply.sh" apply ;;
  mcp-status) exec "$HUB/bin/mcp-apply.sh" status ;;
  artifact)
    id_ok "$a1" && [[ "${a2:-}" =~ ^[a-z0-9][a-z0-9._-]*$ ]] || bad
    exec "$HUB/bin/run.sh" artifact "$a1" "$a2" ;;
  clone)
    [[ "${a1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "${a2:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || bad
    exec "$HUB/bin/clone.sh" "$a1" "$a2" ;;
  repo-check|repo-remove)
    # copie d'un projet supprimé dans le hub: ce qui serait perdu (lecture seule), puis suppression (clone et worktrees)
    [[ "${a1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$a1" != *..* && -z "${a2:-}" ]] || bad
    exec "$HUB/bin/repo.sh" "${cmd#repo-}" "$a1" ;;
  sync)   exec "$HUB/bin/sync.sh" ;;
  claude-login)
    # Connexion du compte Claude de l'agent, pilotée depuis l'interface du hub: claude affiche un lien, l'humain colle le code
    # reçu (stdin). Les jetons restent sur cette machine (~/.claude); le hub ne les voit jamais.
    [[ -z "${a1:-}" ]] || bad
    if [[ -n "${HUB_LOGIN_NOPTY:-}" ]] || ! command -v script >/dev/null 2>&1; then exec claude auth login --claudeai; fi
    if script --version 2>/dev/null | grep -q util-linux; then
      exec script -qfec "stty cols 2000 rows 40 2>/dev/null; exec claude auth login --claudeai" /dev/null
    fi
    exec script -q /dev/null claude auth login --claudeai ;;                       # script BSD (macOS)
  vscode-install|vscode-start|vscode-stop|vscode-status|vscode-pipe|vscode-focus|vscode-requests)
    # VS Code dans le navigateur (127.0.0.1 de cette machine); « pipe » relie une connexion du hub à son port, rien d'autre
    [[ -z "${a1:-}" ]] || bad
    exec "$HUB/bin/vscode.sh" "${cmd#vscode-}" ;;
  github-install|github-status|github-login|github-cancel|github-token|github-logout|github-repos)
    # compte GitHub de la machine (jeton gardé ici, jamais envoyé au hub); « token » lit le jeton sur stdin
    [[ -z "${a1:-}" ]] || bad
    exec "$HUB/bin/github.sh" "${cmd#github-}" ;;
  docker-active|docker-reap|docker-stacks|docker-status|docker-allow|docker-revoke|docker-watch)
    # VM Docker partagée: propriétaires actifs (stdin), nettoyage, liste des conteneurs, accès des machines de dev (stdin: clé)
    [[ -z "${a1:-}" ]] || bad
    exec "$HUB/bin/docker-host.sh" "${cmd#docker-}" ;;
  docker-browser-start)
    # navigateur de test d'un agent: propriétaire (workflow) et clé (session)
    [[ "${a1:-}" =~ ^[pr]_[a-z0-9]{6,40}$ && "${a2:-}" =~ ^r_[a-z0-9]{6,40}$ ]] || bad
    exec "$HUB/bin/docker-host.sh" browser-start "$a1" "$a2" ;;
  docker-browser-pipe|docker-browser-stop)
    [[ "${a1:-}" =~ ^r_[a-z0-9]{6,40}$ && -z "${a2:-}" ]] || bad
    exec "$HUB/bin/docker-host.sh" "${cmd#docker-}" "$a1" ;;
  docker-http)
    # relais HTTP de la relecture vers l'application de la branche, dans un conteneur du hub (requête JSON sur stdin)
    [[ "${a1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ && "${a2:-}" =~ ^[1-9][0-9]{0,4}$ ]] || bad
    exec "$HUB/bin/docker-host.sh" http "$a1" "$a2" ;;
  docker-publish)
    # VM réglée pour publier les applications des relectures: un relais publié sur un port choisi par Docker
    [[ "${a1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ && "${a2:-}" =~ ^[1-9][0-9]{0,4}$ ]] || bad
    exec "$HUB/bin/docker-host.sh" publish "$a1" "$a2" ;;
  docker-browser-image)
    [[ -z "${a1:-}" ]] || bad
    exec "$HUB/bin/docker-host.sh" browser-image ;;
  docker-stop)
    [[ "${a1:-}" =~ ^[pr]_[a-z0-9]{6,40}$ && -z "${a2:-}" ]] || bad
    exec "$HUB/bin/docker-host.sh" stop "$a1" ;;
  docker-ps)
    [[ -z "${a1:-}" ]] || bad
    exec "$HUB/bin/docker-host.sh" ps ;;
  docker-ctl)
    # conteneurs de la machine, depuis l'interface: démarrer, arrêter, redémarrer, supprimer
    [[ "${a1:-}" =~ ^(start|stop|restart|rm)$ && "${a2:-}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || bad
    exec "$HUB/bin/docker-host.sh" ctl "$a1" "$a2" ;;
  docker-policy)
    [[ "${a1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ && "${a2:-}" =~ ^(no|always|unless-stopped|on-failure)$ ]] || bad
    exec "$HUB/bin/docker-host.sh" policy "$a1" "$a2" ;;
  docker-clogs)
    [[ "${a1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ && ( -z "${a2:-}" || "$a2" =~ ^[0-9]{1,4}$ ) ]] || bad
    exec "$HUB/bin/docker-host.sh" clogs "$a1" "${a2:-200}" ;;
  docker-tail)
    # mode debug: ce que les conteneurs d'une session ont écrit depuis une date (époque), et leur état
    [[ "${a1:-}" =~ ^[pr]_[a-z0-9]{6,40}$ && "${a2:-}" =~ ^[1-9][0-9]{9}$ ]] || bad
    exec "$HUB/bin/docker-host.sh" tail "$a1" "$a2" ;;
  docker-log)
    [[ -z "${a1:-}" || "$a1" =~ ^[0-9]{1,4}$ ]] || bad
    exec "$HUB/bin/docker-host.sh" log "${a1:-200}" ;;
  docker-client-key|docker-client-config|docker-client-status|docker-client-remove)
    # accès de CETTE machine (de dev) à la VM Docker: clé dédiée, bloc ssh géré, empreinte de la VM (stdin pour config)
    [[ -z "${a1:-}" ]] || bad
    exec "$HUB/bin/docker-client.sh" "${cmd#docker-client-}" ;;
  scripts-status)
    # version des scripts du hub, outils et Brains de cette machine (« docker »: une VM Docker)
    [[ ( -z "${a1:-}" || "$a1" == docker ) && -z "${a2:-}" ]] || bad
    exec "$HUB/bin/update.sh" status "${a1:-}" ;;
  scripts-update)
    # le hub remplace ses propres scripts ici (archive en base64 sur stdin), sans mot de passe ni droits d'administrateur;
    # interdit par ~/hub/no-update (update.sh)
    [[ "${a1:-}" =~ ^[0-9a-f]{12}$ && -z "${a2:-}" ]] || bad
    exec "$HUB/bin/update.sh" apply "$a1" ;;
  php-install)
    # PHP et Composer pour les agents, dans ~/hub/php, sans droits d'administrateur; interdit par ~/hub/no-php (php.sh)
    [[ -z "${a1:-}" ]] || bad
    exec "$HUB/bin/php.sh" install ;;
  health) [[ -z "${a1:-}" || "$a1" == deep ]] || bad
          exec "$HUB/bin/health.sh" "${a1:-}" ;;
  *) echo "commande refusée" >&2; exit 64 ;;
esac
