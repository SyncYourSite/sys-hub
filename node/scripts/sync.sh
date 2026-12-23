#!/usr/bin/env bash
# Synchronise la branche d'un workflow avec sa branche de base (travail des autres tâches, pull requests déjà fusionnées),
# lancé par le hub avant le test, la relecture et la livraison, puis tant que la pull request est ouverte.
# Dans le dépôt du projet et dans chaque dépôt lié ($HUB_LINKS): la copie d'origin de la branche, puis la base de CE dépôt
# (.bases de task.json, donnée par le hub) y sont fusionnées. Un conflit est annulé (rien n'est à moitié fusionné) et signalé
# avec ses fichiers: le hub le confie à un agent. Rien n'est poussé ici: le hub pousse si le verdict est « pass ».
# Argument « open »: seulement les dépôts dont la pull request est encore ouverte (une branche déjà livrée ne bouge plus).
set -uo pipefail
mkdir -p .hub
export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-$(git config user.name || echo sys-hub)}" GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-$(git config user.email || echo sys-hub@localhost)}"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
log="$PWD/.hub/sync.log"; : >"$log"
T="$RUN/task.json"; br=$(jq -r .branch "$T"); project=$(jq -r .repo "$T")
only=""; [[ -n "${HUB_ARGS:-}" && "$(head -n 1 "$HUB_ARGS")" == open ]] && only=open
merged=(); conflicts=(); open=0; closed=0
fail() { echo "$1" >&2; exit 1; }
# $1: dossier; $2: dépôt; $3: référence à fusionner; $4: son nom. Déjà dedans: rien.
take() {
  local d="$1" files
  git -C "$d" merge-base --is-ancestor "$3" HEAD 2>/dev/null && return 0
  if git -C "$d" merge --no-edit -m "Synchronisation avec $4" "$3" >>"$log" 2>&1; then merged+=("$2|$4"); return 0; fi
  files=$(git -C "$d" diff --name-only --diff-filter=U 2>/dev/null | head -20 | paste -sd, - || true)
  git -C "$d" merge --abort >/dev/null 2>&1 || true
  conflicts+=("$2|$4|${files:-des fichiers pas encore commités dans cet espace}"); return 1
}
sync_in() {
  local d="$1" r="$2" b st n
  git -C "$d" symbolic-ref -q HEAD >/dev/null || return 0        # copie détachée: rien à synchroniser
  if [[ "$only" == open ]]; then
    st=$(cd "$d" && gh pr view "$br" --json state --jq .state 2>/dev/null || true)
    case "$st" in OPEN) open=$((open + 1)) ;; MERGED|CLOSED) closed=$((closed + 1)); return 0 ;; *) return 0 ;; esac
  fi
  for n in 1 2 3; do git -C "$d" fetch -q origin --prune 2>>"$log" && break; (( n < 3 )) || fail "origin de $r ne répond pas (git fetch)"; sleep 2; done
  b=$(jq -r --arg n "$r" '(.bases // {})[$n] // empty' "$T")
  # pas dite par le hub: la branche par défaut du dépôt, celle d'où run.sh fait partir une branche
  [[ -n "$b" ]] || { b=$(git -C "$d" symbolic-ref -q refs/remotes/origin/HEAD 2>/dev/null || true); b=${b#refs/remotes/origin/}; }
  [[ -n "$b" && "$b" != "$br" ]] || return 0
  git -C "$d" show-ref --verify --quiet "refs/remotes/origin/$b" || return 0
  # une fusion laissée en plan par un agent: elle n'est pas à nous, on la signale sans y toucher
  if [[ -f "$(cd "$d" && git rev-parse --path-format=absolute --git-path MERGE_HEAD)" ]]; then conflicts+=("$r|$b|une fusion commencée et pas terminée"); return 0; fi
  if git -C "$d" show-ref --verify --quiet "refs/remotes/origin/$br"; then take "$d" "$r" "refs/remotes/origin/$br" "$br" || return 0; fi
  # la tâche n'a rien changé dans ce dépôt: rien à synchroniser (pas de branche vide)
  [[ "$(git -C "$d" rev-list --count "refs/remotes/origin/$b..HEAD")" != 0 ]] || return 0
  take "$d" "$r" "refs/remotes/origin/$b" "$b" || true
}
sync_in "$PWD" "$project"
if [[ -n "${HUB_LINKS:-}" && -f "$HUB_LINKS" ]]; then
  while IFS=$'\t' read -r L LW; do [[ -n "$L" && -d "$LW" ]] && sync_in "$LW" "$L"; done <"$HUB_LINKS"
fi
m=$(printf '%s\n' "${merged[@]+"${merged[@]}"}" | jq -R -s -c 'split("\n")|map(select(length>0)|split("|")|{repo:.[0],branch:.[1]})')
c=$(printf '%s\n' "${conflicts[@]+"${conflicts[@]}"}" | jq -R -s -c 'split("\n")|map(select(length>0)|split("|")|{repo:.[0],branch:.[1],files:.[2]})')
if (( ${#conflicts[@]} )); then v=fail; msg="synchronisation : conflit ($(jq -r 'map(.repo + " avec " + .branch + " : " + .files)|join(" ; ")' <<<"$c"))"
elif (( ${#merged[@]} )); then v=pass; msg="synchronisation : $(jq -r 'map(.repo + " avec " + .branch)|join(", ")' <<<"$m")"
else v=pass; msg="synchronisation : déjà à jour"; fi
jq -nc --arg v "$v" --argjson m "$m" --argjson c "$c" --argjson o "$open" --argjson x "$closed" '{verdict:$v, merged:$m, conflicts:$c, open:$o, closed:$x}' >.hub/verdict.json
jq -nc --arg r "$msg" '{type:"result",subtype:"success",result:$r}'
exit 0
