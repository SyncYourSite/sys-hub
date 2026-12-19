#!/usr/bin/env bash
# Le chat Claude de VS Code (extension officielle) parle à un agent du hub: réglage claudeCode.claudeProcessWrapper.
# L'extension appelle ce script avec le chemin de son claude puis ses arguments. On ajoute:
#  - l'agent visé (fichier $HUB/vscode/focus, écrit par le hub): l'agent en cours de cette machine -> on reprend SA session
#    (copie: --fork-session, le passage du hub reste intact), dans son dossier de travail, avec son rôle, ses skills et ses
#    connexions MCP; sinon l'agent de la machine (rôle « build » par défaut), nouvelle session, avec son rôle;
#  - l'outil « hub » (lancer un workflow depuis le chat) et les connexions MCP du hub.
# Les autorisations restent celles de l'extension: c'est toi qui valides chaque action dans le chat.
set -uo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; WORK="${WORK_HOME:-$HOME/work}"; BRAINS="${BRAINS_HOME:-$HOME/brains}"
CL="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
bin=claude; if [[ $# -gt 0 && "$1" != -* && -x "$1" ]]; then bin="$1"; shift; fi
args=("$@")
has() { local a; for a in "${args[@]}"; do [[ "$a" == "$1" || "$a" == "$1="* ]] && return 0; done; return 1; }
argof() { local i; for ((i = 0; i < ${#args[@]}; i++)); do [[ "${args[$i]}" == "$1" ]] && { printf '%s' "${args[$((i + 1))]:-}"; return; }; done; }
sanitize() { printf '%s' "$1" | sed 's/[^A-Za-z0-9]/-/g'; }      # dossier des sessions de claude pour un cwd
session_of() { grep -o '"session_id":"[0-9a-f-]\{36\}"' "$1/stream.jsonl" 2>/dev/null | head -n1 | cut -d'"' -f4; }
run_of_wt() { local r best="" bt=0 t; for r in "$HUB"/runs/r_*/; do r=${r%/}; [[ "$(cat "$r/wt" 2>/dev/null)" == "$1" && -f "$r/role.md" ]] || continue; t=$(stat -c %Y "$r/task.json" 2>/dev/null || stat -f %m "$r/task.json"); (( t >= bt )) && { bt=$t; best=$r; }; done; printf '%s' "$best"; }
fj() { jq -r --arg k "$1" '.[$k] // "" | tostring' "$HUB/vscode/focus" 2>/dev/null | tr -d '\000-\037' | cut -c1-300; }

export HUB_VSCODE_CHAT=1 HUB_HOME="$HUB" BRAINS_HOME="$BRAINS"
run=""; role="build"; note_extra=""
if has --resume || has -r; then
  # l'extension rouvre une conversation: si elle appartient à un espace de travail d'agent, on s'y replace (sinon introuvable)
  id=$(argof --resume); [[ -n "$id" ]] || id=$(argof -r)
  if [[ "$id" =~ ^[0-9a-f-]{36}$ ]]; then
    # La conversation peut exister dans plusieurs espaces: la reprise des sessions d'un projet (run.sh, reuse_prep) en COPIE
    # une dans le dossier de sessions du nouveau worktree. On rouvre celui du run qui la POSSÈDE (sa session démarre ou
    # continue là: session_id de l'init de son flux, ou sa tâche la reprend), jamais celui d'un run qui l'a seulement
    # copiée (reuse_session); sinon le premier espace qui n'est pas une copie, sinon le premier (comme avant).
    pick="" plain="" first="" orun=""
    for w in "$WORK"/.wt/*/; do w=${w%/}; [[ -f "$CL/projects/$(sanitize "$w")/$id.jsonl" ]] || continue
      [[ -n "$first" ]] || first="$w"
      own=0 copy=0
      for r in "$HUB"/runs/r_*/; do r=${r%/}; [[ "$(cat "$r/wt" 2>/dev/null)" == "$w" ]] || continue
        if [[ "$(jq -r '.reuse_session // "" | tostring' "$r/task.json" 2>/dev/null)" == "$id" ]]; then copy=1; continue; fi
        if [[ "$(session_of "$r")" == "$id" || "$(jq -r '.resume // "" | tostring' "$r/task.json" 2>/dev/null)" == "$id" ]]; then own=1; orun="$r"; break; fi
      done
      if (( own )); then pick="$w"; break; fi
      (( copy )) || [[ -n "$plain" ]] || plain="$w"
    done
    w="${pick:-${plain:-$first}}"
    if [[ -n "$w" ]]; then
      cd "$w" || true
      if [[ -n "$orun" && -f "$orun/role.md" ]]; then run="$orun"; else run=$(run_of_wt "$w"); fi   # rôle du propriétaire
    fi
    [[ -n "$run" ]] && note_extra="Tu continues une conversation avec un agent du hub, dans son dossier de travail $PWD (branche $(jq -r '.branch // ""' "$run/task.json" 2>/dev/null)). Pour que le workflow voie tes modifications : commit sur cette branche puis git push origin HEAD."
  fi
elif [[ -f "$HUB/vscode/focus" ]]; then
  f_run=$(fj run); f_role=$(fj role)
  [[ "$f_role" =~ ^[a-z0-9_-]{1,40}$ ]] && role="$f_role"
  if [[ "$f_run" =~ ^r_[A-Za-z0-9_-]{6,60}$ && -d "$HUB/runs/$f_run" ]]; then
    r="$HUB/runs/$f_run"; wt=$(cat "$r/wt" 2>/dev/null); sid=$(session_of "$r")
    if [[ -d "$wt" && -n "$sid" ]] && ! has --continue && ! has -c && ! has --session-id; then
      cd "$wt" || true; run="$r"; args+=(--resume "$sid" --fork-session)
      note_extra="Tu reprends la session de l'étape « $(fj step) » du workflow « $(fj pipeline) » (tâche : $(fj task)). Dossier de travail : $wt, branche $(jq -r '.branch // ""' "$r/task.json" 2>/dev/null). Pour que le workflow voie tes modifications : commit sur cette branche puis git push origin HEAD. Un passage du hub peut tourner en même temps dans ce dossier : vérifie git status avant de modifier."
    fi
  fi
fi

# rôle de l'agent (+ ses skills et ses connexions MCP quand on reprend un agent du hub)
rolefile="$BRAINS/global/claude/roles/$role.md"
[[ -n "$run" && -f "$run/role.md" ]] && rolefile="$run/role.md"
prompt=$(mktemp "${TMPDIR:-/tmp}/hub-vscode-XXXXXXXX") || exit 1; chmod 600 "$prompt"
{ [[ -f "$rolefile" ]] && cat "$rolefile"
  printf '\n## Session ouverte depuis VS Code\nL'"'"'humain te parle directement depuis VS Code (dans son navigateur, via le hub), sur la machine %s. Les autorisations se valident dans le chat.\n' "$(hostname)"
  if [[ -n "$note_extra" ]]; then printf '%s\n' "$note_extra"
  else printf 'Tu es l'"'"'agent « %s » de cette machine. Dans ce chat, les messages de l'"'"'humain lancent normalement un workflow du hub (ils ne te parviennent pas). Tu reçois ceux qui commencent par « ? » ou ceux du mode « Discuter » : réponds à la question. Pour une tâche complète (analyse, code, tests, audit de sécurité, relecture humaine), propose de lancer un workflow (outil lancer_workflow du serveur MCP « hub ») plutôt que de modifier les fichiers toi-même ; lance-le seulement quand l'"'"'humain le demande.\n' "$role"; fi
} >"$prompt"
has --append-system-prompt || has --append-system-prompt-file || args+=(--append-system-prompt-file "$prompt")
[[ -n "$run" && -d "$run/plugin" ]] && args+=(--plugin-dir "$run/plugin")
hubcfg=$(jq -nc --arg node "$(command -v node)" --arg srv "$HUB/mcp/hub-server.mjs" --arg hub "$HUB" --arg br "$BRAINS" \
  '{mcpServers: {hub: {command: $node, args: [$srv], env: {HUB_HOME: $hub, BRAINS_HOME: $br, HUB_VSCODE_CHAT: "1"}}}}')
args+=(--mcp-config "$hubcfg")
mcp="$HUB/mcp-state/config.json"; [[ -n "$run" && -f "$run/mcp.json" ]] && mcp="$run/mcp.json"
if [[ -f "$mcp" ]]; then
  args+=(--mcp-config "$mcp")
  if [[ -f "$HUB/mcp.env" ]]; then set -a; . "$HUB/mcp.env"; set +a; fi      # secrets MCP: fichier local à la machine
fi
# chaque message tapé lance le workflow choisi dans le hub (mode « workflow »): hook UserPromptSubmit, lu à chaque message
if ! has --settings; then
  args+=(--settings "$(jq -nc --arg c "$(printf '%q' "$HUB/bin/vscode-prompt.sh")" '{hooks: {UserPromptSubmit: [{hooks: [{type: "command", command: $c, timeout: 15}]}]}}')")
fi
( sleep 600; rm -f "$prompt" ) >/dev/null 2>&1 &
exec "$bin" "${args[@]}"
