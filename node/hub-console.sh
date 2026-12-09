#!/usr/bin/env bash
# Console des sessions Claude Code lancées par le hub, lisible dans un terminal (par exemple VS Code Remote-SSH).
#   hub-console              sessions de l'espace de travail courant (~/work/.wt/<id>), suit celle qui tourne
#   hub-console <run-id>     une session précise
#   hub-console --list       les espaces de travail et leurs sessions
# Lecture seule: rien n'est modifié, aucune commande n'est envoyée à la session.
set -uo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; WORK="${WORK_HOME:-$HOME/work}"
if [[ -t 1 ]]; then B=$'\e[1m'; D=$'\e[2m'; G=$'\e[32m'; R=$'\e[31m'; Y=$'\e[33m'; C=$'\e[36m'; Z=$'\e[0m'; else B= D= G= R= Y= C= Z=; fi

runs_of_wt() {  # sessions dont l'espace de travail est $1, de la plus ancienne à la plus récente
  local wt="$1" d
  for d in $(ls -1dtr "$HUB"/runs/*/ 2>/dev/null); do
    [[ -f "$d/wt" && "$(cat "$d/wt")" == "$wt" ]] && basename "$d"
  done
}
state_of() { local d="$HUB/runs/$1"; if [[ -f "$d/exit_code" ]]; then [[ "$(cat "$d/exit_code")" == 0 ]] && echo terminé || echo "échec ($(cat "$d/exit_code"))"; elif [[ -f "$d/pid" ]] && kill -0 "$(cat "$d/pid")" 2>/dev/null; then echo "en cours"; else echo arrêté; fi; }

if [[ "${1:-}" == --list ]]; then
  for wt in $(ls -1d "$WORK"/.wt/*/ 2>/dev/null); do
    wt=${wt%/}; echo "${B}$wt${Z}"
    for r in $(runs_of_wt "$wt"); do echo "  $r · $(jq -r '.role // .script // "?"' "$HUB/runs/$r/task.json" 2>/dev/null) · $(state_of "$r")"; done
  done; exit 0
fi

if [[ -n "${1:-}" && -d "$HUB/runs/${1:-}" ]]; then runs=("$1")
else
  wt=$(git -C "${1:-$PWD}" rev-parse --show-toplevel 2>/dev/null || echo "${1:-$PWD}")
  mapfile -t runs < <(runs_of_wt "$wt")
  if [[ ${#runs[@]} -eq 0 ]]; then echo "Aucune session du hub dans $wt. Ouvre un espace de travail (~/work/.wt/<id>) ou lance: hub-console --list"; exit 1; fi
fi

# stream-json de Claude Code → lignes lisibles (texte de l'agent, outils, résultats, sous-agents, fin)
JQ='def cut(n): tostring | gsub("[\n\r]+"; " ") | if length > n then .[0:n] + "…" else . end;
def inp: (.description // .command // .file_path // .pattern // .url // .prompt // "") | cut(150);
if .type == "system" and .subtype == "init" then "\(env.D)── session \(.session_id // "?") · \(.model // "") ──\(env.Z)"
elif .type == "assistant" then (.message.content[]? |
  if .type == "text" then (if $sub then "  \(env.D)│\(env.Z) " else "\(env.B)●\(env.Z) " end) + (.text | gsub("\n"; "\n  "))
  elif .type == "tool_use" then (if $sub then "  \(env.D)│\(env.Z) " else "" end) + "  \(env.C)›\(env.Z) \(.name) \(env.D)\(.input | inp)\(env.Z)"
  else empty end)
elif .type == "user" then (.message.content[]? | select(type == "object" and .type == "tool_result") |
  "    \(env.D)⎿ \((.content | if type == "array" then (map(.text? // "") | join(" ")) else . end) | cut(140))\(env.Z)")
elif .type == "result" then "\(if .is_error then env.R else env.G end)✻ \(.subtype // "fin") · \(.num_turns // 0) tours · \((.total_cost_usd // 0) * 100 | round / 100) $\(env.Z)"
else empty end'
pretty() { D="$D" B="$B" C="$C" G="$G" R="$R" Z="$Z" jq -Rr --unbuffered 'fromjson? | (.parent_tool_use_id != null) as $sub | '"$JQ"; }

last=""
for r in "${runs[@]}"; do
  d="$HUB/runs/$r"; last="$r"
  echo; echo "${B}▸ $r${Z} · $(jq -r '.role // .script // "?"' "$d/task.json" 2>/dev/null) · $(jq -r '.repo + " @ " + .branch' "$d/task.json" 2>/dev/null) · $(state_of "$r")"
  [[ -s "$d/prompt.txt" ]] && { echo "${D}Mission :${Z}"; head -c 600 "$d/prompt.txt" | sed 's/^/  > /'; echo; }
  if [[ "$r" != "${runs[-1]}" || -f "$d/exit_code" ]]; then pretty <"$d/stream.jsonl" 2>/dev/null; fi
done
d="$HUB/runs/$last"
if [[ ! -f "$d/exit_code" ]]; then
  echo "${Y}… session en cours, affichage en direct (Ctrl-C pour quitter, la session continue)${Z}"
  tail -n +1 -F "$d/stream.jsonl" 2>/dev/null | pretty &
  t=$!; trap 'kill $t 2>/dev/null; exit 0' INT TERM
  while [[ ! -f "$d/exit_code" ]]; do sleep 1; done; sleep 1; kill $t 2>/dev/null
fi
sid=$(jq -Rr 'fromjson? | select(.type == "system" and .subtype == "init") | .session_id' "$d/stream.jsonl" 2>/dev/null | tail -1)
ver=$(claude --version 2>/dev/null | head -1)
echo
if [[ "$ver" == *lab-stub* ]]; then echo "${D}Faux Claude (démo) sur cette machine : pas de vraie conversation à reprendre.${Z}"
elif [[ -n "$sid" ]]; then echo "${D}Reprendre cette conversation avec Claude Code (une fois la session du hub terminée) :${Z} claude --resume $sid"; fi
