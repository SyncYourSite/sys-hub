#!/usr/bin/env bash
# Hook « UserPromptSubmit » du chat Claude de VS Code (ajouté par vscode-claude.sh). En mode « workflow » (choisi dans
# l'onglet VS Code du hub, mode par défaut), chaque message tapé dans le chat lance le workflow choisi en haut de cet
# onglet, avec ce message comme tâche: la demande est déposée dans $HUB/requests, le hub la relève et démarre le
# workflow. Le message n'est PAS envoyé au modèle (aucun coût, aucune modification faite par le chat).
# Laissés au chat: le mode « discuter », les commandes (« /… ») et les messages qui commencent par « ? ».
set -uo pipefail
umask 077
HUB="${HUB_HOME:-$HOME/hub}"; BRAINS="${BRAINS_HOME:-$HOME/brains}"
in=$(head -c 65536)
prompt=$(jq -r '.prompt // ""' <<<"$in" 2>/dev/null) || exit 0
f="$HUB/vscode/focus"
mode=workflow; wf=""; repo=""
if [[ -f "$f" ]]; then mode=$(jq -r '.mode // "workflow"' "$f" 2>/dev/null || echo workflow); wf=$(jq -r '.wf // ""' "$f" 2>/dev/null || true); repo=$(jq -r '.repo // ""' "$f" 2>/dev/null || true); fi
[[ "$mode" == workflow ]] || exit 0
task=$(printf '%s' "$prompt" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
[[ -z "$task" || "$task" == /* || "$task" == \?* ]] && exit 0

block() { jq -nc --arg r "$1" '{decision: "block", reason: $r}'; exit 0; }
# « _global/x.yml »: un workflow commun à tous les projets (Brains global/pipelines/), lancé sur le projet choisi dans le hub
pfile() { if [[ "${1%%/*}" == _global ]]; then printf '%s/global/pipelines/%s' "$BRAINS" "${1#*/}"; else printf '%s/projects/%s/pipelines/%s' "$BRAINS" "${1%%/*}" "${1#*/}"; fi; }
ok_wf() { [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\.ya?ml$ && -f "$(pfile "$1")" ]]; }
if [[ -n "$wf" ]] && ! ok_wf "$wf"; then
  block "Aucun workflow lancé : le workflow choisi dans le hub ($wf) est introuvable sur cette machine. Choisis-en un en haut de l'onglet VS Code."
fi
if [[ -z "$wf" ]]; then
  # aucun workflow choisi dans le hub: le seul qui existe, sinon on demande de choisir
  all=(); for p in "$BRAINS"/projects/*/pipelines/*.y*ml; do [[ -f "$p" ]] && all+=("$(basename "$(dirname "$(dirname "$p")")")/$(basename "$p")"); done
  if [[ ${#all[@]} -eq 1 ]]; then wf="${all[0]}"; else block "Aucun workflow lancé : choisis le workflow en haut de l'onglet VS Code du hub, puis renvoie ton message."; fi
fi
[[ "${wf%%/*}" != _global || -n "$repo" ]] || block "Aucun workflow lancé : ce workflow est commun à tous les projets. Choisis le projet en haut de l'onglet VS Code du hub, puis renvoie ton message."
(( ${#task} >= 3 )) || block "Aucun workflow lancé : demande trop courte."
task=${task:0:8000}
d="$HUB/requests"; mkdir -p "$d"
id="$(date +%s)-$$-$RANDOM"
jq -nc --arg p "$wf" --arg t "$task" --arg r "$repo" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{kind: "launch", pipeline: $p, task: $t, at: $at, from: "vscode-chat"} + (if $r != "" then {repo: $r} else {} end)' >"$d/.$id.tmp" \
  && mv "$d/.$id.tmp" "$d/$id.json" || block "Aucun workflow lancé : impossible de déposer la demande sur cette machine."
name=$(sed -n 's/^name:[[:space:]]*["'\'']\{0,1\}\([A-Za-z0-9_.-]*\).*/\1/p' "$(pfile "$wf")" | head -n1)
block "Workflow « ${name:-$wf} » lancé avec ta demande (il démarre dans quelques secondes). Suis-le dans le hub, en haut de l'onglet VS Code : les étapes décochées sont sautées. Pour parler à Claude sans lancer de workflow, commence ton message par « ? » ou choisis « Discuter » dans le hub."
